import assert from "node:assert/strict";
import { runOwned } from "../local-model/lifecycle.mjs";
import { setTimeout as sleep } from "node:timers/promises";

export const MiB = 1024 ** 2;
export const profiles = {
  pr: { records: 128, rounds: 16, reopens: 12, timeoutMs: 60000 },
  release: { records: 5000, rounds: 128, reopens: 60, timeoutMs: 300000 },
};

export function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

export function limitsFor(target) {
  return {
    nativeBytes: 8 * MiB, emptyBytes: MiB, diskBytes: 75 * MiB, walBytes: 32 * MiB,
    coldMs: 5000, p50: 500, p95: 1500, p99: 3000, delayP99: 500,
    peakRss: 256 * MiB, idleGrowth: 30 * MiB, lockMs: 2000,
    [target?.startsWith("win32-") ? "handleGrowth" : "descriptors"]: 128,
  };
}

export function check(report, baseline) {
  const { metrics, settings, windows } = report;
  const windowsHost = settings.target?.startsWith("win32-");
  const limits = limitsFor(settings.target);
  for (const [key, max] of Object.entries(limits)) {
    assert.ok(Number.isFinite(metrics[key]) && metrics[key] <= max, `${key}=${metrics[key]} exceeds ${max}`);
  }
  assert.ok(metrics.opsPerSecond >= 5, "throughput below 5 ops/s");
  assert.equal(metrics.samples, settings.rounds * 8);
  assert.equal(windows.length, 4);
  for (const [name, allowance] of [["rss", 8 * MiB], [windowsHost ? "handles" : "fds", 2]]) {
    assert.ok(windows.every(sample => Number.isFinite(sample[name])), "Missing " + name);
    const sustained = windows.slice(1).every((sample, i) => sample[name] > windows[i][name]);
    assert.ok(!sustained || windows.at(-1)[name] - windows[0][name] <= allowance, `sustained ${name} leak`);
  }
  if (!baseline) return;
  assert.equal(baseline.passed, true, "baseline did not pass");
  assert.deepEqual(baseline.settings, settings, "incompatible baseline profile");
  for (const key of Object.keys(limits)) {
    const floor = ["p50", "p95", "p99", "delayP99", "coldMs"].includes(key) ? 25
      : ["peakRss", "idleGrowth"].includes(key) ? 8 * MiB : 0;
    assert.ok(metrics[key] <= baseline.metrics[key] * 1.5 + floor, `${key} regression`);
  }
  assert.ok(metrics.opsPerSecond >= baseline.metrics.opsPerSecond * 0.6, "throughput regression");
}

// The background workload is outside the dedicated test runtime. Reconcile both.
export async function simulatePressure() {
  const results = [];
  const job = { model: "stress:one", weightsMiB: 320, kvMiB: 128, overheadMiB: 64 };
  for (let cycle = 0; cycle < 3; cycle++) {
    for (const scenario of ["success", "timeout", "interrupt", "pressure", "capacity"]) {
      const instances = new Set(["existing"]);
      const snapshot = () => {
        const loaded = instances.has(job.model);
        const free = (scenario === "capacity" ? 256 : 768) - (loaded ? 512 : 0);
        return { free, pressure: scenario === "pressure" || loaded ? "high" : "normal", instances: [...instances] };
      };
      const runtime = {
        memory: snapshot,
        inventory: () => [...instances].filter(name => name !== "existing"),
        start() {}, close() {}, installed: () => 320, cleanupMs: 100,
        stop: name => instances.delete(name),
        async invoke() {
          instances.add(job.model);
          if (scenario === "success") return scenario;
          const signal = scenario === "timeout" ? AbortSignal.timeout(1) : AbortSignal.abort();
          await sleep(1000, null, { signal });
          assert.fail("workload did not abort");
        },
      };
      const report = {};
      let outcome;
      try {
        const response = await runOwned(runtime, job, new AbortController().signal, report);
        outcome = response.deferred ? "deferred" : response.result;
      } catch (error) {
        if (error.name !== "AbortError" || !["timeout", "interrupt"].includes(scenario)) throw error;
        outcome = scenario;
      }
      assert.equal(outcome, ["pressure", "capacity"].includes(scenario) ? "deferred" : scenario);
      assert.deepEqual(snapshot(), report.before, "runtime ownership or pressure changed");
      results.push({ cycle, scenario, before: report.before, peak: report.peak ?? report.before, after: snapshot(), outcome });
    }
  }
  return results;
}
