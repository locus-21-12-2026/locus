import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Copy only the standalone programs. Their SDK imports must resolve in the
// temporary installation, without workspace node_modules or build tooling.
export function stageAgents(cwd) {
  const dir = join(cwd, "agent");
  mkdirSync(dir);
  for (const file of ["contract.mjs", "replay.mjs", "scenario.mjs", "tools.mjs", "worker.mjs"]) {
    copyFileSync(new URL("../../tests/agents/" + file, import.meta.url), join(dir, file));
  }
}

export function stageConsumer(cwd, live) {
  if (live) {
    mkdirSync(join(cwd, "agent"));
    copyFileSync(new URL("./agent/live.mjs", import.meta.url), join(cwd, "agent/live.mjs"));
    return;
  }
  stageAgents(cwd);
  for (const file of ["behavior.mjs", "probe.mjs", "consumer.mts", "playground.mjs", "vault.mjs", "memory.mjs", "blobs.mjs", "sessions.mjs",
    "sql.mjs", "audit.mjs", "adapters.mjs", "retrieval.mjs", "retrieval-fixture.mjs", "retrieval-labels.mjs"]) {
    copyFileSync(new URL("../../tests/consumer/" + file, import.meta.url), join(cwd, file));
  }
  copyFileSync(new URL("../../examples/quickstart-node/index.mjs", import.meta.url), join(cwd, "quickstart.mjs"));
}
