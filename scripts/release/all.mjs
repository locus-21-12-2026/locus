import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hosts, required } from "./required.mjs";
import { host, sdk } from "./packages.mjs";

// Required jobs use only seeded or scripted consumers. No inherited provider
// settings, model paths or live switches, even on a provisioned workstation.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(OPENAI|ANTHROPIC|GOOGLE|GEMINI|OLLAMA|LOCUS|LANGCHAIN|LANGSMITH|AZURE|HF|HUGGINGFACE)_/i.test(key)));
// Qualification never writes new visual baselines.
delete env.STUDIO_PIXELS;
const platform = Object.values(hosts).find(entry => entry.target === host);
const report = {
  version: sdk.version, commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  node: process.version, target: process.platform + "-" + process.arch,
  steps: required.map(command => ({ command, status: "skipped" })),
};
mkdirSync("target", { recursive: true });
for (const step of report.steps) {
  const start = performance.now();
  step.status = "failed";
  try {
    const keychain = step.command === "test:consumer" && platform?.keychain &&
      env.GITHUB_ACTIONS === "true";
    if (keychain) {
      execFileSync("bash", ["scripts/release/keychain.sh"], { env, stdio: "inherit" });
    } else {
      execFileSync("pnpm", step.command.split(" "), { env, stdio: "inherit", shell: process.platform === "win32" });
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
  } finally {
    step.ms = Math.round(performance.now() - start);
    writeFileSync("target/qualification.json", JSON.stringify(report, null, 2) + "\n");
  }
}
