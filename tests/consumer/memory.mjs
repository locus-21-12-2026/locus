// Runs in each disposable consumer with the installed SDK and a fresh vault key.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { readFileSync } from "node:fs";
import { createLocus, LocusError } from "@locus/sdk";

const encryption = { key: readFileSync("key") };
const split = text => text.split("|");
function vector(text) {
  if (text === "badvector") return [0, 0, 0];
  if (text === "cedar") return [1, 0, 0];
  if (text === "maple") return [0, 1, 0];
  return [0, 0, 1];
}
const embedder = { modelId: "fixture-v1", dimensions: 3, async embed(texts) { return texts.map(vector); } };
const typed = code => error => error instanceof LocusError && error.code === code;

async function withVault(path, chunking, run, model = embedder) {
  const db = await createLocus({ path, encryption, chunking, embedder: model });
  try {
    await run(db);
  } finally {
    await db.close();
  }
}

// FTS5 uses external content. A plain SELECT would read the backing chunks,
// including tombstones, even if the actual posting lists were empty.
async function verify(db, parents, chunks) {
  const query = sql => db.sql.query(sql);
  assert.deepEqual(await query("SELECT id, content, deleted_at IS NOT NULL AS dead FROM memories ORDER BY rowid"),
    parents.map(([id, content, dead = 0]) => ({ id, content, dead })));
  const rows = await query(`SELECT chunk_rowid, parent_id, chunk_index, content,
    deleted_at IS NOT NULL AS dead FROM memory_chunks ORDER BY chunk_rowid`);
  assert.deepEqual(rows.map(({ chunk_rowid, ...row }) => row),
    chunks.map(([parent_id, chunk_index, content, dead = 0]) => ({ parent_id, chunk_index, content, dead })));

  const active = rows.filter(row => !row.dead);
  const [table] = await query("SELECT name FROM sqlite_master WHERE sql LIKE '%USING vec0(%'");
  assert.match(table.name, /^vec_ns_[a-f0-9]{12}$/);
  assert.deepEqual(await query(`SELECT chunk_rowid, hex(embedding) AS bytes FROM ${table.name} ORDER BY chunk_rowid`),
    active.map(({ chunk_rowid, content }) => ({
      chunk_rowid, bytes: Buffer.from(vector(content).map(x => x * 127)).toString("hex").toUpperCase(),
    })));

  await db.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS postings USING fts5vocab(memory_chunks_fts, instance)");
  // Fixtures contain simple letter tokens, whitespace, delimiters and emoji.
  const expected = active.flatMap(({ chunk_rowid, content }) =>
    (content.match(/\p{L}+/gu) ?? []).map((term, offset) => ({ doc: chunk_rowid, term, offset })));
  assert.deepEqual(await query("SELECT doc, term, offset FROM postings ORDER BY doc, offset"), expected);
}

async function keyword(db, word, ids) {
  const hits = await db.memory.search(word, { hybrid: false });
  assert.deepEqual(hits.map(hit => hit.id).sort(), [...ids].sort());
}

const long = "x".repeat(4097);
await withVault("oversized", true, async db => {
  const { id, chunkCount } = await db.memory.put(long);
  assert.equal(chunkCount, 3);
  await verify(db, [[id, long]], [[id, 0, long.slice(0, 1500)],
    [id, 1, long.slice(1300, 2800)], [id, 2, long.slice(2600)]]);
});

await withVault("boundaries", { maxChars: 6, overlap: 2, separators: [" "] }, async db => {
  const items = [
    { content: "🌲abcde" }, { content: "one two" }, { content: "🌲abcdefg" },
    { content: long, chunking: false }, { content: "" }, { content: "東京" },
    { content: "stale", expiresAt: 1 },
  ];
  const parts = [["🌲abcde"], ["one ", "e two"], ["🌲abcde", "defg"], [long], [""], ["東京"], ["stale"]];
  const records = await db.memory.putMany(items);
  assert.deepEqual(records.map(r => r.chunkCount), parts.map(p => p.length));
  const expired = records.at(-1);
  assert.equal(await db.memory.get(expired.id), null);
  assert.ok(!(await db.memory.list()).some(r => r.id === expired.id));
  await keyword(db, "stale", []);
  await keyword(db, "東京", [records[5].id]);
  await verify(db, records.map((r, i) => [r.id, items[i].content]),
    records.flatMap((r, i) => parts[i].map((part, j) => [r.id, j, part])));
});

const path = "memory";
let original, duplicate;
async function unchanged(db) {
  const { id } = original;
  assert.deepEqual(await db.memory.get(id), original);
  await verify(db, [[id, "cedar|fir"], [duplicate.id, "cedar|fir"]],
    [[id, 0, "cedar"], [id, 1, "fir"], [duplicate.id, 0, "cedar"], [duplicate.id, 1, "fir"]]);
  await keyword(db, "cedar", [id, duplicate.id]);
  await keyword(db, "maple", []);
}

await withVault(path, split, async db => {
  const fields = { tags: ["forest"], source: "fixture", metadata: { depth: 2 }, expiresAt: 4102444800000 };
  original = await db.memory.put("cedar|fir", fields);
  assert.deepEqual(original, { ...original, ...fields, chunkCount: 2 });
  duplicate = await db.memory.put(original.content);
  assert.notEqual(duplicate.id, original.id);
  assert.deepEqual(await db.memory.list({ tag: "forest" }), [original]);
  const all = await db.memory.list();
  assert.equal(all.length, 2);
  for (const offset of [0, 1, 2]) {
    assert.deepEqual(await db.memory.list({ limit: 1, offset }), all.slice(offset, offset + 1));
  }
  assert.equal(await db.memory.get("missing"), null);
  assert.equal(await db.memory.delete("missing"), false);
  await assert.rejects(db.memory.update("missing", { content: "maple" }), typed("MEMORY_NOT_FOUND"));
  await unchanged(db);

  // A zero-norm vector fails in native int8 encoding after earlier FTS and vector writes.
  await assert.rejects(db.memory.putMany([{ content: "maple" }, { content: "badvector" }]), typed("SQL_ERROR"));
  await unchanged(db);
  await assert.rejects(db.memory.update(original.id, { content: "maple|badvector" }), typed("SQL_ERROR"));
  await unchanged(db);
});

await withVault(path, async text => {
  if (text === "reject") throw new Error("split failed");
  if (text === "invalid") return [42];
  return [];
}, async db => {
  for (const text of ["invalid", "empty", "reject"]) {
    await assert.rejects(db.memory.update(original.id, { content: text }), text === "reject" ? /split failed/ : TypeError);
  }
  await unchanged(db);
});

const retired = [[original.id, 0, "cedar", 1], [original.id, 1, "fir", 1],
  [duplicate.id, 0, "cedar", 1], [duplicate.id, 1, "fir", 1]];
async function replaced(db) {
  const { id } = original;
  assert.equal(await db.memory.get(duplicate.id), null);
  await verify(db, [[id, "maple|oak|elm"], [duplicate.id, "cedar|fir", 1]],
    [...retired, [id, 0, "pine", 1], [id, 0, "maple"], [id, 1, "oak"], [id, 2, "elm"]]);
  await keyword(db, "cedar", []);
  await keyword(db, "pine", []);
  await keyword(db, "maple", [id]);
  const [hit] = await db.memory.search("maple", { vectorOnly: true, k: 1 });
  assert.deepEqual([hit.id, hit.content], [id, "maple"]);
}

await withVault(path, async text => split(text), async db => {
  await unchanged(db);
  assert.equal(await db.memory.delete(duplicate.id), true);
  assert.equal(await db.memory.delete(duplicate.id), false);
  const patch = { content: "pine", tags: ["tree"], metadata: {}, source: null, expiresAt: null };
  const short = await db.memory.update(original.id, patch);
  assertBehavior("update persists replacement fields", await db.memory.get(original.id), { ...short, ...patch, chunkCount: 1 });
  await verify(db, [[original.id, "pine"], [duplicate.id, "cedar|fir", 1]], [...retired, [original.id, 0, "pine"]]);
  const longer = await db.memory.update(original.id, { content: "maple|oak|elm" });
  assert.equal(longer.chunkCount, 3);
  await replaced(db);
});
await withVault(path, split, replaced);

// Negative control: remove only an FTS posting, leaving external content intact.
await withVault("missing-posting", false, async db => {
  const { id } = await db.memory.put("cedar");
  const check = () => verify(db, [[id, "cedar"]], [[id, 0, "cedar"]]);
  await check();
  await db.sql.exec(`INSERT INTO memory_chunks_fts(memory_chunks_fts,rowid,content,namespace)
    SELECT 'delete',chunk_rowid,content,namespace FROM memory_chunks`);
  await assert.rejects(check(), { code: "ERR_ASSERTION", actual: [],
    expected: [{ doc: 1, term: "cedar", offset: 0 }] });
});

// Make callback completion depend on a second connection committing first.
// The consumer process timeout also bounds a deadlock.
for (const stage of ["chunk", "embed"]) {
  const name = "paused-" + stage;
  await withVault(name, false, async writer => {
    let other;
    async function interleave() {
      other = await writer.memory.put("birch");
      await keyword(writer, "cedar", []);
    }
    const chunking = async text => {
      if (stage === "chunk") await interleave();
      return split(text);
    };
    const model = {
      ...embedder,
      async embed(texts) {
        if (stage === "embed") await interleave();
        return texts.map(vector);
      },
    };
    await withVault(name, chunking, async db => {
      const saved = await db.memory.put("cedar");
      await verify(writer, [[other.id, "birch"], [saved.id, "cedar"]],
        [[other.id, 0, "birch"], [saved.id, 0, "cedar"]]);
    }, model);
  });
}
