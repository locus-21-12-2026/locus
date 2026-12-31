import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { default: View } = await vite.ssrLoadModule("/src/views/OverviewView.tsx");
const { api } = await vite.ssrLoadModule("/src/api.ts");
const render = props => renderToStaticMarkup(createElement(View, props));

const empty = {
  allowWrite: false, encrypted: false,
  counts: { memories: 0, chunks: 0, blobs: 0, sessions: 0 },
  disk: { dbBytes: 0, walBytes: 0, blobsBytes: 0 },
  namespaces: [], budgets: [],
};

test("loading, failed and empty vaults are distinct", () => {
  assert.match(render({}), /Loading vault/);
  assert.match(render({ error: "Session expired" }), /Session expired.*Retry/);
  const html = render({ overview: empty });
  assert.match(html, /This vault is empty/);
  assert.match(html, /No namespaces registered/);
  assert.doesNotMatch(html, /NaN|Infinity/);
});

test("overview shows measured sizes, namespaces and over-budget usage", async t => {
  const overview = {
    ...empty, encrypted: true, counts: { ...empty.counts, sessions: 7 },
    disk: { ...empty.disk, dbBytes: 2048, walBytes: 1024 },
    namespaces: [{ name: "notes", embedding_model: "nomic-embed-text", embedding_dim: 768, quantization: "int8" }],
    budgets: [{ label: "Disk", usedBytes: 3072, limitBytes: 2048 }],
  };
  t.mock.method(globalThis, "fetch", async () => Response.json(overview));
  const html = render({ overview: await api.overview() });
  for (const value of ["3 KiB", "150%", "notes", "nomic-embed-text", "768", "int8"]) {
    assert.ok(html.includes(value), value);
  }
  assert.doesNotMatch(html, /This vault is empty/);
});

test("cookie auth, encoded filters and safe failure messages", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(empty));
  await api.memories({ namespace: "x&y", includeDeleted: false });
  const [path, init] = fetch.mock.calls[0].arguments;
  assert.equal(path, "/api/memories?namespace=x%26y&includeDeleted=false");
  assert.equal(init.credentials, "same-origin");
  for (const status of [401, 403]) {
    fetch.mock.mockImplementation(async () => new Response("private", { status }));
    await assert.rejects(api.overview(), err => err.status === status && !err.message.includes("private"));
  }
});

test("SQL parameters stay separate and forbidden queries suppress response details", async t => {
  t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(path, "/api/sql");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { sql: "SELECT ?", params: ["O'Brien"] });
    return new Response("private", { status: 403 });
  });
  await assert.rejects(api.sql("SELECT ?", ["O'Brien"]), err => err.status === 403 && !err.message.includes("private"));
});

test("search forwards filters and cancellation and preserves FTS-only results", async t => {
  const search = { query: "notes", tags: ["work"], source: "docs", dedupeByParent: true, r0: 60 };
  const controller = new AbortController();
  const hits = [{ id: "note", vectorScore: null, ftsScore: -2, chunks: [] }];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(path, "/api/search");
    assert.deepEqual(JSON.parse(init.body), search);
    assert.equal(init.signal, controller.signal);
    return Response.json(hits);
  });
  assert.deepEqual(await api.search(search, controller.signal), hits);
});

test("blob pages encode namespaces and preserve binary downloads", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ items: [], total: 0 }));
  assert.deepEqual(await api.blobs({ namespace: "a&b", offset: 20 }), { items: [], total: 0 });
  assert.equal(fetch.mock.calls[0].arguments[0], "/api/blobs?namespace=a%26b&offset=20");
  fetch.mock.mockImplementation(async () => new Response(new Uint8Array([0, 255])));
  const blob = await api.blob("a/b");
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/blobs/a%2Fb");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array([0, 255]));
});

test("audit stream resumes with credentials, reports interruptions and closes", t => {
  let stream;
  class Source {
    static CLOSED = 2;
    constructor(url, options) {
      assert.equal(url, "/api/audit/stream?afterId=1%3A7");
      assert.equal(options.withCredentials, true);
      stream = this;
      this.listeners = {};
    }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    close() { this.readyState = Source.CLOSED; }
  }
  const original = globalThis.EventSource;
  globalThis.EventSource = Source;
  t.after(() => {
    if (original) globalThis.EventSource = original;
    else delete globalThis.EventSource;
  });
  const entries = [];
  const errors = [];
  let opens = 0;
  let resets = 0;
  const close = api.auditStream((e, cursor) => {
    assert.equal(cursor, "1:8");
    entries.push(e);
  }, e => errors.push(e), "1:7", () => opens++, () => resets++);
  stream.onopen();
  stream.onmessage({ data: "null" });
  stream.onerror();
  stream.onopen();
  stream.onmessage({ lastEventId: "1:8", data: JSON.stringify({ id: 8, operation: "save" }) });
  assert.equal(opens, 2);
  assert.deepEqual(entries, [{ id: 8, operation: "save" }]);
  assert.match(errors[0], /Invalid/);
  assert.match(errors[1], /Reconnecting/);
  stream.listeners.reset({ data: JSON.stringify({ generation: 2 }) });
  assert.equal(resets, 1);
  close();
  assert.equal(stream.readyState, Source.CLOSED);
});

test("PDF preview offers an isolated tab and a download without a blocked iframe", async () => {
  const { BlobMedia } = await vite.ssrLoadModule("/src/views/BlobExplorerView.tsx");
  const media = { url: "blob:https://studio.test/file", mime: "application/pdf", truncated: false };
  const html = renderToStaticMarkup(createElement(BlobMedia, { media }));
  assert.doesNotMatch(html, /<iframe/);
  assert.match(html, /download="vault-blob.pdf"/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.equal(html.split(media.url).length - 1, 2);
  const binary = renderToStaticMarkup(createElement(BlobMedia, { media: { ...media, mime: "image/svg+xml" } }));
  assert.doesNotMatch(binary, /target="_blank"|<img|<iframe/);
});
