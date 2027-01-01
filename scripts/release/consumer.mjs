import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageConsumer } from "./stage.mjs";
import { consumerEnvironment } from "./consumer-env.mjs";
import { adapters, checks, framework, openaiVersions, inventory, verifyRetrieval } from "./evidence.mjs";
import { artifacts, host, manifest, sdk, targets } from "./packages.mjs";

const suites = [
  { id: "agents", label: "scripted agents", trace: "agents", file: "agent" },
  { id: "langchain", label: "LangChain", trace: "langchain", versions: "framework", pins: framework },
  { id: "openai-agents", label: "OpenAI Agents SDK (offline)", trace: "openaiAgents", versions: "openaiVersions", pins: openaiVersions },
];
const live = process.argv.length === 3 && process.argv[2] === "--openai-live";
if (live && !process.env.OPENAI_API_KEY) throw new Error("Live run requires OPENAI_API_KEY");
const selected = live ? { id: "openai-live", label: "OpenAI live lookup" }
  : suites.find(suite => process.argv.includes("--" + suite.id + "-only"));
const replayOnly = Boolean(selected);
const hostOnly = replayOnly || process.argv.includes("--host-only");
const { checkTypes, compiler } = replayOnly ? {} : await import("../../tests/consumer/compatibility.mjs");
// Additional host probes retain the primary Node 24 report.
const runtime = process.argv.find(arg => arg.startsWith("--runtime="))?.slice("--runtime=".length);
if (runtime !== undefined) {
  assert.ok(hostOnly && !replayOnly && ["20", "26"].includes(runtime));
  assert.equal(process.versions.node.split(".")[0], runtime);
}
const report = {
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  target: host, node: process.version, typescript: compiler, sdk: sdk.version,
  scope: hostOnly ? "host" : "matrix", model: live ? "gpt-6-luna" : replayOnly ? "scripted-512" : "fixture-v1", seed: "fixed",
  liveOpenai: "not run",
  liveLangchain: "not run",
  liveEmbedders: { ollama: "not run", openai: "not run", gemini: "not run" },
  checks: (replayOnly ? ["archive validation", "npm clean", selected.label] : checks).map(name => ({ name, status: "skipped" })),
};
async function check(name, fn) {
  const start = performance.now();
  const result = report.checks.find(item => item.name === name);
  result.status = "failed";
  try {
    await fn();
    result.status = "passed";
  } finally {
    result.ms = Math.round(performance.now() - start);
    console.log(name, result.status, result.ms, "ms");
  }
}

let packages;
const root = mkdtempSync(join(tmpdir(), "locus-consumer-"));

// Minimal read-only registry. No upstream proxy or external credentials.
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url.slice(1));
  for (const { pkg, bytes, integrity } of packages) {
    const tarball = pkg.name + "/-/package.tgz";
    if (path === tarball && bytes) return res.end(bytes);
    if (path === pkg.name) {
      const dist = { integrity, tarball: registry + tarball };
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({
        name: pkg.name, "dist-tags": { latest: pkg.version },
        time: { [pkg.version]: "2020-01-01T00:00:00Z" },
        versions: { [pkg.version]: { ...pkg, dist } },
      }));
    }
  }
  res.writeHead(404).end("{}");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const registry = `http://127.0.0.1:${server.address().port}/`;

async function exercise(manager) {
  const cwd = join(root, manager);
  mkdirSync(cwd);
  stageConsumer(cwd, live);
  writeFileSync(join(cwd, "key"), randomBytes(32), { mode: 0o600 });
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, dependencies: { "@locus/sdk": sdk.version } }));
  writeFileSync(join(cwd, ".npmrc"), `registry=${registry}\n@locus:registry=${registry}\naudit=false\nfund=false\nignore-scripts=true\n`);
  const { env, vault } = consumerEnvironment(cwd, hostOnly && !process.argv.includes("--require-keychain"));
  report.keychain = process.platform !== "darwin" ? "unavailable backend" :
    vault ? "isolated macOS Keychain" : "skipped locally";
  const windows = process.platform === "win32";
  report[manager] = execFileSync(manager, ["--version"], { cwd, env, encoding: "utf8", shell: windows }).trim();
  async function run(cmd, ...args) {
    const timeout = args[0] === "retrieval.mjs" ? 300000 : 90000;
    const childEnv = args[0] === "vault.mjs" && vault ? { ...env, ...vault } : env;
    const child = spawn(cmd, args, { cwd, env: childEnv, stdio: "inherit", timeout, shell: windows && cmd !== process.execPath });
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${code})`);
  }
  for (const phase of replayOnly ? ["clean"] : ["clean", "frozen", "omitted"]) {
    rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
    const cache = join(cwd, phase);
    env.npm_config_cache = cache;
    env.XDG_CACHE_HOME = cache;
    console.log(manager, phase, sdk.version, host, process.version);
    await check(manager + " " + phase, async () => {
      if (manager === "npm") {
        await run(manager, phase === "clean" ? "install" : "ci", "--ignore-scripts",
          phase === "omitted" ? "--omit=optional" : "--include=optional");
      } else {
        await run(manager, "install", "--ignore-scripts", "--store-dir=./" + phase,
          "--package-import-method=copy", ...(phase === "omitted" ? ["--no-optional"] : []),
          phase === "clean" ? "--no-frozen-lockfile" : "--frozen-lockfile");
      }
      if (manager === "npm" && phase === "clean") {
        if (!replayOnly) {
          const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json")));
          for (const [name, version] of Object.entries(sdk.optionalDependencies)) {
            if (lock.packages["node_modules/" + name]?.version !== version) {
              throw new Error("Missing optional package in npm lockfile: " + name);
            }
          }
        }
        for (const suite of selected ? [selected] : suites) {
          await check(suite.label, async () => {
            if (live) {
              const lookup = new URL("../../examples/openai-agents/lookup.mjs", import.meta.url);
              report.liveOpenai = { status: "failed" };
              env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
              await run(process.execPath, "agent/live.mjs", "--openai-live", lookup.href);
              report.liveOpenai = JSON.parse(readFileSync(join(cwd, "live.json")));
              return;
            }
            const args = [];
            if (suite.pins) {
              const adapter = new URL("../../examples/" + suite.id + "/adapter.mjs", import.meta.url);
              report[suite.versions] = {};
              for (const [name, pin] of Object.entries(suite.pins)) {
                const manifest = new URL("node_modules/" + name + "/package.json", adapter);
                const { version } = JSON.parse(readFileSync(manifest));
                if (version !== pin) throw new Error("Unexpected consumer version for " + name);
                report[suite.versions][name] = version;
              }
              args.push(adapter.href, suite.id);
            }
            await run(process.execPath, "agent/replay.mjs", ...args);
            const file = (suite.file ?? suite.id) + "-trace.json";
            report[suite.trace] = JSON.parse(readFileSync(join(cwd, file), "utf8"));
            if (suite.id === "openai-agents") report.openaiMode = "offline";
          });
        }
      }
      if (replayOnly) return;
      const probe = mode => run(process.execPath, "probe.mjs", mode, sdk.version, host, phase + "-vault");
      if (phase === "omitted") await probe("missing");
      else {
        await probe("write");
        await probe("read");
        if (phase === "clean") {
          if (manager === "npm") {
            await check("storage regression", () => probe("regression"));
          }
          await check(manager + " TypeScript", () => checkTypes(cwd));
          await check(manager + " quickstart", () => run(process.execPath, "quickstart.mjs"));
          await check(manager + " vault", () => run(process.execPath, "vault.mjs"));
          await check(manager + " memory", () => run(process.execPath, "memory.mjs"));
          await check(manager + " blobs", () => run(process.execPath, "blobs.mjs"));
          await check(manager + " sessions", () => run(process.execPath, "sessions.mjs"));
          await check(manager + " SQL", () => run(process.execPath, "sql.mjs"));
          await check(manager + " audit", () => run(process.execPath, "audit.mjs"));
          // Run once per host/runtime. Both installers still run the SDK probes.
          if (manager === "npm") {
            for (const provider of adapters) {
              await check("offline embedder " + provider, () => run(process.execPath, "adapters.mjs", provider));
            }
            await check("retrieval", async () => {
              await run(process.execPath, "retrieval.mjs");
              report.retrieval = JSON.parse(readFileSync(join(cwd, "retrieval.json"), "utf8"));
              verifyRetrieval(report.retrieval);
            });
          }
          await check(manager + " playground", () => run(process.execPath, "playground.mjs", "@locus/core-" + host));
        }
        if (phase === "frozen") {
          await probe("unsupported");
          await probe("broken");
        }
      }
    });
  }
  if (!replayOnly && manager === "npm") {
    await check("original missing dependency regression", async () => {
      // Repack the candidate with the legacy manifest defect in this disposable app.
      const stage = join(cwd, "package");
      const installed = join(cwd, "node_modules/@locus/sdk");
      cpSync(join(installed, "dist"), join(stage, "dist"), { recursive: true });
      const legacy = JSON.parse(readFileSync(join(installed, "package.json")));
      delete legacy.optionalDependencies;
      writeFileSync(join(stage, "package.json"), JSON.stringify(legacy));
      await run("tar", "-czf", "legacy.tgz", "package");
      rmSync(join(cwd, "node_modules"), { recursive: true });
      writeFileSync(join(cwd, "package.json"), '{"private":true}');
      await run("npm", "install", "--offline", "--package-lock=false", "--ignore-scripts", "--include=optional", "./legacy.tgz");
      await run(process.execPath, "probe.mjs", "legacy", sdk.version, host);
    });
  }
}

try {
  await check("archive validation", () => {
    packages = artifacts(hostOnly ? [host] : undefined);
    report.artifacts = inventory(packages);
    if (runtime) {
      const primary = JSON.parse(readFileSync("target/consumer-report.json", "utf8"));
      assert.equal(primary.commit, report.commit);
      assert.equal(primary.target, host);
      assert.match(primary.node, /^v24\./);
      assert.deepEqual(primary.artifacts, report.artifacts);
    }
  });
  // npm ci validates optional dependencies for every platform, even on a
  // single-host run. Supply metadata only. Never invent archives or hashes.
  const archives = packages;
  if (hostOnly && !replayOnly) {
    packages = [...archives, ...targets.filter(t => t !== host).map(t => ({ pkg: manifest(t) }))];
  }
  await exercise("npm");
  packages = archives;
  if (!replayOnly) await exercise("pnpm");
  if (report.checks.some(item => item.status !== "passed")) throw new Error("Incomplete consumer suite");
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
  mkdirSync("target", { recursive: true });
  const name = runtime ? "consumer-node" + runtime : selected?.file ?? selected?.id ?? "consumer";
  writeFileSync("target/" + name + "-report.json", JSON.stringify(report, null, 2) + "\n");
}
