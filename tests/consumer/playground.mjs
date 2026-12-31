// This file runs from a disposable, standalone app with only @locus/sdk installed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createLocus, getEngineInfo, LocusError, openReadOnlyLocus, runSmokeTest } from "@locus/sdk";

const native = createRequire(import.meta.resolve("@locus/sdk"))(process.argv[2]);
const encryption = { key: readFileSync("key") };
const info = getEngineInfo();
assert.deepEqual(info, native.engineInfo());
for (const field of ["coreVersion", "sqliteVersion", "vecVersion", "cipherVersion"]) {
  assert.ok(info[field]?.length, field);
}

function wrapped(code) {
  return error => {
    assert.ok(error instanceof LocusError);
    assert.equal(error.code, code);
    assert.ok(error.cause.message.startsWith(`[${code}]`));
    assert.ok(!error.message.startsWith("["));
    return true;
  };
}

const smoke = await runSmokeTest("smoke.db", encryption);
assert.equal(smoke.encrypted, true);
assert.equal(smoke.journalMode.toLowerCase(), "wal");
assert.equal(smoke.ftsHits.length, 1);
assert.equal(smoke.vecHits.length, 1);
assert.ok(Math.abs(smoke.vecHits[0].distance) < 1e-4);
await assert.rejects(runSmokeTest("smoke.db", { key: Buffer.alloc(32) }), wrapped("ENCRYPTION_KEY_INVALID"));

const calls = [];
const config = {
  path: "playground", encryption,
  async chunking(text) {
    await db.sql.query("SELECT 1");
    calls.push("chunk");
    return text.split("|");
  },
  embedder: {
    modelId: "fixture-v1", dimensions: 3,
    async embed(texts) {
      // An independent write must be able to finish before the memory write begins.
      await db.sql.exec("INSERT INTO callbacks VALUES (?)", [texts.length]);
      calls.push("embed");
      if (texts.includes("reject")) throw new Error("fixture rejection");
      return texts.map(t => [Number(t.includes("cedar")), Number(t.includes("maple")), 1]);
    },
  },
};
const db = await createLocus(config);
let saved;
try {
  await db.sql.exec("CREATE TABLE callbacks (batch INTEGER)");
  const tools = {
    remember: text => db.memory.put(text, { metadata: { source: "fixture" } }),
    recall: query => db.memory.search(query, { hybrid: true }),
  };
  saved = await tools.remember("cedar cabin|maple grove");
  assert.equal(saved.chunkCount, 2);
  const [hit] = await tools.recall("cedar");
  assert.equal(hit.id, saved.id);
  assert.equal(hit.chunkIndex, 0);
  assert.ok(hit.ftsScore && hit.vectorScore);
  await assert.rejects(tools.remember("reject"), { name: "LocusError", code: "IO_ERROR" });
  assert.deepEqual(calls, ["chunk", "embed", "embed", "chunk", "embed"]);
  assert.deepEqual(await db.sql.query("SELECT batch FROM callbacks ORDER BY rowid"),
    [{ batch: 2 }, { batch: 1 }, { batch: 1 }]);
  assert.deepEqual((await db.memory.list()).map(row => row.id), [saved.id]);

  const values = [null, -1, Number.MAX_SAFE_INTEGER, 9007199254740992n, -9007199254740992n,
    1.25, "café", new Uint8Array([0, 255])];
  const [row] = await db.sql.query("SELECT ? a, ? b, ? c, ? d, ? e, ? f, ? g, ? h", values);
  assert.deepEqual(Object.values(row), values);
  await assert.rejects(db.sql.query("SELECT * FROM missing_table"), wrapped("SQL_ERROR"));
} finally {
  await db.close();
}
await assert.rejects(db.memory.get(saved.id), wrapped("VAULT_CLOSED"));

const reader = await openReadOnlyLocus({ path: config.path, encryption });
try {
  assert.deepEqual(await reader.memory.get(saved.id), saved);
} finally {
  await reader.close();
}
await assert.rejects(reader.overview(), wrapped("VAULT_CLOSED"));
