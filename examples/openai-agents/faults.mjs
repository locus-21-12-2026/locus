import assert from "node:assert/strict";
import { Agent, handoff, MaxTurnsExceededError, tool } from "@openai/agents";
import { z } from "zod";
import { checkRequest, model, prompt, reply, runner, settings } from "./transport.mjs";

export async function checkHandoff(db, state, pending) {
  const context = { thread: state.threads[pending.user], namespace: pending.user };
  let started = 0;
  let release;
  const both = new Promise(resolve => { release = resolve; });
  const read = tool({
    name: "read", description: "Read a saved field", errorFunction: null,
    parameters: z.strictObject({ field: z.enum(["name", "project"]) }),
    async execute({ field }, run) {
      assert.deepEqual(run.context, context);
      if (++started === 2) release();
      await both;
      const id = state.ids["rahul." + field];
      assert.ok(run.context.thread.some(entry => entry.result === id));
      assert.ok(!run.context.thread.some(entry => entry.result === state.ids["priya." + field]));
      const record = await db.memory.get(id);
      assert.equal(record.namespace, run.context.namespace);
      return record.content;
    },
  });
  const reader = new Agent({
    name: "reader", tools: [read], modelSettings: settings, toolUseBehavior: "stop_on_first_tool",
    model: model(async (url, init) => {
      checkRequest(url, init, ["read"]);
      return reply(...["name", "project"].map(field => ({ id: field, tool: "read", args: { field } })));
    }),
  });
  const router = new Agent({
    name: "router", modelSettings: settings,
    handoffs: [handoff(reader, { inputFilter: data => ({ ...data, preHandoffItems: [], newItems: [] }) })],
    model: model(async (url, init) => {
      checkRequest(url, init, ["transfer_to_reader"]);
      return reply({ id: "route", tool: "transfer_to_reader", args: {} });
    }),
  });
  const result = await runner.run(router, pending.prompt, { context, maxTurns: 2, signal: AbortSignal.timeout(5000) });
  assert.equal(result.lastAgent.name, "reader");
  assert.deepEqual(result.newItems.filter(item => item.type === "tool_call_output_item").map(i => i.output).sort(),
    ["name: Rahul", "project: Atlas"]);
}

export async function checkFaults(db) {
  const bookings = () => db.sql.query("SELECT * FROM bookings ORDER BY action");
  const before = await bookings();
  let executed = 0;
  const probe = tool({
    name: "probe", description: "Check execution count", parameters: z.strictObject({}),
    execute: async () => { executed++; return "done"; },
  });
  for (const status of [401, 429, 503, "timeout", "limit"]) {
    let requests = 0;
    const agent = new Agent({
      name: "probe", tools: [probe], modelSettings: settings,
      model: model(async (url, init) => {
        checkRequest(url, init, ["probe"]);
        requests++;
        if (status === "limit") return reply({ id: "limit", tool: "probe", args: {} });
        if (status === "timeout") throw new DOMException("Timed out", "AbortError");
        return Response.json({ error: { message: "fixture" } }, { status });
      }),
    });
    await assert.rejects(runner.run(agent, prompt, { maxTurns: 1 }), error => {
      if (status === "limit") return error instanceof MaxTurnsExceededError;
      if (status === "timeout") return error.constructor.name === "APIConnectionTimeoutError";
      return error.status === status;
    });
    assert.equal(requests, 1);
    assert.equal(executed, status === "limit" ? 1 : 0);
    assert.deepEqual(await bookings(), before);
  }
}

export async function checkStream() {
  const agent = new Agent({
    name: "stream", modelSettings: settings,
    model: model(async (url, init) => {
      checkRequest(url, init, [], true);
      const partial = { type: "response.output_text.delta", delta: "partial", output_index: 0, content_index: 0 };
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(partial) + "\n\n"));
          init.signal.addEventListener("abort", () => controller.error(new Error("interrupted")), { once: true });
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }),
  });
  const controller = new AbortController();
  const result = await runner.run(agent, prompt, { maxTurns: 1, stream: true, signal: controller.signal });
  const chunks = [];
  for await (const chunk of result.toTextStream()) {
    chunks.push(chunk);
    controller.abort();
  }
  await result.completed;
  assert.deepEqual(chunks, ["partial"]);
  assert.equal(result.rawResponses.length, 0);
}

export async function checkBudget(db) {
  const { guardedFetch, lookup } = await import("./lookup.mjs");
  let requests = 0;
  const send = async (url, init) => {
    requests++;
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.keys(init.headers), ["Content-Type", "Authorization"]);
    const guard = guardedFetch(() => assert.fail("Unexpected request"), "offline");
    const payload = JSON.parse(init.body);
    payload.input.push({ role: "user", content: "/private/vault/key" });
    await assert.rejects(guard(url, { ...init, body: JSON.stringify(payload) }), { code: "ERR_ASSERTION" });
    await assert.rejects(guard(url, init), /budget exhausted/);
    return reply({ id: "lookup", tool: "lookup", args: {} });
  };
  const result = await lookup(db, send, "offline");
  assert.equal(requests, 1);
  assert.equal(result.estimatedUSD, 0.00000375);
}
