import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parallel, run } from "./parallel.mjs";
import { batches, hosts } from "./required.mjs";
import { host, sdk } from "./packages.mjs";

// Required jobs use only seeded or scripted consumers. No inherited provider
// settings, model paths or live switches, even on a provisioned workstation.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|OLLAMA|LOCUS|LANGCHAIN|LANGSMITH|AZURE|HF|HUGGINGFACE)_/i.test(key)));
// Qualification never writes new visual baselines.
delete env.STUDIO_PIXELS;
const platform = Object.values(hosts).find(entry => entry.target === host);
const groups = batches.map(batch => batch.map(command => ({ command, status: "skipped" })));
const report = {
  version: sdk.version, commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  node: process.version, target: process.platform + "-" + process.arch,
  steps: groups.flat(),
};
mkdirSync("target", { recursive: true });
for (const group of groups) await parallel(group, qualify);

async function qualify(step) {
  const start = performance.now();
  try {
    const keychain = step.command === "test:consumer" && platform?.keychain &&
      env.GITHUB_ACTIONS === "true";
    if (keychain) {
      await run("bash", ["scripts/release/keychain.sh"], env);
    } else {
      await run("pnpm", step.command.split(" "), env);
    }
    if (step.command === "build") {
      execFileSync(process.execPath, ["scripts/release/pack.mjs"], { env, stdio: "inherit" });
      execFileSync(process.execPath, ["packages/cli/dist/index.js", "--version"], { env, stdio: "inherit" });
    }
    if (step.command === "test:consumer") {
      const consumer = JSON.parse(readFileSync("target/consumer-report.json"));
      if (keychain && consumer.keychain !== "isolated macOS Keychain") {
        throw new Error("Missing isolated macOS Keychain evidence");
      }
      console.log("Credential check", consumer.keychain);
      report.artifacts = consumer.artifacts;
    }
    step.status = "passed";
  } catch (error) {
    step.status = "failed";
    throw error;
  } finally {
    step.ms = Math.round(performance.now() - start);
    writeFileSync("target/qualification.json", JSON.stringify(report, null, 2) + "\n");
  }
}
