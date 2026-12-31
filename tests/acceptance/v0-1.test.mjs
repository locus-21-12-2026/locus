// Run after pnpm build. Use real release artifacts, isolated vaults and no model service.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLocus, LocusError, openReadOnlyLocus } from "../../packages/sdk/dist/index.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const embedder = {
  modelId: "offline-v1", dimensions: 4,
  async embed(texts) {
    return texts.map(text => text.includes("rail") ? [1, 0, 0, 0] : [0, 1, 0, 0]);
  },
};

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "locus-acceptance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t, options = {}) {
  const path = tempDir(t);
  const key = randomBytes(32);
  const config = { path, encryption: { key }, embedder, ...options };
  const db = await createLocus(config);
  return { db, config, path, key };
}

function blobFile(path, id) {
  return join(path, "blobs", id.slice(0, 2), id.slice(2, 4), id + ".lblob");
}

const hasCode = code => error => error instanceof LocusError && error.code === code;

test("encryption protects content, metadata and stored vectors and rejects a wrong key", async t => {
  const { db, path } = await fixture(t, {
    quantization: "float32",
    embedder: { ...embedder, embed: async () => [[3, 4, 5, 6]] },
  });
  const content = "private-note-acceptance";
  const metadata = { label: "private-metadata-acceptance" };
  const payload = Buffer.from("private-attachment-acceptance");
  let blob, vector;
  try {
    await db.memory.put(content, { metadata });
    blob = await db.blobs.put(payload, { metadata, compress: false });
    const [{ vecTableName }] = await db.namespaces.list();
    assert.match(vecTableName, /^vec_ns_[0-9a-f]{12}$/);
    const [row] = await db.sql.query(`SELECT embedding FROM ${vecTableName}`);
    vector = Buffer.from(row.embedding);
    assert.equal(vector.length, 16);
  } finally {
    await db.close();
  }
  for (const file of [join(path, "vault.db"), blobFile(path, blob.blobId)]) {
    const raw = readFileSync(file);
    assert.ok(raw.length > 0);
    for (const marker of [content, metadata.label, payload, vector]) assert.ok(!raw.includes(marker));
  }
  await assert.rejects(openReadOnlyLocus({ path, encryption: { key: randomBytes(32) } }),
    hasCode("ENCRYPTION_KEY_INVALID"));
});

test("hybrid search deterministically fuses independent keyword and vector ranks", async t => {
  const { db } = await fixture(t);
  try {
    const [keyword, semantic] = await db.memory.putMany([{ content: "train" }, { content: "railway" }]);
    const search = () => db.memory.search("train rail", { rrf: { k: 20, vectorWeight: 0.6, ftsWeight: 0.4 } });
    const hits = await search();
    assert.deepEqual(await search(), hits);
    assert.deepEqual(hits.map(h => [h.id, h.vectorScore?.rank, h.ftsScore?.rank]), [
      [keyword.id, 2, 1], [semantic.id, 1, undefined],
    ]);
    assert.ok(Math.abs(hits[0].score - (0.6 / 22 + 0.4 / 21)) < 1e-7);
    assert.ok(Math.abs(hits[1].score - 0.6 / 21) < 1e-7);
  } finally {
    await db.close();
  }
});

test("parent updates and deletes keep live chunks, FTS postings and vectors in sync", async t => {
  const { db } = await fixture(t, { chunking: text => text.split("|") });
  try {
    const parent = await db.memory.put("oldtoken one|oldtoken two");
    const [{ vecTableName }] = await db.namespaces.list();
    assert.match(vecTableName, /^vec_ns_[0-9a-f]{12}$/);
    async function check(count, token) {
      const live = await db.sql.query("SELECT chunk_rowid FROM memory_chunks WHERE deleted_at IS NULL ORDER BY chunk_rowid");
      assert.equal(live.length, count);
      assert.deepEqual(await db.sql.query(`SELECT chunk_rowid FROM ${vecTableName} ORDER BY chunk_rowid`), live);
      // External-content FTS tables must be checked with MATCH to exercise the actual index.
      for (const term of ["oldtoken", "newtoken"]) {
        const matches = await db.sql.query(
          "SELECT rowid AS chunk_rowid FROM memory_chunks_fts WHERE memory_chunks_fts MATCH ? ORDER BY rowid", [term]);
        assert.deepEqual(matches, term === token ? live : []);
      }
    }
    await check(2, "oldtoken");
    // Abort after one replacement chunk has been indexed. The original parent
    // and both search indexes must still be visible after rollback.
    await db.sql.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON memory_chunks
      WHEN NEW.chunk_index = 1 BEGIN SELECT RAISE(ABORT, 'reject second chunk'); END`);
    await assert.rejects(db.memory.update(parent.id, { content: "newtoken|rejected" }), hasCode("SQL_ERROR"));
    assert.equal((await db.memory.get(parent.id)).content, "oldtoken one|oldtoken two");
    await check(2, "oldtoken");
    await db.sql.exec("DROP TRIGGER reject_second");
    await db.memory.update(parent.id, { content: "newtoken" });
    await check(1, "newtoken");
    await db.memory.delete(parent.id);
    await check(0);
    assert.equal(await db.memory.get(parent.id), null);
  } finally {
    await db.close();
  }
});

test("namespace dimension mismatches reject both writes and searches", async t => {
  const { db, config } = await fixture(t);
  try {
    await db.memory.put("original");
  } finally {
    await db.close();
  }
  const mismatch = await createLocus({ ...config, embedder: {
    ...embedder, dimensions: 8, embed: async texts => texts.map(() => Array(8).fill(1)),
  } });
  try {
    const invalid = hasCode("EMBEDDING_DIMENSION_MISMATCH");
    await assert.rejects(mismatch.memory.put("wrong"), invalid);
    await assert.rejects(mismatch.memory.search("original"), invalid);
    assert.equal((await mismatch.memory.list()).length, 1);
  } finally {
    await mismatch.close();
  }
});

test("Studio serves compiled assets, concurrent WAL reads and live audit events", { timeout: 30000 }, async t => {
  const { db, path, key } = await fixture(t, { audit: true });
  const child = spawn(process.execPath, [join(root, "packages/cli/dist/index.js"), "dev", "--port", "0", "--path", path], {
    cwd: path, env: { ...process.env, LOCUS_KEY: key.toString("hex") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let token;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exited = once(child, "close");
  const signal = AbortSignal.timeout(15000);
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop);
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
      once(lines, "line"),
      exited.then(() => { throw new Error("Studio exited before listening"); }),
    ]);
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{32}$/.test(line), "Invalid Studio startup URL");
    const url = new URL(line);
    token = url.searchParams.get("token");
    async function get(route, headers = {}) {
      const response = await fetch(new URL(route, url.origin), {
        headers: { ...headers, Authorization: "Bearer " + token }, signal,
      });
      assert.equal(response.status, 200, route);
      return response;
    }
    const html = await (await get("/")).text();
    const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
    assert.ok(asset, "Missing compiled Studio JS");
    assert.match((await get(asset)).headers.get("content-type"), /javascript/);
    assert.deepEqual(await db.sql.query("SELECT journal_mode FROM pragma_journal_mode"), [{ journal_mode: "wal" }]);
    const stream = await get("/api/audit/stream");
    assert.match(stream.headers.get("content-type"), /text\/event-stream/);
    const session = await db.sessions.create({ title: "Concurrent inspection" });
    const overview = async () => (await get("/api/overview")).json();
    const writes = async () => {
      for (let step = 1; step <= 12; step++) {
        const memory = await db.memory.put("rail " + step);
        await db.checkpoints.save(session.id, { step, state: { id: memory.id } });
      }
    };
    const reads = async () => {
      for (let i = 0; i < 12; i++) assert.equal((await overview()).allowWrite, false);
    };
    await Promise.all([writes(), reads()]);
    assert.equal((await overview()).counts.memories, 12);
    assert.equal((await db.checkpoints.list(session.id)).length, 12);
    async function compareStream(response, expected) {
      let pending = "";
      let index = 0;
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const frames = (pending + chunk).split("\n\n");
        pending = frames.pop();
        for (const frame of frames) {
          const lines = frame.split("\n");
          const data = lines.find(line => line.startsWith("data: "));
          if (!data) continue;
          const cursor = lines.find(line => line.startsWith("id: "))?.slice(4);
          const entry = expected[index++];
          assert.match(cursor, /^\d+:\d+$/);
          assert.equal(Number(cursor.split(":")[1]), entry.id);
          const event = JSON.parse(data.slice(6));
          assert.deepEqual(event, {
            id: entry.id, namespace: entry.namespace, operation: entry.operation,
            target_id: entry.targetId, detail_json: JSON.stringify(entry.detail),
            duration_ms: entry.durationMs, created_at: entry.createdAt,
          });
          if (index === expected.length) return cursor;
        }
      }
      assert.fail("Studio stream ended before the durable audit log");
    }
    const durable = await db.audit.list({ afterId: 0 });
    assert.deepEqual(durable.map(e => e.operation), [
      "session.create", ...Array.from({ length: 12 }, () => ["memory.put", "checkpoint.save"]).flat(),
    ]);
    const cursor = await compareStream(stream, durable);
    // Write while disconnected. The generation-qualified header overrides the stale URL cursor.
    await db.namespaces.delete("default");
    const next = await db.audit.list({ afterId: durable.at(-1).id });
    assert.deepEqual(next.map(e => e.operation), ["namespace.delete"]);
    const resumed = await get("/api/audit/stream?afterId=0", { "Last-Event-ID": cursor });
    const last = await compareStream(resumed, next);
    assert.equal(last.split(":")[0], cursor.split(":")[0]);
  } finally {
    child.kill("SIGTERM");
    await exited;
    signal.removeEventListener("abort", stop);
    await db.close();
  }
  // Only the initial browser bootstrap URL may contain the session token.
  assert.ok(!stdout.slice(stdout.indexOf("\n") + 1).includes(token) && !stderr.includes(token),
    "Studio repeated the session token in logs");
  assert.ok(!(stdout + stderr).includes(key.toString("hex")), "Studio logged the vault key");
});

test("encrypted blobs reject a changed byte, swapped chunks and truncation", async t => {
  const { db, path } = await fixture(t);
  try {
    const payload = randomBytes(2 * 65536);
    const { blobId } = await db.blobs.put(payload, { compress: false });
    const file = blobFile(path, blobId);
    const raw = readFileSync(file);
    // v1 has a 30-byte header followed by length-prefixed authenticated chunks.
    const split = 30 + 4 + raw.readUInt32LE(30);
    assert.equal(split - 30, raw.length - split);
    const flipped = Buffer.from(raw);
    flipped[34] ^= 1;
    const swapped = Buffer.concat([raw.subarray(0, 30), raw.subarray(split), raw.subarray(30, split)]);
    for (const damaged of [flipped, swapped, raw.subarray(0, -1)]) {
      writeFileSync(file, damaged);
      await assert.rejects(db.blobs.get(blobId), hasCode("BLOB_CORRUPTED"));
    }
    writeFileSync(file, raw);
    assert.deepEqual(Buffer.from(await db.blobs.get(blobId)), payload);
  } finally {
    await db.close();
  }
});

test("release addon fits 8 MiB and SDK ships no development tools or model weights", t => {
  execFileSync(process.execPath, [join(root, "scripts/check-native-size.mjs")], { stdio: "inherit" });
  const cwd = join(root, "packages/sdk");
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--offline", "--ignore-scripts"], {
    cwd, encoding: "utf8", shell: process.platform === "win32", env: { ...process.env, npm_config_cache: tempDir(t) },
  }));
  assert.ok(pack.files.some(file => file.path === "dist/index.js"));
  for (const { path } of pack.files) {
    assert.match(path, /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts)(\.map)?)$/);
    assert.doesNotMatch(path, /(^|\/)(cli|studio)(\/|\.)/);
    assert.doesNotMatch(readFileSync(join(cwd, path), "utf8"), /@locus\/(cli|studio)\b/);
  }
  for (const group of [pkg.dependencies, pkg.optionalDependencies, pkg.peerDependencies]) {
    for (const name of Object.keys(group ?? {})) {
      assert.match(name, /^@locus\/core-(darwin|linux|win32)-/, "Unexpected SDK runtime dependency");
    }
  }
});

test("Node quickstart runs in a fresh process with no daemon", () => {
  execFileSync(process.execPath, [join(root, "examples/quickstart-node/index.mjs")], {
    stdio: "inherit", timeout: 15000,
  });
});
