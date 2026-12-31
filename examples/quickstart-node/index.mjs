import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocus, openReadOnlyLocus } from "@locus/sdk";

// A tiny offline example. In an app, use the same embedding model for reads and writes.
const embedder = {
  modelId: "quickstart-topics-v1",
  dimensions: 4,
  async embed(texts) {
    return texts.map(text => [
      Number(/train|rail/i.test(text)), Number(/hotel|stay/i.test(text)),
      Number(/paris/i.test(text)), 1,
    ]);
  },
};

const path = mkdtempSync(join(tmpdir(), "locus-quickstart-"));
// This demo discards the vault. Keep the key in secure storage for a persistent app.
const encryption = { key: randomBytes(32) };
try {
  const db = await createLocus({ path, encryption, embedder, namespace: "travel" });
  try {
    const [train] = await db.memory.putMany([
      { content: "Train to Paris leaves at 09:30.", tags: ["booking"] },
      { content: "Hotel check-in starts at 15:00." },
    ]);
    const [hit] = await db.memory.search("Paris rail", { k: 2 });
    assert.equal(hit.id, train.id);
    console.log("Best match:", hit.content);

    const ticket = new TextEncoder().encode("Coach B, seat 12");
    const { blobId } = await db.blobs.put(ticket, { mime: "text/plain" });
    const session = await db.sessions.create({ title: "Paris trip" });
    const checkpoint = await db.checkpoints.save(session.id, {
      step: 1, state: { memoryId: hit.id, blobId },
    });
    const branch = await db.checkpoints.fork(checkpoint.id, { title: "Alternative trip" });
    assert.equal(branch.checkpoint.parentCheckpointId, checkpoint.id);

    await db.sql.exec("CREATE TABLE trips (city TEXT PRIMARY KEY, session_id TEXT)");
    await db.sql.transaction(async tx => {
      await tx.exec("INSERT INTO trips VALUES (?, ?)", ["Paris", session.id]);
    });
    console.log("Travel memories:", (await db.namespaces.stats("travel")).memoryCount);
    console.log("Audit entries:", (await db.audit.list()).length);
  } finally {
    await db.close();
  }

  // Resume from persisted state using a separate read-only handle.
  const reader = await openReadOnlyLocus({ path, encryption });
  try {
    const [trip] = await reader.sql.query("SELECT session_id FROM trips WHERE city = ?", ["Paris"]);
    const { state } = await reader.checkpoints.load(trip.session_id);
    const seat = new TextDecoder().decode(await reader.blobs.get(state.blobId));
    assert.equal(seat, "Coach B, seat 12");
    console.log("Resumed trip:", (await reader.memory.get(state.memoryId)).content, seat);
  } finally {
    await reader.close();
  }
} finally {
  rmSync(path, { recursive: true, force: true });
}
