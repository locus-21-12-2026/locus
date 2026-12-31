import assert from "node:assert/strict";
import { Agent, tool } from "@openai/agents";
import { z } from "zod";
import { model, modelName, prompt, runner, settings } from "./transport.mjs";

const cost = (input, output) => (input * 0.125 + output * 0.50) / 1e6;
const capUSD = 0.001;

// One fixed request. Rebuild the HTTP headers and reject any change to the body
// before transport, including dynamic tool descriptions or extra context.
export function guardedFetch(send, key) {
  let used = false;
  return async (url, init) => {
    if (used) throw new Error("Request budget exhausted");
    used = true;
    assert.equal(String(url), "https://api.openai.com/v1/responses");
    assert.equal(init.method, "POST");
    assert.ok(Buffer.byteLength(init.body) <= 2048);
    assert.deepEqual(JSON.parse(init.body), {
      model: modelName, input: [{ role: "user", content: prompt }], include: [],
      max_output_tokens: 512, tool_choice: "required", parallel_tool_calls: false, stream: false, store: false,
      tools: [{ type: "function", name: "lookup", description: "Look up Atlas", strict: true,
        parameters: { $schema: "http://json-schema.org/draft-07/schema#", type: "object",
          properties: {}, additionalProperties: false, required: [] } }],
    });
    assert.ok(cost(4096, settings.maxTokens) <= capUSD);
    return send(url, {
      method: "POST", body: init.body, signal: init.signal, redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    });
  };
}

export async function lookup(db, send, key) {
  const session = await db.sessions.create({ namespace: "runner" });
  const state = { project: "Atlas" };
  const saved = await db.checkpoints.save(session.id, { step: 1, state });
  let calls = 0;
  const agent = new Agent({
    name: "lookup", model: model(guardedFetch(send, key), key),
    modelSettings: { ...settings, toolChoice: "required", parallelToolCalls: false },
    toolUseBehavior: "stop_on_first_tool",
    tools: [tool({
      name: "lookup", description: "Look up Atlas", parameters: z.strictObject({}), errorFunction: null,
      async execute() {
        assert.equal(++calls, 1);
        return (await db.checkpoints.load(session.id)).state.project;
      },
    })],
  });
  const result = await runner.run(agent, prompt, { maxTurns: 1 });
  assert.equal(calls, 1);
  assert.equal(result.finalOutput, state.project);
  assert.deepEqual(await db.checkpoints.load(session.id), saved);
  const { providerData, usage: { inputTokens, outputTokens } } = result.rawResponses[0];
  assert.ok(Number.isInteger(inputTokens) && inputTokens > 0 && inputTokens <= 4096);
  assert.ok(Number.isInteger(outputTokens) && outputTokens > 0 && outputTokens <= 512);
  // Conservative per-million rates in USD, including cache writes.
  const estimatedUSD = cost(inputTokens, outputTokens);
  assert.ok(estimatedUSD <= capUSD);
  return { model: providerData.model, inputTokens, outputTokens, estimatedUSD, lookup: "passed", checkpoint: "unchanged" };
}
