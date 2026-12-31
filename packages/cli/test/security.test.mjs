import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer, get } from "node:http";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecurity, requireWrite } from "../dist/server/security.js";
import { handleAuditStream } from "../dist/server/sse.js";
import { serveStatic } from "../dist/server/static.js";
import { resolveVaultKey } from "../dist/key.js";

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address();
  function request(path, headers = {}) {
    return new Promise((resolve, reject) => {
      get({ host: "127.0.0.1", port, path, headers }, async res => {
        let body = "";
        for await (const chunk of res) body += chunk;
        resolve({ status: res.statusCode, headers: res.headers, body });
      }).on("error", reject);
    });
  }
  return { port, request };
}

test("loopback only, cookie bootstrap, token transports and request origin", async t => {
  assert.throws(() => createSecurity(4321, "0.0.0.0"), /127/);
  const { port, request } = await listen(t, (req, res) => {
    if (security.authorize(req, res)) res.end("ok");
  });
  const security = createSecurity(port);
  const { token } = security;
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.notEqual(createSecurity(port).token, token);
  const redirect = await request("/?token=" + token);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/");
  const cookie = `locus_session_${port}=${token}`;
  assert.deepEqual(redirect.headers["set-cookie"], [cookie + "; HttpOnly; SameSite=Strict; Path=/"]);
  assert.equal((await request("/?token=no")).status, 401);
  const api = async headers => (await request("/api/overview", headers)).status;
  assert.equal(await api(), 401);
  assert.equal(await api({ cookie: `locus_session_0=${token}` }), 401);
  assert.equal(await api({ cookie: "other_" + cookie }), 401);
  assert.equal(await api({ "X-Locus-Token": "0".repeat(32) }), 401);
  assert.equal(await api({ cookie: "a=1; " + cookie }), 200);
  assert.equal(await api({ Authorization: "Bearer " + token }), 200);
  assert.equal(await api({ "X-Locus-Token": token, Host: "localhost:" + port, Origin: "http://localhost:" + port }), 200);
  assert.equal(await api({ cookie, Host: "evil.com:" + port }), 403);
  assert.equal(await api({ cookie, Origin: "https://evil.example" }), 403);
  assert.equal(await api({ cookie, Origin: "null" }), 403);
});

test("mutations require explicit write access", async t => {
  const { request } = await listen(t, (req, res) => {
    if (requireWrite(res, req.url === "/enabled")) res.end();
  });
  assert.equal((await request("/")).status, 403);
  assert.equal((await request("/enabled")).status, 200);
});

test("Studio assets, SPA routes and traversal protection", async t => {
  const root = await mkdtemp(join(tmpdir(), "studio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { request } = await listen(t, (req, res) => serveStatic(req, res, root));
  assert.match((await request("/")).body, /build/);
  await writeFile(join(root, "index.html"), "app");
  await writeFile(join(root, "main.js"), "code");
  const js = await request("/main.js?v=1");
  assert.equal(js.body, "code");
  assert.match(js.headers["content-type"], /javascript/);
  assert.equal(js.headers["x-content-type-options"], "nosniff");
  assert.equal((await request("/overview")).body, "app");
  assert.equal((await request("/missing.js")).status, 404);
  for (const path of ["/../../secret", "/%2e%2e%2fsecret", "/..%5csecret"]) {
    assert.equal((await request(path)).status, 403);
  }
  if (process.platform !== "win32") {
    await symlink(new URL(import.meta.url), join(root, "escape.js"));
    assert.equal((await request("/escape.js")).status, 403);
  }
});

test("key precedence, non-creating lookup, validation and headless failure", async () => {
  const hex = "aa".repeat(32);
  const bytes = new Uint8Array(32).fill(170);
  const unused = () => assert.fail("unexpected fallback");
  const opts = { path: "vault", env: {}, isTTY: true, lookupKey: unused, prompt: unused };
  const invalid = { ...opts, env: { LOCUS_KEY: "bad" } };
  assert.equal(await resolveVaultKey({ ...invalid, noEncryption: true }), "none");
  await assert.rejects(resolveVaultKey(invalid), /LOCUS_KEY/);
  assert.deepEqual(await resolveVaultKey({ ...opts, env: { LOCUS_KEY: hex } }), bytes);
  assert.equal(await resolveVaultKey({ ...opts, lookupKey: async (path, mode) => {
    assert.equal(path, "vault");
    assert.deepEqual(mode, { create: false });
    return bytes;
  } }), bytes);
  const missing = { ...opts, lookupKey: async () => null };
  assert.deepEqual(await resolveVaultKey({ ...missing, prompt: async () => hex }), bytes);
  await assert.rejects(resolveVaultKey({ ...missing, isTTY: false }), /LOCUS_KEY/);
});

test("disconnect removes the audit subscriber even during a pending poll", { timeout: 5000 }, async t => {
  const activeStreams = new Set();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let closed;
  let reads = 0;
  const { port } = await listen(t, (req, res) => {
    handleAuditStream(req, res, new URL(req.url, "http://localhost"), {
      activeStreams,
      getClientWithGeneration: () => pending,
    });
    closed = once(res, "close");
  });
  const stream = await fetch(`http://127.0.0.1:${port}/api/audit/stream`);
  assert.equal(activeStreams.size, 1);
  await stream.body.cancel();
  await closed;
  assert.equal(activeStreams.size, 0);
  release({ generation: 1, client: { audit: { list() { reads++; return []; } } } });
  await pending;
  assert.equal(reads, 0);
});
