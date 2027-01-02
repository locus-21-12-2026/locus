import { readFileSync } from "node:fs";
import { verifyAgent } from "../../tests/agents/contract.mjs";
import { quality, queries, rankings, version } from "../../tests/consumer/retrieval-labels.mjs";
import assert from "node:assert/strict";
import { behaviorName, behaviors } from "./behaviors.mjs";
import { required, packagedNodes } from "./required.mjs";
import { sdk, targets } from "./packages.mjs";

export const framework = JSON.parse(readFileSync(new URL("../../examples/langchain/package.json", import.meta.url))).devDependencies;
export const openaiVersions = JSON.parse(readFileSync(new URL("../../examples/openai-agents/package.json", import.meta.url))).devDependencies;
export const adapters = ["default", "custom", "ollama", "openai", "gemini"];
export const checks = [
  "archive validation",
  "storage regression",
  "retrieval",
  "scripted agents",
  "LangChain",
  "OpenAI Agents SDK (offline)",
  ...["npm", "pnpm"].flatMap(manager =>
    ["clean", "TypeScript", "quickstart", "vault", "memory", "blobs", "sessions", "SQL", "audit", "playground", "frozen", "omitted"].map(name => manager + " " + name)),
  ...["npm", "pnpm"].flatMap(manager => behaviors.map(item => behaviorName(manager, item))),
  ...adapters.map(provider => "offline embedder " + provider),
  "original missing dependency regression",
];

export function inventory(packages) {
  return packages.map(({ pkg, integrity, bytes, addonBytes }) =>
    ({ name: pkg.name, version: pkg.version, integrity, archiveBytes: bytes.length, addonBytes: addonBytes ?? null }));
}

export function verifyProducer(report, commit, artifacts) {
  assert.equal(report.version, sdk.version);
  assert.equal(report.commit, commit);
  assert.equal(report.target, "linux-x64");
  const linux = artifacts.filter(item => [sdk.name, "@locus/core-linux-x64-gnu"].includes(item.name));
  assert.equal(linux.length, 2, "Missing producer archives");
  assert.deepEqual(report.artifacts, linux, "Unexpected producer archives");
  assert.deepEqual(report.steps.map(step => step.command), required, "Incomplete qualification");
  for (const step of report.steps) assert.equal(step.status, "passed", step.command);
}

// A successful job for another commit, archive or runtime cannot qualify this release.
export function verifyMatrix(reports, commit, artifacts) {
  assert.ok(commit, "Missing release commit");
  const pending = new Set(targets.flatMap(target => packagedNodes.map(node => target + "/" + node)));
  for (const report of reports) {
    assert.equal(report.scope, "matrix");
    assert.equal(report.model, "fixture-v1", "Expected offline fixtures");
    verifyRetrieval(report.retrieval);
    verifyAgent(report.agents);
    verifyAgent(report.langchain, "langchain");
    assert.deepEqual(report.framework, framework);
    verifyAgent(report.openaiAgents, "openai-agents");
    assert.deepEqual(report.openaiVersions, openaiVersions);
    assert.equal(report.openaiMode, "offline");
    assert.equal(report.commit, commit);
    assert.deepEqual(report.artifacts, artifacts, "Consumer tested different archives");
    const job = report.target + "/" + processMajor(report.node);
    assert.ok(pending.delete(job), "Unexpected or duplicate consumer result " + job);
    const expected = report.target.startsWith("darwin-") ? "isolated macOS Keychain" : "unavailable backend";
    assert.equal(report.keychain, expected, job + " requires Keychain evidence: " + expected);
    assert.deepEqual(report.checks.map(check => check.name).sort(), [...checks].sort());
    for (const check of report.checks) assert.equal(check.status, "passed", job + " " + check.name);
  }
  assert.equal(pending.size, 0, "Missing consumers: " + [...pending].join(", "));
}

function processMajor(version) {
  return version.match(/^v(\d+)\./)?.[1];
}

export function verifyRetrieval(report) {
  assert.equal(report?.version, version, "Missing retrieval benchmark");
  assert.equal(report.seed, 58);
  const pending = new Set(["fts-0-none"]);
  for (const format of ["int8", "float32", "binary"]) {
    for (const key of Object.keys(rankings).filter(k => k !== "fts-0")) pending.add(key + "-" + format);
  }
  for (const row of report.results) {
    const key = row.mode + "-" + row.dimensions;
    assert.ok(pending.delete(key + "-" + row.format), "Unknown or duplicate retrieval run");
    assert.equal(row.memories, 10000);
    assert.equal(row.count, 6);
    assert.ok(Number.isSafeInteger(row.vaultBytes) && row.vaultBytes > 0);
    assert.deepEqual(row.samples.map(s => s.labels.join(" ")), rankings[key], key);
    row.samples.forEach(({ query, labels, recall, ndcg }, i) => {
      assert.equal(query, queries[i][0]);
      const expected = quality(labels, queries[i][2]);
      assert.equal(recall, expected.recall);
      assert.ok(Math.abs(ndcg - expected.ndcg) < 1e-12);
    });
    for (const [metric, average] of [["ms", "meanMs"], ["recall", "recallAt5"], ["ndcg", "ndcgAt5"]]) {
      const values = row.samples.map(s => s[metric]);
      assert.ok(values.every(x => Number.isFinite(x) && x >= 0 && (metric === "ms" || x <= 1)));
      assert.equal(row[average], values.reduce((a, b) => a + b, 0) / row.count);
    }
  }
  assert.equal(pending.size, 0, "Missing retrieval runs");
}
