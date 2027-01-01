import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { freemem, totalmem } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const MiB = 1024 ** 2;
export function memory() {
  // Aggregate OS counters only. Use the more conservative free-page count off Linux.
  let bytes = freemem();
  if (process.platform === "linux") {
    const available = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)/m);
    if (available) bytes = Number(available[1]) * 1024;
  }
  const limit = process.availableMemory?.() ?? bytes;
  const free = Math.floor(Math.min(bytes, limit) / MiB);
  return { free, pressure: free < Math.max(1024, totalmem() / MiB * 0.1) ? "high" : "normal" };
}

async function unusedPort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

export function ollama(report, fixture) {
  const fakeServer = fixture?.scenario === "agent" ? "../ollama/fixture.mjs" : "./fake.mjs";
  const [bin, ...prefix] = fixture
    ? [process.execPath, fileURLToPath(new URL(fakeServer, import.meta.url)), fixture.log, fixture.scenario]
    : ["ollama"];
  let child, closed, port, env, closing;
  function owned() {
    if (!child?.pid || child.exitCode !== null || child.signalCode) throw new Error("Dedicated server unavailable");
  }
  function api(path, body, signal = AbortSignal.timeout(3000)) {
    owned();
    return new Promise((resolve, reject) => {
      // No redirects, shared clients or streaming responses.
      const req = request({
        hostname: "127.0.0.1", port, path, method: body ? "POST" : "GET", signal, agent: false,
        headers: { "Content-Type": "application/json" },
      }, async res => {
        try {
          if (res.statusCode !== 200) throw new Error(`Ollama ${path} failed (${res.statusCode})`);
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve(JSON.parse(Buffer.concat(chunks).toString()));
        } catch (error) { reject(error); } finally { res.destroy(); }
      });
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  }

  return {
    memory, cleanupMs: 5000,
    async start(signal) {
      port = await unusedPort();
      const host = "127.0.0.1:" + port;
      env = { ...process.env, OLLAMA_HOST: host, OLLAMA_NO_CLOUD: "1", OLLAMA_NOPRUNE: "1",
        OLLAMA_NUM_PARALLEL: "1", OLLAMA_KEEP_ALIVE: "30s", NO_PROXY: "127.0.0.1" };
      // Windows terminates a child on SIGTERM before its JS cleanup handler can run.
      const stdio = ["ignore", "ignore", "pipe"];
      if (fixture) stdio.push("ipc");
      child = spawn(bin, [...prefix, "serve"], { env, stdio });
      closed = new Promise(resolve => child.once("close", resolve));
      report.serverPid = child.pid;
      const lines = createInterface({ input: child.stderr });
      // Do not probe a port won by another process between reservation and bind.
      const ready = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      await new Promise((resolve, reject) => {
        const abort = () => reject(ready.reason);
        if (ready.aborted) return abort();
        ready.addEventListener("abort", abort, { once: true });
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Server exited during startup")));
        lines.on("line", line => {
          if (line.includes("Listening on " + host + " ") || line.endsWith("Listening on " + host)) {
            ready.removeEventListener("abort", abort);
            resolve();
          }
        });
      });
      owned();
    },
    async inventory() {
      return (await api("/api/ps")).models.map(m => m.name).sort();
    },
    async installed(model, digest) {
      const match = (await api("/api/tags")).models.find(m => m.name === model);
      if (match && digest && match.digest !== digest) throw new Error("Installed model digest mismatch");
      if (digest) report.digest = match?.digest;
      return match && !match.remote_host && !match.remote_model ? Math.ceil(match.size / MiB) : 0;
    },
    async invoke({ model, mode, input, tools, benchmark }, signal) {
      const params = { model, keep_alive: "30s", stream: false, options: { num_ctx: 2048, num_predict: 64 } };
      if (mode === "chat" || mode === "embed") {
        const chat = mode === "chat";
        const body = chat ? {
          ...params, think: false, tools, messages: [{ role: "user", content: input }],
          options: { ...params.options, num_predict: 192, seed: 51, temperature: 0 },
        } : { ...params, input };
        async function infer() {
          const start = performance.now();
          const data = await api(chat ? "/api/chat" : "/api/embed", body, signal);
          const ms = Math.round(performance.now() - start);
          if (chat && !data.done) throw new Error("Incomplete chat response");
          if (!chat && !data.embeddings?.[0]?.length) throw new Error("Missing embeddings");
          return { ms, value: chat ? data.message?.tool_calls ?? [] : data.embeddings };
        }
        const cold = await infer();
        report.coldMs = cold.ms;
        if (benchmark) {
          report.warmMs = (await infer()).ms;
          const loaded = (await api("/api/ps")).models.find(m => m.name === model);
          report.loadedBytes = loaded?.size;
          report.contextTokens = loaded?.context_length;
        }
        return cold.value;
      }
      const data = await api("/api/generate", { ...params, prompt: input }, signal);
      if (!data.done || !data.response) throw new Error("Missing completion");
      return data.response;
    },
    async stop(model) {
      owned();
      await promisify(execFile)(bin, [...prefix, "stop", model], { env, timeout: 5000, killSignal: "SIGKILL" });
    },
    close() {
      return closing ??= (async () => {
        if (!child?.pid) return;
        if (child.exitCode === null && !child.signalCode) {
          if (fixture && child.connected) {
            child.send("shutdown", error => { if (error) child.kill("SIGTERM"); });
          } else {
            child.kill("SIGTERM");
          }
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        try { await closed; } finally { clearTimeout(timer); }
        report.serverStopped = true;
        if (child.signalCode === "SIGKILL") throw new Error("Dedicated server required forced shutdown");
      })();
    },
  };
}
