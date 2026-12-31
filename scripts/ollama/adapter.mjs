import assert from "node:assert/strict";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { runModel } from "../local-model/client.mjs";
import { plans, questions } from "../../tests/agents/contract.mjs";
import { models, nomic, prompt, tools } from "./models.mjs";

const [phase, , , mode, index] = process.argv.slice(2);
assert.ok(mode === "--fixture" || mode === "--live");
const fixture = mode === "--fixture" ? { scenario: "agent", directory: process.cwd(), log: "fault" } : undefined;
const controller = new AbortController();
for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => controller.abort());
const record = item => appendFileSync("metrics.jsonl", JSON.stringify({ phase, ...item }) + "\n");
const measured = new Set();
let fault = "";
let failure;

async function request(job) {
  const benchmark = !fault && !measured.has(job.mode);
  const signal = fault === "cancel" ? AbortSignal.any([controller.signal, AbortSignal.timeout(750)]) : controller.signal;
  const options = { ...job, benchmark, timeoutMs: fault === "slow" ? 1000 : 120000 };
  const { result, deferred, report } = await runModel(options, { fixture, signal }).catch(error => {
    failure = error;
    record({ fault, failed: true, stopped: error.report?.serverStopped });
    throw error;
  });
  if (deferred) {
    record({ fault, deferred });
    throw new Error(deferred);
  }
  assert.equal(report.serverStopped, true);
  assert.equal(report.finalInstances, 0);
  if (!fault) {
    measured.add(job.mode);
    const { model, coldMs, warmMs, contextTokens, loadedBytes, before, peak, settled, cleanupMs } = report;
    record({ model, coldMs, warmMs, contextTokens, loadedBytes, before, peak, settled, cleanupMs });
  }
  return result;
}

export function embedder(createOllamaEmbedder) {
  const adapter = createOllamaEmbedder({
    model: nomic.model, dimensions: 768,
    async fetch(url, init) {
      assert.equal(url, "http://127.0.0.1:11434/api/embed");
      assert.equal(init.redirect, "error");
      const { model, input } = JSON.parse(init.body);
      assert.equal(model, nomic.model);
      const embeddings = await request({ ...nomic, mode: "embed", input });
      return Response.json({ embeddings });
    },
  });
  return { ...adapter, modelId: adapter.modelId + "@" + nomic.digest };
}

async function checkFailures(db) {
  writeFileSync("fault", "");
  for (const pin of [models[index], nomic]) {
    const job = { ...pin, mode: pin === nomic ? "embed" : "chat", input: "probe" };
    const result = await runModel(job, { fixture: { ...fixture, pressure: "high" } });
    assert.equal(result.deferred, "memory pressure");
    assert.equal(result.report.serverPid, undefined);
    await assert.rejects(runModel({ ...job, digest: "0".repeat(64) }, { fixture }), error =>
      /digest mismatch/.test(error.message) && error.report.serverStopped && error.report.finalInstances === 0);
    record({ model: pin.model, pressure: "deferred", digestMismatch: "rejected" });
  }
  for (fault of ["missing", "unavailable", "partial", "malformed", "slow", "cancel"]) {
    failure = undefined;
    writeFileSync("fault", fault === "cancel" ? "slow" : fault);
    await assert.rejects(db.memory.putMany([{ content: "residue first" }, { content: "residue second" }]), { code: "IO_ERROR" });
    if (["slow", "cancel", "unavailable"].includes(fault)) {
      assert.equal(failure?.report?.serverStopped, true);
      if (fault !== "unavailable") assert.equal(failure.report.finalInstances, 0);
    } else {
      assert.equal(failure, undefined);
    }
    assert.equal(existsSync("active.json"), false);
    assert.deepEqual(await db.memory.list(), []);
    assert.deepEqual(await db.memory.search("residue", { hybrid: false }), []);
    record({ rejected: fault });
  }
  fault = "";
  writeFileSync("fault", "");
  assert.deepEqual(await db.memory.search("residue", { vectorOnly: true }), []);
}

export async function restore(db, phase) {
  const session = "ollama-state";
  if (phase === "learn") {
    if (fixture) await checkFailures(db);
    await db.sessions.create({ id: session, namespace: "runner" });
  }
  const prior = await db.checkpoints.load(session);
  const ids = phase === "learn" ? {} : prior.state.ids;
  let turn = 0;
  return {
    name: "ollama", ids,
    async invoke(user, call, dispatch) {
      const step = plans[phase][turn++];
      // The invalid, duplicate, injection and interrupted SQL probes are
      // deliberate control inputs. They never count toward model accuracy.
      if (!step || step.reject) return dispatch(call);
      assert.equal(step.user, user);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const calls = await request({ ...models[index], mode: "chat", tools, input: prompt(step) });
        const selected = calls.length === 1 && calls[0].function;
        const correct = selected?.name === call.tool && isDeepStrictEqual(selected.arguments, call.args);
        const attempted = tools.find(t => t.function.name === selected?.name)?.function.name ?? "invalid";
        record({ attempt, id: call.id, expected: call.tool, attempted, correct });
        if (correct) return dispatch({ id: call.id, tool: selected.name, args: selected.arguments });
      }
      throw new Error("No authorized tool selection");
    },
    match(hits, question, user) {
      const field = Object.keys(questions).find(key => questions[key] === question);
      const rank = hits.findIndex(hit => hit.content.startsWith(field + ": "));
      const label = user + "." + field;
      const match = hits[rank];
      if (match) assert.equal(match.id, ids[label]);
      record({ label, rank: rank + 1, expected: Boolean(plans[phase][turn - 1].answer) });
      return match;
    },
    async save() {
      await db.checkpoints.save(session, {
        step: (prior?.step ?? 0) + 1, parentCheckpointId: prior?.id, state: { ids },
      });
    },
  };
}
