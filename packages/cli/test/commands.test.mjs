import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLocus, LocusError } from "@locus/sdk";
import { shouldPrompt } from "../dist/commands/encryption.js";

const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const key = Buffer.alloc(32, 0x73);
const env = { ...process.env, LOCUS_KEY: key.toString("hex") };

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "locus-commands-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout: 15000 });
    assert.ok(!(result.stdout + result.stderr).includes(env.LOCUS_KEY), "CLI printed a vault key");
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  return { cwd, run, read: name => readFileSync(join(cwd, name), "utf8") };
}

test("versions, help, invalid commands and options", t => {
  const { cwd, run } = fixture(t);
  assert.match(run("-v"), /locus v\d.*sqlite .*sqlite-vec .*sqlcipher /);
  assert.match(run("--help"), /init.*dev.*inspect.*export/s);
  for (const args of [["bad"], ["dev", "--port", "12x"], ["export"], ["inspect", "--allow-write"],
    ["export", "--out", "out", "--format", "zip"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.ok(!result.stderr.includes(env.LOCUS_KEY));
  }
  const sdk = readFileSync(new URL("../../sdk/package.json", import.meta.url), "utf8");
  assert.doesNotMatch(sdk, /@locus\/(cli|studio)/);
});

test("init preserves config and inspect reports exact live counts", async t => {
  const { cwd, run, read } = fixture(t);
  run("init", "--path", "vault");
  assert.match(read("locus.config.ts"), /export default/);
  writeFileSync(join(cwd, "locus.config.ts"), "// custom");
  run("init", "--path", "vault");
  assert.equal(read("locus.config.ts"), "// custom");
  const vault = await createLocus({
    path: join(cwd, "vault"), encryption: { key }, namespace: "work",
    embedder: { modelId: "mock", dimensions: 4, embed: async texts => texts.map(() => [1,0,0,0]) },
  });
  try {
    await vault.memory.put("hello");
    await vault.memory.put("private", { namespace: "other" });
    await vault.memory.delete((await vault.memory.put("removed")).id);
    const blob = await vault.blobs.put(Uint8Array.of(0, 255));
    await vault.blobs.put(Uint8Array.of(1), { namespace: "other" });
    const session = await vault.sessions.create({ title: "work" });
    await vault.checkpoints.save(session.id, { step: 1, state: { ok: true } });
    const stats = JSON.parse(run("inspect", "--path", "vault", "--json"));
    assert.equal(stats.encrypted, true);
    assert.deepEqual([stats.memoryCount, stats.chunkCount, stats.blobCount, stats.sessionCount, stats.checkpointCount], [2,2,2,1,1]);
    assert.ok(stats.dbBytes > 0 && stats.blobsBytes > 0);
    assert.equal(stats.namespaces.find(ns => ns.name === "work").embeddingDim, 4);
    assert.match(run("inspect", "--path", "vault"), /work.*dim=4.*int8/);
    for (const format of ["json", "archive"]) {
      const args = ["export", "--path", "vault", "--namespace", "work", "--format", format, "--out", format];
      run(...args);
      const data = JSON.parse(read(format));
      const manifest = format === "json" ? data : data.manifest;
      for (const field of ["namespaces", "memories", "chunks", "sessions", "checkpoints", "blobs"]) {
        assert.equal(manifest[field].length, 1, field);
      }
      assert.equal(manifest.memories[0].content, "hello");
      assert.equal(manifest.checkpoints[0].session_id, session.id);
      assert.equal(manifest.blobs[0].blob_id, blob.blobId);
      if (format === "archive") {
        assert.deepEqual(data.blobsBase64, { [blob.blobId]: "AP8=" });
        assert.deepEqual(data.vectorsBase64, { [manifest.chunks[0].chunk_id]: "fwAAAA==" });
      } else {
        assert.equal(data.vectorsBase64, undefined);
      }
      if (process.platform !== "win32") assert.equal(statSync(join(cwd, format)).mode & 0o077, 0);
      assert.throws(() => run(...args), /EEXIST/);
      assert.deepEqual(JSON.parse(read(format)), data);
    }
  } finally {
    await vault.close();
  }
});

test("archive preserves mixed vector encodings and chunk associations across batches", async t => {
  const { cwd, run, read } = fixture(t);
  for (const quantization of ["float32", "binary"]) {
    const vault = await createLocus({
      path: join(cwd, ".locus"), encryption: { key }, namespace: quantization, quantization,
      embedder: {
        modelId: "mock", dimensions: 8,
        embed: async texts => texts.map(text => [text === "negative" ? -1 : 1, 0, 0, 0, 0, 0, 0, 0]),
      },
    });
    try {
      await vault.memory.putMany(Array.from({ length: 129 }, (_, i) => ({
        content: i % 2 ? "positive" : "negative",
      })));
    } finally {
      await vault.close();
    }
  }
  run("export", "--format", "archive", "--out", "backup");
  const { manifest, vectorsBase64, customTables } = JSON.parse(read("backup"));
  assert.deepEqual(customTables, []);
  assert.equal(manifest.chunks.length, 258);
  assert.equal(Object.keys(vectorsBase64).length, 258);
  for (const chunk of manifest.chunks) {
    const negative = chunk.content === "negative";
    const expected = chunk.namespace === "binary" ? Buffer.of(negative ? 254 : 255) : Buffer.alloc(32);
    if (chunk.namespace === "float32") expected.writeFloatLE(negative ? -1 : 1);
    assert.deepEqual(Buffer.from(vectorsBase64[chunk.chunk_id], "base64"), expected);
  }
});

test("full archives preserve custom SQL schemas and typed rows without leaking them into filtered exports", async t => {
  const { cwd, run, read } = fixture(t);
  const vault = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  const ddl = 'CREATE TABLE "app""items" (id INTEGER PRIMARY KEY, "__proto__" TEXT, payload BLOB, size AS (length(payload)))';
  const index = 'CREATE INDEX by_label ON "app""items" ("__proto__")';
  try {
    await vault.sql.exec(ddl);
    await vault.sql.exec(index);
    await vault.sql.exec('INSERT INTO "app""items" VALUES (?, ?, ?)', [9007199254740993n, "kept", Uint8Array.of(0, 255)]);
    await vault.sql.exec("CREATE TABLE empty (k TEXT PRIMARY KEY) WITHOUT ROWID");
    await vault.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)");
    await vault.sql.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<129)
      INSERT INTO items SELECT i, NULL FROM ids`);
  } finally {
    await vault.close();
  }
  run("export", "--format", "archive", "--out", "full");
  const { customTables } = JSON.parse(read("full"));
  assert.deepEqual(customTables.map(table => table.schema.name), ['app"items', "empty", "items"]);
  assert.deepEqual(customTables[0].schema, {
    name: 'app"items', sql: ddl, columns: ["id", "__proto__", "payload"], afterLoad: [index],
  });
  assert.deepEqual(customTables[0].rows, [[{ integer: "9007199254740993" }, "kept", { blobBase64: "AP8=" }]]);
  assert.deepEqual(customTables[1].rows, []);
  assert.equal(customTables[2].rows.length, 129);
  assert.deepEqual(customTables[2].rows.at(-1), [129, null]);
  run("export", "--format", "archive", "--namespace", "default", "--out", "filtered");
  assert.equal(JSON.parse(read("filtered")).customTables, undefined);
  assert.ok(!read("filtered").includes("kept"));
});

test("only full archives preserve the complete audit history in ID order", async t => {
  const { cwd, run, read } = fixture(t);
  const vault = await createLocus({ path: join(cwd, ".locus"), encryption: { key }, audit: true });
  try {
    await vault.memory.put("first");
    await vault.memory.put("second", { namespace: "private" });
    await vault.sql.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<130)
      INSERT INTO audit_log(operation, created_at) SELECT 'test.audit', i FROM ids`);
    const expected = await vault.sql.query("SELECT * FROM audit_log ORDER BY id");
    assert.ok(expected.some(row => row.namespace === "private"));
    run("export", "--format", "archive", "--out", "full");
    assert.deepEqual(JSON.parse(read("full")).auditLog, expected);
    run("export", "--format", "archive", "--namespace", "default", "--out", "filtered");
    run("export", "--out", "portable");
    for (const name of ["filtered", "portable"]) {
      assert.equal(JSON.parse(read(name)).auditLog, undefined);
      assert.ok(!read(name).includes("test.audit"));
    }
  } finally {
    await vault.close();
  }
});

test("full archives reject contentless FTS instead of silently losing matches", async t => {
  const { cwd, run, read } = fixture(t);
  const source = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  const match = "SELECT rowid FROM search WHERE search MATCH 'important'";
  try {
    await source.sql.exec("CREATE VIRTUAL TABLE search USING fts5(body, content='')");
    await source.sql.exec("INSERT INTO search(rowid, body) VALUES (42, 'important')");
    assert.deepEqual(await source.sql.query(match), [{ rowid: 42 }]);
  } finally {
    await source.close();
  }
  assert.throws(() => run("export", "--format", "archive", "--out", "full"),
    /Cannot archive custom virtual table "search" without stored FTS content/);
  assert.ok(!readdirSync(cwd).includes("full"));
  run("export", "--format", "archive", "--namespace", "default", "--out", "filtered");
  assert.equal(JSON.parse(read("filtered")).customTables, undefined);
});

test("full archives preserve searchable FTS5 tables with stored content", async t => {
  const { cwd, run, read } = fixture(t);
  const source = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  try {
    await source.sql.exec("CREATE VIRTUAL TABLE search USING fts5(body)");
    await source.sql.exec("INSERT INTO search(rowid, body) VALUES (42, 'important')");
  } finally {
    await source.close();
  }
  run("export", "--format", "archive", "--out", "full");
  const { customTables } = JSON.parse(read("full"));
  assert.equal(customTables.length, 1);
  const [{ schema, rows }] = customTables;
  const restored = await createLocus({ path: join(cwd, "restored"), encryption: { key } });
  try {
    await restored.sql.exec(schema.sql);
    await restored.sql.exec(`INSERT INTO search(${schema.columns.join(",")}) VALUES (?, ?)`, rows[0]);
    assert.deepEqual(await restored.sql.query("SELECT rowid FROM search WHERE search MATCH 'important'"),
      [{ rowid: 42 }]);
  } finally {
    await restored.close();
  }
});

test("custom tables round-trip sparse rowids and shadowed aliases", async t => {
  const { cwd, run, read } = fixture(t);
  const vault = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  try {
    await vault.sql.exec("CREATE TABLE notes(body TEXT)");
    await vault.sql.exec("INSERT INTO notes(rowid, body) VALUES (42, 'kept'), (99, 'later')");
    await vault.sql.exec("CREATE TABLE labels(RowID TEXT PRIMARY KEY, _rowid_ AS (length(RowID)))");
    await vault.sql.exec("INSERT INTO labels(oid, RowID) VALUES (71, 'tag')");
    await vault.sql.exec("CREATE TABLE keys_only(k TEXT PRIMARY KEY) WITHOUT ROWID");
    await vault.sql.exec("INSERT INTO keys_only VALUES ('key')");
  } finally {
    await vault.close();
  }
  run("export", "--format", "archive", "--out", "backup");
  const restored = await createLocus({ path: join(cwd, "restored"), encryption: { key } });
  try {
    for (const { schema, rows } of JSON.parse(read("backup")).customTables) {
      await restored.sql.exec(schema.sql);
      const params = schema.columns.map(() => "?").join(",");
      const insert = `INSERT INTO ${schema.name} (${schema.columns.join(",")}) VALUES (${params})`;
      for (const row of rows) await restored.sql.exec(insert, row);
    }
    assert.deepEqual(await restored.sql.query("SELECT rowid AS id, body FROM notes ORDER BY rowid"),
      [{ id: 42, body: "kept" }, { id: 99, body: "later" }]);
    assert.deepEqual(await restored.sql.query("SELECT oid AS id, RowID AS label FROM labels"),
      [{ id: 71, label: "tag" }]);
    assert.deepEqual(await restored.sql.query("SELECT k FROM keys_only"), [{ k: "key" }]);
  } finally {
    await restored.close();
  }
});

test("full archives restore generated IDs and writable views", async t => {
  const { cwd, run, read } = fixture(t);
  const source = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  try {
    await source.sql.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)");
    await source.sql.exec("INSERT INTO notes VALUES (1, 'kept'), (50, 'removed')");
    await source.sql.exec("DELETE FROM notes WHERE id = 50");
    await source.sql.exec("CREATE TABLE emptied(id INTEGER PRIMARY KEY AUTOINCREMENT)");
    await source.sql.exec("INSERT INTO emptied VALUES (?)", [9007199254740993n]);
    await source.sql.exec("DELETE FROM emptied");
    await source.sql.exec("CREATE VIEW visible_notes AS SELECT body FROM notes");
    await source.sql.exec(`CREATE TRIGGER add_note INSTEAD OF INSERT ON visible_notes
      BEGIN INSERT INTO notes(body) VALUES (NEW.body); END`);
  } finally {
    await source.close();
  }
  run("export", "--format", "archive", "--out", "full");
  const { customTables, customViews } = JSON.parse(read("full"));
  const restored = await createLocus({ path: join(cwd, "restored"), encryption: { key } });
  const { exec, query } = restored.sql;
  try {
    for (const { schema, rows } of customTables) {
      await exec(schema.sql);
      for (const row of rows) await exec("INSERT INTO notes VALUES (?, ?)", row);
      if (schema.sequence !== undefined) {
        await exec("DELETE FROM sqlite_sequence WHERE name = ?", [schema.name]);
        await exec("INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)", [schema.name, BigInt(schema.sequence)]);
      }
    }
    for (const view of customViews ?? []) await exec(view.sql);
    for (const view of customViews ?? []) {
      for (const trigger of view.afterLoad) await exec(trigger);
    }
    await t.test("deleted IDs stay reserved", async () => {
      assert.equal((await exec("INSERT INTO notes DEFAULT VALUES")).lastInsertRowid, 51);
      assert.equal((await exec("INSERT INTO emptied DEFAULT VALUES")).lastInsertRowid, 9007199254740994n);
    });
    await t.test("view and INSTEAD OF trigger work", async () => {
      await exec("INSERT INTO visible_notes VALUES ('added')");
      assert.deepEqual(await query("SELECT body FROM visible_notes WHERE body IS NOT NULL ORDER BY body"),
        [{ body: "added" }, { body: "kept" }]);
    });
  } finally {
    await restored.close();
  }
  run("export", "--format", "archive", "--namespace", "default", "--out", "filtered");
  assert.doesNotMatch(read("filtered"), /visible_notes|9007199254740993/);
});

test("full archives restore application indexes and triggers on built-in tables", async t => {
  const { cwd, run, read } = fixture(t);
  const source = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  try {
    await source.sql.exec("CREATE TABLE inbox(body TEXT)");
    await source.sql.exec("CREATE INDEX app_source ON memories(source)");
    await source.sql.exec(`CREATE TRIGGER app_inbox AFTER INSERT ON memories
      BEGIN INSERT INTO inbox VALUES (NEW.content); END`);
    await source.memory.put("original");
  } finally {
    await source.close();
  }
  run("export", "--format", "archive", "--out", "full");
  const { customTables, builtInAfterLoad } = JSON.parse(read("full"));
  const restored = await createLocus({ path: join(cwd, "restored"), encryption: { key } });
  try {
    await restored.sql.exec(customTables[0].schema.sql);
    for (const sql of builtInAfterLoad ?? []) await restored.sql.exec(sql);
    await restored.memory.put("new");
    assert.deepEqual(await restored.sql.query("SELECT body FROM inbox"), [{ body: "new" }]);
    await restored.sql.query("SELECT source FROM memories INDEXED BY app_source");
  } finally {
    await restored.close();
  }
  run("export", "--format", "archive", "--namespace", "default", "--out", "filtered");
  assert.doesNotMatch(read("filtered"), /app_source|app_inbox/);
});

for (const type of ["commonjs", "module"]) {
  test(`dev loads the scaffold with type=${type} and shuts down on SIGTERM`, { timeout: 15000 },
    t => checkDevServer(t, type));
}

async function checkDevServer(t, type) {
  const { cwd, run } = fixture(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ type }));
  run("init", "--no-encryption");
  assert.equal(JSON.parse(run("inspect", "--no-encryption", "--json")).encrypted, false);
  const child = spawn(process.execPath, [cli, "dev", "--port", "0", "--no-encryption"], { cwd, env });
  const exited = once(child, "exit");
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, "line"),
    exited.then(() => { throw new Error(errors || "dev exited before listening"); }),
  ]);
  const url = new URL(line);
  assert.equal(url.hostname, "127.0.0.1");
  const conflict = spawnSync(process.execPath, [cli, "dev", "--port", url.port, "--no-encryption"],
    { cwd, env, encoding: "utf8", timeout: 10000 });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /EADDRINUSE/);
  assert.equal(conflict.stdout, "");
  const api = new URL("/api/overview", url);
  assert.equal((await fetch(api)).ok, false);
  const response = await fetch(api, { headers: { Authorization: `Bearer ${url.searchParams.get("token")}` } });
  assert.equal(response.status, 200);
  const overview = await response.json();
  assert.equal(overview.allowWrite, false);
  assert.equal(overview.encrypted, false);
  child.kill("SIGTERM");
  const [code, signal] = await exited;
  if (process.platform !== "win32") assert.deepEqual([code, signal], [0, null]);
}

test("only interactive invalid-key failures fall back to a hidden prompt", () => {
  const stale = new LocusError("ENCRYPTION_KEY_INVALID", "encryption key is invalid or failed to decrypt vault");
  assert.equal(shouldPrompt(stale, true), true);
  assert.equal(shouldPrompt(stale, false), false);
  assert.equal(shouldPrompt(new LocusError("IO_ERROR", "keychain unavailable"), true), false);
  assert.equal(shouldPrompt(new Error("key invalid"), true), false);
});

test("Studio config resolves local and package imports without native TypeScript loading", t => {
  const { cwd } = fixture(t);
  const pkg = join(cwd, "node_modules", "fixture-embedder");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ exports: "./index.mjs" }));
  writeFileSync(join(pkg, "index.mjs"), "export const dimensions = 4;");
  writeFileSync(join(cwd, "model.mjs"), 'export const modelId = "local";');
  const config = join(cwd, "locus.config.ts");
  writeFileSync(config, `
    import { modelId } from "./model.mjs";
    import { dimensions } from "fixture-embedder";
    export default { embedder: { modelId, dimensions } };
  `);
  const dev = new URL("../dist/commands/dev.js", import.meta.url);
  const flags = process.allowedNodeEnvironmentFlags.has("--no-experimental-strip-types")
    ? ["--no-experimental-strip-types"] : [];
  const load = () => spawnSync(process.execPath, [...flags, "--input-type=module", "-e", `
    import { loadEmbedder } from ${JSON.stringify(dev.href)};
    console.log(JSON.stringify(await loadEmbedder()));
  `], { cwd, encoding: "utf8" });
  const result = load();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { modelId: "local", dimensions: 4 });
  const leftovers = () => readdirSync(cwd).filter(name => name.startsWith("locus.config.ts."));
  assert.deepEqual(leftovers(), []);
  writeFileSync(config, 'throw new Error("broken config");');
  assert.equal(load().status, 1);
  assert.deepEqual(leftovers(), []);
});

test("Unicode paths, invalid credentials and blocked output leave existing data alone", t => {
  const { cwd, run, read } = fixture(t);
  const path = "notes 東京";
  const args = ["--path", path];
  run("init", ...args);
  const db = join(cwd, path, "vault.db");
  const original = readFileSync(db);
  const config = read("locus.config.ts");
  writeFileSync(join(cwd, "blocked"), "keep");
  for (const [command, secret, expected] of [
    [["init", "--path", "unused"], "invalid-key", /64 hex/],
    [["inspect", ...args], "z".repeat(64), /64 hex/],
    [["export", ...args, "--out", "wrong"], "ab".repeat(32), /encryption key is invalid/],
    [["export", ...args, "--out", join("blocked", "file")], env.LOCUS_KEY, /ENOTDIR|ENOENT/],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...command], {
      cwd, env: { ...env, LOCUS_KEY: secret }, encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.ok(!(result.stdout + result.stderr).includes(secret), "CLI printed a credential");
    assert.match(result.stderr, expected);
    assert.equal(result.stdout, "");
    assert.ok(original.equals(readFileSync(db)));
    assert.equal(read("locus.config.ts"), config);
    assert.equal(read("blocked"), "keep");
    assert.deepEqual(readdirSync(cwd).sort(), ["blocked", "locus.config.ts", path]);
  }
  assert.equal(JSON.parse(run("inspect", ...args, "--json")).memoryCount, 0);
  run("export", ...args, "--out", "empty notes 日本.json");
  assert.deepEqual(JSON.parse(read("empty notes 日本.json")).memories, []);
});

test("built key resolver hides interactive input and rejects unattended input", t => {
  const { cwd } = fixture(t);
  // Exercise the real readline implementation without querying a developer's keychain.
  const resolver = new URL("../dist/key.js", import.meta.url).href;
  for (const isTTY of [true, false]) {
    const script = `
      import { resolveVaultKey } from ${JSON.stringify(resolver)};
      const value = await resolveVaultKey({ path: ".", env: {}, isTTY: ${isTTY} });
      if (value.length !== 32 || !value.every(byte => byte === 0x73)) process.exitCode = 2;
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd, input: env.LOCUS_KEY + "\n", encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, isTTY ? 0 : 1);
    assert.ok(!(result.stdout + result.stderr).includes(env.LOCUS_KEY));
    assert.equal(result.stdout, "");
    if (isTTY) assert.equal(result.stderr.trim(), "Vault key (64 hex characters):");
    else assert.match(result.stderr, /Set LOCUS_KEY/);
  }
});

test("full and filtered manifests reconcile with live SDK rows before and after batching", async t => {
  const { cwd, run, read } = fixture(t);
  const vault = await createLocus({
    path: join(cwd, ".locus"), encryption: { key }, namespace: "work", audit: true,
    embedder: { modelId: "fixed", dimensions: 4, embed: async texts => texts.map(() => [1, 0, 0, 0]) },
  });
  async function reconcile(name, namespace) {
    const expected = {};
    for (const table of ["namespaces", "memories", "memory_chunks", "sessions", "checkpoints", "blobs"]) {
      const rows = await vault.sql.query(`SELECT * FROM ${table}`);
      expected[table === "memory_chunks" ? "chunks" : table] = rows.filter(row =>
        row.deleted_at == null && (!namespace || row[table === "namespaces" ? "name" : "namespace"] === namespace));
    }
    const history = await vault.sql.query("SELECT * FROM audit_log ORDER BY id");
    const args = namespace ? ["--namespace", namespace] : [];
    for (const format of ["json", "archive"]) {
      const out = name + "." + format;
      run("export", "--format", format, "--out", out, ...args);
      const data = JSON.parse(read(out));
      const manifest = format === "json" ? data : data.manifest;
      assert.deepEqual(Object.keys(manifest).sort(), Object.keys(expected).sort());
      for (const [field, rows] of Object.entries(expected)) {
        const sorted = items => items.map(item => JSON.stringify(item)).sort();
        assert.deepEqual(sorted(manifest[field]), sorted(rows), field);
      }
      if (namespace) assert.ok(!read(out).includes("private-marker"));
      if (format === "json") continue;
      assert.deepEqual(data.vectorsBase64, Object.fromEntries(expected.chunks.map(c => [c.chunk_id, "fwAAAA=="])));
      const blobs = {};
      for (const { blob_id } of expected.blobs) {
        blobs[blob_id] = Buffer.from(await vault.blobs.get(blob_id)).toString("base64");
      }
      assert.deepEqual(data.blobsBase64, blobs);
      if (namespace) {
        for (const field of ["auditLog", "customTables", "customViews", "builtInAfterLoad"]) {
          assert.ok(!(field in data));
        }
      } else {
        assert.deepEqual(data.auditLog, history);
      }
      const counts = Object.fromEntries(Object.entries(expected).map(([k, rows]) => [k, rows.length]));
      t.diagnostic(`${name} ${JSON.stringify({ ...counts, audit: data.auditLog?.length ?? 0 })}`);
    }
  }
  try {
    await reconcile("empty");
    await vault.memory.putMany(Array.from({ length: 130 }, (_, i) => ({ content: "note " + i })));
    await vault.memory.put("private-marker", { namespace: "other" });
    await vault.memory.delete((await vault.memory.put("removed")).id);
    await vault.blobs.put(Buffer.from("work"));
    await vault.blobs.put(Buffer.from("private-marker"), { namespace: "other" });
    const session = await vault.sessions.create({ title: "run" });
    await vault.checkpoints.save(session.id, { step: 1, state: { complete: true } });
    const other = await vault.sessions.create({ title: "private-marker", namespace: "other" });
    await vault.checkpoints.save(other.id, { step: 1, state: { note: "private-marker" } });
    await reconcile("full");
    await reconcile("filtered", "work");
  } finally {
    await vault.close();
  }
});

test("interruption, concurrent commits and racing destinations never publish partial exports", { timeout: 30000 }, async t => {
  const { cwd } = fixture(t);
  const vault = await createLocus({ path: join(cwd, ".locus"), encryption: { key } });
  // Pause the child after real I/O instead of racing the filesystem with sleeps.
  writeFileSync(join(cwd, "pause.mjs"), `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { once } from "node:events";
    const open = fs.open;
    fs.open = async (...args) => {
      const file = await open(...args);
      if (args[1] === "wx") {
        const method = process.env.PAUSE_AFTER;
        const original = file[method].bind(file);
        file[method] = async (...params) => {
          file[method] = original;
          await original(...params);
          const resume = once(process, "message");
          process.send("paused");
          await resume;
          process.disconnect();
        };
      }
      return file;
    };
    syncBuiltinESMExports();
  `);
  try {
    await vault.memory.put("initial");
    for (const action of ["interrupt", "commit", "collision"]) {
      const out = join(cwd, action);
      const child = spawn(process.execPath, [
        "--import", "./pause.mjs", cli, "export", "--format", "archive", "--out", out,
      ], {
        cwd, stdio: ["ignore", "pipe", "pipe", "ipc"], timeout: 10000,
        env: { ...env, PAUSE_AFTER: action === "interrupt" ? "writeFile" : "sync" },
      });
      const closed = once(child, "close");
      let logs = "";
      for (const pipe of [child.stdout, child.stderr]) pipe.on("data", chunk => { logs += chunk; });
      try {
        const paused = await Promise.race([once(child, "message"), closed]);
        assert.equal(paused[0], "paused");
        assert.ok(!readdirSync(cwd).includes(action));
        if (action === "interrupt") {
          child.kill("SIGKILL");
        } else {
          if (action === "commit") await vault.memory.put("concurrent");
          else writeFileSync(out, "other exporter", { flag: "wx" });
          child.send("resume");
        }
        const [code] = await closed;
        assert.ok(!logs.includes(env.LOCUS_KEY));
        if (action === "interrupt") assert.notEqual(code, 0);
        else {
          assert.equal(code, 1);
          assert.match(logs, action === "commit" ? /Vault changed during export/ : /EEXIST/);
        }
        if (action === "collision") assert.equal(readFileSync(out, "utf8"), "other exporter");
        else assert.ok(!readdirSync(cwd).includes(action));
        const staged = readdirSync(cwd).filter(file => file.startsWith(".locus-export-"));
        if (action === "interrupt") {
          assert.equal(staged.length, 1);
          assert.throws(() => JSON.parse(readFileSync(join(cwd, staged[0]), "utf8")), SyntaxError);
          rmSync(join(cwd, staged[0]));
        } else assert.deepEqual(staged, []);
      } finally {
        if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
        await closed;
      }
    }
  } finally {
    await vault.close();
  }
});
