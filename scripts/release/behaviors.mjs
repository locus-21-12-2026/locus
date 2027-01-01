import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Keep the required probes independent of the inventory. Removing a mapping
// must not silently remove the corresponding check from release qualification.
export const behaviors = [
  ["vault", "openReadOnlyLocus", "encrypted read returns saved memory"],
  ["memory", "LocusClient.memory.update", "update persists replacement fields"],
  ["blobs", "LocusClient.blobs.get", "restored blob returns original bytes"],
  ["sessions", "LocusClient.checkpoints.load", "interrupted save preserves checkpoint"],
  ["SQL", "LocusClient.sql.transaction", "commit succeeds after interrupted transaction"],
  ["audit", "LocusClient.audit.list", "audit history survives reopen"],
].map(([probe, feature, id]) => ({ probe, file: probe.toLowerCase() + ".mjs", feature, id }));

export function behaviorName(manager, { feature, id }) {
  return manager + " " + feature + " – " + id;
}

export function verifyBehavior(cwd, { file, id }) {
  const receipt = readFileSync(join(cwd, file + ".passed"), "utf8");
  assert.equal(receipt, id, "Unexpected assertion result for " + file);
}
