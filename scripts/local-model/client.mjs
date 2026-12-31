import { fork } from "node:child_process";
import { once } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";

// One server per invocation. The caller receives output only after verified teardown.
export async function runModel(job, { signal, fixture } = {}) {
  signal?.throwIfAborted();
  if (!["generate", "embed", "chat"].includes(job.mode)) throw new Error("Expected generate, chat or embed");
  const timeoutMs = job.timeoutMs ?? 120000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("Invalid deadline");
  const directory = fixture?.directory ?? join(homedir(), ".cache", "locus-model-tests");
  const child = fork(new URL("./supervisor.mjs", import.meta.url), [], {
    // Keep terminal signals out of the server process group until cleanup finishes.
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
  });
  const closed = once(child, "exit");
  let reply;
  child.once("message", message => { reply = message; });
  const cancel = () => {
    if (child.connected) child.send({ cancel: true }, () => {});
  };
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs + 30000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    child.send({ job: { ...job, timeoutMs }, fixture, directory });
    await closed;
    if (!reply) throw new Error("Supervisor exited without a cleanup report");
    if (reply.failure) throw Object.assign(new Error(reply.failure), { report: reply.report });
    signal?.throwIfAborted();
    return reply;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
