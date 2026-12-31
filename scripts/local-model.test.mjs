import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runModel } from "./local-model/client.mjs";
import { runOwned, withAppleSession } from "./local-model/lifecycle.mjs";

const job = { model: "fixture:one", mode: "generate", input: "test", weightsMiB: 100, kvMiB: 20, overheadMiB: 10 };
function setup(t, scenario = "ok") {
  const directory = mkdtempSync(join(tmpdir(), "locus-model-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "events");
  const read = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const fixture = { directory, log, scenario };
  return { fixture, read, lock: join(directory, "active.json") };
}
async function until(predicate) {
  const end = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() >= end) assert.fail("Lifecycle deadline exceeded");
    await sleep(20);
  }
}

test("generation and embedding unload exactly once and wait for disappearance", async t => {
  const { fixture, read } = setup(t);
  for (const mode of ["generate", "embed"]) {
    const { report, result } = await runModel({ ...job, mode }, { fixture });
    assert.deepEqual(result, mode === "generate" ? "blue" : [[1, 0]]);
    assert.equal(report.serverStopped, true);
    assert.deepEqual([report.initialInstances, report.peakInstances, report.finalInstances], [0, 1, 0]);
    assert.ok(report.cleanupMs >= 35);
  }
  assert.deepEqual(read(), Array(2).fill(["loaded 30s", "stop fixture:one", "unloaded", "exit clean"]).flat());
});

test("startup, invalid response, timeout and stop failures fail the affected run", async t => {
  for (const [scenario, pattern] of [
    ["startup", /startup/], ["bad", /Missing completion/], ["pending", /abort|timeout/i], ["unload", /inventory changed/],
  ]) {
    const { fixture, read, lock } = setup(t, scenario);
    await assert.rejects(runModel({ ...job, timeoutMs: scenario === "pending" ? 1500 : 10000 }, { fixture }), pattern);
    assert.ok(!existsSync(lock));
    if (scenario !== "startup") assert.equal(read().at(-1), scenario === "unload" ? "exit loaded" : "exit clean");
  }
});

test("an occupied lease defers another job and cancellation waits for cleanup", async t => {
  const { fixture, read } = setup(t, "pending");
  const controller = new AbortController();
  const active = runModel(job, { fixture, signal: controller.signal });
  try {
    await until(() => read().includes("loaded 30s"));
    const second = await runModel(job, { fixture });
    assert.match(second.deferred, /active/);
  } finally {
    controller.abort();
    await assert.rejects(active, /abort|SIGTERM/i);
  }
  assert.equal(read().at(-1), "exit clean");
});

test("client signals and hard kill leave cleanup to the lease owner", { skip: process.platform === "win32" }, async t => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"]) {
    const { fixture, read, lock } = setup(t, "pending");
    const client = new URL("./local-model/client.mjs", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e",
      `import { runModel } from "${client}"; await runModel(${JSON.stringify(job)}, ${JSON.stringify({ fixture })});`],
      { stdio: "ignore", timeout: 15000 });
    const exited = once(child, "exit");
    await until(() => read().includes("loaded 30s"));
    child.kill(signal);
    await exited;
    await until(() => !existsSync(lock));
    assert.deepEqual(read(), ["loaded 30s", "stop fixture:one", "unloaded", "exit clean"]);
    const next = await runModel({ ...job, model: "absent:two" }, { fixture });
    assert.match(next.report.reconciled, /^[a-f0-9-]+$/);
    assert.match(next.deferred, /missing/);
  }
});

test("unverified leases never authorize a process or model stop", async t => {
  const { fixture, read, lock } = setup(t);
  writeFileSync(lock, JSON.stringify({ owner: "unknown", pid: process.pid }));
  assert.match((await runModel(job, { fixture })).deferred, /unverified/);
  assert.deepEqual(read(), []);
  assert.ok(existsSync(lock));
});

test("defer on pressure, insufficient KV headroom, borrowed models and same-model collisions", async () => {
  for (const [free, pressure, instances] of [[1000, "high", []], [129, "normal", []],
    [1000, "normal", [job.model]], [1000, "normal", ["other:one"]]]) {
    const runtime = {
      memory: () => ({ free, pressure }), inventory: () => [...instances],
      start() {}, close() {}, invoke: assert.fail, stop: assert.fail,
    };
    const response = await runOwned(runtime, job, new AbortController().signal, {});
    assert.ok(response.deferred);
    assert.deepEqual(runtime.inventory(), instances);
  }
});

test("preserve the primary failure alongside cleanup errors and detect collateral eviction", async () => {
  const runtime = {
    memory: () => ({ free: 1000, pressure: "normal" }),
    start() {}, installed: () => 1, close() {}, inventory: () => [],
    invoke() { runtime.inventory = () => [job.model]; throw new Error("original assertion"); },
    stop() { throw new Error("stop failed"); },
  };
  await assert.rejects(runOwned(runtime, job, new AbortController().signal, {}), /original assertion.*stop failed.*inventory changed/);
  runtime.inventory = () => { runtime.inventory = () => []; return ["borrowed"]; };
  await assert.rejects(runOwned(runtime, job, new AbortController().signal, {}), /inventory changed/);
});

test("Apple-managed sessions close before helpers exit, including failed assertions", async () => {
  const events = [];
  const helper = { open: () => ({ close: () => events.push("closed") }), exit: () => events.push("exited") };
  const report = {};
  await assert.rejects(withAppleSession(helper, () => assert.fail("failed check"), report), /failed check/);
  assert.equal(report.residency, "OS-managed");
  assert.deepEqual(events, ["closed", "exited"]);
});

test("a killed supervisor leaves a bounded idle lease and blocks unsafe takeover", { skip: process.platform === "win32" }, async t => {
  const { fixture, read, lock } = setup(t, "orphan");
  const child = fork(new URL("./local-model/supervisor.mjs", import.meta.url), [], { execArgv: [] });
  const exited = once(child, "exit");
  child.send({ job: { ...job, timeoutMs: 5000 }, fixture, directory: fixture.directory });
  await until(() => read().includes("loaded 30s"));
  assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, child.pid);
  child.kill("SIGKILL");
  await exited;
  await until(() => read().includes("expired"));
  assert.match((await runModel(job, { fixture })).deferred, /unverified/);
  assert.deepEqual(read(), ["loaded 30s", "expired"]);
});

test("model runner requires explicit opt-in before acquiring a lease", async t => {
  const { fixture } = setup(t);
  const child = spawn(process.execPath, ["scripts/local-model/run.mjs"], {
    env: { ...process.env, HOME: fixture.directory }, stdio: "ignore",
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  assert.ok(!existsSync(join(fixture.directory, ".cache")));
});
