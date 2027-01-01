import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { summary } from "./linux/summary.mjs";
import { checks } from "./release/evidence.mjs";
import { required } from "./release/required.mjs";

// This is a contributor declaration. No logs, credentials or local paths go to GitHub.
export function linuxDeclaration(sha, linux, linuxSummary) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const result = summary(linux, sha, true);
  assert.ok(result.success && result.text === linuxSummary.trim(), "Missing or failed Linux run");
  return `<!-- locus-local-v1 linux-msrv ${sha} -->`;
}

function verifyConsumer(mac, report, major) {
  assert.equal(report.node.split(".")[0], "v" + major);
  assert.equal(report.commit, mac.commit);
  assert.equal(report.target, mac.target);
  assert.equal(report.scope, "host");
  assert.deepEqual(report.artifacts, mac.artifacts);
  assert.deepEqual(report.checks.map(item => item.name).sort(), [...checks].sort());
  assert.ok(report.checks.every(item => item.status === "passed"));
}

export function verifyMac(sha, mac, consumer) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.equal(mac.commit, sha);
  assert.equal(mac.target, "darwin-arm64");
  assert.equal(mac.artifacts.length, 2);
  assert.deepEqual(mac.steps.map(item => item.command).sort(), [...required].sort());
  assert.ok(mac.steps.every(item => item.status === "passed"));
  assert.equal(mac.node, consumer.node);
  verifyConsumer(mac, consumer, 24);
}

export function declaration(sha, mac, consumer, linux, linuxSummary, extra) {
  verifyMac(sha, mac, consumer);
  for (const major of [20, 22, 26]) verifyConsumer(mac, extra[major], major);
  linuxDeclaration(sha, linux, linuxSummary);
  return `<!-- locus-local-v1 full-msrv ${sha} -->`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const sha = git("rev-parse", "HEAD");
  assert.equal(git("status", "--porcelain"), "", "Verify a clean commit");
  if (process.argv[2] === "--docs") {
    execFileSync(process.execPath, ["scripts/check-docs.mjs"], { stdio: "inherit" });
    console.log(`<!-- locus-local-v1 docs ${sha} -->`);
  } else {
    const json = name => JSON.parse(readFileSync("target/" + name + ".json"));
    if (process.argv[2] === "--verify-mac") {
      verifyMac(sha, json("qualification"), json("consumer-report"));
      process.exit(0);
    }
    const dir = "linux/" + sha;
    const linux = json(dir + "/results");
    const text = readFileSync("target/" + dir + "/summary.md", "utf8");
    console.log(process.argv[2] === "--linux" ? linuxDeclaration(sha, linux, text) :
      declaration(sha, json("qualification"), json("consumer-report"), linux, text,
        { 20: json("consumer-node20-report"), 22: json("consumer-node22-report"), 26: json("consumer-node26-report") }));
  }
}
