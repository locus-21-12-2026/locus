import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createLocus, openReadOnlyLocus } from "@locus/sdk";
import { startDevServer, VaultManager } from "../dist/server/index.js";
import { apiRoutes, toCosineDistance } from "../dist/server/routes.js";

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
  };
}

function makeMockEmbedder(dim = 4, modelId = "cli-mock-v1") {
  return {
    modelId,
    dimensions: dim,
    async embed(texts) {
      return texts.map((t) => {
        const v = new Array(dim).fill(0);
        if (t.toLowerCase().includes("rust")) v[0] = 1;
        else v[1] = 1;
        return v;
      });
    },
  };
}

async function readSseEvents(url, headers, expectedCount, signal) {
  const res = await fetch(url, { headers, signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events = [];
  while (events.length < expectedCount) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLine = frame
        .split("\n")
        .find((line) => line.startsWith("data: "));
      if (dataLine) {
        events.push(JSON.parse(dataLine.slice(6)));
      }
    }
  }
  await reader.cancel();
  return events;
}

test("all 11 /api/* endpoints work against an encrypted WAL vault with security enforcement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-server-"));
  const key = new Uint8Array(32).fill(0x33);
  const embedder = makeMockEmbedder(4);

  let writer;
  let server;
  try {
    writer = await createLocus({
      path: dir,
      namespace: "work",
      encryption: { key },
      embedder,
    });

    const m1 = await writer.memory.put("rust embedded encrypted inspector", {
      tags: ["rust"],
      source: "docs",
      metadata: { author: "test" },
    });
    const mOther = await writer.memory.put("rust note in another namespace", {
      namespace: "other",
      tags: ["rust"],
    });
    const m2 = await writer.memory.put("deleted memory item", {
      tags: ["old"],
    });
    await writer.memory.delete(m2.id);

    const blobPayload = new TextEncoder().encode("decrypted-studio-blob");
    const blob = await writer.blobs.put(blobPayload, { mime: "text/plain" });

    const session = await writer.sessions.create({ title: "Agent Run" });
    const cp1 = await writer.checkpoints.save(session.id, {
      step: 1,
      state: { status: "started" },
    });
    const forked = await writer.checkpoints.fork(cp1.id, { title: "Forked Run" });

    await writer.sql.exec("CREATE TABLE custom_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    await writer.sql.exec("INSERT INTO custom_kv(k, v) VALUES (?, ?)", ["hello", "world"]);

    server = await startDevServer({
      vaultDir: dir,
      encryption: { key },
      port: 0,
      embedder,
      pollIntervalMs: 40,
      heartbeatIntervalMs: 5000,
    });

    assert.equal(server.host, "127.0.0.1");
    assert.ok(server.port > 0);
    const headers = authHeaders(server.token);

    // Keep cases independent of the dispatcher so new routes and method drift fail here.
    const cases = {
      "/api/overview": {},
      "/api/tables": {},
      "/api/sql": { body: { sql: "SELECT * FROM custom_kv" } },
      "/api/memories": {},
      "/api/memories/:id": { id: m1.id },
      "/api/search": { body: { query: "rust" } },
      "/api/blobs": {},
      "/api/blobs/:id": { id: blob.blobId },
      "/api/sessions": {},
      "/api/sessions/:id/checkpoints": { id: session.id },
      "/api/audit/stream": {},
    };
    assert.deepEqual(Object.keys(cases).sort(), Object.keys(apiRoutes).sort());
    for (const [route, { id, body }] of Object.entries(cases)) {
      const url = server.url + route.replace(":id", encodeURIComponent(id));
      const method = body ? "POST" : "GET";
      assert.equal(apiRoutes[route], method, route);
      const options = { method, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) };
      const denied = await fetch(url, options);
      assert.equal(denied.status, 401, route);
      assert.equal((await denied.arrayBuffer()).byteLength, 0, route);
      const wrong = await fetch(url, { headers, method: "PUT" });
      assert.equal(wrong.status, 405, route);
      await wrong.body.cancel();
      const allowed = await fetch(url, { ...options, headers });
      assert.equal(allowed.status, 200, route);
      await allowed.body.cancel();
    }
    assert.equal((await fetch(server.url + "/api/unknown", { headers })).status, 404);

    // 1. GET /api/overview
    const overviewRes = await fetch(`${server.url}/api/overview`, { headers });
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.allowWrite, false);
    assert.equal(overview.encrypted, true);
    assert.equal(overview.counts.memories, 2);
    assert.equal(overview.counts.blobs, 1);
    assert.equal(overview.counts.sessions, 2);
    assert.ok(overview.disk.dbBytes > 0);
    assert.ok(overview.disk.blobsBytes > 0);
    assert.ok(overview.namespaces.some((n) => n.name === "work" && n.embedding_dim === 4));

    // 2. GET /api/tables
    const tablesRes = await fetch(`${server.url}/api/tables`, { headers });
    assert.equal(tablesRes.status, 200);
    const tables = await tablesRes.json();
    assert.ok(tables.some((t) => t.name === "custom_kv"));

    // 3. POST /api/sql (read allowed, writes rejected with 403)
    const sqlRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ sql: "SELECT k, v FROM custom_kv WHERE k = ?", params: ["hello"] }),
    });
    assert.equal(sqlRes.status, 200);
    const sqlBody = await sqlRes.json();
    assert.deepEqual(sqlBody.rows, [{ k: "hello", v: "world" }]);

    const version = await writer.sql.query("PRAGMA user_version");
    for (const mutatingSql of [
      "INSERT INTO custom_kv(k, v) VALUES ('x', 'y')",
      "DROP TABLE custom_kv",
      "PRAGMA user_version = 9",
    ]) {
      const denied = await fetch(`${server.url}/api/sql`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sql: mutatingSql }),
      });
      assert.equal(denied.status, 403, `Expected 403 for: ${mutatingSql}`);
    }

    assert.deepEqual(await writer.sql.query("SELECT * FROM custom_kv"), [{ k: "hello", v: "world" }]);
    assert.deepEqual(await writer.sql.query("PRAGMA user_version"), version);
    for (const [route, body] of [
      ["sql", "{"],
      ["sql", JSON.stringify({ sql: "SELECT FROM" })],
      ["sql", JSON.stringify({ sql: "SELECT ?", params: {} })],
      ["search", "[]"],
      ["search", JSON.stringify({ query: 42 })],
    ]) {
      const invalid = await fetch(server.url + "/api/" + route, { headers, method: "POST", body });
      assert.equal(invalid.status, 400, body);
    }
    for (const path of ["memories/%ZZ", "blobs/%00", "sessions/%ZZ/checkpoints"]) {
      assert.equal((await fetch(server.url + "/api/" + path, { headers })).status, 400, path);
    }

    // 4. GET /api/memories (filters + includeDeleted)
    const memLive = await (
      await fetch(`${server.url}/api/memories?namespace=work&tag=rust&source=docs`, { headers })
    ).json();
    assert.equal(memLive.total, 1);
    assert.equal(memLive.items[0].id, m1.id);

    const memAll = await (
      await fetch(`${server.url}/api/memories?namespace=work&includeDeleted=true`, { headers })
    ).json();
    assert.equal(memAll.total, 2);
    for (const offset of [0, 1, 2]) {
      const page = await (await fetch(
        `${server.url}/api/memories?namespace=work&includeDeleted=true&limit=1&offset=${offset}`,
        { headers }
      )).json();
      assert.equal(page.total, 2);
      assert.deepEqual(page.items, memAll.items.slice(offset, offset + 1));
    }

    // 5. GET /api/memories/:id
    const memDetail = await fetch(`${server.url}/api/memories/${encodeURIComponent(m1.id)}`, {
      headers,
    });
    assert.equal(memDetail.status, 200);
    const detailBody = await memDetail.json();
    assert.equal(detailBody.id, m1.id);
    assert.ok(Array.isArray(detailBody.chunks) && detailBody.chunks.length === 1);
    assert.equal(
      (await fetch(`${server.url}/api/memories/missing-id`, { headers })).status,
      404
    );

    // 6. POST /api/search
    const searchRes = await fetch(`${server.url}/api/search`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "rust", namespace: "work", k: 5 }),
    });
    assert.equal(searchRes.status, 200);
    const hits = await searchRes.json();
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, m1.id);
    assert.ok(hits[0].score > 0);
    assert.ok(Array.isArray(hits[0].chunks) && hits[0].chunks.length === 1);

    // Omitted namespace searches across all namespaces
    const allNsSearchRes = await fetch(`${server.url}/api/search`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "rust", k: 5 }),
    });
    assert.equal(allNsSearchRes.status, 200);
    const allNsHits = await allNsSearchRes.json();
    assert.equal(allNsHits.length, 2);
    assert.ok(allNsHits.some((h) => h.id === m1.id && h.namespace === "work"));
    assert.ok(allNsHits.some((h) => h.id === mOther.id && h.namespace === "other"));

    // 7. GET /api/blobs
    const blobsRes = await (await fetch(`${server.url}/api/blobs?namespace=work`, { headers })).json();
    assert.equal(blobsRes.total, 1);
    assert.equal(blobsRes.items[0].blobId, blob.blobId);
    assert.equal(blobsRes.items[0].mime, "text/plain");
    assert.ok(blobsRes.items[0].dedupRatio > 0);

    // 8. GET /api/blobs/:id (security headers + decrypted bytes)
    const blobStream = await fetch(`${server.url}/api/blobs/${encodeURIComponent(blob.blobId)}`, {
      headers,
    });
    assert.equal(blobStream.status, 200);
    assert.equal(blobStream.headers.get("content-type"), "text/plain");
    assert.equal(blobStream.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      blobStream.headers.get("content-security-policy"),
      "default-src 'none'; sandbox"
    );
    assert.deepEqual(new Uint8Array(await blobStream.arrayBuffer()), blobPayload);
    assert.equal((await fetch(`${server.url}/api/blobs/nonexistent`, { headers })).status, 404);

    // 9. GET /api/sessions
    const sessions = await (await fetch(`${server.url}/api/sessions`, { headers })).json();
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((s) => s.checkpointCount === 1));

    // 10. GET /api/sessions/:id/checkpoints
    const cps = await (
      await fetch(`${server.url}/api/sessions/${encodeURIComponent(forked.session.id)}/checkpoints`, {
        headers,
      })
    ).json();
    assert.equal(cps.length, 1);
    assert.equal(cps[0].parent_cp_id, cp1.id);
    assert.deepEqual(cps[0].state, { status: "started" });
    assert.equal(
      (await fetch(`${server.url}/api/sessions/missing/checkpoints`, { headers })).status,
      404
    );

    // 11. GET /api/audit/stream (SSE) + concurrent WAL writes
    const ac = new AbortController();
    const ssePromise = readSseEvents(`${server.url}/api/audit/stream?afterId=0`, headers, 2, ac.signal);
    const concurrentWrites = Promise.all([
      writer.memory.put("concurrent wal write 1"),
      writer.memory.put("concurrent wal write 2"),
      fetch(`${server.url}/api/overview`, { headers }).then((r) => assert.equal(r.status, 200)),
      fetch(`${server.url}/api/memories?namespace=work`, { headers }).then((r) =>
        assert.equal(r.status, 200)
      ),
      fetch(`${server.url}/api/sql`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ sql: "SELECT count(*) AS n FROM memories" }),
      }).then((r) => assert.equal(r.status, 200)),
    ]);
    const [events] = await Promise.all([ssePromise, concurrentWrites]);
    assert.ok(events.length >= 2, `Expected at least 2 SSE events, got ${events.length}`);
    assert.ok(events[1].id > events[0].id);
    assert.ok(typeof events[0].operation === "string");
    ac.abort();

    // Last-Event-ID must take precedence over afterId on reconnect
    const resumeFrom = events[events.length - 1].id;
    const acResume = new AbortController();
    const resumePromise = readSseEvents(
      `${server.url}/api/audit/stream?afterId=0`,
      { ...headers, "Last-Event-ID": String(resumeFrom) },
      1,
      acResume.signal
    );
    await writer.memory.put("post-reconnect write");
    const resumedEvents = await resumePromise;
    assert.ok(resumedEvents.length >= 1);
    assert.ok(
      resumedEvents.every((e) => e.id > resumeFrom),
      `Expected all resumed event ids > ${resumeFrom}, got ${resumedEvents.map((e) => e.id).join(",")}`
    );
    acResume.abort();
  } finally {
    await server?.close();
    await writer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/sql allows writes when allowWrite is true", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-write-"));
  const key = new Uint8Array(32).fill(0x44);

  let server;
  try {
    server = await startDevServer({
      vaultDir: dir,
      encryption: { key },
      port: 0,
      allowWrite: true,
    });
    const headers = { ...authHeaders(server.token), "Content-Type": "application/json" };

    const createRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)" }),
    });
    assert.equal(createRes.status, 200);

    const insRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sql: "INSERT INTO t(name) VALUES (?)", params: ["alpha"] }),
    });
    assert.equal(insRes.status, 200);
    const insBody = await insRes.json();
    assert.equal(insBody.changes, 1);

    const qRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sql: "SELECT name FROM t" }),
    });
    assert.equal(qRes.status, 200);
    assert.deepEqual((await qRes.json()).rows, [{ name: "alpha" }]);

    // Row-returning PRAGMA and EXPLAIN must dispatch to sql.query()
    const pragmaRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sql: "PRAGMA table_info(t)" }),
    });
    assert.equal(pragmaRes.status, 200);
    assert.ok((await pragmaRes.json()).rows.length >= 2);

    const explainRes = await fetch(`${server.url}/api/sql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sql: "EXPLAIN QUERY PLAN SELECT * FROM t" }),
    });
    assert.equal(explainRes.status, 200);
    assert.ok((await explainRes.json()).rows.length >= 1);

    const overview = await (await fetch(`${server.url}/api/overview`, { headers })).json();
    assert.equal(overview.allowWrite, true);
    assert.equal(overview.encrypted, true);
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writable unencrypted overview reports encrypted: false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-unenc-"));
  let server;
  try {
    server = await startDevServer({
      vaultDir: dir,
      encryption: "none",
      port: 0,
      allowWrite: true,
    });
    const overview = await (
      await fetch(`${server.url}/api/overview`, { headers: authHeaders(server.token) })
    ).json();
    assert.equal(overview.allowWrite, true);
    assert.equal(overview.encrypted, false);
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function replacementVault(t, dirA, dirB) {
  if (process.platform === "win32") {
    // Windows locks open SQLite files. Retarget the directory between reads
    // so the same vault.db path resolves to a different file with its own WAL.
    const root = mkdtempSync(join(tmpdir(), "locus-cli-junction-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "current");
    symlinkSync(dirA, path, "junction");
    return { path, replace() {
      unlinkSync(path);
      symlinkSync(dirB, path, "junction");
    } };
  }
  return { path: dirA, replace() {
    rmSync(join(dirA, "vault.db-wal"), { force: true });
    rmSync(join(dirA, "vault.db-shm"), { force: true });
    renameSync(join(dirB, "vault.db"), join(dirA, "vault.db"));
  } };
}

test("replaces vault.db on disk and triggers graceful inode-change reopen", async t => {
  const dirA = mkdtempSync(join(tmpdir(), "locus-cli-ino-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "locus-cli-ino-b-"));
  const key = new Uint8Array(32).fill(0x66);

  let server;
  try {
    const vaultA = await createLocus({ path: dirA, encryption: { key } });
    await vaultA.memory.put("from-vault-a-1");
    await vaultA.memory.put("from-vault-a-2");
    await vaultA.memory.put("from-vault-a-3");
    await vaultA.close();

    const vault = replacementVault(t, dirA, dirB);
    server = await startDevServer({
      vaultDir: vault.path,
      encryption: { key },
      port: 0,
      pollIntervalMs: 40,
      heartbeatIntervalMs: 5000,
    });
    const headers = authHeaders(server.token);

    const before = await (await fetch(`${server.url}/api/memories`, { headers })).json();
    assert.equal(before.total, 3);

    // Open an active SSE stream on vault A (high-water audit id >= 3)
    const ac = new AbortController();
    const ssePromise = (async () => {
      const res = await fetch(`${server.url}/api/audit/stream?afterId=0`, {
        headers,
        signal: ac.signal,
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const seen = [];
      let sawResetLowId = false;
      let sawResetEvent = false;
      let resumeId;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !sawResetLowId) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          if (frame.split("\n").includes("event: reset")) {
            sawResetEvent = true;
            assert.ok(frame.split("\n").includes("id: 2:0"), "reset must bind the cursor to vault B");
            continue;
          }
          const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
          if (dataLine) {
            const evt = JSON.parse(dataLine.slice(6));
            if (seen.length >= 3 && evt.id === 1) {
              assert.equal(sawResetEvent, true, "reset event must precede replacement entries");
              sawResetLowId = true;
            }
            if (!sawResetEvent) {
              resumeId = frame.split("\n").find(line => line.startsWith("id: "))?.slice(4);
            }
            seen.push(evt);
          }
        }
      }
      await reader.cancel();
      return { resumeId, sawResetLowId };
    })();

    // Give SSE stream a moment to consume vault A's events before swapping vault.db
    await new Promise((resolve) => setTimeout(resolve, 120));

    // Create a brand new encrypted vault in dirB (audit id starts back at 1) and replace vault.db
    const vaultB = await createLocus({ path: dirB, encryption: { key } });
    await vaultB.memory.put("from-vault-b-1");
    await vaultB.close();

    vault.replace();

    const after = await (await fetch(`${server.url}/api/memories`, { headers })).json();
    assert.equal(after.total, 1);
    assert.equal(after.items[0].content, "from-vault-b-1");

    const { resumeId, sawResetLowId } = await ssePromise;
    assert.match(resumeId, /^1:\d+$/);
    // An automatic reconnect and a manual resume must both discard vault A's cursor.
    for (const automatic of [true, false]) {
      const events = await readSseEvents(
        server.url + "/api/audit/stream?afterId=" + (automatic ? "2:99" : encodeURIComponent(resumeId)),
        automatic ? { ...headers, "Last-Event-ID": resumeId } : headers,
        2, AbortSignal.timeout(2000)
      );
      assert.equal(events[0].generation, 2);
      assert.equal(events[1].id, 1);
    }
    assert.equal(sawResetLowId, true, "SSE stream should reset cursor and emit id=1 from vault B");
    ac.abort();
  } finally {
    await server?.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("POST /api/search recomputes global RRF ranks across all namespaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-global-rank-"));
  const key = new Uint8Array(32).fill(0x77);
  const embedder = {
    modelId: "test-vec-v1",
    dimensions: 2,
    async embed(texts) {
      return texts.map((text) => {
        if (text.includes("exact-marker")) return [1, 0];
        if (text.includes("far-marker")) return [0.2, 0.98];
        return [1, 0];
      });
    },
  };

  let writer;
  let server;
  try {
    writer = await createLocus({ path: dir, encryption: { key }, embedder });

    // Older namespace with exact vector match and strong FTS match
    await writer.memory.put("exact-marker quantum quantum quantum", {
      namespace: "ns_exact",
    });

    // Ensure newer namespace has a strictly newer createdAt timestamp
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Newer namespace with distant vector match and diluted FTS match
    await writer.memory.put(
      "far-marker quantum surrounded by many unrelated filler words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega",
      { namespace: "ns_far" }
    );

    server = await startDevServer({
      vaultDir: dir,
      encryption: { key },
      embedder,
      port: 0,
    });
    const headers = { ...authHeaders(server.token), "Content-Type": "application/json" };

    // Vector-only search with k: 1 must pick ns_exact globally, not newer ns_far
    const vecRes = await fetch(`${server.url}/api/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: "exact-marker",
        vectorOnly: true,
        k: 1,
      }),
    });
    assert.equal(vecRes.status, 200);
    const vecHits = await vecRes.json();
    assert.equal(vecHits.length, 1);
    assert.equal(vecHits[0].namespace, "ns_exact");
    assert.equal(vecHits[0].chunks[0].vectorRank, 1);

    // FTS-only search with k: 1 must pick ns_exact globally, not newer ns_far
    const ftsRes = await fetch(`${server.url}/api/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: "quantum",
        hybrid: false,
        k: 1,
      }),
    });
    assert.equal(ftsRes.status, 200);
    const ftsHits = await ftsRes.json();
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0].namespace, "ns_exact");
    assert.equal(ftsHits[0].chunks[0].ftsRank, 1);
  } finally {
    await server?.close();
    await writer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VaultManager retries open when vault.db inode changes mid-open", async t => {
  const dirA = mkdtempSync(join(tmpdir(), "locus-cli-race-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "locus-cli-race-b-"));
  const key = new Uint8Array(32).fill(0x88);

  let manager;
  try {
    const vaultA = await createLocus({ path: dirA, encryption: { key } });
    await vaultA.memory.put("from-vault-a");
    await vaultA.close();
    const vaultB = await createLocus({ path: dirB, encryption: { key } });
    await vaultB.memory.put("from-vault-b");
    await vaultB.close();

    const vault = replacementVault(t, dirA, dirB);
    let openCount = 0;
    let closedStale = false;
    const openClient = async () => {
      openCount += 1;
      const client = await openReadOnlyLocus({ path: vault.path, encryption: { key } });
      if (openCount === 1) {
        const realClose = client.close.bind(client);
        client.close = async () => {
          closedStale = true;
          await realClose();
        };
        // Replace the vault after acquiring the connection but before resolving.
        try {
          vault.replace();
        } catch (error) {
          await client.close();
          throw error;
        }
      }
      return client;
    };

    manager = new VaultManager(vault.path, { key }, false, undefined, openClient);
    const client = await manager.getClient();
    assert.equal(openCount, 2);
    assert.equal(closedStale, true, "stale handle opened on replaced file must be closed");
    const items = await client.memory.list({});
    assert.deepEqual(
      items.map((m) => m.content),
      ["from-vault-b"]
    );

    await manager.getClient();
    assert.equal(openCount, 2, "verified handle should be reused");
  } finally {
    await manager?.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test("toCosineDistance maps int8 L2 and binary Hamming onto the cosine scale", () => {
  assert.equal(toCosineDistance(0.25, "float32", 4), 0.25);
  assert.equal(toCosineDistance(0, "int8", 4), 0);
  // Orthogonal unit vectors scaled by 127: L2 = 127 * sqrt(2) -> cosine distance 1.
  assert.ok(Math.abs(toCosineDistance(127 * Math.SQRT2, "int8", 4) - 1) < 1e-9);
  // Opposite unit vectors: L2 = 254 -> cosine distance 2.
  assert.ok(Math.abs(toCosineDistance(254, "int8", 4) - 2) < 1e-9);
  assert.equal(toCosineDistance(0, "binary", 16), 0);
  assert.ok(Math.abs(toCosineDistance(8, "binary", 16) - 1) < 1e-9);
  assert.ok(Math.abs(toCosineDistance(16, "binary", 16) - 2) < 1e-9);
});

test("POST /api/search ranks vector hits across mixed quantization namespaces", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-mixed-quant-"));
  const key = new Uint8Array(32).fill(0x99);
  const embedder = {
    modelId: "test-quant-v1",
    dimensions: 2,
    async embed(texts) {
      return texts.map((text) => {
        if (text.includes("poor-float")) return [0, 1]; // orthogonal: cosine distance 1
        if (text.includes("close-int8")) return [0.995, 0.0998]; // ~0.005 cosine distance
        return [1, 0];
      });
    },
  };

  let server;
  try {
    const floatVault = await createLocus({
      path: dir,
      encryption: { key },
      embedder,
      quantization: "float32",
    });
    await floatVault.memory.put("poor-float match", { namespace: "ns_float" });
    await floatVault.close();

    const int8Vault = await createLocus({
      path: dir,
      encryption: { key },
      embedder,
      quantization: "int8",
    });
    await int8Vault.memory.put("close-int8 match", { namespace: "ns_int8" });
    const namespaces = await int8Vault.namespaces.list();
    await int8Vault.close();
    const modes = Object.fromEntries(namespaces.map((n) => [n.name, n.quantization]));
    assert.equal(modes.ns_float, "float32");
    assert.equal(modes.ns_int8, "int8");

    server = await startDevServer({ vaultDir: dir, encryption: { key }, embedder, port: 0 });
    const res = await fetch(`${server.url}/api/search`, {
      method: "POST",
      headers: { ...authHeaders(server.token), "Content-Type": "application/json" },
      body: JSON.stringify({ query: "target", vectorOnly: true, k: 1 }),
    });
    assert.equal(res.status, 200);
    const hits = await res.json();
    assert.equal(hits.length, 1);
    assert.equal(hits[0].namespace, "ns_int8");
    assert.equal(hits[0].chunks[0].vectorRank, 1);
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all-namespace search retains distinct parents beyond the first 40 chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-cli-parent-"));
  const encryption = { key: new Uint8Array(32).fill(0x42) };
  let writer;
  let server;
  try {
    writer = await createLocus({
      path: dir, encryption,
      chunking: text => text === "long" ? Array(40).fill("quartz quartz") : [text],
    });
    await writer.memory.put("long", { namespace: "work" });
    await writer.memory.put("quartz with several extra words", { namespace: "work" });
    const search = k => writer.memory.search("quartz", {
      namespace: "work", k, hybrid: false, dedupeByParent: true,
    });
    // Compare at the CLI's expanded per-namespace limit.
    assert.equal((await search(40)).length, 2);
    server = await startDevServer({ vaultDir: dir, encryption, port: 0 });
    for (const dedupeByParent of [true, false]) {
      const response = await fetch(server.url + "/api/search", {
        method: "POST", headers: { ...authHeaders(server.token), "Content-Type": "application/json" },
        body: JSON.stringify({ query: "quartz", k: 10, hybrid: false, dedupeByParent }),
      });
      assert.equal(response.status, 200);
      const hits = await response.json();
      assert.equal(hits.length, dedupeByParent ? 2 : 10);
      assert.equal(new Set(hits.map(hit => hit.id)).size, dedupeByParent ? 2 : 1);
    }
  } finally {
    await server?.close();
    await writer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent Studios isolate vaults and invalidate credentials on restart", { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "locus-studios-"));
  const servers = [];
  async function launch(name, port = 0) {
    const vaultDir = join(root, name);
    const encryption = { key: new Uint8Array(32).fill(name.charCodeAt(0)) };
    if (!port) {
      const db = await createLocus({ path: vaultDir, encryption });
      try {
        await db.memory.put(name);
      } finally {
        await db.close();
      }
    }
    const server = await startDevServer({ vaultDir, encryption, port });
    servers.push(server);
    return server;
  }
  async function memories(server, headers, status = 200) {
    const response = await fetch(server.url + "/api/memories", { headers });
    assert.equal(response.status, status);
    if (status !== 200) {
      assert.equal((await response.arrayBuffer()).byteLength, 0);
      return;
    }
    return (await response.json()).items.map(item => item.content);
  }
  try {
    const first = await launch("alpha");
    const second = await launch("beta");
    const redirect = await fetch(first.tokenizedUrl, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.ok(redirect.headers.get("location") === "/");
    assert.equal(redirect.headers.get("cache-control"), "no-store");
    assert.equal(redirect.headers.get("referrer-policy"), "no-referrer");
    const cookie = redirect.headers.get("set-cookie").split(";")[0];
    assert.deepEqual(await Promise.all([
      memories(first, { cookie, Origin: first.url }),
      memories(second, authHeaders(second.token)),
    ]), [["alpha"], ["beta"]]);
    await memories(first, { cookie, Origin: second.url }, 403);
    await memories(second, { cookie }, 401);
    await memories(first, authHeaders(second.token), 401);

    const stream = await fetch(first.url + "/api/audit/stream", {
      headers: { cookie }, signal: AbortSignal.timeout(10000),
    });
    assert.equal(stream.status, 200);
    await first.close();
    assert.ok((await stream.text()).startsWith(": connected"));
    const restarted = await launch("alpha", first.port);
    await memories(restarted, { cookie }, 401);
    await memories(restarted, authHeaders(first.token), 401);
    assert.deepEqual(await memories(restarted, authHeaders(restarted.token)), ["alpha"]);
    assert.deepEqual(await memories(second, authHeaders(second.token)), ["beta"]);
  } finally {
    await Promise.all(servers.map(server => server.close()));
    rmSync(root, { recursive: true, force: true });
  }
});
