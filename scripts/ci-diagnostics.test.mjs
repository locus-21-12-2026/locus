import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { host, sdk } from "./release/packages.mjs";

const { PNG } = createRequire(new URL("../packages/studio/package.json", import.meta.url))("pngjs");
const collector = fileURLToPath(new URL("./ci-diagnostics.mjs", import.meta.url));
const commit = "a".repeat(40);
const target = process.platform + "-" + process.arch;
const secret = "/Users/private/vault.key?token=synthetic-secret";

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "diagnostic-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (name, data) => writeFileSync(join(cwd, "target", name), data);
  const report = (name, data) => put(name, JSON.stringify({ commit, target: host, node: "v24.1.0", secret, ...data }));
  for (const folder of ["studio-browser", "studio-diffs"]) mkdirSync(join(cwd, "target", folder), { recursive: true });
  function collect(status) {
    const output = join(cwd, status);
    execFileSync(process.execPath, [collector], { cwd, env: { ...process.env, GITHUB_SHA: commit,
      GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", HOST_STATUS: status, RUNNER_TEMP: cwd, GITHUB_OUTPUT: output } });
    const dir = readFileSync(output, "utf8").trim().slice("directory=".length);
    for (const file of readdirSync(dir)) assert.ok(!readFileSync(join(dir, file)).includes(secret));
    return { files: readdirSync(dir).sort(), ...JSON.parse(readFileSync(join(dir, "summary.json"))) };
  }
  return { put, report, collect };
}

test("failed jobs retain only reviewed fields and synthetic PNG pixels", t => {
  const { put, report, collect } = fixture(t);
  report("qualification.json", { target, steps: [
    { command: "test:consumer", status: "failed", ms: 42, error: secret }, { command: secret, status: "passed" },
  ] });
  const artifact = { name: sdk.name, version: sdk.version, integrity: "sha512-" + "a".repeat(86) + "==", archiveBytes: 10 };
  report("consumer-report.json", { checks: [{ name: "retrieval", status: "failed", ms: secret }],
    artifacts: [{ ...artifact, path: secret }, { ...artifact, integrity: secret }] });
  report("consumer-node20-report.json", { commit: "b".repeat(40), checks: [] });
  put("consumer-node22-report.json", secret);
  report("stress-release.json", { settings: { node: "v24.1.0", target, profile: "release", cpu: secret },
    passed: false, metrics: { p95: 17, p99: secret, secret } });
  report("electron.json", { results: [{ version: "44.1.2", phase: "reopen", secret }] });
  const png = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  for (const name of ["studio-browser/views-0.png", "studio-diffs/empty-390-actual.png"]) {
    put(name, png);
  }
  for (const name of ["vault.db", "key", "model.onnx", "studio-browser/token.png", "studio-diffs/private-390-diff.png"]) put(name, secret);
  const result = collect("failure");
  assert.deepEqual(result.files, ["empty-390-actual.png", "summary.json", "views-0.png"]);
  assert.equal(result.commit, commit);
  assert.equal(result.attempt, "2");
  assert.equal(result.target, host);
  assert.deepEqual(result.reports["qualification.json"].steps, [{ command: "test:consumer", status: "failed", ms: 42 }]);
  assert.deepEqual(result.reports["consumer-report.json"].artifacts, [artifact]);
  assert.deepEqual(result.reports["stress-release.json"].metrics, { p95: 17 });
  assert.equal(result.reports["electron.json"].results[0].phase, "reopen");
  assert.deepEqual(result.unavailable, [20, 22, 26].map(n => "consumer-node" + n + "-report.json"));
  assert.deepEqual(collect("success").files, ["summary.json"]);
});

test("early failure retains runtime metadata even without reports or valid screenshots", t => {
  const { put, collect } = fixture(t);
  put("studio-browser/sessions-0.png", secret);
  const result = collect("failure");
  assert.deepEqual(result.files, ["summary.json"]);
  assert.equal(result.collectorNode, process.version);
  assert.equal(result.status, "failure");
  assert.deepEqual(result.reports, {});
  assert.ok(result.unavailable.includes("qualification.json"));
});
