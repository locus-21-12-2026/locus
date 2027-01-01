// Two applications share an encrypted vault. Namespaces scope collections,
// while ID lookups and unfiltered audit, session and blob lists span the vault.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { readFileSync } from "node:fs";
import { createLocus, LocusError, openReadOnlyLocus } from "@locus/sdk";

const marker = "LOC61-private-4829";
const config = {
  path: "audit-vault", encryption: { key: readFileSync("key") },
  chunking: text => text.split("|"),
  embedder: { modelId: "fixture-v1", dimensions: 2, async embed(texts) {
    return texts.map(text => [1, Number(text.includes("rail"))]);
  } },
};
const second = { ...config, namespace: "work", quantization: "float32" };
const events = db => db.audit.list({ afterId: 0, limit: 1000 });
const expected = [];
function expectEvent(namespace, operation, targetId) {
  expected.push([namespace, operation, targetId]);
}
const identity = e => [e.namespace, e.operation, e.targetId];

async function stats(db, namespace, memories, chunks, blobs, sessions, quantization) {
  const current = await db.namespaces.stats(namespace);
  assert.deepEqual(current, {
    namespace, memoryCount: memories, chunkCount: chunks, sessionCount: sessions,
    blobCount: blobs.length, blobBytes: blobs.reduce((n, b) => n + b.storedBytes, 0),
    embeddingModel: "fixture-v1", embeddingDim: 2, quantization,
  });
  const [row] = await db.sql.query(`SELECT count(*) AS n, coalesce(sum(stored_bytes),0) AS bytes
    FROM blobs WHERE namespace=? AND deleted_at IS NULL`, [namespace]);
  assert.deepEqual(row, { n: current.blobCount, bytes: current.blobBytes });
}

function tail(db, options, count, failFirst = false) {
  const seen = [];
  const errors = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Timed out waiting for audit entries: " + seen.length));
    }, 5000);
    const stop = db.audit.tail({
      ...options, intervalMs: 10,
      onEntry(entry) {
        seen.push(entry);
        if (failFirst && seen.length === 1) throw new Error("fixture listener");
        if (seen.length === count) {
          stop();
          stop();
          clearTimeout(timer);
          resolve();
        }
      },
      onError(error) { errors.push(error); },
    });
  });
  return { done, seen, errors };
}

const app = await createLocus(config);
const work = await createLocus(second);
let history;
try {
  const keep = await app.memory.put(marker, { metadata: { note: marker } });
  expectEvent("default", "memory.put", keep.id);
  const first = await work.memory.put("rail|route");
  expectEvent("work", "memory.put", first.id);
  const extra = await app.memory.put("notes", { namespace: "work" });
  expectEvent("work", "memory.put", extra.id);
  const personal = await app.blobs.put(Buffer.from(marker));
  expectEvent("default", "blob.put", personal.blobId);
  const shared = await work.blobs.put(Buffer.from("work bytes"));
  expectEvent("work", "blob.put", shared.blobId);
  const session = await work.sessions.create({ title: marker });
  expectEvent("work", "session.create", session.id);
  const cp = await work.checkpoints.save(session.id, { step: 1, state: { marker } });
  expectEvent("work", "checkpoint.save", cp.id);

  const inventory = await app.namespaces.list();
  assert.deepEqual(inventory.map(n => [n.name, n.embeddingModel, n.embeddingDim, n.quantization]),
    [["default", "fixture-v1", 2, "int8"], ["work", "fixture-v1", 2, "float32"]]);
  await stats(app, "default", 1, 1, [personal], 0, "int8");
  await stats(app, "work", 2, 3, [shared], 1, "float32");
  assert.deepEqual(await app.memory.list(), [keep]);
  assert.deepEqual(await app.memory.get(first.id), first);
  const all = await work.memory.list();
  assert.deepEqual(new Set(all.map(m => m.id)), new Set([first.id, extra.id]));
  for (const offset of [0, 1, 2]) {
    assert.deepEqual(await app.memory.list({ namespace: "work", limit: 1, offset }), all.slice(offset, offset + 1));
  }
  assert.deepEqual(await app.sessions.list(), [await work.sessions.get(session.id)]);
  assert.deepEqual(await app.sessions.list({ namespace: "default" }), []);
  assert.equal((await work.blobs.list()).length, 2);
  assert.deepEqual(await work.blobs.list({ namespace: "work" }), [shared]);

  await work.memory.update(first.id, { content: "rail" });
  expectEvent("work", "memory.update", first.id);
  assert.ok(await work.memory.delete(extra.id));
  expectEvent("work", "memory.delete", extra.id);
  await stats(work, "work", 1, 1, [shared], 1, "float32");
  await app.namespaces.delete("work");
  expectEvent("work", "namespace.delete", "work");
  await assert.rejects(work.namespaces.stats("work"), { code: "NAMESPACE_NOT_FOUND" });
  assert.equal(await work.memory.get(first.id), null);
  assert.equal(await work.blobs.stat(shared.blobId), null);
  assert.equal(await work.sessions.get(session.id), null);
  assert.equal(await work.checkpoints.load(session.id), null);
  assert.deepEqual(await app.namespaces.list(), [inventory[0]]);
  assert.deepEqual(await work.memory.get(keep.id), keep);
  assert.deepEqual(await work.blobs.stat(personal.blobId), personal);
  assert.deepEqual((await events(app)).map(identity), expected);

  const silent = await createLocus({ ...config, audit: false });
  try {
    await silent.memory.put(marker, { namespace: "quiet" });
    await silent.namespaces.delete("quiet");
  } finally {
    await silent.close();
  }
  assert.deepEqual((await events(app)).map(identity), expected);
  const cursor = (await events(app)).at(-1).id;
  const options = { afterId: cursor, namespace: "work", operation: "memory.put" };
  const listener = tail(app, options, 101, true);
  const [batch, concurrent] = await Promise.all([
    work.memory.putMany(Array.from({ length: 101 }, (_, i) => ({ content: "recreated " + i }))),
    app.memory.put("personal"),
  ]);
  await listener.done;
  assert.equal(listener.errors.length, 1);
  assert.ok(listener.errors[0] instanceof LocusError);
  assert.equal(listener.errors[0].code, "IO_ERROR");
  const writes = await app.audit.list({ ...options, limit: 200 });
  assert.deepEqual(listener.seen, writes);
  assert.deepEqual(writes.map(e => e.targetId), batch.map(m => m.id));
  const window = await work.audit.list({ afterId: cursor, limit: 200 });
  assert.deepEqual(window.filter(e => e.namespace === "default").map(identity),
    [["default", "memory.put", concurrent.id]]);
  assert.equal(window.length, 102);
  assert.deepEqual(await work.audit.list({ afterId: writes[98].id, namespace: "work", limit: 2 }), writes.slice(99));
  assert.deepEqual(await work.audit.list({ operation: "memory.put", namespace: "work", limit: 2 }),
    writes.slice(-2).reverse());
  const resumed = tail(work, { ...options, afterId: writes.at(-1).id }, 1);
  const last = await work.memory.put("last");
  await resumed.done;
  assert.equal(resumed.seen[0].targetId, last.id);
  assert.deepEqual(resumed.errors, []);
  assert.deepEqual(listener.seen, writes);
  history = await events(app);
  assert.deepEqual(history.slice(expected.length), [...window, ...resumed.seen]);
  assert.deepEqual(await app.audit.list({ afterId: history.at(-1).id }), []);
  assert.ok(!JSON.stringify(history).includes(marker));
  assert.ok(!JSON.stringify(history).includes(config.encryption.key.toString("hex")));
} finally {
  await work.close();
  await app.close();
}

const reopened = await openReadOnlyLocus(config);
try {
  assertBehavior("audit history survives reopen", await events(reopened), history);
  await stats(reopened, "work", 102, 102, [], 0, "float32");
  assert.deepEqual(await reopened.memory.search("rail", { namespace: "work", hybrid: false }), []);
  assert.equal((await reopened.memory.list()).length, 2);
  assert.deepEqual(await events(reopened), history);
} finally {
  await reopened.close();
}
