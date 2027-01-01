import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { summary } from "./linux/summary.mjs";
import { checks } from "./release/evidence.mjs";
import { required } from "./release/required.mjs";

function fixture() {
  const artifacts = [{ integrity: "native" }, { integrity: "sdk" }];
  const reports = { msrv: { commit: "head", version: "1.88.0", status: "passed" }, qualification: {
    commit: "head", target: "linux-x64", node: "v24.0.0", artifacts,
    steps: required.map(command => ({ command, status: "passed" })),
  } };
  for (const major of [20, 22, 24, 26]) {
    reports["node" + major] = {
      commit: "head", target: "linux-x64-gnu", scope: "host", node: "v" + major + ".0.0",
      artifacts, checks: checks.map(name => ({ name, status: "passed" })),
    };
  }
  return reports;
}

test("Linux PR summary requires complete same-commit and same-archive results", () => {
  const reports = fixture();
  const result = summary(reports, "head", true);
  assert.equal(result.success, true);
  assert.ok(result.text.includes("| Minimum Rust | Passed | Rust 1.88.0 |"));
  assert.ok(result.text.includes("| Environment | Node.js | Suite | Result | Evidence |"));
  assert.ok(result.text.includes(`| Linux x64 · emulated | 24 | Full suite | Passed | ${required.length}/${required.length} stages |`));
  assert.equal(summary(reports, "head", false).success, false);
  assert.equal(summary(reports, "other", true).success, false);
  for (const change of [
    r => delete r.msrv,
    r => { r.msrv.commit = "other"; },
    r => { r.msrv.status = "failed"; },
    r => { r.msrv.version = "invalid"; },
    r => delete r.node20,
    r => delete r.node22,
    r => { r.node26.node = "v24.0.0"; },
    r => { r.node24.artifacts = []; },
    r => { r.node20.commit = "stale"; },
    r => { r.qualification.target = "darwin-arm64"; },
    r => { r.qualification.steps[0].status = "failed"; },
    r => { r.node26.checks[0].status = "skipped"; },
  ]) {
    const broken = fixture();
    change(broken);
    assert.equal(summary(broken, "head", true).success, false);
  }
});

test("split OrbStack jobs validate only their own reports and local evidence still needs both", () => {
  const { msrv, ...linux } = fixture();
  const rust = summary({ msrv }, "head", true, "msrv");
  assert.equal(rust.success, true);
  assert.doesNotMatch(rust.text, /Full suite|Packaged SDK/);
  const full = summary(linux, "head", true, "linux");
  assert.equal(full.success, true);
  assert.doesNotMatch(full.text, /Minimum Rust/);
  assert.equal(summary(linux, "head", true).success, false);
  assert.equal(summary({ msrv }, "head", true).success, false);
  for (const mode of ["msrv", "linux"]) {
    assert.equal(summary({}, "head", true, mode).success, false);
    assert.equal(summary(fixture(), "stale", true, mode).success, false);
    assert.equal(summary(fixture(), "head", false, mode).success, false);
  }
  assert.throws(() => summary(fixture(), "head", true, "typo"));
});

test("Linux PR summary labels emulation and keeps arbitrary logs private", () => {
  const reports = fixture();
  reports.node20.checks[0].name = "private log";
  delete reports.node26;
  const { text } = summary(reports, "head", false);
  assert.match(text, /emulated/);
  assert.match(text, /26 \| Packaged SDK \| Skipped \| 0\/\d+ checks · No report/);
  assert.match(text, /20 \| Packaged SDK \| Failed .*Incomplete check · archive validation/);
  assert.doesNotMatch(text, /private log/);
});

test("Linux entry point separates minimum Rust from stable tests", { skip: process.platform === "win32" }, t => {
  const cwd = mkdtempSync(join(tmpdir(), "locus-split-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stub = (name, command) => writeFileSync(join(cwd, name), "#!/bin/bash\n" + command, { mode: 0o755 });
  mkdirSync(join(cwd, "target"));
  mkdirSync(join(cwd, "scripts"));
  stub("scripts/check-msrv.sh", 'if [[ $1 == --print-minimum ]]; then echo 1.88.0; else echo rust; fi');
  for (const cmd of ["node", "rustc", "chromium", "git", "jq"]) stub(cmd, "exit 0");
  stub("pnpm", 'echo "$1"');
  const entry = fileURLToPath(new URL("./linux/test.sh", import.meta.url));
  for (const [mode, expected] of [["msrv", "rust"], ["linux", "test:all"], ["all", "rust\ntest:all"]]) {
    const result = spawnSync("bash", [entry, mode], {
      cwd, env: { ...process.env, PATH: cwd + ":" + process.env.PATH }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected);
  }
});

test("runner stops only its active container before deleting the workspace on TERM", { skip: process.platform === "win32" }, t => {
  const cwd = mkdtempSync(join(tmpdir(), "locus-linux-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const stub = (name, script) => writeFileSync(join(cwd, name), "#!/bin/bash\n" + script, { mode: 0o755 });
  stub("git", 'echo fixture');
  stub("docker", `
    shift 2 # --context orbstack
    case "$1 $2" in
      build*) cat >/dev/null ;;
      "volume create") echo "$*" >> calls; echo workspace ;;
      create*) echo "$*" | head -1 >> calls; echo owned-container ;;
      "start -ai")
        cat >/dev/null
        kill -TERM "$PPID"
        # Only the cleanup handler can unblock the attached client.
        for i in {1..100}; do [[ -f stopped ]] && exit 0; sleep 0.02; done
        echo "cleanup timed out" >> calls; exit 1 ;;
      "rm -f") echo "$*" >> calls; touch stopped ;;
      "volume rm") echo "$*" >> calls ;;
      *) exit 2 ;;
    esac
  `);
  const result = spawnSync("bash", [fileURLToPath(new URL("./linux/run.sh", import.meta.url))], {
    cwd, env: { ...process.env, LOCUS_ORB_JOB: "123-1", CARGO_BUILD_JOBS: "2", PATH: cwd + ":" + process.env.PATH }, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 143, result.stderr);
  const [volume, create, ...cleanup] = readFileSync(join(cwd, "calls"), "utf8").split("\n");
  assert.equal(volume, "volume create --label locus.orb-job=123-1");
  assert.match(create, /--label locus\.orb-job=123-1 -e CARGO_BUILD_JOBS=2/);
  assert.equal(cleanup.join("\n"), "rm -f owned-container\nvolume rm workspace\n");
});

test("local declaration binds complete macOS and OrbStack results to the same head", async () => {
  const { declaration, linuxDeclaration } = await import("./local-evidence.mjs");
  const sha = "1".repeat(40);
  const linux = fixture();
  for (const report of Object.values(linux)) report.commit = sha;
  const mac = { ...structuredClone(linux.qualification), target: "darwin-arm64" };
  const consumer = { ...structuredClone(linux.node24), target: mac.target };
  const extra = { 20: { ...consumer, node: "v20.0.0" }, 22: { ...consumer, node: "v22.0.0" }, 26: { ...consumer, node: "v26.0.0" } };
  const text = summary(linux, sha, true).text;
  assert.equal(linuxDeclaration(sha, linux, text), `<!-- locus-local-v1 linux-msrv ${sha} -->`);
  assert.throws(() => linuxDeclaration("2".repeat(40), linux, text));
  assert.throws(() => linuxDeclaration(sha, { ...linux, msrv: undefined }, text));
  assert.throws(() => linuxDeclaration(sha, { ...linux, node26: undefined }, text));
  assert.throws(() => linuxDeclaration(sha, linux, "passed"));
  assert.equal(declaration(sha, mac, consumer, linux, text, extra), `<!-- locus-local-v1 full-msrv ${sha} -->`);
  for (const change of [
    r => delete r.extra[20],
    r => delete r.extra[22],
    r => { r.extra[26].commit = "stale"; },
    r => { r.extra[20].node = "v24.0.0"; },
    r => { r.extra[26].artifacts = []; },
    r => { r.extra[20].checks = []; },
    r => delete r.linux.msrv,
    r => { r.linux.msrv.status = "failed"; },
    r => { r.mac.commit = "stale"; },
    r => { r.mac.steps[2].status = "failed"; },
    r => { r.consumer.target = "linux-x64-gnu"; },
    r => { r.consumer.checks.pop(); },
    r => { r.consumer.artifacts[0].integrity = "other"; },
    r => { r.linux.node26.checks[0].status = "failed"; },
    r => { r.text = summary(linux, sha, false).text; },
  ]) {
    const r = structuredClone({ mac, consumer, linux, text, extra });
    change(r);
    assert.throws(() => declaration(sha, r.mac, r.consumer, r.linux, r.text, r.extra));
  }
});
