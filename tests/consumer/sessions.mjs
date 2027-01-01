// Installed SDK only. Pass the expected graph over stdin, never via the vault.
import assert from "node:assert/strict";
import { assertBehavior } from "./behavior.mjs";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createLocus, LocusError } from "@locus/sdk";

const config = { path: "agent-history", encryption: { key: readFileSync("key") } };
const sqlError = e => e instanceof LocusError && e.code === "SQL_ERROR";
const script = process.argv[1];
const root = "travel-agent";
const namespace = "trips";
const remote = { step: 6, state: { tool: "reserve", seat: "12B" } };

async function verify(db, graph, captureUpdates = false) {
  const sessions = await db.sessions.list();
  assert.deepEqual(sessions.map(s => s.id).sort(), graph.map(s => s.id).sort());
  const trips = await db.sessions.list({ namespace });
  assert.deepEqual(trips, sessions.filter(s => s.namespace === namespace));
  for (let offset = 0; offset <= trips.length; offset++) {
    assert.deepEqual(await db.sessions.list({ namespace, offset, limit: 1 }), trips.slice(offset, offset + 1));
  }
  for (const node of graph) {
    const { checkpoints, ...session } = node;
    const saved = await db.sessions.get(session.id);
    if (captureUpdates) {
      node.updatedAt = saved.updatedAt;
      session.updatedAt = saved.updatedAt;
    }
    assert.deepEqual(saved, session);
    assert.ok(checkpoints.length ? saved.updatedAt > session.createdAt : saved.updatedAt === session.createdAt);
    assert.deepEqual(await db.checkpoints.list(session.id), checkpoints);
    assert.deepEqual(await db.checkpoints.load(session.id), checkpoints.at(-1) ?? null);
    for (const cp of checkpoints) {
      assert.deepEqual(await db.checkpoints.load(session.id, { checkpointId: cp.id }), cp);
    }
  }
  const [counts] = await db.sql.query(`SELECT (SELECT count(*) FROM sessions) AS sessions,
    (SELECT count(*) FROM checkpoints) AS checkpoints`);
  assert.deepEqual(counts, { sessions: graph.length, checkpoints: graph.flatMap(s => s.checkpoints).length });
}

function restart(graph) {
  execFileSync(process.execPath, [script, "verify"], {
    input: JSON.stringify(graph), stdio: ["pipe", "inherit", "inherit"], timeout: 20000,
  });
}

async function race(db, parentCheckpointId) {
  const child = fork(script, ["writer", parentCheckpointId], { timeout: 20000 });
  const exit = once(child, "exit");
  try {
    // Both handles must be open before releasing either writer.
    const message = async () => {
      const [value] = await Promise.race([once(child, "message"), exit]);
      assert.ok(value && typeof value === "object", "writer exited before responding");
      return value;
    };
    assert.deepEqual(await message(), { ready: true });
    const result = message();
    child.send("save");
    const local = await db.checkpoints.save(root, { step: 5, state: { tool: "quote" }, parentCheckpointId });
    const other = await result;
    assert.deepEqual(await exit, [0, null]);
    return [local, other];
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function scenario() {
  const graph = [];
  const ids = new Set();
  function register(session, expected) {
    assert.ok(session.id && !ids.has(session.id));
    ids.add(session.id);
    assert.deepEqual(session, { ...session, ...expected });
    const node = { ...session, checkpoints: [] };
    graph.push(node);
    return node;
  }
  function record(session, cp, step, state, parent = null) {
    assert.ok(cp.id && !ids.has(cp.id));
    ids.add(cp.id);
    assert.deepEqual(cp, { id: cp.id, createdAt: cp.createdAt, namespace: session.namespace,
      sessionId: session.id, parentCheckpointId: parent, step, state });
    session.checkpoints.push(structuredClone(cp));
    return cp;
  }
  const db = await createLocus(config);
  const { sessions, checkpoints } = db;
  async function save(session, step, state, parent) {
    const cp = await checkpoints.save(session.id, { step, state, parentCheckpointId: parent?.id });
    return record(session, cp, step, state, parent?.id);
  }
  async function branch(source, title) {
    const result = await checkpoints.fork(source.id, { title });
    const session = register(result.session, { title, namespace, metadata: {} });
    const cp = record(session, result.checkpoint, source.step, source.state, source.id);
    return [session, cp];
  }
  try {
    const options = { id: root, title: "Itinerary", namespace, metadata: { agent: { version: 1 } } };
    const main = register(await sessions.create(options), options);
    const other = register(await sessions.create({ namespace: "private" }), { namespace: "private" });
    await assert.rejects(sessions.create(options), sqlError);
    await assert.rejects(sessions.create({ id: " " }), sqlError);
    assert.equal(await sessions.get("missing"), null);
    assert.equal(await checkpoints.load("missing"), null);
    assert.deepEqual(await checkpoints.list("missing"), []);
    const start = await save(main, 0, {});
    const plan = await save(main, 1, { messages: [{ city: "東京", stops: [1, null, true] }] }, start);
    await save(main, 2, { itinerary: "train".repeat(60000) }, plan);
    const [rail, railStart] = await branch(plan, "Rail");
    const [night, nightStart] = await branch(railStart, "Night train");
    const ticket = await db.memory.put("Tokyo direct service", { namespace });
    const confirmed = await save(main, 3, { route: "direct", ticketId: ticket.id }, plan);
    await save(rail, 2, { route: "scenic" }, railStart);
    await save(night, 2, { route: "sleeper" }, nightStart);
    // Session-scoped reads cannot resolve a different session's checkpoint.
    assert.equal(await checkpoints.load(rail.id, { checkpointId: plan.id }), null);
    assert.equal(await checkpoints.load(root, { checkpointId: "missing" }), null);
    await assert.rejects(checkpoints.fork("missing"), sqlError);
    await assert.rejects(checkpoints.save("missing", { step: 1, state: {} }), sqlError);
    for (const [id, parentCheckpointId] of [[root, "missing"], [other.id, plan.id]]) {
      await assert.rejects(checkpoints.save(id, { step: 4, state: {}, parentCheckpointId }), sqlError);
    }
    const cycle = {};
    cycle.self = cycle;
    for (const state of [cycle, { unsupported: 1n }]) {
      await assert.rejects(checkpoints.save(root, { step: 4, state }),
        e => e instanceof LocusError && e.code === "IO_ERROR" && e.cause instanceof TypeError);
    }
    // Abort after inserting the snapshot and changing the session timestamp.
    const before = await sessions.get(root);
    await db.sql.exec(`CREATE TEMP TRIGGER interrupt_save BEFORE INSERT ON audit_log
      WHEN NEW.operation='checkpoint.save' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END`);
    await assert.rejects(checkpoints.save(root, { step: 4, state: { partial: true } }),
      e => sqlError(e) && e.message.includes("fixture interruption"));
    await db.sql.exec("DROP TRIGGER interrupt_save");
    assert.deepEqual(await sessions.get(root), before);
    await verify(db, graph, true);
    assertBehavior("interrupted save preserves checkpoint", await checkpoints.load(root), confirmed);
  } finally {
    await db.close();
  }
  restart(graph);

  const resumed = await createLocus(config);
  try {
    await verify(resumed, graph);
    const main = graph.find(s => s.id === root);
    const previous = await resumed.checkpoints.load(root);
    assert.equal(previous.state.route, "direct");
    const ticket = await resumed.memory.get(previous.state.ticketId);
    assert.equal(ticket.content, "Tokyo direct service");
    const [local, other] = await race(resumed, previous.id);
    record(main, local, 5, { tool: "quote" }, previous.id);
    record(main, other, 6, { tool: "reserve", seat: "12B" }, previous.id);
    // A later save at a lower step must not replace the latest agent state.
    const late = await resumed.checkpoints.save(root, { step: 4, state: [], parentCheckpointId: previous.id });
    record(main, late, 4, [], previous.id);
    main.checkpoints.sort((a, b) => a.step - b.step);
    await verify(resumed, graph, true);
  } finally {
    await resumed.close();
  }
  restart(graph);
}

if (process.argv[2] === "writer") {
  const db = await createLocus(config);
  try {
    const signal = once(process, "message");
    process.send({ ready: true });
    assert.equal((await signal)[0], "save");
    process.send(await db.checkpoints.save(root, { ...remote, parentCheckpointId: process.argv[3] }));
  } finally {
    await db.close();
    process.disconnect();
  }
} else if (process.argv[2] === "verify") {
  const graph = JSON.parse(readFileSync(0, "utf8"));
  const db = await createLocus(config);
  try {
    await verify(db, graph);
  } finally {
    await db.close();
  }
} else {
  await scenario();
}
