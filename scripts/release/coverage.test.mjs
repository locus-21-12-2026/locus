import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inventory, verifyCoverage } from "./coverage.mjs";

const actual = inventory();
const manifest = JSON.parse(readFileSync(new URL("./coverage.json", import.meta.url)));
test("public surfaces have reviewed specifications and executable tests", () => {
  verifyCoverage(actual, manifest);
});
test("release orchestration cannot substitute for a mapped behavioral test", () => {
  const changed = structuredClone(manifest);
  changed.groups[0].tests[0] = "scripts/release/consumer.mjs";
  assert.throws(() => verifyCoverage(actual, changed), { code: "ERR_ASSERTION" });
});
for (const [surface, names] of Object.entries(actual)) {
  test(surface + " rejects an unmapped addition or stale entry", () => {
    for (const changed of [names.concat("newFeature"), names.slice(1)]) {
      assert.throws(() => verifyCoverage({ ...actual, [surface]: changed }, manifest), /Review coverage/);
    }
  });
}

test("a valid but unrelated test file cannot replace a required behavior mapping", () => {
  const changed = structuredClone(manifest);
  const group = changed.groups.find(g => g.tests.includes("tests/consumer/sessions.mjs"));
  group.tests = ["tests/consumer/memory.mjs"];
  assert.throws(() => verifyCoverage(actual, changed), /Missing behavior mapping for LocusClient.checkpoints.load/);
});
