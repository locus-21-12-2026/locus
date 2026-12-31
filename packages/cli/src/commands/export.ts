import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { openReadOnlyLocus, type EncryptionConfig, type ReadOnlyLocusClient } from "@locus/sdk";

interface NamespaceRow {
  name: string;
  vec_table_name: string | null;
}

interface VectorRow {
  chunk_id: string;
  chunk_rowid: number;
  bytes: string;
}

function quoteIdentifier(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function encodeCell(value: unknown) {
  if (typeof value === "bigint") return { integer: value.toString() };
  if (value instanceof Uint8Array) return { blobBase64: Buffer.from(value).toString("base64") };
  if (typeof value === "number" && !Number.isFinite(value)) return { real: String(value) };
  return value;
}

async function writeAuditLog(file: FileHandle, query: ReadOnlyLocusClient["sql"]["query"]) {
  await file.writeFile(',"auditLog":[');
  let cursor: number | bigint | undefined;
  while (true) {
    const rows: { id: number | bigint }[] = cursor === undefined
      ? await query("SELECT * FROM audit_log ORDER BY id LIMIT 128")
      : await query("SELECT * FROM audit_log WHERE id > ? ORDER BY id LIMIT 128", [cursor]);
    if (!rows.length) break;
    const batch = rows.map(row => JSON.stringify({ ...row, id: encodeCell(row.id) }));
    await file.writeFile((cursor === undefined ? "" : ",") + batch.join(","));
    if (rows.length < 128) break;
    cursor = rows[rows.length - 1].id;
  }
  await file.writeFile("]");
}

async function writeCustomSchema(file: FileHandle, query: ReadOnlyLocusClient["sql"]["query"]) {
  // Replay indexes and triggers only after loading the data and creating all views.
  const afterLoad = new Map<string, string[]>();
  const objects = await query<{ tbl_name: string; sql: string; name: string; type: string }>(
    `SELECT tbl_name, sql, name, type FROM main.sqlite_schema
     WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, rowid`
  );
  for (const { tbl_name, sql } of objects) {
    const statements = afterLoad.get(tbl_name) ?? [];
    statements.push(sql);
    afterLoad.set(tbl_name, statements);
  }
  const views = await query<{ name: string; sql: string }>(
    "SELECT name, sql FROM main.sqlite_schema WHERE type = 'view' ORDER BY rowid"
  );
  const customViews = views.map(view => ({ ...view, afterLoad: afterLoad.get(view.name) ?? [] }));
  await file.writeFile(`,"customViews":${JSON.stringify(customViews)}`);

  // Keep the sequence as decimal text so even a deleted 64-bit ID survives JSON.
  const sequences = await query<{ name: string; seq: string }>(
    "SELECT name, CAST(seq AS TEXT) AS seq FROM main.sqlite_sequence"
  );
  const sequenceByTable = new Map(sequences.map(({ name, seq }) => [name, seq]));
  // sqlite-vec's numbered vector chunks can appear as ordinary tables in pragma_table_list.
  const tables = await query<{ name: string; sql: string; wr: number; builtin: number; unsupported: number }>(
    `SELECT s.name, s.sql, p.wr,
       p.type = 'virtual' AND NOT EXISTS (
         SELECT 1 FROM pragma_table_list storage
         WHERE storage.schema = 'main' AND storage.type = 'shadow'
           AND storage.name = s.name || '_content'
       ) AS unsupported,
       s.name IN ('_locus_meta', 'schema_migrations', 'namespaces', 'memories',
         'memory_chunks', 'memory_chunks_fts', 'sessions', 'checkpoints', 'blobs', 'audit_log') AS builtin
     FROM main.sqlite_schema s
     JOIN pragma_table_list p ON p.schema = 'main' AND p.name = s.name
     WHERE s.type = 'table' AND p.type IN ('table', 'virtual')
       AND s.name NOT GLOB 'sqlite_*'
       AND NOT EXISTS (
         SELECT 1 FROM namespaces WHERE s.name = vec_table_name
           OR s.name GLOB (vec_table_name || '_vector_chunks[0-9][0-9]')
       )
     ORDER BY s.name`
  );
  // Contentless FTS5 returns NULL for indexed text. Only accept custom virtual
  // tables with FTS-owned content storage, not a similarly named user table.
  const unsupported = tables.find(table => !table.builtin && table.unsupported);
  if (unsupported) {
    throw new Error(`Cannot archive custom virtual table ${JSON.stringify(unsupported.name)} without stored FTS content`);
  }
  // A fresh vault already has the v1 indexes. Keep application DDL on these
  // tables separate so it can be replayed after restoring the manifest.
  const builtIns = new Set(tables.filter(table => table.builtin).map(table => table.name));
  const coreIndexes = new Set([
    "idx_memories_ns_live", "idx_memories_expires", "idx_chunks_parent", "idx_chunks_ns_live",
    "idx_blobs_ns_live", "idx_checkpoints_session", "idx_audit_created",
  ]);
  const builtInAfterLoad = objects
    .filter(obj => builtIns.has(obj.tbl_name) && !(obj.type === "index" && coreIndexes.has(obj.name)))
    .map(obj => obj.sql);
  await file.writeFile(`,"builtInAfterLoad":${JSON.stringify(builtInAfterLoad)}`);
  await file.writeFile(',"customTables":[');
  for (const [index, { name, sql, wr }] of tables.filter(table => !table.builtin).entries()) {
    const fields = await query<{ name: string; hidden: number; pk: number }>(
      "SELECT name, hidden, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid", [name]
    );
    const columns = fields.filter(field => !field.hidden).map(field => field.name);
    if (!wr) {
      // A rowid table's primary key aliases the rowid only if it has no separate PK index.
      const separateKey = !fields.some(field => field.pk) || (await query(
        "SELECT 1 FROM pragma_index_list(?, 'main') WHERE origin = 'pk'", [name]
      )).length > 0;
      if (separateKey) {
        // Generated and hidden columns can also shadow SQLite's rowid aliases.
        const names = new Set(fields.map(field => field.name.toLowerCase()));
        const alias = ["rowid", "_rowid_", "oid"].find(candidate => !names.has(candidate));
        if (alias) columns.push(alias);
      }
    }
    const schema = { name, sql, columns, sequence: sequenceByTable.get(name), afterLoad: afterLoad.get(name) ?? [] };
    await file.writeFile(`${index ? "," : ""}{"schema":${JSON.stringify(schema)},"rows":[`);
    // Use positional aliases so arbitrary column names survive SDK object decoding.
    const projection = columns.map((column, i) => `${quoteIdentifier(column)} AS c${i}`).join(", ");
    for (let offset = 0; ; offset += 128) {
      const rows = await query(
        `SELECT ${projection} FROM main.${quoteIdentifier(name)} LIMIT 128 OFFSET ?`, [offset]
      );
      if (!rows.length) break;
      const batch = rows.map(row => JSON.stringify(columns.map((_, i) => encodeCell(row[`c${i}`]))));
      await file.writeFile((offset ? "," : "") + batch.join(","));
      if (rows.length < 128) break;
    }
    await file.writeFile("]}");
  }
  await file.writeFile("]");
}

export async function exportVault(
  path: string,
  encryption: EncryptionConfig,
  out: string,
  namespace: string | undefined,
  format: "json" | "archive"
) {
  const vault = await openReadOnlyLocus({ path, encryption });
  try {
    const query = vault.sql.query;
    // The read-only SDK has no transaction API. Reject mixed snapshots.
    const version = async () => (await query("SELECT data_version FROM pragma_data_version"))[0].data_version;
    const before = await version();
    const params = [namespace ?? null];
    const namespaces = await query<NamespaceRow>("SELECT * FROM namespaces WHERE deleted_at IS NULL AND (?1 IS NULL OR name = ?1)", params);
    const memories = await query("SELECT * FROM memories WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace = ?1)", params);
    const chunks = await query("SELECT * FROM memory_chunks WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace = ?1)", params);
    const sessions = await query("SELECT * FROM sessions WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace = ?1)", params);
    const checkpoints = await query("SELECT * FROM checkpoints WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace = ?1)", params);
    const blobs = await query<{ blob_id: string }>("SELECT * FROM blobs WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace = ?1)", params);
    if (await version() !== before) throw new Error("Vault changed during export. Retry when writes pause.");

    await publishExport(out, async file => {
      const manifest = { namespaces, memories, chunks, sessions, checkpoints, blobs };
      if (format === "json") {
        await file.writeFile(JSON.stringify(manifest));
      } else {
        await file.writeFile(`{"manifest":${JSON.stringify(manifest)},"vectorsBase64":{`);
        let separator = "";
        for (const { name, vec_table_name: table } of namespaces) {
          if (table === null) continue;
          // SQLite cannot bind identifiers. Match locus-core's namespace table allowlist.
          if (!/^vec_ns_[0-9a-f]{12}$/.test(table)) throw new Error("Invalid vector table name");
          // Preserve the stored quantization and bound memory for large float32 indexes.
          let cursor = 0;
          while (true) {
            const rows = await query<VectorRow>(
              `SELECT c.chunk_id, c.chunk_rowid, hex(v.embedding) AS bytes
               FROM memory_chunks c CROSS JOIN ${table} v
               WHERE c.namespace = ? AND c.deleted_at IS NULL AND c.chunk_rowid > ?
                 AND v.chunk_rowid = c.chunk_rowid
               ORDER BY c.chunk_rowid LIMIT 128`,
              [name, cursor]
            );
            if (!rows.length) break;
            const entries = rows.map(row =>
              `${JSON.stringify(row.chunk_id)}:"${Buffer.from(row.bytes, "hex").toString("base64")}"`
            );
            await file.writeFile(separator + entries.join(","));
            separator = ",";
            cursor = rows[rows.length - 1].chunk_rowid;
          }
        }
        await file.writeFile("}");
        if (namespace === undefined) {
          await writeCustomSchema(file, query);
          await writeAuditLog(file, query);
        }
        if (await version() !== before) throw new Error("Vault changed during export. Retry when writes pause.");
        await file.writeFile(',"blobsBase64":{');
        for (const [index, blob] of blobs.entries()) {
          const bytes = await vault.blobs.get(blob.blob_id);
          if (!bytes) throw new Error("Missing blob during export");
          const key = JSON.stringify(blob.blob_id);
          await file.writeFile(`${index ? "," : ""}${key}:"${Buffer.from(bytes).toString("base64")}"`);
        }
        await file.writeFile("}}");
      }
      await file.sync();
      if (await version() !== before) throw new Error("Vault changed during export. Retry when writes pause.");
    });
  } finally {
    await vault.close();
  }
}

// Link a closed file in the same directory to publish it without overwriting
// a destination created by another exporter while the snapshot was written.
async function publishExport(out: string, write: (file: FileHandle) => Promise<void>) {
  const temp = join(dirname(out), `.locus-export-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await write(file);
    } finally {
      await file.close();
    }
    await link(temp, out);
  } finally {
    await unlink(temp);
  }
}
