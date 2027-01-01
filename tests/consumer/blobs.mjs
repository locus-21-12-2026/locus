// Standalone installed SDK. The consumer harness owns and removes this directory.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLocus, LocusError } from "@locus/sdk";

const path = "blob-vault";
const config = { path, encryption: { key: readFileSync("key") } };
const chunk = 65536;
const marker = "LOC55-private-payload-4829";
const metadata = { label: "LOC55-private-label-9642" };
const mime = "application/x-locus-fixture";
const file = id => join(path, "blobs", id.slice(0, 2), id.slice(2, 4), id + ".lblob");
const random = createHash("shake256", { outputLength: 16 * chunk + 1 }).update("LOC55").digest();
random.write(marker);
const fixtures = [
  ...[0, chunk - 1, chunk, chunk + 1, random.length].map(size => ({
    data: random.subarray(0, size), compress: size === random.length, compressed: false,
  })),
  { data: Buffer.alloc(chunk * 8, marker), compress: true, compressed: true },
  { data: Buffer.alloc(chunk * 8 + 1, marker), compress: false, compressed: false },
];

function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = join(dir, entry.name);
    if (entry.isDirectory()) scan(name);
    else {
      const bytes = readFileSync(name);
      for (const canary of [marker, metadata.label]) assert.ok(!bytes.includes(canary), name);
    }
  }
}

async function missing(blobs, id) {
  assert.equal(await blobs.stat(id), null);
  assert.equal(await blobs.get(id), null);
  assert.equal(await blobs.delete(id), false);
}

const stats = [];
const db = await createLocus(config);
try {
  const { blobs } = db;
  await missing(blobs, "0".repeat(64));
  for (const { data, compress, compressed } of fixtures) {
    const stat = await blobs.put(data, { namespace: "binary", metadata, mime, compress });
    assert.match(stat.blobId, /^[0-9a-f]{64}$/);
    const raw = readFileSync(file(stat.blobId));
    assert.deepEqual(stat, { ...stat, namespace: "binary", mime, metadata,
      sizeBytes: data.length, storedBytes: raw.length });
    assert.equal(raw[5], compressed ? 3 : 1);
    if (compressed) assert.ok(raw.length < data.length);
    else assert.equal(raw.length, 30 + data.length + 20 * Math.ceil(data.length / chunk));
    assert.deepEqual(await blobs.get(stat.blobId), new Uint8Array(data));
    stats.push(stat);
  }
  assert.equal(stats[0].blobId, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
  const all = await blobs.list({ namespace: "binary" });
  assert.deepEqual(new Set(all.map(s => s.blobId)), new Set(stats.map(s => s.blobId)));
  for (let offset = 0; offset <= all.length + 1; offset += 2) {
    assert.deepEqual(await blobs.list({ namespace: "binary", limit: 2, offset }), all.slice(offset, offset + 2));
  }

  const copies = await Promise.all(Array.from({ length: 8 }, () =>
    blobs.put(Buffer.from("abc"), { namespace: "race" })));
  assert.equal(copies[0].blobId, "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85");
  for (const copy of copies) assert.deepEqual(copy, copies[0]);
  assert.deepEqual(await blobs.list({ namespace: "race" }), [copies[0]]);
  assert.deepEqual(await blobs.get(copies[0].blobId), new TextEncoder().encode("abc"));
  assert.ok(await blobs.delete(copies[0].blobId));

  // V1 has a single owner per digest. Exercise both ownership and deletion orders.
  for (const [first, second] of [["red", "blue"], ["blue", "red"]]) {
    const bytes = Buffer.from("shared-" + first);
    const owner = await blobs.put(bytes, { namespace: first, metadata });
    const other = await blobs.put(Buffer.from("other-" + second), { namespace: second });
    const duplicate = await blobs.put(bytes, { namespace: second });
    assert.deepEqual(duplicate, owner);
    assert.deepEqual(await blobs.list({ namespace: second }), [other]);
    const order = first === "red" ? [owner, other] : [other, owner];
    assert.ok(await blobs.delete(order[0].blobId));
    assert.deepEqual(await blobs.get(order[1].blobId), new Uint8Array(first === "red" ? Buffer.from("other-" + second) : bytes));
    assert.ok(await blobs.delete(order[1].blobId));
    await missing(blobs, owner.blobId);
    assert.ok(!existsSync(file(owner.blobId)));
    const revived = await blobs.put(bytes, { namespace: second });
    assert.equal(revived.blobId, owner.blobId);
    assert.equal(revived.namespace, second);
    assert.deepEqual(await blobs.get(revived.blobId), new Uint8Array(bytes));
    assert.ok(await blobs.delete(revived.blobId));
  }
  scan(path);
} finally {
  await db.close();
}

const tmp = join(path, "blobs", ".tmp");
assert.deepEqual(readdirSync(tmp), []);
writeFileSync(join(tmp, "interrupted.tmp"), "partial");
const reopened = await createLocus(config);
try {
  const { blobs } = reopened;
  assert.deepEqual(readdirSync(tmp), []);
  assert.equal((await blobs.list()).length, stats.length);
  for (const [i, stat] of stats.entries()) {
    assert.deepEqual(await blobs.stat(stat.blobId), stat);
    assert.deepEqual(await blobs.get(stat.blobId), new Uint8Array(fixtures[i].data));
  }
  const { blobId } = stats[3];
  const raw = readFileSync(file(blobId));
  const damaged = Buffer.from(raw);
  damaged[damaged.length - 1] ^= 1;
  for (const bad of [damaged, raw.subarray(0, 29), raw.subarray(0, -1)]) {
    writeFileSync(file(blobId), bad);
    await assert.rejects(blobs.get(blobId), e => e instanceof LocusError && e.code === "BLOB_CORRUPTED");
  }
  writeFileSync(file(blobId), raw);
  assertBehavior("restored blob returns original bytes", await blobs.get(blobId), new Uint8Array(fixtures[3].data));
  scan(path);
} finally {
  await reopened.close();
}
