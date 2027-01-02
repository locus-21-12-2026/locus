import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { behaviors, behaviorName, verifyBehavior } from "./release/behaviors.mjs";
import { stageConsumer } from "./release/stage.mjs";
import { consumerEnvironment } from "./release/consumer-env.mjs";
import { quality, queries, rankings } from "../tests/consumer/retrieval-labels.mjs";
import { plans, authorize, expectedId, verifyAgent } from "../tests/agents/contract.mjs";
import { checks, framework, openaiVersions, verifyMatrix, verifyProducer, verifyRetrieval } from "./release/evidence.mjs";
import { required } from "./release/required.mjs";
import { manifest, sdk, targets, validate } from "./release/packages.mjs";

test("standalone consumers stage all offline fixtures separately from the opt-in worker", t => {
  const stage = live => {
    const dir = mkdtempSync(join(tmpdir(), "locus-stage-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    stageConsumer(dir, live);
    return dir;
  };
  const offline = stage(false);
  const files = folder => readdirSync(new URL("../tests/" + folder + "/", import.meta.url))
    .filter(file => /\.(mjs|mts)$/.test(file));
  assert.deepEqual(readdirSync(join(offline, "agent")).sort(), files("agents").sort());
  const probes = files("consumer").filter(file => file !== "compatibility.mjs");
  assert.deepEqual(readdirSync(offline).sort(), [...probes, "agent", "quickstart.mjs"].sort());
  const live = stage(true);
  assert.deepEqual(readdirSync(live), ["agent"]);
  assert.deepEqual(readdirSync(join(live, "agent")), ["live.mjs"]);
});

test("only hosted Mac vault checks receive the isolated Keychain and runner home", () => {
  const source = {
    RUNNER_ENVIRONMENT: "github-hosted", HOME: "/Users/runner", PATH: "/bin",
    LOCUS_TEST_KEYCHAIN: "/tmp/consumer.keychain-db", NODE_AUTH_TOKEN: "secret",
  };
  const env = { HOME: "/app", USERPROFILE: "/app", CI: "true", PATH: "/bin" };
  assert.deepEqual(consumerEnvironment("/app", false, "darwin", source), {
    env, vault: { LOCUS_TEST_KEYCHAIN: source.LOCUS_TEST_KEYCHAIN, LOCUS_TEST_KEYCHAIN_HOME: source.HOME },
  });
  for (const platform of ["linux", "win32", "darwin"]) {
    assert.deepEqual(consumerEnvironment("/app", platform === "darwin", platform, source), { env });
  }
  for (const override of [{ RUNNER_ENVIRONMENT: "self-hosted" }, { HOME: undefined },
    { HOME: "." }, { LOCUS_TEST_KEYCHAIN: "" }, { LOCUS_TEST_KEYCHAIN: "relative" }]) {
    assert.throws(() => consumerEnvironment("/app", false, "darwin", { ...source, ...override }), /isolated CI/);
  }
});

test("hosted Mac restores Keychain settings even when packaged checks fail", { skip: process.platform === "win32" }, () => {
  // Stub every Keychain operation, including on developer Macs.
  const script = `
    security() {
      case "$*" in
        "default-keychain -d user"|"list-keychains -d user") echo '    "/fake/login keychain"' ;;
        *" -s "*) echo "$*" ;;
        delete-keychain*) echo "deleted $2" ;;
      esac
    }
    pnpm() { echo "$*"; return 17; }
    source scripts/release/keychain.sh
  `;
  const env = { PATH: process.env.PATH, GITHUB_ACTIONS: "true", RUNNER_OS: "macOS", RUNNER_TEMP: "/fake" };
  const run = runner => spawnSync("bash", ["-c", script], {
    encoding: "utf8", env: { ...env, RUNNER_ENVIRONMENT: runner },
  });
  const blocked = run("self-hosted");
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, "");
  const result = run("github-hosted");
  assert.equal(result.status, 17, result.stderr);
  const lines = result.stdout.trim().split("\n");
  const path = lines[0].split(" ").at(-1);
  assert.match(path, /^\/fake\/locus-[a-f0-9]+\.keychain-db$/);
  assert.deepEqual(lines, [
    "default-keychain -d user -s " + path, "list-keychains -d user -s " + path,
    "test:consumer --require-keychain", "list-keychains -d user -s /fake/login keychain",
    "default-keychain -d user -s /fake/login keychain", "deleted " + path,
  ]);
});

test("release versions and platform constraints match the SDK", () => {
  validate(sdk, ["package/dist/index.js", "package/dist/index.d.ts"]);
  for (const target of targets) {
    const pkg = manifest(target);
    const files = ["package/package.json", "package/" + pkg.main];
    validate(pkg, files, target);
    assert.throws(() => validate({ ...pkg, version: "9.9.9-test" }, files, target), /Invalid manifest/);
    assert.throws(() => validate(pkg, [...files, "package/other.node"], target));
    assert.throws(() => validate({ ...pkg, cpu: ["wrong"] }, files, target));
  }
});

test("release fails before registry access when a required archive is absent", () => {
  const cwd = mkdtempSync(join(tmpdir(), "locus-release-"));
  try {
    const script = fileURLToPath(new URL("./release/qualify.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /locus-core-darwin-arm64/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("SDK archives exclude development tools and model weights", () => {
  for (const file of ["cli/index.js", "studio/main.js", "weights.onnx", "model.safetensors"]) {
    assert.throws(() => validate(sdk, ["package/dist/index.js", "package/dist/index.d.ts", "package/dist/" + file]));
  }
});

function benchmarkReport() {
  const results = Object.entries(rankings).flatMap(([key, expected]) => {
    const [mode, dimensions] = key.split("-");
    const samples = expected.map((list, i) => {
      const labels = list.split(" ");
      const [query, , relevant] = queries[i];
      return { query, labels, ms: 1, ...quality(labels, relevant) };
    });
    const mean = key => samples.reduce((sum, s) => sum + s[key], 0) / samples.length;
    return (mode === "fts" ? ["none"] : ["int8", "float32", "binary"]).map(format => ({
      mode, dimensions: Number(dimensions), format, memories: 10000, vaultBytes: 4096,
      count: 6, recallAt5: mean("recall"), ndcgAt5: mean("ndcg"), meanMs: 1, samples: structuredClone(samples),
    }));
  });
  return { version: "travel-v1", seed: 58, results };
}

test("retrieval metrics distinguish incomplete recall from a lower-ranked hit", () => {
  assert.deepEqual(quality(["a"], ["a", "b"]).recall, 0.5);
  const result = quality(["distractor", "a"], ["a"]);
  assert.equal(result.recall, 1);
  assert.ok(Math.abs(result.ndcg - 0.6309297535714575) < 1e-12);
});

test("retrieval evidence rejects missing modes, out-of-scope IDs and invalid measurements", () => {
  const report = benchmarkReport();
  verifyRetrieval(report);
  const row = report.results.pop();
  assert.throws(() => verifyRetrieval(report), /Missing retrieval runs/);
  report.results.push(row);
  row.samples[0].labels[0] = "expired";
  assert.throws(() => verifyRetrieval(report), /hybrid-32/);
  const malformed = benchmarkReport();
  malformed.results[0].vaultBytes = null;
  assert.throws(() => verifyRetrieval(malformed));
});

function agentTrace() {
  return Object.entries(plans).flatMap(([phase, steps]) => steps.map(step => ({
    phase, adapter: phase === "learn" ? "direct" : "json", user: step.user, expected: step.tool, attempted: step.tool, arguments: Object.keys(step.args).sort(),
    argumentsMatch: true, decision: step.reject ?? "approved", returned: expectedId(step),
    correct: true, effect: step.reject ? "none" : "verified",
  })));
}

test("scripted agent evidence rejects missing phases, wrong users, arguments and unapproved effects", () => {
  const trace = agentTrace();
  verifyAgent(trace);
  assert.throws(() => verifyAgent(trace.slice(1)), /Incomplete agent/);
  for (const change of [{ user: "priya" }, { attempted: "remember" }, { argumentsMatch: false },
    { returned: "priya.city" }, { correct: false }, { effect: "verified" }]) {
    const bad = agentTrace();
    Object.assign(bad.find(row => row.decision === "permission"), change);
    assert.throws(() => verifyAgent(bad));
  }
});

test("a tool cannot grant itself a namespace or deletion permission", () => {
  const step = plans.forget.find(s => s.tool === "forget");
  const call = { id: "one", tool: "forget", args: { field: "city" } };
  const decide = (proposal, expected = step) => authorize(proposal, expected, new Set(), new AbortController().signal);
  assert.equal(decide(call), "approved");
  assert.equal(decide(call, { ...step, confirmed: false }), "permission");
  assert.equal(decide({ ...call, args: { field: "city", namespace: "priya" } }), "schema");
  assert.equal(decide({ ...call, args: { field: "project" } }), "permission");
});

function fixtureMatrix(artifacts) {
  return targets.flatMap(target => ["v20.1.0", "v22.0.0", "v26.0.0"].map(node => ({
    target, node, scope: "matrix", model: "fixture-v1", commit: "current", artifacts, retrieval: benchmarkReport(), agents: agentTrace(),
    keychain: target.startsWith("darwin-") ? "isolated macOS Keychain" : "unavailable backend",
    openaiVersions, openaiMode: "offline",
    openaiAgents: agentTrace().map(row => ({ ...row, adapter: "openai-agents" })),
    framework, langchain: agentTrace().map(row => ({ ...row, adapter: "langchain" })),
    checks: checks.map(name => ({ name, status: "passed" })),
  })));
}

test("promotion requires platform-specific credential evidence on every target and Node version", () => {
  const artifacts = [{ name: sdk.name, integrity: "fixture" }];
  const reports = fixtureMatrix(artifacts);
  for (const report of reports) {
    const expected = report.keychain;
    const other = report.target.startsWith("darwin-") ? "unavailable backend" : "isolated macOS Keychain";
    delete report.keychain;
    assert.throws(() => verifyMatrix(reports, "current", artifacts), /Keychain/);
    for (const invalid of ["skipped locally", other, "failed"]) {
      report.keychain = invalid;
      assert.throws(() => verifyMatrix(reports, "current", artifacts), /Keychain/);
    }
    report.keychain = expected;
    for (const name of ["npm vault", "pnpm vault"]) {
      const check = report.checks.find(item => item.name === name);
      check.status = "skipped";
      assert.throws(() => verifyMatrix(reports, "current", artifacts), /vault/);
      check.status = "passed";
    }
  }
  verifyMatrix(reports, "current", artifacts);
});

test("promotion requires every check on these exact archives and commit", () => {
  const artifacts = [{ name: sdk.name, version: sdk.version, integrity: "candidate" }];
  const matrix = fixtureMatrix(artifacts);
  verifyMatrix(matrix, "current", artifacts);
  const without22 = matrix.filter(report => !report.node.startsWith("v22."));
  assert.throws(() => verifyMatrix(without22, "current", artifacts), /Missing consumers: .*\/22/);
  const substituted = structuredClone(matrix);
  substituted[0].openaiMode = "live";
  assert.throws(() => verifyMatrix(substituted, "current", artifacts), /offline/);
  substituted[0].openaiMode = "offline";
  substituted[0].openaiAgents = substituted[0].agents;
  assert.throws(() => verifyMatrix(substituted, "current", artifacts), /openai-agents/);
  delete substituted[0].openaiAgents;
  assert.throws(() => verifyMatrix(substituted, "current", artifacts), /Incomplete agent/);
  const missing = structuredClone(matrix);
  missing[0].langchain = missing[0].agents;
  assert.throws(() => verifyMatrix(missing, "current", artifacts), /langchain/);
  delete missing[0].langchain;
  assert.throws(() => verifyMatrix(missing, "current", artifacts), /Incomplete agent/);
  delete missing[0].agents;
  assert.throws(() => verifyMatrix(missing, "current", artifacts), /Incomplete agent/);
  assert.throws(() => verifyMatrix(matrix.slice(1), "current", artifacts), /Missing consumers/);
  assert.throws(() => verifyMatrix(matrix, "other", artifacts));
  assert.throws(() => verifyMatrix(matrix, "current", []), /different archives/);
  for (const status of ["failed", "skipped"]) {
    const incomplete = structuredClone(matrix);
    incomplete[0].checks[0].status = status;
    assert.throws(() => verifyMatrix(incomplete, "current", artifacts), /archive validation/);
  }
});

test("a missing mapping check, failed test or stale producer blocks promotion", () => {
  const steps = required.map(command => ({ command, status: "passed" }));
  const artifacts = [{ name: sdk.name, integrity: "candidate" }, { name: "@locus/core-linux-x64-gnu", integrity: "native" }];
  const report = { steps, version: sdk.version, target: "linux-x64", commit: "candidate", artifacts };
  assert.throws(() => verifyProducer(report, "candidate", []), /producer archives/);
  verifyProducer(report, "candidate", artifacts);
  assert.throws(() => verifyProducer(report, "other", artifacts));
  for (const command of ["check:coverage", "test:electron"]) {
    const incomplete = steps.filter(s => s.command !== command);
    assert.throws(() => verifyProducer({ ...report, steps: incomplete }, "candidate", artifacts), /Incomplete qualification/);
  }
  steps.find(s => s.command === "test:sdk").status = "failed";
  assert.throws(() => verifyProducer(report, "candidate", artifacts), /test:sdk/);
});

test("offline qualification rejects skipped adapter and storage checks without live credentials", () => {
  const artifacts = [{ name: sdk.name, integrity: "fixture" }];
  const reports = fixtureMatrix(artifacts);
  verifyMatrix(reports, "current", artifacts);
  for (const name of ["offline embedder ollama", "storage regression", "OpenAI Agents SDK (offline)", "LangChain"]) {
    const check = reports[0].checks.find(item => item.name === name);
    check.status = "skipped";
    assert.throws(() => verifyMatrix(reports, "current", artifacts), /darwin-arm64/);
    check.status = "passed";
  }
});

test("a clean exit alone cannot prove a consumer assertion executed", t => {
  const cwd = mkdtempSync(join(tmpdir(), "locus-behavior-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  stageConsumer(cwd, false);
  const item = behaviors[0];
  const run = expression => spawnSync(process.execPath, ["--input-type=module", "-e",
    'import { assertBehavior } from "./behavior.mjs"; ' + expression, item.file], { cwd });
  assert.equal(run("").status, 0);
  assert.throws(() => verifyBehavior(cwd, item), { code: "ENOENT" });
  assert.equal(run('assertBehavior("wrong", 1, 2)').status, 1);
  assert.throws(() => verifyBehavior(cwd, item), { code: "ENOENT" });
  const pass = 'assertBehavior(' + JSON.stringify(item.id) + ', 1, 1)';
  assert.equal(run(pass).status, 0);
  verifyBehavior(cwd, item);
  assert.throws(() => verifyBehavior(cwd, { ...item, id: "other" }), /Unexpected assertion/);
  assert.equal(run(pass).status, 1);
});

test("every installer needs executed behavior evidence even with green file checks", () => {
  const artifacts = [{ name: sdk.name, integrity: "fixture" }];
  const matrix = fixtureMatrix(artifacts);
  const report = matrix.at(-1);
  for (const manager of ["npm", "pnpm"]) {
    const name = behaviorName(manager, behaviors.find(item => item.probe === "sessions"));
    const index = report.checks.findIndex(item => item.name === name);
    assert.ok(index >= 0);
    const [row] = report.checks.splice(index, 1);
    assert.throws(() => verifyMatrix(matrix, "current", artifacts), { code: "ERR_ASSERTION" });
    report.checks.push(row);
    for (const status of ["failed", "skipped"]) {
      row.status = status;
      assert.throws(() => verifyMatrix(matrix, "current", artifacts), /checkpoints.load/);
    }
    row.status = "passed";
  }
  verifyMatrix(matrix, "current", artifacts);
  report.model = "live";
  assert.throws(() => verifyMatrix(matrix, "current", artifacts), /offline fixtures/);
});
