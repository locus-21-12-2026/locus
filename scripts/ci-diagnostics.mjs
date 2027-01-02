import { appendFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { checks } from "./release/evidence.mjs";
import { host, sdk } from "./release/packages.mjs";
import { required } from "./release/required.mjs";
import { limitsFor } from "./stress/policy.mjs";

const { GITHUB_SHA: commit, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, HOST_STATUS: status } = process.env;
const directory = mkdtempSync(join(process.env.RUNNER_TEMP, "diagnostics-"));
const target = process.platform + "-" + process.arch;
const summary = { commit, run, attempt, status, target: host ?? target, collectorNode: process.version,
  reports: {}, unavailable: [] };
const version = value => typeof value === "string" && /^v?\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value);
const number = value => Number.isFinite(value) ? value : undefined;

// Never forward raw reports, exception text, directory listings or arbitrary keys.
function collect(file, project) {
  try {
    const path = join("target", file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 8 * 1024 ** 2) throw new Error();
    project(readFileSync(path));
  } catch {
    summary.unavailable.push(file);
  }
}

function report(file, project) {
  collect(file, bytes => {
    const data = JSON.parse(bytes);
    if (data.commit !== commit) throw new Error();
    summary.reports[file] = project(data);
  });
}

function stages(rows, field, allowed) {
  return rows.filter(row => allowed.includes(row[field]) && ["passed", "failed", "skipped"].includes(row.status))
    .map(row => ({ [field]: row[field], status: row.status, ms: number(row.ms) }));
}

function archives(rows = []) {
  return rows.filter(row => [sdk.name, "@locus/core-" + host].includes(row.name) &&
    row.version === sdk.version && typeof row.integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity))
    .map(({ name, version, integrity, archiveBytes, addonBytes }) =>
      ({ name, version, integrity, archiveBytes: number(archiveBytes), addonBytes: number(addonBytes) }));
}

report("qualification.json", data => {
  if (data.target !== target || !version(data.node)) throw new Error();
  return { node: data.node, steps: stages(data.steps, "command", required), artifacts: archives(data.artifacts) };
});

for (const suffix of ["", "-node20", "-node22", "-node26"]) {
  report("consumer" + suffix + "-report.json", data => {
    if (data.target !== host || !version(data.node)) throw new Error();
    return { node: data.node, checks: stages(data.checks, "name", checks), artifacts: archives(data.artifacts) };
  });
}

report("stress-release.json", data => {
  const { node, target: platform, profile } = data.settings;
  if (!version(node) || platform !== target || profile !== "release") throw new Error();
  const keys = [...Object.keys(limitsFor(target)), "samples", "opsPerSecond"];
  return { node, profile, seed: number(data.settings.seed), rounds: number(data.settings.rounds),
    passed: data.passed === true, deferrals: number(data.deferrals),
    metrics: Object.fromEntries(keys.map(key => [key, number(data.metrics?.[key])])) };
});

report("electron.json", data => {
  if (data.target !== host || !version(data.node)) throw new Error();
  return { node: data.node, results: data.results
    .filter(row => version(row.version) && ["prepare", "write", "reopen", "complete"].includes(row.phase))
    .map(({ version, phase }) => ({ version, phase })) };
});

function screenshot(folder, name) {
  collect(join(folder, name), bytes => {
    const { PNG } = createRequire(new URL("../packages/studio/package.json", import.meta.url))("pngjs");
    if (bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 12_000_000) throw new Error();
    writeFileSync(join(directory, name), PNG.sync.write(PNG.sync.read(bytes)));
  });
}

// Only the synthetic story comparisons and masked browser captures are eligible.
if (status === "failure") {
  for (const folder of ["studio-browser", "studio-diffs"]) {
    const path = join("target", folder);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    const baselines = new Set(readdirSync(new URL("../packages/studio/stories/baselines/", import.meta.url)));
    for (const name of readdirSync(path)) {
      if (folder === "studio-browser" ? /^(views|sessions)-[0-9]\.png$/.test(name) :
        /^[a-z-]+-(390|1440)-(actual|diff)\.png$/.test(name) && baselines.has(name.replace(/-(actual|diff)\.png$/, ".png"))) {
        screenshot(folder, name);
      }
    }
  }
}

writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
appendFileSync(process.env.GITHUB_OUTPUT, "directory=" + directory + "\n");
