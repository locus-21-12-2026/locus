import assert from "node:assert/strict";
import OpenAI from "openai";
import { OpenAIResponsesModel, Runner, setTracingDisabled } from "@openai/agents";

setTracingDisabled(true);
export const runner = new Runner({ tracingDisabled: true });
export const modelName = "gpt-6-luna";
export const settings = { store: false, maxTokens: 512 };
export const prompt = "Look up the fictional project Atlas.";

export function model(fetch, apiKey = "offline") {
  const client = new OpenAI({ apiKey, baseURL: "https://api.openai.com/v1", fetch,
    maxRetries: 0, timeout: 15000 });
  return new OpenAIResponsesModel(client, modelName);
}

export function reply(...calls) {
  return Response.json({
    id: "resp_fixture", object: "response", status: "completed", model: modelName,
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    output: calls.map(({ id, tool, args }) => ({
      type: "function_call", call_id: id, name: tool, arguments: JSON.stringify(args), status: "completed",
    })),
  });
}

// The provider can see only a fixed synthetic prompt and static tool schemas.
// Model results, vault IDs, credentials and session history stay in the process.
export function checkRequest(url, init, names, stream = false) {
  assert.equal(String(url), "https://api.openai.com/v1/responses");
  assert.equal(init.method, "POST");
  const { tools, ...body } = JSON.parse(init.body);
  assert.deepEqual(body, {
    model: modelName, input: [{ role: "user", content: prompt }], include: [],
    max_output_tokens: 512, store: false, stream,
  });
  assert.deepEqual(tools.map(t => t.name), names);
  assert.ok(tools.every(t => t.type === "function" && t.strict));
  assert.ok(Buffer.byteLength(init.body) <= 8192);
}
