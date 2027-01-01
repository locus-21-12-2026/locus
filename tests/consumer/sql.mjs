// Run from a clean, temporary consumer install against one encrypted WAL vault.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLocus, LocusError, openReadOnlyLocus } from "@locus/sdk";

const path = "sql-vault";
const config = {
  path, encryption: { key: readFileSync("key") },
  embedder: { modelId: "fixture-v1", dimensions: 3, async embed(texts) {
    return texts.map(t => [Number(t.includes("cedar")), Number(t.includes("oak")), 1]);
  } },
};
const typed = code => e => e instanceof LocusError && e.code === code;
const sqlError = typed("SQL_ERROR");
const select = "SELECT * FROM ledger ORDER BY id";
const insert = "INSERT INTO ledger(id,label) VALUES (?,?)";
const min = -(1n << 63n);
const max = (1n << 63n) - 1n;

async function exerciseSql(sql) {
  const ddl = await sql.exec(`CREATE TABLE ledger(
    id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE, amount REAL, payload BLOB, note TEXT)`);
  assert.equal(ddl.changes, 0);
  const row = { id: max, label: "O'Brien; 東京 🌲", amount: -1.25, payload: new Uint8Array([0, 128, 255]), note: null };
  const result = await sql.exec("INSERT INTO ledger VALUES (?,?,?,?,?)", Object.values(row));
  assert.deepEqual(result, { changes: 1, lastInsertRowid: max });
  assert.deepEqual(await sql.query(select), [row]);
  assert.equal((await sql.exec("UPDATE ledger SET amount=? WHERE id=?", [5, min])).changes, 0);
  for (const value of [min, min + 1n, -9007199254740992n, Number.MIN_SAFE_INTEGER, 0,
    Number.MAX_SAFE_INTEGER, 9007199254740992n, max, "", new Uint8Array()]) {
    assert.deepEqual(await sql.query("SELECT ? AS value", [value]), [{ value }]);
  }
  for (const invalid of [min - 1n, max + 1n, Infinity, NaN]) {
    await assert.rejects(sql.query("SELECT ?", [invalid]), sqlError);
  }
  await assert.rejects(sql.query("SELECT * FROM missing_table"), sqlError);
  await assert.rejects(sql.exec("SELECT 1"), sqlError);
  await assert.rejects(sql.exec(insert, [1]), sqlError);
  await assert.rejects(sql.exec("DELETE FROM ledger; SELECT 1"), sqlError);
  assert.deepEqual(await sql.query(select), [row]);

  // Writer query() can mutate data. Only bound values are treated as literals.
  const literal = "a'); DELETE FROM ledger; --";
  assert.deepEqual(await sql.query(insert + " RETURNING id, label", [min, literal]), [{ id: min, label: literal }]);
  assert.deepEqual((await sql.query(select)).map(r => r.id), [min, max]);
  const committed = await sql.transaction(async tx => {
    assert.equal((await tx.exec(insert, [1, "saved"])).changes, 1);
    return tx.query(select);
  });
  assert.deepEqual(committed.map(r => r.id), [min, 1, max]);
  assert.deepEqual(await sql.query(select), committed);

  const sentinel = new Error("fixture stopped");
  const callbackError = e => typed("IO_ERROR")(e) && e.cause === sentinel;
  await assert.rejects(sql.transaction(() => { throw sentinel; }), callbackError);
  for (const [fail, expected] of [
    [() => { throw sentinel; }, callbackError],
    [() => Promise.reject(sentinel), callbackError],
    [tx => tx.exec(insert, [3, "saved"]), sqlError],
    [tx => tx.exec("COMMIT"), sqlError],
    [tx => tx.exec("INSERT OR ROLLBACK INTO ledger(id,label) VALUES (1,'duplicate')"), sqlError],
  ]) {
    await assert.rejects(sql.transaction(async tx => {
      await tx.exec(insert, [2, "transient"]);
      assert.equal((await tx.query(select)).length, committed.length + 1);
      return fail(tx);
    }), expected);
    assert.deepEqual(await sql.query(select), committed);
  }
}

async function trustBoundary(writer, session) {
  // Raw SQL can access managed tables. Roll back this deliberate edit before
  // any other SDK operation.
  const stop = new Error("discard managed-table edit");
  await assert.rejects(writer.sql.transaction(async tx => {
    const rows = await tx.query("UPDATE sessions SET title=? WHERE id=? RETURNING title", ["raw", session.id]);
    assert.deepEqual(rows, [{ title: "raw" }]);
    throw stop;
  }), e => typed("IO_ERROR")(e) && e.cause === stop);
  assert.deepEqual(await writer.sessions.get(session.id), session);
}

async function contention(writer, reader) {
  const other = await createLocus(config);
  try {
    // Force deterministic contention without waiting for the default five seconds.
    await other.sql.query("PRAGMA busy_timeout=0");
    const before = await reader.sql.query(select);
    await writer.sql.transaction(async tx => {
      await tx.exec(insert, [4, "pending"]);
      assert.deepEqual(await reader.sql.query(select), before);
      assert.deepEqual(await other.sql.query(select), before);
      await assert.rejects(other.sql.exec(insert, [5, "retry"]), typed("STORAGE_LOCKED"));
    });
    assert.equal((await reader.sql.query(select)).length, before.length + 1);
    assert.equal((await other.sql.exec(insert, [5, "retry"])).changes, 1);
    assert.deepEqual(await reader.sql.query(select), await writer.sql.query(select));
  } finally {
    await other.close();
  }
}

async function snapshot(client, { memory, blob, session, checkpoint }) {
  return {
    ledger: await client.sql.query(select),
    memory: await client.memory.get(memory.id),
    entries: await client.memory.list({ tag: "tree" }),
    hits: await client.memory.search("cedar", { includeParentContent: true }),
    bytes: await client.blobs.get(blob.blobId),
    stat: await client.blobs.stat(blob.blobId),
    blobs: await client.blobs.list({ namespace: "default" }),
    session: await client.sessions.get(session.id),
    sessions: await client.sessions.list(),
    latest: await client.checkpoints.load(session.id),
    saved: await client.checkpoints.load(session.id, { checkpointId: checkpoint.id }),
    checkpoints: await client.checkpoints.list(session.id),
    namespaces: await client.namespaces.list(),
    stats: await client.namespaces.stats("default"),
    audit: await client.audit.list({ limit: 100 }),
  };
}

async function inspect(writer, reader, blob) {
  const tables = await reader.tables();
  const names = await writer.sql.query(`SELECT name FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  assert.deepEqual(tables.map(t => t.name), names.map(t => t.name));
  for (const { name, columns } of tables) {
    const info = await writer.sql.query('SELECT name,type,"notnull",pk FROM pragma_table_info(?) ORDER BY cid', [name]);
    assert.deepEqual(columns, info.map(c => ({ ...c, notnull: Boolean(c.notnull) })), name);
  }
  const bytes = suffix => statSync(join(path, "vault.db" + suffix), { throwIfNoEntry: false })?.size ?? 0;
  const [counts] = await writer.sql.query(`SELECT
    (SELECT count(*) FROM memories WHERE deleted_at IS NULL) AS memoryCount,
    (SELECT count(*) FROM memory_chunks WHERE deleted_at IS NULL) AS chunkCount,
    (SELECT count(*) FROM blobs WHERE deleted_at IS NULL) AS blobCount,
    (SELECT count(*) FROM sessions WHERE deleted_at IS NULL) AS sessionCount,
    (SELECT count(*) FROM checkpoints WHERE deleted_at IS NULL) AS checkpointCount`);
  assert.deepEqual(await reader.overview(), {
    ...counts, encrypted: true, dbBytes: bytes(""), walBytes: bytes("-wal"), shmBytes: bytes("-shm"),
    blobsBytes: blob.storedBytes, namespaces: await writer.namespaces.list(),
  });
}

async function run() {
  const writer = await createLocus(config);
  const fixture = {};
  let before;
  try {
    await exerciseSql(writer.sql);
    fixture.memory = await writer.memory.put("cedar grove", { tags: ["tree"] });
    const second = await writer.memory.put("oak", { namespace: "other" });
    fixture.blob = await writer.blobs.put(new Uint8Array([0, 42, 255]));
    fixture.session = await writer.sessions.create({ title: "Plan" });
    await trustBoundary(writer, fixture.session);
    fixture.checkpoint = await writer.checkpoints.save(fixture.session.id, { step: 1, state: { city: "東京" } });
    await writer.checkpoints.save(fixture.session.id, { step: 2, state: {} });
    const reader = await openReadOnlyLocus(config);
    try {
      await contention(writer, reader);
      assert.deepEqual(await reader.sql.query("SELECT id FROM memories WHERE namespace=?", ["other"]), [{ id: second.id }]);
      // Writer reads may append audit entries. Capture them before read-only inspection.
      before = await snapshot(writer, fixture);
      assert.equal(before.hits[0].id, fixture.memory.id);
      assert.ok(before.audit.length);
      assert.deepEqual(await snapshot(reader, fixture), before);
      await inspect(writer, reader, fixture.blob);
      const version = await writer.sql.query("PRAGMA user_version");
      for (const statement of [
        "UPDATE sessions SET title='denied' RETURNING title",
        "DELETE FROM ledger", "UPDATE ledger SET amount=0 RETURNING id", "DROP TABLE ledger",
        "WITH n AS (SELECT 1) INSERT INTO ledger(id,label) SELECT 2,'denied' FROM n",
        "PRAGMA user_version=2", "BEGIN", "SELECT 1; DELETE FROM ledger",
      ]) await assert.rejects(reader.sql.query(statement), sqlError);
      assert.deepEqual(await writer.sql.query("PRAGMA user_version"), version);
      assert.deepEqual(await snapshot(reader, fixture), before);
      await inspect(writer, reader, fixture.blob);
    } finally {
      await reader.close();
    }
    await assert.rejects(reader.sql.query(select), typed("VAULT_CLOSED"));
  } finally {
    await writer.close();
  }

  const child = spawnSync(process.execPath, [process.argv[1], "interrupt"], { stdio: "inherit", timeout: 15000 });
  assert.equal(child.status, 59, "child must exit inside the open transaction");
  const reopened = await createLocus(config);
  try {
    const reader = await openReadOnlyLocus(config);
    try {
      assert.deepEqual(await snapshot(reader, fixture), before);
      await reopened.sql.transaction(tx => tx.exec(insert, [6, "recovered"]));
      assertBehavior("commit succeeds after interrupted transaction", await reader.sql.query("SELECT label FROM ledger WHERE id=?", [6]), [{ label: "recovered" }]);
    } finally {
      await reader.close();
    }
  } finally {
    await reopened.close();
  }
}

if (process.argv[2] === "interrupt") {
  const db = await createLocus(config);
  await db.sql.transaction(async tx => {
    await tx.exec("DELETE FROM ledger");
    await tx.exec(insert, [6, "uncommitted"]);
    assert.deepEqual(await tx.query("SELECT label FROM ledger"), [{ label: "uncommitted" }]);
    process.exit(59);
  });
} else {
  await run();
}
