import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { check, limitsFor, percentile, profiles } from "./policy.mjs";

export function profileSettings(profile, { target, node, cpu, cores, memory, orbHostCpu }) {
  const settings = { profile, ...profiles[profile], seed: 66001, workers: 4,
    target, node, cpu, cores, memory, workload: 1 };
  if (target === "linux-x64" && orbHostCpu) settings.orbHostCpu = orbHostCpu;
  return settings;
}

export function selectBaseline(settings, candidate, explicit = false) {
  assert.ok(candidate?.settings && candidate.metrics, "invalid baseline");
  if (!explicit && !isDeepStrictEqual(settings, candidate.settings)) return null;
  assert.deepEqual(candidate.settings, settings, "incompatible baseline profile");
  assert.equal(candidate.passed, true, "baseline did not pass");
  assert.match(candidate.commit, /^[0-9a-f]{40}$/);
  for (const key of [...Object.keys(limitsFor(settings.target)), "opsPerSecond"]) {
    assert.ok(Number.isFinite(candidate.metrics[key]) && candidate.metrics[key] >= 0, "invalid baseline " + key);
  }
  return candidate;
}

// Emit a candidate for review. Never copy paths, logs or runtime snapshots.
export function summarize(reports) {
  assert.equal(reports.length, 5, "expected five consecutive runs");
  const { commit, settings } = reports[0];
  assert.match(commit, /^[0-9a-f]{40}$/);
  const { profile, target, node, cpu, cores, memory, orbHostCpu } = settings;
  assert.equal(profile, "release");
  assert.match(target, /^(darwin-arm64|linux-x64|win32-x64)$/);
  assert.match(node, /^v\d+\.\d+\.\d+$/);
  assert.match(cpu, /^[^\r\n]{1,160}$/);
  assert.ok(Number.isSafeInteger(cores) && cores > 0 && Number.isSafeInteger(memory) && memory > 0);
  const expected = profileSettings(profile, settings);
  if (orbHostCpu !== undefined) {
    assert.equal(target, "linux-x64");
    assert.match(orbHostCpu, /^(?!unknown$)[^\r\n]{1,160}$/);
  }
  const seen = [];
  for (const report of reports) {
    assert.equal(report.passed, true, "failed calibration run");
    assert.equal(report.commit, commit, "mixed commits");
    assert.deepEqual(report.settings, expected, "incompatible calibration settings");
    check(report);
    assert.ok(!seen.some(metrics => isDeepStrictEqual(metrics, report.metrics)), "duplicate measurement");
    seen.push(report.metrics);
  }
  const metrics = {};
  for (const key of [...Object.keys(limitsFor(target)), "opsPerSecond"]) {
    const values = reports.map(report => report.metrics[key]);
    assert.ok(values.every(value => Number.isFinite(value) && value >= 0), key);
    metrics[key] = percentile(values, 0.5);
  }
  const candidate = { commit, settings: expected, passed: true, runs: reports.length, metrics };
  for (const report of reports) check(report, candidate);
  return candidate;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reports = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, "utf8")));
  console.log(JSON.stringify(summarize(reports), null, 2));
}
