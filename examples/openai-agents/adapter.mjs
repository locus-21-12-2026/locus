import assert from "node:assert/strict";
import { Agent, tool } from "@openai/agents";
import { z } from "zod";
import { checkRequest, model, prompt, reply, runner, settings } from "./transport.mjs";
import { checkBudget, checkFaults, checkHandoff, checkStream } from "./faults.mjs";

const field = z.enum(["name", "city", "project", "language"]);
const write = z.strictObject({ field, value: z.string() });
const schemas = {
  remember: write, correct: write, recall: z.strictObject({ question: z.string() }),
  forget: z.strictObject({ field }), note: z.strictObject({}),
  invoice: z.strictObject({ action: z.enum(["store", "cite", "delete"]) }),
  trip: z.strictObject({ action: z.enum(["flights", "hotels", "expenses", "fork"]) }),
};

async function invoke(call, dispatch) {
  let requests = 0;
  let executions = 0;
  const tools = Object.entries(schemas).map(([name, parameters]) => tool({
    name, parameters, description: "Request " + name,
    errorFunction: (context, error) => {
      if (error.name !== "InvalidToolInputError") throw error;
      return JSON.stringify({ decision: "schema", result: null });
    },
    async execute(args, context, { toolCall }) {
      assert.equal(++executions, 1);
      return dispatch({ id: toolCall.callId, tool: name, args });
    },
  }));
  const agent = new Agent({
    name: "Fixture", tools, modelSettings: settings, toolUseBehavior: "stop_on_first_tool",
    model: model(async (url, init) => {
      assert.equal(++requests, 1);
      checkRequest(url, init, Object.keys(schemas));
      return reply(call);
    }),
  });
  const result = await runner.run(agent, prompt, { maxTurns: 1 });
  const [selected] = result.rawResponses[0].output;
  assert.deepEqual({ id: selected.callId, tool: selected.name, args: JSON.parse(selected.arguments) }, call);
  const outcome = JSON.parse(result.finalOutput);
  assert.equal(executions, outcome.decision === "schema" ? 0 : 1);
  return outcome;
}

const session = "openai-replay";
export async function restore(db, phase) {
  if (phase === "learn") await db.sessions.create({ id: session, namespace: "runner" });
  const previous = await db.checkpoints.load(session);
  const state = phase === "learn" ? { ids: {}, threads: { rahul: [], priya: [] } } : previous.state;
  if (phase === "resume") {
    assert.deepEqual(state.pending, { user: "rahul", prompt });
    await checkHandoff(db, state, state.pending);
    delete state.pending;
  }
  if (phase === "verify") {
    await checkFaults(db);
    await checkBudget(db);
  }
  return {
    name: "openai-agents", ids: state.ids,
    async invoke(user, call, dispatch) {
      const outcome = await invoke(call, dispatch);
      state.threads[user].push({ id: call.id, tool: call.tool, ...outcome });
      return outcome;
    },
    async save() {
      if (phase === "learn") state.pending = { user: "rahul", prompt };
      await db.checkpoints.save(session, {
        state, parentCheckpointId: previous?.id, step: (previous?.step ?? 0) + 1,
      });
      if (phase === "learn") {
        await checkStream();
        assert.deepEqual((await db.checkpoints.load(session)).state, state);
      }
    },
  };
}
