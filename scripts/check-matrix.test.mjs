import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { verifyHosts } from "./check-matrix.mjs";
import { hosts, fullNode, packagedNodes, required } from "./release/required.mjs";

const read = path => parse(readFileSync(new URL("../.github/" + path, import.meta.url), "utf8"));
const workflow = read("workflows/checks.yml");
const platform = read("actions/platform/action.yml").runs.steps;
const compatibility = read("actions/package-runtimes/action.yml").runs.steps;
const runners = Object.keys(hosts);
const outputs = Object.fromEntries(runners.map(name => [name, "success"]));

test("every desktop job must succeed even when the aggregate reports success", () => {
  verifyHosts({ result: "success", outputs }, "success");
  for (const result of [undefined, "skipped", "cancelled", "failure"]) {
    assert.throws(() => verifyHosts({ result, outputs }, "success"), /host matrix/);
    assert.throws(() => verifyHosts({ result: "success", outputs }, result), /early diagnostics/);
    for (const runner of runners) {
      const changed = { ...outputs, [runner]: result };
      if (!result) delete changed[runner];
      assert.throws(() => verifyHosts({ result: "success", outputs: changed }, "success"), new RegExp(runner));
    }
  }
});

function checkMatrix(host) {
  assert.deepEqual(Object.keys(host.strategy.matrix), ["os"]);
  assert.deepEqual([...host.strategy.matrix.os].sort(), [...runners].sort(), "Required desktop runners");
  assert.equal(host["runs-on"], "${{ matrix.os }}");
  assert.equal(host.if, undefined);
  assert.ok(!host["continue-on-error"]);
  const action = host.steps.find(step => step.id === "platform");
  assert.equal(action.uses, "./.github/actions/platform");
  assert.equal(action.with.os, "${{ matrix.os }}");
  for (const runner of runners) {
    assert.equal(host.outputs[runner], "${{ matrix.os == '" + runner + "' && steps.platform.outcome || '' }}");
  }
}

test("PRs and main require the complete desktop matrix independently of advisory iOS", () => {
  for (const event of ["push", "pull_request"]) assert.deepEqual(workflow.on[event], { branches: ["main"] });
  const { host, gate } = workflow.jobs;
  checkMatrix(host);
  const reduced = structuredClone(host);
  reduced.strategy.matrix.os.pop();
  assert.throws(() => checkMatrix(reduced), /Required desktop runners/);
  assert.equal(gate.name, "PR checks");
  assert.deepEqual(gate.needs, ["host", "quick", "advisories"]);
  assert.deepEqual(workflow.jobs.advisories, { uses: "./.github/workflows/advisories.yml" });
  assert.equal(gate.steps.at(-2).run, 'test "${{ needs.advisories.result }}" = success');
  const scan = read("workflows/advisories.yml");
  assert.ok("workflow_call" in scan.on && scan.on.schedule.length);
  assert.equal(scan.jobs.scan.steps.at(-1).run, "node scripts/check-advisories.mjs");
  assert.equal(gate.if, "always()");
  assert.ok(!gate["continue-on-error"]);
  assert.deepEqual(gate.steps.at(-1), {
    run: "node scripts/check-matrix.mjs", env: { QUICK_RESULT: "${{ needs.quick.result }}", HOST_RESULTS: "${{ toJSON(needs.host) }}" },
  });
  for (const job of ["ios", "ios-simulator"]) {
    assert.equal(workflow.jobs[job]["continue-on-error"], true);
    assert.match(workflow.jobs[job].steps.at(-1).run, /steps.probe.outcome/);
  }
});

function checkActions(steps, runtimes) {
  for (const step of [...steps, ...runtimes]) assert.ok(!step["continue-on-error"]);
  const versions = list => list.filter(step => step.uses?.startsWith("actions/setup-node@"))
    .map(step => step.with["node-version"]);
  assert.deepEqual(versions(steps), [fullNode]);
  const verify = steps.find(step => step.env?.EXPECTED === "${{ inputs.os }}");
  assert.match(verify.run, /process.platform/);
  assert.equal(verify.if, undefined);
  const full = steps.filter(step => step.run?.trim().endsWith("pnpm test:all"));
  assert.deepEqual(full.map(step => step.if), ["runner.os != 'Windows'", "runner.os == 'Windows'"]);
  assert.equal(steps.at(-1).uses, "./.github/actions/package-runtimes");
  assert.equal(steps.at(-1).if, undefined);
  assert.deepEqual(versions(runtimes), packagedNodes);
  for (const [index, major] of packagedNodes.entries()) {
    assert.equal(runtimes[index * 2].with["node-version"], major);
    const capture = runtimes[index * 2 + 1].run;
    assert.ok(capture.includes("GITHUB_ENV") && capture.includes("LOCUS_NODE_" + major + "="));
    assert.match(capture, /process.execPath/);
  }
  assert.equal(runtimes.at(-1).run, "node scripts/release/parallel.mjs");
  for (const step of runtimes) assert.equal(step.if, undefined);
  for (const [suite, command] of [["msrv", "bash scripts/check-msrv.sh"],
    ["visual", "pnpm --filter @locus/studio test:visual"]]) {
    const step = steps.find(step => step.run === command);
    assert.equal(step?.if, "runner.os == 'Linux'", suite);
    for (const host of Object.values(hosts)) assert.equal(Boolean(host[suite]), host.target.startsWith("linux-"));
  }
  for (const host of Object.values(hosts)) assert.equal(Boolean(host.keychain), host.target.startsWith("darwin-"));
  for (const command of ["test:consumer", "test:electron"]) assert.ok(required.includes(command));
}

test("composite actions require full, compatibility and Linux-only suites", () => {
  checkActions(platform, compatibility);
  assert.throws(() => checkActions(platform, compatibility.slice(2)), assert.AssertionError);
  assert.throws(() => checkActions(platform.filter(step => !step.run?.includes("test:visual")), compatibility), /visual/);
});

test("only superseded revisions of the same PR share cancellation", () => {
  assert.deepEqual(workflow.concurrency, {
    group: "source-checks-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  });
  const { quick, host } = workflow.jobs;
  for (const job of [quick, host]) {
    assert.equal(job.needs, undefined);
    assert.equal(job.if, undefined);
    assert.ok(!job["continue-on-error"]);
  }
  assert.deepEqual(quick.steps.filter(step => step.run).map(step => step.run),
    ["node scripts/check-docs.mjs", "node --test scripts/test-discovery.test.mjs"]);
});

test("only main seeds isolated Rust dependencies, outside qualification reports", () => {
  const cache = platform.find(step => step.uses?.startsWith("Swatinem/rust-cache@"));
  assert.match(cache.uses, /@[a-f0-9]{40}$/);
  assert.equal(workflow.jobs.host.env.CARGO_TARGET_DIR, "${{ github.workspace }}/target/ci-cargo");
  assert.deepEqual(cache.with, {
    workspaces: ". -> target/ci-cargo",
    "prefix-key": "locus-v1-${{ inputs.os }}-${{ runner.arch }}-${{ hashFiles('Cargo.lock') }}",
    "cache-bin": false,
    "cache-workspace-crates": false,
    "save-if": "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
  });
});
