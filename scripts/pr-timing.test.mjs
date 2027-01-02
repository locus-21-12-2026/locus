import assert from "node:assert/strict";
import { test } from "node:test";
import { hosts } from "./release/required.mjs";
import { measure, summarize } from "./pr-timing.mjs";

const time = seconds => new Date(seconds * 1000).toISOString();
const run = { created_at: time(0), run_attempt: 1, conclusion: "success" };
function job(name, start, end) {
  return { name, conclusion: "success", started_at: time(start), completed_at: time(end), steps: [] };
}
const jobs = [
  ...Object.keys(hosts).map(os => job("host (" + os + ")", 5, 35)),
  job("Early diagnostics", 2, 10), job("PR checks", 40, 43), job("iOS (advisory)", 1, 100),
];

test("measure up to the gate including queues, counting advisory cost separately from latency", () => {
  const row = measure(run, jobs, false);
  assert.equal(row.elapsed, 43);
  assert.equal(row.diagnostics, 10);
  assert.equal(row.gateQueue, 5);
  assert.equal(row.stages[0].queue, 5);
  assert.equal(row.runnerSeconds, Object.keys(hosts).length * 30 + 110);
  assert.equal(measure(run, jobs.filter(j => j.name !== "Early diagnostics"), false).elapsed, 43);
});

test("exclude incomplete matrices, docs, failures, cancellations and retries", () => {
  const rows = [
    measure(run, jobs.slice(1), false), measure(run, jobs, true),
    ...["failure", "cancelled"].map(conclusion => measure({ ...run, conclusion }, jobs, false)),
    measure({ ...run, run_attempt: 2 }, jobs, false),
  ];
  assert.deepEqual(summarize(rows), { n: 0 });
  for (let elapsed = 20; elapsed > 0; elapsed--) rows.push({ elapsed, runnerSeconds: 30 });
  assert.deepEqual(summarize(rows), { n: 20, median: 10.5, p90: 18, runnerMinutes: 10 });
});

test("a required dependency scan can be the final gate prerequisite", () => {
  const row = measure(run, [...jobs, job("advisories / scan", 3, 39)], false);
  assert.equal(row.slowest, "advisories / scan");
  assert.equal(row.gateQueue, 1);
});
