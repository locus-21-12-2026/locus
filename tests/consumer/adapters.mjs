// One disposable encrypted vault and one loopback endpoint per provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { inspect } from "node:util";
import {
  createLocus, openReadOnlyLocus, LocusError, createOllamaEmbedder, createOpenAIEmbedder, createGeminiEmbedder,
} from "@locus/sdk";

const provider = process.argv[2];
const key = "LOC60-synthetic-credential";
const model = "fixture-v1";
const config = { path: "adapter-" + provider, encryption: { key: readFileSync("key") } };
const paths = { ollama: "/api/embed", openai: "/embeddings", gemini: "/models/fixture-v1:batchEmbedContents" };
const factories = { ollama: createOllamaEmbedder, openai: createOpenAIEmbedder, gemini: createGeminiEmbedder };
const calls = [];
let failure;
let fault;
let timeout;
const vector = text => text === "cedar" ? [1, 0] : [0, 1];

function batch(texts) {
  const values = texts.map(vector);
  switch (fault) {
    case "empty": return [];
    case "missing": values.pop(); break;
    case "extra": values.push([1, 0]); break;
    case "short": values[values.length - 1] = [1]; break;
    case "nonfinite": values[0] = [Infinity, 0]; break;
    case "malformed": values[0] = ["invalid", 0]; break;
  }
  return values;
}

function response(values) {
  if (provider === "ollama") return { embeddings: values };
  if (provider === "gemini") return { embeddings: values.map(values => ({ values })) };
  return { data: values.map((embedding, index) => ({ embedding, index: fault === "duplicate" ? 0 : index })).reverse() };
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/fixture" + paths[provider]);
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers.authorization, provider === "openai" ? "Bearer " + key : undefined);
    assert.equal(req.headers["x-goog-api-key"], provider === "gemini" ? key : undefined);
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw += part;
    assert.ok(!raw.includes(key));
    const body = JSON.parse(raw);
    const input = provider === "gemini" ? body.requests.map(r => r.content.parts[0].text) : body.input;
    const expected = provider === "gemini" ? { requests: input.map(text => ({
      model: "models/" + model, content: { parts: [{ text }] }, outputDimensionality: 2,
    })) } : { model, input, ...(provider === "openai" ? { dimensions: 2 } : {}) };
    assert.deepEqual(body, expected);
    calls.push(input);
    if (fault === "disconnect") return res.destroy();
    if (fault === "timeout") return; // The caller's signal must cancel this request.
    if (typeof fault === "number") return res.writeHead(fault).end(key);
    if (fault === "json") return res.end(key);
    // JSON.stringify turns Infinity into null. Use an overflowing JSON number.
    const encoded = JSON.stringify(response(batch(input)));
    res.end(fault === "nonfinite" ? encoded.replace("null", "1e999") : encoded);
  } catch (error) {
    failure = error;
    res.destroy();
  }
});

const typed = code => error => {
  assert.ok(!inspect(error, { depth: null }).includes(key), "credential in error");
  assert.ok(error instanceof LocusError);
  assert.equal(error.code, code);
  if (typeof fault === "number") assert.ok(error.message.endsWith("HTTP " + fault));
  return true;
};

function adapter() {
  if (provider === "custom") return {
    modelId: "custom:" + model, dimensions: 2,
    async embed(texts) {
      await Promise.resolve();
      calls.push(texts);
      if (fault === "reject") throw new Error(key);
      return batch(texts);
    },
  };
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/fixture/";
  return factories[provider]({
    model, apiKey: key, dimensions: 2, baseUrl,
    fetch(url, init) {
      assert.equal(url, baseUrl.slice(0, -1) + paths[provider]);
      assert.equal(init.redirect, "error");
      timeout = AbortSignal.timeout(fault === "timeout" ? 100 : 5000);
      return fetch(url, { ...init, signal: timeout });
    },
  });
}

async function indexCounts(db) {
  const [ns] = await db.namespaces.list();
  assert.match(ns.vecTableName, /^vec_ns_[a-f0-9]{12}$/);
  return db.sql.query(`SELECT
    (SELECT count(*) FROM memories) AS parents,
    (SELECT count(*) FROM memory_chunks) AS chunks,
    (SELECT count(*) FROM ${ns.vecTableName}) AS vectors,
    (SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'failed') AS leaked`);
}

async function qualify() {
  const embedder = adapter();
  assert.equal(embedder.modelId, provider + ":" + model);
  assert.equal(embedder.dimensions, 2);
  if (provider !== "custom") assert.deepEqual(await embedder.embed([]), []);
  const db = await createLocus({ ...config, embedder });
  let records;
  try {
    assert.deepEqual(await db.memory.putMany([]), []);
    assert.deepEqual(calls, []);
    records = await db.memory.putMany([{ content: "cedar" }, { content: "楓" }]);
    assert.deepEqual(calls, [["cedar", "楓"]]);
    const [ns] = await db.namespaces.list();
    assert.equal(ns.embeddingModel, embedder.modelId);
    assert.equal(ns.embeddingDim, 2);
    const hits = await Promise.all(records.map(r => db.memory.search(r.content, { vectorOnly: true, k: 1 })));
    assert.deepEqual(hits.map(([hit]) => hit.id), records.map(r => r.id));
    assert.deepEqual(calls.slice(1).map(([text]) => text).sort(), ["cedar", "楓"]);
    const before = await indexCounts(db);
    assert.deepEqual(before, [{ parents: 2, chunks: 2, vectors: 2, leaked: 0 }]);
    const faults = ["empty", "missing", "short", "malformed", "nonfinite", "extra"];
    if (provider === "custom") faults.push("reject");
    else faults.push("json", 401, 429, 503, "disconnect", "timeout");
    if (provider === "openai") faults.push("duplicate");
    for (fault of faults) {
      const previousCalls = calls.length;
      const code = fault === "short" ? "EMBEDDING_DIMENSION_MISMATCH" : "IO_ERROR";
      await assert.rejects(db.memory.putMany([{ content: "failed" }, { content: "batch" }]), typed(code));
      if (failure) throw failure;
      if (fault === "timeout") assert.ok(timeout.aborted);
      else assert.deepEqual(calls.slice(previousCalls), [["failed", "batch"]]);
      assert.deepEqual(await indexCounts(db), before);
    }
    fault = "extra";
    await assert.rejects(db.memory.search("cedar"), typed("IO_ERROR"));
    fault = undefined;
    const expired = await db.memory.put("old", { namespace: "archived", expiresAt: 1 });
    assert.equal(await db.memory.get(expired.id), null);
    const revived = await db.memory.update(expired.id, { content: "fresh", expiresAt: null });
    assert.equal(revived.namespace, "archived");
    assert.equal((await db.memory.get(expired.id)).content, "fresh");
  } finally {
    await db.close();
  }

  const swapped = { ...embedder, modelId: "different-model" };
  const prior = calls.length;
  for (const open of [createLocus, openReadOnlyLocus]) {
    const client = await open({ ...config, embedder: swapped });
    try {
      await assert.rejects(client.memory.search("cedar"), typed("SQL_ERROR"));
      const [hit] = await client.memory.search("cedar", { hybrid: false });
      assert.equal(hit.id, records[0].id);
      if (open === createLocus) {
        await assert.rejects(client.memory.update("missing", { content: "failed" }), typed("MEMORY_NOT_FOUND"));
        await assert.rejects(client.memory.put("failed"), typed("SQL_ERROR"));
        await assert.rejects(client.memory.putMany([{ content: "first", namespace: "new" },
          { content: "failed" }]), typed("SQL_ERROR"));
        await assert.rejects(client.memory.update(records[0].id, { content: "failed" }), typed("SQL_ERROR"));
      }
    } finally {
      await client.close();
    }
  }
  assert.equal(calls.length, prior, "model mismatch or FTS-only search sent provider input");
  const reopened = await createLocus({ ...config, embedder });
  try {
    assert.deepEqual(await reopened.memory.get(records[0].id), records[0]);
    assert.equal((await reopened.memory.list()).length, 2);
    const [hit] = await reopened.memory.search("楓");
    assert.equal(hit.id, records[1].id);
    assert.ok(hit.ftsScore && hit.vectorScore);
  } finally {
    await reopened.close();
  }
}

if (provider === "default") {
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("unexpected network request"); };
  const db = await createLocus(config);
  try {
    const saved = await db.memory.put("cedar");
    const [hit] = await db.memory.search("cedar");
    assert.equal(hit.id, saved.id);
    assert.ok(hit.ftsScore);
    assert.equal(hit.vectorScore, null);
    assert.equal((await db.namespaces.stats("default")).embeddingModel, null);
  } finally {
    await db.close();
  }
  assert.equal(requests, 0);
} else {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await qualify();
    if (failure) throw failure;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
