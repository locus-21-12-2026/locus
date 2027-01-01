import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";

// Each installer gets a fresh working directory. Only the scenario ID leaves
// the assertion, never vault contents, identifiers or expected values.
export function assertBehavior(id, actual, expected) {
  assert.deepEqual(actual, expected);
  writeFileSync(basename(process.argv[1]) + ".passed", id, { flag: "wx" });
}
