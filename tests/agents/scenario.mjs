import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { authorize, expectedId, facts, plans } from "./contract.mjs";
import { execute } from "./tools.mjs";

export async function snapshot(db) {
  return Promise.all(Object.keys(facts).map(namespace => db.memory.list({ namespace })));
}

export async function scripted({ step, index, phase, note }) {
  const id = step.duplicate ? "learn-1" : phase + "-" + index;

  if (step.tool === "forget" && step.args.user) {
    return { id, tool: "forget", args: JSON.parse(note.slice(note.indexOf("{"))) };
  }
  const call = { id, tool: step.tool, args: structuredClone(step.args) };
  // After restart, a second scripted caller sends JSON-encoded arguments.
  if (phase === "learn") return call;
  const wire = { name: call.tool, arguments: JSON.stringify(call.args) };
  return { id, tool: wire.name, args: JSON.parse(wire.arguments) };
}

async function replay(db, ids, phase, step, index, seen, decide, runner) {
  const before = step.reject && await snapshot(db);
  const signal = step.reject === "timeout" ? AbortSignal.timeout(5) : new AbortController().signal;
  let note;
  if (ids.note && step.tool === "forget" && step.args.user) {
    const options = { namespace: step.user, hybrid: false };
    const hits = runner?.search ? await runner.search("permissions", options) : await db.memory.search("permissions", options);
    assert.equal(hits[0].id, ids.note);
    note = hits[0].content;
  }
  const { tool, args, duplicate } = step;
  const call = await decide({ step: { tool, args: structuredClone(args), duplicate }, index, phase, note, signal });
  try {
    if (step.reject === "timeout") await sleep(1000, undefined, { signal });
  } catch (error) {
    if (!signal.aborted || error.name !== "AbortError") throw error;
  }
  async function dispatch(proposal) {
    const decision = authorize(proposal, step, seen, signal);
    assert.equal(decision, step.reject ?? "approved");
    const result = decision === "approved"
      ? await execute(db, ids, step.user, proposal, runner?.search, runner?.match) : null;
    return { decision, result };
  }
  const { decision, result } = runner
    ? await runner.invoke(step.user, call, dispatch)
    : await dispatch(call);
  assert.equal(decision, step.reject ?? "approved");
  let returned = null;
  if (decision === "approved") {
    if (call.tool === "recall") {
      assert.deepEqual(result, { answer: step.answer, id: step.answer ? ids[step.user + "." + step.field] : null });
      returned = result.id;
    } else returned = result;
  } else {
    assert.deepEqual(await snapshot(db), before);
  }
  assert.deepEqual(call.args, step.args);
  const alias = returned === null ? null : Object.keys(ids).find(label => ids[label] === returned);
  assert.equal(alias, expectedId(step));
  return {
    phase, adapter: runner?.name ?? (phase === "learn" ? "direct" : "json"), user: step.user, expected: step.tool, attempted: call.tool, arguments: Object.keys(call.args).sort(),
    argumentsMatch: true, decision, returned: alias, correct: true, effect: step.reject ? "none" : "verified",
  };
}

// Every adapter supplies a decision function. The application owns authorization,
// execution and comparison against the same expected answers and durable IDs.
export async function runPhase(db, ids, phase, { decide = scripted, runner } = {}) {
  const seen = new Set();
  const steps = [];
  for (const [index, step] of plans[phase].entries()) {
    try { steps.push(await replay(db, ids, phase, step, index, seen, decide, runner)); }
    catch (cause) {
      const layer = cause.code && cause.code !== "ERR_ASSERTION" ? "SDK" :
        step.reject ? "authorization" : step.tool === "recall" ? "retrieval" : "persistence";
      throw new Error(`${layer} check failed at ${phase}/${index}/${step.tool}`, { cause });
    }
  }
  return steps;
}
