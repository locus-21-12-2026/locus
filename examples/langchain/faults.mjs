import assert from "node:assert/strict";
import { AIMessageChunk } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { createAgent, tool } from "langchain";
import { z } from "zod";
import { ScriptedChat } from "./adapter.mjs";

class PartialChat extends ScriptedChat {
  async *_streamResponseChunks(_messages, { signal }) {
    yield new ChatGenerationChunk({ text: "partial", message: new AIMessageChunk("partial") });
    signal.throwIfAborted();
    throw new Error("Stream was not cancelled");
  }
}

export async function checkFaults(db) {
  const bookings = () => db.sql.query("SELECT * FROM bookings ORDER BY action");
  const before = await bookings();
  const controller = new AbortController();
  const stream = await new PartialChat().stream("test", { signal: controller.signal });
  const chunks = [];
  await assert.rejects(async () => {
    for await (const chunk of stream) {
      chunks.push(chunk.content);
      controller.abort();
    }
  }, /abort/i);
  assert.deepEqual(chunks, ["partial"]);

  const call = { id: "probe", tool: "lookup", args: { field: "name" } };
  const input = { messages: [{ role: "user", content: "lookup" }] };
  let attempts = 0;
  const lookup = tool(async () => {
    attempts++;
    return "ok";
  }, { name: "lookup", description: "Read only", schema: z.strictObject({ field: z.string() }) });
  const invalid = createAgent({
    model: new ScriptedChat({ ...call, args: { field: 1, sql: "DELETE FROM bookings" } }), tools: [lookup],
  });
  const response = await invalid.invoke(input);
  assert.equal(response.messages.at(-2).status, "error");
  assert.equal(attempts, 0);
  const limited = createAgent({ model: new ScriptedChat(call), tools: [lookup] });
  await assert.rejects(limited.invoke(input, { recursionLimit: 1 }), /recursion limit/i);
  assert.equal(attempts, 0);
  assert.deepEqual(await bookings(), before);
}
