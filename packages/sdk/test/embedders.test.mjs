import test from "node:test";
import assert from "node:assert/strict";
import {
  createOllamaEmbedder, createOpenAIEmbedder, createGeminiEmbedder,
} from "@locus/sdk";
import { resolveChunks } from "../dist/chunker.js";

const input = ["one", "two"];
const vectors = [[1, 2], [3, 4]];
const apiKey = "test-key";

function mockFetch(endpoint, body, result, headers = {}) {
  return async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { "Content-Type": "application/json", ...headers });
    assert.deepEqual(JSON.parse(init.body), body);
    return Response.json(result);
  };
}

test("Ollama posts a batch to the local server", async () => {
  const model = "custom";
  const adapter = createOllamaEmbedder({
    model, dimensions: 2,
    fetch: mockFetch("http://127.0.0.1:11434/api/embed", { model, input }, { embeddings: vectors }),
  });
  assert.equal(adapter.modelId, "ollama:custom");
  assert.deepEqual(await adapter.embed(input), vectors);
});

test("OpenAI restores input order and forwards dimensions", async () => {
  const model = "text-embedding-3-small";
  const data = vectors.map((embedding, index) => ({ embedding, index })).reverse();
  const adapter = createOpenAIEmbedder({
    apiKey, dimensions: 2,
    fetch: mockFetch("https://api.openai.com/v1/embeddings", { model, input, dimensions: 2 },
      { data }, { Authorization: "Bearer test-key" }),
  });
  assert.equal(adapter.modelId, "openai:" + model);
  assert.deepEqual(await adapter.embed(input), vectors);
  data[1].index = 1;
  await assert.rejects(adapter.embed(input), /index/);
});

test("Gemini sends per-text requests and extracts values", async () => {
  const model = "text-embedding-004";
  const requests = input.map(text => ({
    model: "models/" + model, content: { parts: [{ text }] }, outputDimensionality: 2,
  }));
  const adapter = createGeminiEmbedder({
    apiKey, dimensions: 2,
    fetch: mockFetch("https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents",
      { requests }, { embeddings: vectors.map(values => ({ values })) }, { "x-goog-api-key": apiKey }),
  });
  assert.equal(adapter.modelId, "gemini:" + model);
  assert.deepEqual(await adapter.embed(input), vectors);
});

test("known dimensions, empty batches and invalid configuration", async () => {
  for (const [create, model, size] of [
    [createOllamaEmbedder, "nomic-embed-text", 768],
    [createOllamaEmbedder, "mxbai-embed-large", 1024],
    [createOllamaEmbedder, "all-minilm", 384],
    [createOpenAIEmbedder, undefined, 1536],
    [createOpenAIEmbedder, "text-embedding-3-large", 3072],
    [createGeminiEmbedder, undefined, 768],
  ]) {
    const adapter = create({ apiKey, model, fetch: assert.fail });
    assert.equal(adapter.dimensions, size);
    assert.deepEqual(await adapter.embed([]), []);
    assert.throws(() => create({ apiKey, model: "unknown" }), /dimensions/);
    assert.throws(() => create({ apiKey, model, dimensions: 0 }), /dimensions/);
  }
});

test("rejects HTTP failures and corrupt batches at a custom URL", async () => {
  for (const [response, error] of [
    [new Response("private", { status: 429 }), /HTTP 429$/],
    [Response.json({ embeddings: [] }), /count/],
    [Response.json({ embeddings: [[1], [2]] }), { code: "EMBEDDING_DIMENSION_MISMATCH" }],
    [Response.json({ embeddings: [[1, null], [2, 3]] }), /invalid values/],
  ]) {
    const adapter = createOllamaEmbedder({
      model: "custom", dimensions: 2, baseUrl: "https://example.org/",
      fetch: async url => {
        assert.equal(url, "https://example.org/api/embed");
        return response;
      },
    });
    await assert.rejects(adapter.embed(input), error);
  }
});

test("chunking supports verbatim, default, configured and custom splitters", async () => {
  const text = " one two ";
  const split = value => value.trim().split(" ");
  assert.deepEqual(await resolveChunks(text, false, assert.fail), [text]);
  for (const config of [undefined, true, { maxChars: 3 }]) {
    assert.deepEqual(await resolveChunks(text, config, async (value, options) => {
      assert.equal(options, config === true ? undefined : config);
      return split(value);
    }), input);
  }
  for (const chunker of [split, async value => split(value)]) {
    assert.deepEqual(await resolveChunks(text, chunker, assert.fail), input);
  }
  for (const invalid of [[], "text", [1], Array(2)]) {
    await assert.rejects(resolveChunks(text, () => invalid, assert.fail), TypeError);
  }
});

test("adapter failures are typed and never echo transport errors or response bodies", async () => {
  const secret = "synthetic-provider-credential";
  for (const request of [
    async () => { throw new Error(secret); },
    async () => new Response(secret),
    async () => new Response(secret, { status: 401 }),
  ]) {
    const adapter = createOpenAIEmbedder({ apiKey: secret, fetch: request });
    await assert.rejects(adapter.embed(input), error => {
      assert.equal(error.code, "IO_ERROR");
      assert.ok(!String(error).includes(secret));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
