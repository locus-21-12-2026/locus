import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { profileSettings, selectBaseline } from "./baseline.mjs";
import { check, profiles, simulatePressure } from "./policy.mjs";

const [, , profile = "pr", override] = process.argv;
assert.ok(Object.hasOwn(profiles, profile), "expected pr or release");
const target = process.platform + "-" + process.arch;
assert.ok(["linux", "darwin", "win32"].includes(process.platform), "Unsupported stress platform");
const reference = `scripts/stress/baselines/${target}-${profile}.json`;
const baselinePath = override ?? (existsSync(reference) ? reference : undefined);
const processors = cpus();
const settings = profileSettings(profile, {
  target, node: process.version, cpu: processors[0].model, cores: processors.length,
  memory: totalmem(), orbHostCpu: process.env.ORB_HOST_CPU,
});
const report = {
  settings, commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  command: `pnpm test:stress ${profile}${override ? " " + override : ""}`,
  passed: false,
};
mkdirSync("target", { recursive: true });
const path = mkdtempSync(join(tmpdir(), "locus-stress-"));
try {
  const baseline = baselinePath
    ? selectBaseline(settings, JSON.parse(readFileSync(baselinePath, "utf8")), override !== undefined)
    : null;
  report.baseline = baseline?.commit ?? null;
  console.log(report.command, report.baseline ? "baseline " + report.baseline : "absolute limits only");
  report.runtime = await simulatePressure();
  report.deferrals = report.runtime.filter(sample => sample.outcome === "deferred").length;
  execFileSync(process.execPath, ["--expose-gc", fileURLToPath(new URL("./workload.mjs", import.meta.url)), path, JSON.stringify(settings)], {
    env: { ...process.env, UV_THREADPOOL_SIZE: String(settings.workers) },
    timeout: settings.timeoutMs, killSignal: "SIGKILL", stdio: "inherit",
  });
  Object.assign(report, JSON.parse(readFileSync(join(path, "result.json"), "utf8")));
  const suffix = { linux: "-gnu", win32: "-msvc", darwin: "" }[process.platform];
  report.metrics.nativeBytes = statSync(`crates/locus-napi/locus-napi.${target}${suffix}.node`).size;
  console.log(report.metrics, report.reconciled);
  check(report, baseline);
  report.passed = true;
} catch (error) {
  report.failure = error.code ?? error.signal ?? error.name;
  throw error;
} finally {
  rmSync(path, { recursive: true, force: true });
  writeFileSync(`target/stress-${profile}.json`, JSON.stringify(report, null, 2) + "\n");
}
