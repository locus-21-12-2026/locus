import assert from "node:assert/strict";
import { test } from "node:test";
import { profileSettings, selectBaseline, summarize } from "./stress/baseline.mjs";
import { readFileSync } from "node:fs";
import { check, MiB, percentile, simulatePressure } from "./stress/policy.mjs";

function fixture() {
  return {
    passed: true, settings: { rounds: 16, seed: 66001 },
    metrics: {
      samples: 128, nativeBytes: 5 * MiB, emptyBytes: 200000, diskBytes: 4 * MiB,
      walBytes: 3 * MiB, coldMs: 100, p50: 10, p95: 15, p99: 20, delayP99: 12,
      peakRss: 100 * MiB, idleGrowth: 0, descriptors: 12, lockMs: 120, opsPerSecond: 400,
    },
    windows: Array.from({ length: 4 }, () => ({ rss: 80 * MiB, fds: 12 })),
  };
}

test("stress reports fail on budgets, insufficient samples, sustained leaks and incompatible baselines", () => {
  const report = fixture();
  check(report, fixture());
  assert.equal(percentile([9, 2, 4, 1], 0.5), 2);
  for (const [key, value] of Object.entries({
    nativeBytes: 8 * MiB + 1, diskBytes: 76 * MiB, p99: 56, samples: 1, opsPerSecond: 200,
  })) {
    const bad = fixture();
    bad.metrics[key] = value;
    assert.throws(() => check(bad, report), assert.AssertionError);
  }
  for (const [key, step] of [["fds", 1], ["rss", 3 * MiB]]) {
    const bad = fixture();
    bad.windows.forEach((sample, i) => { sample[key] += step * i; });
    assert.throws(() => check(bad), /sustained/);
  }
  assert.throws(() => check(report, { ...fixture(), passed: false }), /did not pass/);
  assert.throws(() => check(report, { ...fixture(), settings: { seed: 42 } }), /incompatible/);
});

test("Windows stress enforces handle growth and sustained leaks independently of Unix descriptors", () => {
  const report = fixture();
  report.settings.target = "win32-x64";
  delete report.metrics.descriptors;
  report.metrics.handleGrowth = 25;
  report.windows = report.windows.map(({ rss }) => ({ rss, handles: 240 }));
  check(report);
  report.metrics.handleGrowth = 129;
  assert.throws(() => check(report), /handleGrowth/);
  report.metrics.handleGrowth = 25;
  report.windows.forEach((sample, i) => { sample.handles += i; });
  assert.throws(() => check(report), /sustained handles/);
  delete report.windows[2].handles;
  assert.throws(() => check(report), /Missing handles/);
});

test("simulated pressure defers workloads and restores headroom after every run", async () => {
  const runs = await simulatePressure();
  assert.equal(runs.filter(r => r.outcome === "deferred").length, 6);
  for (const sample of runs) {
    assert.deepEqual(sample.after, sample.before);
    assert.equal(sample.peak.instances.length, sample.outcome === "deferred" ? 1 : 2);
  }
});

function calibration() {
  const settings = profileSettings("release", {
    target: "darwin-arm64", node: "v24.0.0", cpu: "Apple M1", cores: 8, memory: 8192 * MiB,
  });
  return [20, 21, 18, 23, 19].map(p99 => {
    const report = fixture();
    report.settings = { ...settings };
    report.commit = "a".repeat(40);
    report.command = "private path";
    Object.assign(report.metrics, { samples: 1024, p99, extra: "private metric" });
    return report;
  });
}

test("promotion uses per-metric medians and omits private report fields", () => {
  const reports = calibration();
  reports[0].metrics.p50 = 14;
  const result = summarize(reports);
  assert.equal(result.runs, 5);
  assert.equal(result.metrics.p99, 20);
  assert.equal(result.metrics.p50, 10);
  assert.doesNotMatch(JSON.stringify(result), /private|windows|command/);
  assert.throws(() => summarize(reports.slice(1)), /five consecutive/);
  assert.throws(() => summarize(Array(5).fill(reports[0])), /duplicate measurement/);
  for (const mutate of [
    r => { r.passed = false; },
    r => { r.commit = "b".repeat(40); },
    r => { r.settings.node = "v26.0.0"; },
    r => { r.metrics.samples--; },
    r => { r.metrics.p99 = 70; }, // Inside absolute limits, outside the cohort.
    r => { r.metrics.opsPerSecond = Infinity; },
  ]) {
    const cohort = calibration();
    mutate(cohort[2]);
    assert.throws(() => summarize(cohort), assert.AssertionError);
  }
});

test("unmatched machines retain absolute gates and explicit comparisons fail closed", () => {
  const baseline = summarize(calibration());
  assert.throws(() => selectBaseline(baseline.settings, { ...baseline, passed: false }), /did not pass/);
  assert.throws(() => selectBaseline(baseline.settings, { ...baseline, metrics: {} }), /invalid baseline/);
  for (const [key, value] of Object.entries({
    target: "linux-x64", cpu: "Apple M2", cores: 10, memory: 4096 * MiB, node: "v24.1.0",
    workers: 2, seed: 42, workload: 2, profile: "pr", rounds: 64,
  })) {
    const report = calibration()[0];
    report.settings[key] = value;
    const selected = selectBaseline(report.settings, baseline);
    assert.equal(selected, null, key);
    assert.throws(() => selectBaseline(report.settings, baseline, true), /incompatible/);
    report.metrics.p99 = 3001;
    assert.throws(() => check(report, selected), /p99/);
  }
});

for (const target of ["darwin-arm64", "linux-x64"]) {
  test(target + " reviewed release baseline rejects a throughput regression within absolute limits", () => {
    const baseline = JSON.parse(readFileSync(new URL("./stress/baselines/" + target + "-release.json", import.meta.url)));
    assert.equal(baseline.settings.target, target);
    assert.equal(baseline.runs, 5);
    const settings = profileSettings("release", baseline.settings);
    if (target === "linux-x64") {
      assert.ok(settings.orbHostCpu);
      assert.equal(selectBaseline({ ...settings, orbHostCpu: "other" }, baseline), null);
      assert.equal(selectBaseline(profileSettings("release", { ...settings, orbHostCpu: undefined }), baseline), null);
    }
    const selected = selectBaseline(settings, baseline);
    assert.ok(selected);
    const report = { ...fixture(), settings, metrics: { ...baseline.metrics, samples: settings.rounds * 8 } };
    check(report, selected);
    report.metrics.opsPerSecond *= 0.5;
    check(report);
    assert.throws(() => check(report, selected), /throughput regression/);
  });
}
