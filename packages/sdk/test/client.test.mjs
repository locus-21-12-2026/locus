import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocusError, createLocus, openReadOnlyLocus } from "../dist/index.js";

function makeMockEmbedder(dim = 4, modelId = "mock-embed-v1") {
  const calls = [];
  return {
    modelId,
    dimensions: dim,
    calls,
    async embed(texts) {
      calls.push(texts);
      return texts.map((text) => {
        const vec = new Array(dim).fill(0);
        const lower = text.toLowerCase();
        if (lower.includes("rust") || lower.includes("sqlite")) vec[0] = 1;
        if (lower.includes("blob") || lower.includes("encrypt")) vec[1] = 1;
        if (lower.includes("checkpoint") || lower.includes("session")) vec[2] = 1;
        if (vec.every((x) => x === 0)) vec[dim - 1] = 1;
        return vec;
      });
    },
  };
}

function assertLocusError(code) {
  return (err) => {
    assert.ok(err instanceof LocusError, `Expected LocusError, got ${err}`);
    assert.equal(err.code, code, `Expected ${code}, got ${err.code}: ${err.message}`);
    return true;
  };
}

test("full encrypted vault lifecycle with mock embedder, custom chunker, audit tail, and read-only inspection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-sdk-client-"));
  const key = new Uint8Array(32).fill(0x55);
  const embedder = makeMockEmbedder(4);
  const chunkerCalls = [];

  try {
    const locus = await createLocus({
      path: dir,
      namespace: "work",
      encryption: { key },
      embedder,
      chunking: async (text) => {
        chunkerCalls.push(text);
        return text.split(" || ").filter(Boolean);
      },
      audit: true,
    });

    // 1. Audit tail starts before mutations
    const tailed = [];
    const unsubscribe = locus.audit.tail({
      intervalMs: 25,
      onEntry: (entry) => tailed.push(entry),
    });

    // 2. Memory CRUD + hybrid search + putMany
    const marker = "LOCUS_SDK_SECRET_MARKER";
    const m1 = await locus.memory.put(
      `${marker} rust sqlite vector search || companion details`,
      { tags: ["rust", "db"], source: "notes", metadata: { rank: 1 } }
    );
    assert.equal(m1.chunkCount, 2);
    assert.deepEqual(m1.tags, ["rust", "db"]);
    assert.deepEqual(m1.metadata, { rank: 1 });
    assert.equal(chunkerCalls.length, 1);
    assert.equal(embedder.calls.length, 1);

    const batch = await locus.memory.putMany([
      { content: "encrypted blob storage note", tags: ["blobs"] },
      { content: "agent session checkpointing note", namespace: "temp", tags: ["state"] },
    ]);
    assert.equal(batch.length, 2);

    const fetched = await locus.memory.get(m1.id);
    assert.equal(fetched?.id, m1.id);

    const hits = await locus.memory.search("sqlite", { namespace: "work", k: 5 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].id, m1.id);
    assert.ok(typeof hits[0].score === "number" && hits[0].score > 0);
    assert.ok(hits[0].vectorScore !== null);
    assert.ok(hits[0].ftsScore !== null);

    const updated = await locus.memory.update(m1.id, {
      content: "updated rust sqlite guide",
      tags: ["rust", "updated"],
      source: null,
      expiresAt: null,
    });
    assert.equal(updated.chunkCount, 1);
    assert.equal(updated.source, null);
    assert.equal(updated.expiresAt, null);
    assert.deepEqual(updated.tags, ["rust", "updated"]);

    const listed = await locus.memory.list({ namespace: "work" });
    assert.equal(listed.length, 2);
    assert.equal(await locus.memory.delete(batch[0].id), true);
    assert.equal(await locus.memory.get(batch[0].id), null);

    // 3. Blobs CRUD + tamper detection -> BLOB_CORRUPTED
    const payload = new TextEncoder().encode("secret-sdk-blob-bytes");
    const blob = await locus.blobs.put(payload, {
      mime: "text/plain",
      metadata: { label: "doc" },
    });
    assert.deepEqual(await locus.blobs.get(blob.blobId), payload);
    assert.equal((await locus.blobs.stat(blob.blobId))?.blobId, blob.blobId);
    assert.equal((await locus.blobs.list({ namespace: "work" })).length, 1);

    // Corrupt a byte in the .lblob file on disk
    const blobPath = join(dir, "blobs", blob.blobId.slice(0, 2), blob.blobId.slice(2, 4), `${blob.blobId}.lblob`);
    const rawBlob = readFileSync(blobPath);
    rawBlob[rawBlob.length - 1] ^= 0xff;
    writeFileSync(blobPath, rawBlob);
    await assert.rejects(() => locus.blobs.get(blob.blobId), assertLocusError("BLOB_CORRUPTED"));
    assert.equal(await locus.blobs.delete(blob.blobId), true);

    // 4. Sessions & checkpoints & fork
    const session = await locus.sessions.create({ title: "Main", metadata: { agent: "demo" } });
    assert.equal((await locus.sessions.get(session.id))?.title, "Main");
    assert.equal((await locus.sessions.list({ namespace: "work" })).length, 1);

    const cp = await locus.checkpoints.save(session.id, {
      step: 1,
      state: { messages: ["hi"], ok: true },
    });
    const loaded = await locus.checkpoints.load(session.id);
    assert.equal(loaded?.id, cp.id);
    assert.deepEqual(loaded?.state, { messages: ["hi"], ok: true });
    assert.equal((await locus.checkpoints.list(session.id)).length, 1);

    const forked = await locus.checkpoints.fork(cp.id, { title: "Branch" });
    assert.equal(forked.checkpoint.parentCheckpointId, cp.id);
    assert.equal(forked.session.title, "Branch");

    // 5. SQL query / exec / transaction commit & rollback + 64-bit BigInt
    await locus.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
    const bigId = 9007199254740993n;
    const txRes = await locus.sql.transaction(async (tx) => {
      const ins = await tx.exec("INSERT INTO items(id, label) VALUES (?, ?)", [bigId, "kept"]);
      assert.equal(ins.lastInsertRowid, bigId);
      return await tx.query("SELECT id, label FROM items WHERE id = ?", [bigId]);
    });
    assert.equal(txRes.length, 1);
    assert.equal(txRes[0].id, bigId);
    assert.equal(txRes[0].label, "kept");

    await assert.rejects(
      () =>
        locus.sql.transaction(async (tx) => {
          await tx.exec("INSERT INTO items(id, label) VALUES (?, ?)", [42, "rolled-back"]);
          throw new Error("boom");
        }),
      /boom/
    );
    const items = await locus.sql.query("SELECT id FROM items ORDER BY id ASC");
    assert.equal(items.length, 1);

    // 6. Namespaces & delete
    const namespaces = await locus.namespaces.list();
    assert.ok(namespaces.some((n) => n.name === "work"));
    assert.ok(namespaces.some((n) => n.name === "temp"));
    const stats = await locus.namespaces.stats("work");
    assert.equal(stats.memoryCount, 1);
    assert.equal(stats.sessionCount, 2);
    await locus.namespaces.delete("temp");
    assert.ok(!(await locus.namespaces.list()).some((n) => n.name === "temp"));

    // 7. Audit list & tail
    const auditEntries = await locus.audit.list({ limit: 50 });
    assert.ok(auditEntries.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(tailed.length > 0, "audit.tail should deliver new entries");
    unsubscribe();
    const countAfterUnsub = tailed.length;
    await locus.memory.put("after unsubscribe", { tags: ["quiet"] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(tailed.length, countAfterUnsub, "audit.tail should stop after unsubscribe");

    // 8. Concurrent ReadOnlyLocus inspection
    const ro = await openReadOnlyLocus({ path: dir, encryption: { key } });
    const overview = await ro.overview();
    assert.equal(overview.encrypted, true);
    assert.equal(overview.memoryCount, 2);
    const tables = await ro.tables();
    assert.ok(tables.some((t) => t.name === "items"));
    assert.equal((await ro.sql.query("SELECT count(*) AS n FROM items"))[0].n, 1);
    await assert.rejects(() => ro.sql.query("DELETE FROM items"), assertLocusError("SQL_ERROR"));
    await ro.close();
    await assert.rejects(() => ro.overview(), assertLocusError("VAULT_CLOSED"));

    await locus.close();

    // Verify encrypted vault.db contains no plaintext marker
    const rawDb = readFileSync(join(dir, "vault.db"));
    assert.equal(rawDb.includes(Buffer.from(marker)), false, "plaintext marker leaked into vault.db");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LocusError contract codes across invalid keys, dimensions, missing entities, SQL, and close", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-sdk-errors-"));
  const goodKey = new Uint8Array(32).fill(0x11);
  const wrongKey = new Uint8Array(32).fill(0x22);

  try {
    // Bad key length -> ENCRYPTION_KEY_INVALID
    await assert.rejects(
      () => createLocus({ path: dir, encryption: { key: new Uint8Array(16) } }),
      assertLocusError("ENCRYPTION_KEY_INVALID")
    );

    const locus = await createLocus({
      path: dir,
      namespace: "ns",
      encryption: { key: goodKey },
      embedder: makeMockEmbedder(4, "m4"),
    });

    await locus.memory.put("rust engine memory");

    // Missing namespace -> NAMESPACE_NOT_FOUND
    await assert.rejects(
      () => locus.namespaces.stats("does-not-exist"),
      assertLocusError("NAMESPACE_NOT_FOUND")
    );

    // Missing memory on update -> MEMORY_NOT_FOUND
    await assert.rejects(
      () => locus.memory.update("missing-id", { tags: ["x"] }),
      assertLocusError("MEMORY_NOT_FOUND")
    );

    // Invalid SQL -> SQL_ERROR
    await assert.rejects(
      () => locus.sql.query("SELECT * FROM no_such_table"),
      assertLocusError("SQL_ERROR")
    );

    await locus.close();

    // Post-close -> VAULT_CLOSED
    await assert.rejects(() => locus.memory.get("any"), assertLocusError("VAULT_CLOSED"));
    await assert.rejects(() => locus.sql.query("SELECT 1"), assertLocusError("VAULT_CLOSED"));

    // Wrong key on existing vault -> ENCRYPTION_KEY_INVALID
    await assert.rejects(
      () => createLocus({ path: dir, encryption: { key: wrongKey } }),
      assertLocusError("ENCRYPTION_KEY_INVALID")
    );

    // Dimension mismatch -> EMBEDDING_DIMENSION_MISMATCH
    const mismatchLocus = await createLocus({
      path: dir,
      namespace: "ns",
      encryption: { key: goodKey },
      embedder: makeMockEmbedder(8, "m8"),
    });
    await assert.rejects(
      () => mismatchLocus.memory.put("wrong vector dims"),
      assertLocusError("EMBEDDING_DIMENSION_MISMATCH")
    );
    await mismatchLocus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FTS5-only mode works when no embedder is configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-sdk-fts-"));
  const key = new Uint8Array(32).fill(0x77);

  try {
    const locus = await createLocus({
      path: dir,
      encryption: { key },
    });
    const m = await locus.memory.put("local first encrypted search engine");
    const hits = await locus.memory.search("encrypted");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, m.id);
    assert.equal(hits[0].vectorScore, null);
    assert.ok(hits[0].ftsScore !== null);
    await locus.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vector search rejects same-dimension embedding model mismatch on both read/write and read-only clients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "locus-sdk-model-mismatch-"));
  const key = new Uint8Array(32).fill(0x88);

  try {
    const writer = await createLocus({
      path: dir,
      namespace: "docs",
      encryption: { key },
      embedder: makeMockEmbedder(4, "mock-model-a"),
    });
    await writer.memory.put("rust encrypted vector index");
    await writer.close();

    const wrongModel = makeMockEmbedder(4, "mock-model-b");
    const reopened = await createLocus({
      path: dir,
      namespace: "docs",
      encryption: { key },
      embedder: wrongModel,
    });
    await assert.rejects(
      () => reopened.memory.search("rust", { namespace: "docs" }),
      (err) => {
        assert.ok(err instanceof LocusError);
        assert.equal(err.code, "SQL_ERROR");
        assert.match(err.message, /embedding model mismatch/i);
        return true;
      }
    );
    assert.equal(wrongModel.calls.length, 0, "embedder should not be called on model mismatch");

    // Explicit FTS-only search remains allowed
    const ftsHits = await reopened.memory.search("rust", { namespace: "docs", hybrid: false });
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0].vectorScore, null);
    await reopened.close();

    const roWrongModel = makeMockEmbedder(4, "mock-model-b");
    const ro = await openReadOnlyLocus({
      path: dir,
      encryption: { key },
      embedder: roWrongModel,
    });
    await assert.rejects(
      () => ro.memory.search("rust", { namespace: "docs" }),
      (err) => {
        assert.ok(err instanceof LocusError);
        assert.equal(err.code, "SQL_ERROR");
        assert.match(err.message, /embedding model mismatch/i);
        return true;
      }
    );
    assert.equal(roWrongModel.calls.length, 0);
    await ro.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
