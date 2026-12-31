import assert from "node:assert/strict";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, mapChatMessagesToStoredMessages, mapStoredMessagesToChatMessages } from "@langchain/core/messages";
import { BaseRetriever } from "@langchain/core/retrievers";
import { Document } from "@langchain/core/documents";
import { createAgent, tool } from "langchain";
import { z } from "zod";

class LocusRetriever extends BaseRetriever {
  constructor(db, options) {
    super();
    this.db = db;
    this.options = options;
  }

  async _getRelevantDocuments(query) {
    const hits = await this.db.memory.search(query, this.options);
    return hits.map(({ id, content, ...hit }) => new Document({
      id, pageContent: content, metadata: { namespace: this.options.namespace, ...hit },
    }));
  }
}

async function search(db, query, options) {
  const docs = await new LocusRetriever(db, options).invoke(query);
  const hits = docs.map(({ id, pageContent, metadata: { namespace, ...hit } }) => {
    assert.equal(namespace, options.namespace);
    return { id, content: pageContent, ...hit };
  });
  assert.deepEqual(hits, await db.memory.search(query, options));
  return hits;
}

export class ScriptedChat extends BaseChatModel {
  constructor(call) {
    super({});
    this.proposal = call;
  }

  _llmType() { return "scripted"; }
  bindTools() { return this; }

  async _generate(messages) {
    const last = messages.at(-1);
    const { id, tool: name, args } = this.proposal;
    const message = last instanceof ToolMessage
      ? new AIMessage(last.content)
      : new AIMessage({ content: "", tool_calls: [{ type: "tool_call", id, name, args }] });
    return { generations: [{ message, text: message.content }] };
  }
}

async function turn(history, call, dispatch) {
  const action = tool(async args => JSON.stringify(await dispatch({ ...call, args })), {
    name: call.tool, description: "Submit a proposal to the application permission check",
    // Keep malformed proposals intact so the shared policy can reject and record them.
    schema: z.record(z.string(), z.unknown()),
  });
  const agent = createAgent({ model: new ScriptedChat(call), tools: [action] });
  const { messages } = await agent.invoke({
    messages: [...history, { role: "user", content: call.tool }],
  }, { recursionLimit: 5 });
  assert.equal(messages.length, history.length + 4);
  assert.equal(messages.at(-2).tool_call_id, call.id);
  assert.equal(messages.at(-1).content, messages.at(-2).content);
  return { messages, outcome: JSON.parse(messages.at(-1).content) };
}

const session = user => "langchain-" + user;
const users = ["rahul", "priya"];
export async function restore(db, phase) {
  const first = phase === "learn";
  if (first) {
    for (const user of [...users, "control"]) {
      await db.sessions.create({ id: session(user), namespace: "runner" });
    }
  }
  const previous = await db.checkpoints.load(session("control"));
  const ids = first ? {} : previous.state.ids;
  const history = {};
  await Promise.all(users.map(async user => {
    const checkpoint = await db.checkpoints.load(session(user));
    history[user] = first ? [] : mapStoredMessagesToChatMessages(checkpoint.state.messages);
    if (!first) assert.ok(history[user].length);
  }));
  if (phase === "resume") {
    // Read the previous turn from each restored thread while both agents are active.
    await Promise.all(users.map(async user => {
      const expected = ids[user + ".name"];
      const other = ids[users.find(name => name !== user) + ".name"];
      const call = { tool: "previous", id: "resume-history", args: {} };
      const result = await turn(history[user], call, async () => {
        const results = history[user].filter(m => m instanceof ToolMessage).map(m => JSON.parse(m.content).result);
        assert.ok(!results.includes(other));
        return { result: results.find(id => id === expected) };
      });
      assert.equal(result.outcome.result, expected);
      history[user] = result.messages;
    }));
  }
  if (phase === "verify") {
    const { checkFaults } = await import("./faults.mjs");
    await checkFaults(db);
    const error = new Error("retrieval unavailable");
    const broken = { memory: { search: async () => { throw error; } } };
    await assert.rejects(new LocusRetriever(broken, {}).invoke("query"), error);
  }
  return {
    name: "langchain", ids, search: search.bind(null, db),
    async invoke(user, call, dispatch) {
      const { messages, outcome } = await turn(history[user], call, dispatch);
      history[user] = messages;
      return outcome;
    },
    async save() {
      for (const user of users) {
        const parent = await db.checkpoints.load(session(user));
        await db.checkpoints.save(session(user), {
          step: (parent?.step ?? 0) + 1, parentCheckpointId: parent?.id,
          state: { messages: mapChatMessagesToStoredMessages(history[user]) },
        });
      }
      await db.checkpoints.save(session("control"), {
        step: (previous?.step ?? 0) + 1, parentCheckpointId: previous?.id, state: { ids },
      });
    },
  };
}
