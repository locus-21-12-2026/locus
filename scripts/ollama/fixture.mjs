// Explicit simulation only. Serve the protocol on the same supervised loopback
// path as the manual agent, with canned calls and one-hot vectors.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { plans } from "../../tests/agents/contract.mjs";
import { embedding } from "../../tests/agents/tools.mjs";
import { models, nomic, prompt } from "./models.mjs";

const [, , file, , command, model] = process.argv;
const host = process.env.OLLAMA_HOST;
assert.match(host, /^127\.0\.0\.1:\d+$/);
if (command === "stop") {
  const reply = await fetch("http://" + host + "/stop", { method: "POST", body: model });
  assert.ok(reply.ok);
} else {
  const fault = readFileSync(file, "utf8");
  if (fault === "unavailable") process.exit(1);
  let current;
  const server = createServer(async (req, res) => {
    const respond = body => res.end(JSON.stringify(body));
    if (req.url === "/api/ps") return respond({ models: current ? [{ name: current, size: 2048, context_length: 2048 }] : [] });
    if (req.url === "/api/tags") return respond({ models: fault === "missing" ? [] :
      [...models, nomic].map(({ model: name, digest }) => ({ name, digest, size: 1024 })) });
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/stop") {
      assert.equal(current, body);
      current = undefined;
      return respond({});
    }
    const data = JSON.parse(body);
    assert.equal(data.stream, false);
    assert.equal(data.keep_alive, "30s");
    current = data.model;
    if (fault === "slow") return;
    if (req.url === "/api/embed") {
      assert.equal(current, nomic.model);
      const vectors = await embedding(768).embed(data.input);
      if (fault === "partial") vectors.pop();
      if (fault === "malformed") vectors[0][0] = "bad";
      return respond({ embeddings: vectors });
    }
    assert.equal(req.url, "/api/chat");
    const step = Object.values(plans).flat().find(s => !s.reject && prompt(s) === data.messages[0].content);
    assert.ok(data.tools.some(t => t.function.name === step.tool));
    respond({ done: true, message: { tool_calls: [{ function: { name: step.tool, arguments: step.args } }] } });
  });
  process.once("message", message => {
    assert.equal(message, "shutdown");
    assert.equal(current, undefined);
    process.exit(0);
  });
  server.listen(Number(host.split(":")[1]), "127.0.0.1", () => console.error("Listening on " + host));
}
