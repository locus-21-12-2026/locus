// No close or rollback. The parent checks both sides of the commit boundary.
import { createLocus } from "../../packages/sdk/dist/index.js";
import { writeSync } from "node:fs";
import { configFor } from "./fixture.mjs";

const [, , path, boundary, session, parentCheckpointId, next] = process.argv;
const db = await createLocus(configFor(path, Buffer.from(process.env.STRESS_KEY, "hex")));
const text = boundary === "before" ? "stress 42" : "stress 43";
const memory = await db.memory.put(text);
const blob = await db.blobs.put(Buffer.from(text));
const step = Number(next);
const checkpoint = await db.checkpoints.save(session, { step, parentCheckpointId, state: { step } });
writeSync(1, JSON.stringify({ memory: memory.id, blob: blob.blobId, checkpoint: checkpoint.id }));
await db.sql.transaction(async tx => {
  await tx.exec("INSERT INTO ledger VALUES (?, ?)", [-1, boundary]);
  if (boundary === "before") process.exit(66);
});
process.exit(67);
