import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { plans, verifyAgent } from "./contract.mjs";

const adapter = process.argv.slice(2);
const name = adapter[1];
const trace = [];
let ids = {};
for (const phase of Object.keys(plans)) {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./worker.mjs", import.meta.url)), phase, ...adapter], {
    input: adapter.length ? "" : JSON.stringify(ids), encoding: "utf8", timeout: 30000, stdio: ["pipe", "ignore", "inherit"],
  });
  // The first writer exits inside a pending SQL transaction without closing Locus.
  assert.equal(child.status, phase === "learn" ? 50 : 0, "Agent phase failed: " + phase);
  const receipt = JSON.parse(readFileSync(phase + ".json", "utf8"));
  trace.push(...receipt.steps);
  ids = receipt.ids;
}
verifyAgent(trace, name);
writeFileSync((name ?? "agent") + "-trace.json", JSON.stringify(trace));
console.log("Scripted replay passed", trace.length, "decisions in", Object.keys(plans).length, "processes");
