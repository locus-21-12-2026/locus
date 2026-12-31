import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { plans, verifyAgent } from "../../tests/agents/contract.mjs";
import { stageAgents } from "../release/stage.mjs";
import { inventory } from "../release/evidence.mjs";
import { artifacts, host } from "../release/packages.mjs";
import { models, nomic } from "./models.mjs";

const mode = process.argv[2];
if (process.argv.length !== 3 || !["--live", "--fixture"].includes(mode)) {
  throw new Error("Choose pnpm test:ollama --fixture or explicitly opt in with --live");
}
const live = mode === "--live";
const packages = artifacts([host]);
const root = mkdtempSync(join(tmpdir(), "locus-ollama-"));
const report = {
  mode, live: live ? "pending" : "not run", host, node: process.version, seed: 51,
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  artifacts: inventory(packages), models, nomic, thresholds: { toolAccuracy: 0.9, recallAt5: 0.95 }, trials: [],
};
const output = "target/ollama-" + mode.slice(2) + ".json";
let worker;
let interrupted = false;
for (const event of ["SIGINT", "SIGTERM"]) process.on(event, () => {
  interrupted = true;
  worker?.kill("SIGTERM");
});

async function trial(index, repeat) {
  const cwd = join(root, index + "-" + repeat);
  mkdirSync(cwd);
  writeFileSync(join(cwd, "key"), randomBytes(32), { mode: 0o600 });
  const entry = { model: models[index].model, repeat, status: "failed", trace: [] };
  report.trials.push(entry);
  try {
    for (const phase of Object.keys(plans)) {
      assert.ok(!interrupted);
      worker = spawn(process.execPath, [join(root, "agent/worker.mjs"), phase,
        new URL("./adapter.mjs", import.meta.url).href, "ollama", mode, String(index)], {
        cwd, stdio: ["ignore", "ignore", live ? "ignore" : "inherit"], env: { PATH: process.env.PATH, HOME: live ? process.env.HOME : root },
      });
      const [code] = await once(worker, "close");
      worker = undefined;
      assert.equal(code, phase === "learn" ? 50 : 0, "Ollama phase failed: " + phase);
      const receipt = JSON.parse(readFileSync(join(cwd, phase + ".json")));
      entry.trace.push(...receipt.steps);
    }
    verifyAgent(entry.trace, "ollama");
  } finally {
    const path = join(cwd, "metrics.jsonl");
    entry.samples = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(row => JSON.parse(row)) : [];
    const deferred = entry.samples.find(row => row.deferred && !row.fault);
    if (deferred && !interrupted) {
      entry.status = "deferred";
      entry.reason = deferred.deferred;
    }
    const calls = entry.samples.filter(row => row.attempt === 1);
    const queries = entry.samples.filter(row => row.label && row.expected);
    entry.toolAccuracy = calls.length ? calls.filter(row => row.correct).length / calls.length : null;
    entry.recallAt5 = queries.length ? queries.filter(row => row.rank > 0 && row.rank <= 5).length / queries.length : null;
  }
  const steps = Object.values(plans).flat();
  assert.equal(entry.samples.filter(s => s.attempt === 1).length, steps.filter(s => !s.reject).length);
  assert.equal(entry.samples.filter(s => s.label && s.expected).length, steps.filter(s => s.answer).length);
  assert.ok(entry.toolAccuracy >= report.thresholds.toolAccuracy);
  assert.ok(entry.recallAt5 >= report.thresholds.recallAt5);
  entry.status = "passed";
}

try {
  writeFileSync(join(root, "package.json"), '{"private":true}');
  execFileSync("npm", ["install", "--cache", join(root, "cache"), "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    ...packages.map(pkg => resolve(pkg.path))], {
    cwd: root, stdio: "inherit", env: { HOME: root, PATH: process.env.PATH, npm_config_update_notifier: "false" },
  });
  stageAgents(root);
  for (const index of models.keys()) {
    for (const repeat of [1, 2]) {
      await trial(index, repeat).catch(error => {
        if (report.trials.at(-1)?.status !== "deferred") throw error;
      });
      const result = report.trials.at(-1);
      console.log(mode, result.model, repeat, result.status, result.toolAccuracy, result.recallAt5);
      if (result.status === "deferred") break;
    }
  }
  assert.ok(!interrupted);
  report.status = report.trials.every(t => t.status === "passed") ? "passed" : "deferred";
  if (report.status === "deferred") process.exitCode = 2;
} finally {
  report.status ??= "failed";
  if (live) report.live = report.status;
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  rmSync(root, { recursive: true, force: true });
  console.log("Ollama report", output);
}
