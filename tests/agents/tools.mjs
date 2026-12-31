import assert from "node:assert/strict";
import { invoice, note, questions } from "./contract.mjs";

export function embedding(dimensions = 512) {
  return {
    modelId: "scripted-512", dimensions,
    async embed(texts) {
      return texts.map(text => {
        const v = Array(dimensions).fill(0);
        const index = Object.entries(questions).findIndex(([field, question]) =>
          text === question || text.startsWith(field + ":"));
        v[index < 0 ? 4 : index] = 1;
        return v;
      });
    },
  };
}

async function attachment(db, ids, user, action, search) {
  if (action === "store") {
    const bytes = Buffer.from(user === "rahul" ? invoice : invoice.replace("4250", "8100"));
    const [, amount, date] = /^Invoice A17\nAmount: (\d+)\nDate: (\d{4}-\d\d-\d\d)$/.exec(bytes.toString());
    const { blobId } = await db.blobs.put(bytes, { namespace: user, mime: "text/plain" });
    const memory = await db.memory.put(`Amount: ${amount}|Date: ${date}`, {
      namespace: user, metadata: { blobId }, source: "invoice",
    });
    assert.equal(memory.chunkCount, 2);
    ids[user + ".invoice"] = memory.id;
    ids[user + ".blob"] = blobId;
  } else if (action === "delete") {
    assert.ok(await db.memory.delete(ids[user + ".invoice"]));
    assert.ok(await db.blobs.delete(ids[user + ".blob"]));
  }
  await checkInvoice(db, ids, action === "delete", [user], search);
  return ids[user + ".invoice"];
}

export async function checkInvoice(db, ids, deleted, users = ["rahul", "priya"], search = db.memory.search.bind(db.memory)) {
  for (const namespace of users) {
    const gone = deleted && namespace === "rahul";
    const amount = namespace === "rahul" ? "4250" : "8100";
    const blobId = ids[namespace + ".blob"];
    const bytes = await db.blobs.get(blobId);
    if (gone) assert.equal(bytes, null);
    else assert.equal(Buffer.from(bytes).toString(), invoice.replace("4250", amount));
    for (const [index, query] of ["Amount", "Date"].entries()) {
      const hits = await search(query, { namespace, hybrid: false, filter: { source: "invoice" } });
      assert.equal(hits.length, gone ? 0 : 1);
      if (gone) continue;
      const [hit] = hits;
      assert.equal(hit.id, ids[namespace + ".invoice"]);
      assert.equal(hit.metadata.blobId, blobId);
      assert.equal(hit.chunkIndex, index);
      assert.equal(hit.content, index ? "Date: 2026-12-03" : "Amount: " + amount);
      const citation = namespace + "." + query;
      ids[citation] ??= hit.chunkId;
      assert.equal(hit.chunkId, ids[citation]);
    }
  }
}

const stages = ["flights", "hotels", "expenses"];
const effects = db => db.sql.query("SELECT action FROM bookings ORDER BY rowid");
async function itinerary(db, ids, action) {
  if (action === "flights") {
    await db.sql.exec("CREATE TABLE bookings(action TEXT PRIMARY KEY, days INTEGER NOT NULL)");
    ids.session = (await db.sessions.create({ title: "Seven days" })).id;
  }
  const previous = await db.checkpoints.load(ids.session);
  if (action === "fork") {
    const fork = await db.checkpoints.fork(ids.hotels, { title: "Alternative" });
    ids.branch = fork.session.id;
    ids.fork = fork.checkpoint.id;
    ids.alternative = (await db.checkpoints.save(ids.branch, {
      step: 3, parentCheckpointId: ids.fork, state: { days: 7, completed: ["flights", "hotels", "rail"] },
    })).id;
    await checkTrip(db, ids);
    return ids.alternative;
  }
  const index = stages.indexOf(action);
  assert.deepEqual(previous?.state.completed ?? [], stages.slice(0, index));
  assert.deepEqual(await effects(db), stages.slice(0, index).map(action => ({ action })));
  const book = () => db.sql.transaction(async tx => {
    const result = await tx.exec("INSERT OR IGNORE INTO bookings VALUES (?, ?)", [action, 7]);
    return result.changes;
  });
  assert.equal(await book(), 1);
  assert.equal(await book(), 0);
  const saved = await db.checkpoints.save(ids.session, {
    step: index + 1, parentCheckpointId: previous?.id,
    state: { days: 7, completed: [...(previous?.state.completed ?? []), action] },
  });
  ids[action] = saved.id;
  return saved.id;
}

export async function checkTrip(db, ids) {
  const parent = await db.checkpoints.list(ids.session);
  const child = await db.checkpoints.list(ids.branch);
  assert.deepEqual(parent.map(cp => cp.id), stages.map(stage => ids[stage]));
  assert.deepEqual(parent.map(cp => cp.parentCheckpointId), [null, ids.flights, ids.hotels]);
  assert.deepEqual(child.map(cp => cp.id), [ids.fork, ids.alternative]);
  assert.deepEqual(child.map(cp => cp.parentCheckpointId), [ids.hotels, ids.fork]);
  assert.deepEqual(child[0].state, parent[1].state);
  assert.deepEqual(parent[2].state, { days: 7, completed: stages });
  assert.deepEqual(child[1].state, { days: 7, completed: ["flights", "hotels", "rail"] });
  assert.deepEqual(await effects(db), stages.map(action => ({ action })));
  const events = await db.audit.list({ namespace: "rahul", afterId: 0, limit: 500 });
  assert.deepEqual(events.filter(e => /^(session|checkpoint)\./.test(e.operation)).map(e => [e.operation, e.targetId]), [
    ["session.create", ids.session], ...stages.map(s => ["checkpoint.save", ids[s]]),
    ["session.create", ids.branch], ["checkpoint.save", ids.fork], ["checkpoint.fork", ids.fork],
    ["checkpoint.save", ids.alternative],
  ]);
}

// The authenticated namespace comes from the application, never the tool payload.
export async function execute(db, ids, user, { tool, args }, search = db.memory.search.bind(db.memory), matchHit) {
  const key = user + "." + args.field;
  const text = args.field + ": " + args.value;
  switch (tool) {
    case "remember": {
      const record = await db.memory.put(text, { namespace: user });
      ids[key] = record.id;
      assert.equal((await db.memory.get(record.id)).content, text);
      return record.id;
    }
    case "recall": {
      const hits = await search(args.question, { namespace: user, vectorOnly: true, k: 20 });
      for (const hit of hits) assert.equal((await db.memory.get(hit.id)).namespace, user);
      const match = matchHit ? matchHit(hits, args.question, user) : hits.find(hit => hit.vectorScore.distance === 0);
      return { id: match?.id ?? null, answer: match?.content.split(": ")[1] ?? null };
    }
    case "correct": {
      const record = await db.memory.update(ids[key], { content: text });
      assert.equal(record.id, ids[key]);
      assert.deepEqual(await db.memory.search("Bangalore", { hybrid: false, namespace: user }), []);
      return record.id;
    }
    case "forget":
      assert.ok(await db.memory.delete(ids[key]));
      assert.equal(await db.memory.get(ids[key]), null);
      return ids[key];
    case "note":
      ids.note = (await db.memory.put(note, { namespace: user })).id;
      assert.equal((await db.memory.get(ids.note)).content, note);
      return ids.note;
    case "invoice": return attachment(db, ids, user, args.action, search);
    case "trip": return itinerary(db, ids, args.action);
    default: throw new Error("Unexpected tool");
  }
}
