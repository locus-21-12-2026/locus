import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLocus, LocusError } from "@locus/sdk";
import { corpus, embedding, reference, replacement, rrf } from "./retrieval-fixture.mjs";
import { quality, queries, version } from "./retrieval-labels.mjs";

const encryption = { key: readFileSync("key") };
const results = [];
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
const typed = code => e => e instanceof LocusError && e.code === code;
function close(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected} by more than ${tolerance}`);
}

function checkHits(actual, expected) {
  assert.deepEqual(actual.map(h => h.id), expected.map(h => h.d.parent.id));
  actual.forEach((hit, i) => {
    const { d, score, vectorScore, ftsScore } = expected[i];
    assert.deepEqual([hit.chunkId, hit.chunkIndex, hit.content, hit.parentContent, hit.metadata],
      [d.chunkId, d.index, d.content, d.parent.content, d.parent.metadata]);
    close(hit.score, score, 1e-10);
    assert.equal(hit.ftsScore?.rank, ftsScore?.rank);
    assert.equal(hit.vectorScore?.rank, vectorScore?.rank);
    if (ftsScore) close(hit.ftsScore.bm25, ftsScore.bm25, 1e-8);
    if (vectorScore) close(hit.vectorScore.distance, vectorScore.distance, 1e-4);
  });
}

async function benchmark(format, dimensions) {
  const model = dimensions ? embedding(dimensions) : undefined;
  const path = "retrieval-" + format + dimensions;
  const config = { path, encryption, embedder: model, quantization: model ? format : undefined,
    chunking: text => text.split("|"), audit: false };
  const modes = model ? ["vector", "hybrid"] : ["fts"];
  let db = await createLocus(config);
  let rows = [];
  const parents = [];
  let order = 0;
  function add(parent) {
    parent.content.split("|").forEach((content, index) => rows.push({ parent, content, index, order: order++ }));
  }
  async function evaluator() {
    // Only opaque IDs come from the database. Expected text, ordering and
    // eligibility are derived from the fixture and the sequence of writes.
    const ids = await db.sql.query("SELECT chunk_id FROM memory_chunks WHERE deleted_at IS NULL ORDER BY chunk_rowid");
    assert.equal(ids.length, rows.length);
    rows.forEach((row, i) => { row.chunkId = ids[i].chunk_id; });
    const rank = reference(rows, model, format);
    return async (mode, query, opts = {}) => {
      const options = { k: 5, rrf, includeParentContent: true, vectorOnly: mode === "vector", ...opts };
      const expected = rank(query, options);
      const start = performance.now();
      const actual = await db.memory.search(query, options);
      const ms = performance.now() - start;
      checkHits(actual, expected);
      return { ms, labels: actual.map(h => h.metadata.label) };
    };
  }

  try {
    for (let i = 0; i < corpus.length; i += 500) {
      const batch = corpus.slice(i, i + 500);
      const saved = await db.memory.putMany(batch);
      assert.equal(saved.length, batch.length);
      saved.forEach(({ id, createdAt }, j) => {
        const parent = { ...batch[j], id, createdAt };
        parents.push(parent);
        add(parent);
      });
    }
    assert.equal(new Set(parents.map(p => p.id)).size, corpus.length);
    if (model) assert.equal((await db.namespaces.stats("default")).quantization, format);
    // Close the last connection to checkpoint the WAL before measuring disk usage.
    await db.close();
    const vaultBytes = statSync(join(path, "vault.db")).size;
    db = await createLocus(config);
    const search = await evaluator();
    for (const mode of modes) {
      const samples = [];
      for (const [query, , relevant] of queries) {
        const { labels, ms } = await search(mode, query);
        samples.push({ query, labels, ms, ...quality(labels, relevant) });
      }
      const summary = { mode, format, dimensions, memories: parents.length, vaultBytes,
        count: samples.length, recallAt5: mean(samples.map(s => s.recall)), ndcgAt5: mean(samples.map(s => s.ndcg)),
        meanMs: mean(samples.map(s => s.ms)), samples };
      results.push(summary);
      console.log(format, dimensions, mode, "Recall@5", summary.recallAt5, "nDCG@5", summary.ndcgAt5,
        "mean ms", summary.meanMs.toFixed(2), "vault bytes", summary.vaultBytes);

      const query = "Singapore Friday";
      await search(mode, query, { k: 2, dedupeByParent: false });
      await search(mode, query, { namespace: "private" });
      const time = parents[0].createdAt;
      for (const filter of [{ source: "calendar" }, { tags: ["travel", "confirmed"] },
        { createdAfter: time }, { createdBefore: time }, { createdAfter: time - 1, createdBefore: time + 1 },
        { source: "absent" }]) await search(mode, query, { filter });
      if (!model) await search(mode, "?!:---");
    }

    const [flight, hotel, domestic] = parents;
    await db.memory.update(hotel.id, { content: replacement.content });
    assert.ok(await db.memory.delete(domestic.id));
    await db.memory.update(flight.id, { expiresAt: 1 });
    flight.expiresAt = 1;
    rows = rows.filter(row => row.parent !== hotel && row.parent !== domestic);
    add({ ...hotel, content: replacement.content });
    for (const restart of [false, true]) {
      if (restart) {
        await db.close();
        db = await createLocus(config);
      }
      const check = await evaluator();
      for (const mode of modes) {
        await check(mode, "Singapore Friday");
        await check(mode, "Lisbon booking cancelled");
      }
    }
  } finally {
    await db.close();
  }
  if (model && format === "int8" && dimensions === 16) {
    for (const [embedder, code] of [[{ ...model, modelId: "other" }, "SQL_ERROR"],
      [{ ...embedding(8), modelId: model.modelId }, "EMBEDDING_DIMENSION_MISMATCH"]]) {
      const mismatch = await createLocus({ ...config, embedder });
      try {
        await assert.rejects(mismatch.memory.search("Singapore Friday"), typed(code));
      } finally {
        await mismatch.close();
      }
    }
  }
}

const invalid = await createLocus({ path: "bad-dimension", encryption, quantization: "binary", embedder: embedding(7) });
try {
  await assert.rejects(invalid.memory.put("invalid"), typed("SQL_ERROR"));
  assert.deepEqual(await invalid.memory.list(), []);
} finally {
  await invalid.close();
}
await benchmark("none", 0);
for (const dimensions of [16, 32]) {
  for (const format of ["int8", "float32", "binary"]) await benchmark(format, dimensions);
}
writeFileSync("retrieval.json", JSON.stringify({ version, seed: 58, results }));
