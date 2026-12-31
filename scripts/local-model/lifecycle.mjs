import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

// Run every teardown step, retaining the original failure as well as cleanup failures.
export async function scoped(work, ...cleanup) {
  const errors = [];
  let result;
  try { result = await work(); } catch (error) { errors.push(error); }
  for (const close of cleanup) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join("; "));
  return result;
}

export async function withAppleSession(helper, use, report) {
  report.residency = "OS-managed";
  let session;
  return scoped(async () => {
    session = await helper.open();
    return use(session);
  }, () => session?.close(), () => helper.exit());
}

export function deferReason(memory, requiredMiB, instances) {
  if (instances.length) return "runtime already occupied";
  if (memory.pressure !== "normal") return "memory pressure";
  if (!(memory.free >= requiredMiB)) return "insufficient headroom";
}

export async function runOwned(runtime, job, signal, report) {
  const { model, weightsMiB, kvMiB, overheadMiB } = job;
  assert.match(model, /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*:[a-zA-Z0-9_.-]+$/);
  for (const amount of [weightsMiB, kvMiB, overheadMiB]) {
    assert.ok(Number.isSafeInteger(amount) && amount > 0, "Specify positive MiB budgets");
  }
  const required = weightsMiB + kvMiB + overheadMiB;
  report.requiredMiB = required;
  report.before = runtime.memory();
  const reason = deferReason(report.before, required, []);
  if (reason) return { deferred: reason };

  let before;
  let requested = false;
  let cleanupStart;
  let sampler;
  const sample = () => {
    const current = runtime.memory();
    if (!report.peak || current.free < report.peak.free) report.peak = current;
  };
  async function release() {
    if (!before) return;
    if (requested) {
      // Stop even if the response failed: the server may have loaded before cancellation.
      const current = await runtime.inventory();
      if (current.includes(model)) await runtime.stop(model);
      const deadline = performance.now() + runtime.cleanupMs;
      while ((await runtime.inventory()).includes(model)) {
        if (performance.now() >= deadline) throw new Error("Owned model still resident");
        await sleep(25);
      }
      requested = false;
    }
  }

  return scoped(async () => {
    signal.throwIfAborted();
    await runtime.start(signal);
    before = await runtime.inventory();
    report.initialInstances = before.length;
    const occupied = deferReason(runtime.memory(), required, before);
    if (occupied) return { deferred: occupied };
    const installed = await runtime.installed(model, job.digest);
    if (!installed || installed > weightsMiB) return { deferred: "missing local weights or weight budget too low" };
    const changed = deferReason(runtime.memory(), required, await runtime.inventory());
    if (changed) return { deferred: changed };
    signal.throwIfAborted();
    requested = true;
    // Sample system headroom, not unrelated process inventories or filesystem cache.
    const measurement = new AbortController();
    sampler = setInterval(() => {
      try { sample(); } catch (error) { measurement.abort(error); }
    }, 250);
    const result = await runtime.invoke(job, AbortSignal.any([signal, measurement.signal]));
    measurement.signal.throwIfAborted();
    const active = await runtime.inventory();
    report.peakInstances = active.length;
    assert.deepEqual(active, [model], "Unexpected runtime inventory");
    return { result };
  }, () => {
    clearInterval(sampler);
    cleanupStart = performance.now();
    if (requested) sample();
  }, release, async () => {
    // Retry only if still resident. A previous stop failure still fails the run.
    if (requested) await release();
  }, async () => {
    if (before) {
      const after = await runtime.inventory();
      report.finalInstances = after.length;
      assert.deepEqual(after, before, "Runtime inventory changed during cleanup");
    }
  }, () => runtime.close(), () => {
    report.settled = runtime.memory();
    report.cleanupMs = Math.round(performance.now() - cleanupStart);
  });
}
