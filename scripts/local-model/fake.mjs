// Disposable child executable for the protocol tests. No model runtime required.
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const [, , log, scenario, command, model] = process.argv;
const host = process.env.OLLAMA_HOST;
assert.match(host, /^127\.0\.0\.1:\d+$/);
function record(event) { appendFileSync(log, event + "\n"); }

if (command === "stop") {
  assert.equal(model, "fixture:one");
  record("stop " + model);
  if (scenario === "unload") process.exit(1);
  const response = await fetch("http://" + host + "/stop", { method: "POST" });
  assert.ok(response.ok);
} else {
  assert.equal(command, "serve");
  if (scenario === "startup") process.exit(1);
  let loaded = false;
  let ttl;
  const server = createServer(async (req, res) => {
    const respond = data => res.end(JSON.stringify(data));
    const name = "fixture:one";
    if (req.url === "/api/ps") return respond({ models: loaded ? [{ name }] : [] });
    if (req.url === "/api/tags") return respond({ models: [{ name, size: 1024 }] });
    if (req.url === "/stop") {
      assert.ok(loaded);
      clearTimeout(ttl);
      setTimeout(() => { loaded = false; record("unloaded"); }, 35);
      return respond({});
    }
    assert.ok(["/api/embed", "/api/generate"].includes(req.url));
    let json = "";
    for await (const chunk of req) json += chunk;
    const body = JSON.parse(json);
    assert.equal(body.keep_alive, "30s");
    assert.equal(body.model, name);
    assert.equal(body.stream, false);
    loaded = true;
    record("loaded " + body.keep_alive);
    if (scenario === "orphan") {
      // Accelerate the requested idle timeout for a killed-supervisor test.
      setTimeout(() => {
        loaded = false;
        record("expired");
        process.exit(0);
      }, Number.parseInt(body.keep_alive, 10) * 20);
      return;
    }
    ttl = setTimeout(() => { loaded = false; record("expired"); }, 30000);
    if (scenario === "pending") return;
    if (scenario === "bad") return respond({});
    respond(req.url === "/api/embed" ? { embeddings: [[1, 0]] } : { done: true, response: "blue" });
  });
  process.once("message", message => {
    assert.equal(message, "shutdown");
    record(loaded ? "exit loaded" : "exit clean");
    process.exit(0);
  });
  server.listen(Number(host.split(":")[1]), "127.0.0.1", () => console.error("Listening on " + host));
}
