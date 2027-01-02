import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { hosts } from "./release/required.mjs";

function seconds(start, end) {
  const elapsed = (Date.parse(end) - Date.parse(start)) / 1000;
  if (!Number.isFinite(elapsed) || elapsed < 0) throw new Error("Invalid Actions timestamps");
  return elapsed;
}

export function measure(run, jobs, docs) {
  const row = {
    url: run.html_url, attempt: run.run_attempt, docs, conclusion: run.conclusion ?? run.status,
    runnerSeconds: jobs.reduce((sum, job) => sum + (job.started_at && job.completed_at ?
      seconds(job.started_at, job.completed_at) : 0), 0),
  };
  if (docs || run.run_attempt !== 1 || run.conclusion !== "success") return row;
  const gate = jobs.find(job => job.name === "PR checks");
  const quick = jobs.find(job => job.name === "Early diagnostics");
  const runners = jobs.filter(job => job.name.startsWith("host ("));
  const expected = Object.keys(hosts).map(os => "host (" + os + ")");
  const scan = jobs.find(job => job.name === "advisories / scan");
  const parallel = [...runners, quick, scan].filter(Boolean);
  if (gate?.conclusion !== "success" || parallel.some(job => job.conclusion !== "success") ||
      runners.length !== expected.length || !expected.every(name => runners.some(job => job.name === name))) {
    return { ...row, excluded: "different or incomplete matrix" };
  }
  const last = parallel.reduce((a, b) => a.completed_at > b.completed_at ? a : b);
  return {
    ...row, elapsed: seconds(run.created_at, gate.completed_at),
    diagnostics: quick && seconds(run.created_at, quick.completed_at),
    slowest: last.name, gateQueue: seconds(last.completed_at, gate.started_at),
    stages: [...parallel, gate].map(job => ({
      name: job.name, queue: seconds(job === gate ? last.completed_at : run.created_at, job.started_at),
      duration: seconds(job.started_at, job.completed_at),
      steps: Object.fromEntries(job.steps.filter(step => step.conclusion === "success")
        .map(step => [step.name, seconds(step.started_at, step.completed_at)])),
    })),
  };
}

export function summarize(rows) {
  const sample = rows.filter(row => row.elapsed !== undefined);
  const times = sample.map(row => row.elapsed).sort((a, b) => a - b);
  const n = times.length;
  if (!n) return { n };
  return {
    n, median: (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2,
    p90: times[Math.ceil(n * 0.9) - 1],
    runnerMinutes: sample.reduce((sum, row) => sum + row.runnerSeconds, 0) / 60,
  };
}

function api(path) {
  return JSON.parse(execFileSync("gh", ["api", "repos/{owner}/{repo}/actions/runs/" + path],
    { encoding: "utf8" }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ids = new Set();
  const rows = [];
  for (const arg of process.argv.slice(2)) {
    const id = arg.replace(/^docs:/, "");
    if (!/^\d+$/.test(id) || ids.has(id)) throw new Error("Expected unique numeric run IDs");
    ids.add(id);
    const run = api(id);
    if (run.event !== "pull_request" || run.path !== ".github/workflows/checks.yml") {
      throw new Error("Expected a Source checks PR run");
    }
    for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
      const path = id + "/attempts/" + attempt;
      const data = attempt === run.run_attempt ? run : api(path);
      const { jobs, total_count } = api(path + "/jobs?per_page=100");
      if (jobs.length !== total_count) throw new Error("Incomplete job list");
      rows.push(measure(data, jobs, arg.startsWith("docs:")));
    }
  }
  console.log(JSON.stringify({ seconds: summarize(rows), rows }, null, 2));
}
