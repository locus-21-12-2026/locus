// This process owns the server, so a killed test client cannot skip its teardown.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ollama } from "./ollama.mjs";
import { runOwned, scoped } from "./lifecycle.mjs";

const abort = new AbortController();
for (const event of ["SIGINT", "SIGTERM", "disconnect"]) {
  process.once(event, () => abort.abort(new Error(event)));
}

async function supervise({ job, directory, fixture }, report) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lock = join(directory, "active.json");
  const receipt = join(directory, "orphan.json");
  const owner = randomUUID();
  try {
    writeFileSync(lock, JSON.stringify({ owner, pid: process.pid }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return { deferred: "active or unverified model job" };
    throw error;
  }
  // No PID-based takeover. Only this supervisor may clear its lease, after server exit.
  return scoped(async () => {
    try {
      const previous = JSON.parse(readFileSync(receipt, "utf8"));
      if (!previous.owner || !previous.stopped) throw new Error("Unverified orphan");
      report.reconciled = previous.owner;
      unlinkSync(receipt);
      const { initialInstances, finalInstances } = previous.report;
      if (initialInstances !== finalInstances) throw new Error("Orphan inventory cleanup failed");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const runtime = ollama(report, fixture);
    if (fixture) runtime.memory = () => ({
      free: fixture.scenario === "agent" ? 16384 : 4096,
      pressure: fixture.pressure ?? "normal",
    });
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(job.timeoutMs)]);
    return await runOwned(runtime, job, signal, report);
  }, () => {
    if (JSON.parse(readFileSync(lock, "utf8")).owner !== owner) throw new Error("Model lease changed");
    if (report.serverPid && !report.serverStopped) throw new Error("Server shutdown unverified");
    if (!process.connected) {
      const temp = join(directory, owner);
      writeFileSync(temp, JSON.stringify({ owner, stopped: true, report }), { mode: 0o600, flag: "wx" });
      renameSync(temp, receipt);
    }
    unlinkSync(lock);
  });
}

process.once("message", async message => {
  process.once("message", control => {
    if (control.cancel) abort.abort();
  });
  const report = { mode: message.job.mode, model: message.job.model };
  let reply;
  try {
    reply = await supervise(message, report);
  } catch (error) {
    reply = { failure: error.message };
  }
  if (process.connected) process.send({ ...reply, report }, () => {
    if (process.connected) process.disconnect();
  });
});
