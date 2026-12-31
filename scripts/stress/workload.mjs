import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { configFor } from "./fixture.mjs";
import { createLocus } from "../../packages/sdk/dist/index.js";
import { startDevServer } from "../../packages/cli/dist/server/index.js";
import { percentile } from "./policy.mjs";

const [, , path, settingsJson] = process.argv;
const settings = JSON.parse(settingsJson);
const { records, rounds, reopens, seed } = settings;
const key = randomBytes(32);
const config = configFor(path, key);
const size = file => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const files = () => readdirSync(path, { recursive: true, withFileTypes: true })
  .filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
const disk = () => files().reduce((sum, file) => sum + size(file), 0);
const wal = () => size(join(path, "vault.db-wal"));
function resources() {
  global.gc();
  if (process.platform === "win32") {
    // Windows counts all process handles, including threads and events.
    const handles = Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${process.pid} -ErrorAction Stop).HandleCount`], { encoding: "utf8", timeout: 10000 }));
    assert.ok(Number.isSafeInteger(handles) && handles > 0);
    return { rss: process.memoryUsage.rss(), handles };
  }
  return { rss: process.memoryUsage.rss(), fds: readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length };
}

const metrics = {};
const memories = new Map();
const probes = [];
const blobs = new Map();
const graph = [];
const ledger = [];
let state = seed;
function content() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return "stress " + state;
}
const initialHandles = process.platform === "win32" ? resources().handles : undefined;
const db = await createLocus(config);
metrics.coldMs = performance.now();
metrics.emptyBytes = disk();
const initialWal = wal();
await db.sql.exec("CREATE TABLE ledger(step INTEGER PRIMARY KEY, value TEXT NOT NULL)");
const session = await db.sessions.create({ title: "agent" });
for (let i = 0; i < records; i += 128) {
  const batch = Array.from({ length: Math.min(128, records - i) }, () => ({ content: content() }));
  const saved = await db.memory.putMany(batch);
  assert.equal(saved.length, batch.length);
  saved.forEach(({ id }, index) => {
    memories.set(id, batch[index].content);
    probes.push({ id, query: batch[index].content.split(" ")[1] });
  });
}
const server = await startDevServer({ vaultDir: path, encryption: config.encryption, port: 0 });
async function studio(route, sql) {
  const response = await fetch(server.url + "/api/" + route, {
    headers: { Authorization: "Bearer " + server.token },
    method: sql ? "POST" : "GET", body: sql && JSON.stringify({ sql }), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  return response.json();
}
await studio("overview");
// Queue twice the libuv pool size before awaiting any of the native reads.
await Promise.all(Array.from({ length: settings.workers * 2 }, async () => {
  const rows = await db.sql.query("SELECT count(*) AS n FROM memory_chunks WHERE deleted_at IS NULL");
  assert.deepEqual(rows, [{ n: records }]);
}));
const samples = [];
const loaded = resources();
const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
const started = performance.now();
for (let step = 1; step <= rounds; step++) {
  const values = [content(), content()];
  const payload = Buffer.alloc(4096, step);
  const jobs = [
    ...values.map(text => async () => {
      const { id } = await db.memory.put(text);
      memories.set(id, text);
    }),
    ...values.map((_, i) => async () => {
      const probe = probes[(step * 37 + i) % probes.length];
      const hits = await db.memory.search(probe.query, { k: 4 });
      assert.ok(hits.some(hit => hit.id === probe.id && hit.ftsScore?.rank === 1));
    }),
    async () => {
      const { blobId } = await db.blobs.put(payload);
      if (step % 2) assert.equal(await db.blobs.delete(blobId), true);
      else blobs.set(blobId, payload);
    },
    async () => {
      const parentCheckpointId = graph.at(-1)?.id;
      const cp = await db.checkpoints.save(session.id, { step, parentCheckpointId, state: { step } });
      graph.push({ id: cp.id, step, parent: parentCheckpointId ?? null });
    },
    ...[0, 1].map(() => async () => {
      const { counts } = await studio("overview");
      assert.ok(counts.memories >= records + (step - 1) * 2 && counts.memories <= records + step * 2);
    }),
  ];
  await Promise.all(jobs.map(async job => {
    const start = performance.now();
    await job();
    samples.push(performance.now() - start);
  }));
  await db.sql.transaction(async tx => {
    await tx.exec("INSERT INTO ledger VALUES (?, ?)", [step, values[0]]);
    const { rows } = await studio("sql", "SELECT count(*) AS n FROM ledger");
    assert.deepEqual(rows, [{ n: step - 1 }]);
  });
  ledger.push({ step, value: values[0] });
  metrics.walBytes = Math.max(metrics.walBytes ?? 0, wal());
}
delay.disable();
metrics.opsPerSecond = samples.length * 1000 / (performance.now() - started);
metrics.samples = samples.length;
for (const p of [50, 95, 99]) metrics["p" + p] = percentile(samples, p / 100);
metrics.delayP99 = delay.percentile(99) / 1e6;
metrics.walGrowth = metrics.walBytes - initialWal;
metrics.diskBytes = disk();
await server.close();

// Bound contention to two short busy waits and one successful retry after unlock.
const contender = await createLocus(config);
await contender.sql.query("PRAGMA busy_timeout=50");
const lockStart = performance.now();
const update = () => contender.sql.exec("UPDATE ledger SET value=value WHERE step=1");
await db.sql.transaction(async tx => {
  await tx.exec("UPDATE ledger SET value=value WHERE step=1");
  for (let i = 0; i < 2; i++) await assert.rejects(update(), { code: "STORAGE_LOCKED" });
});
assert.equal((await update()).changes, 1);
metrics.lockMs = performance.now() - lockStart;
await contender.close();
await db.close();

async function reconcile(vault) {
  const query = vault.sql.query;
  assert.deepEqual(await query("SELECT journal_mode FROM pragma_journal_mode"), [{ journal_mode: "wal" }]);
  assert.deepEqual(await query("PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(await query("SELECT * FROM ledger ORDER BY step"), ledger);
  const rows = await query("SELECT id, content FROM memories WHERE deleted_at IS NULL");
  assert.deepEqual(new Map(rows.map(r => [r.id, r.content])), memories);
  const chunks = await query("SELECT chunk_rowid, parent_id, content FROM memory_chunks WHERE deleted_at IS NULL ORDER BY chunk_rowid");
  assert.equal(chunks.length, memories.size);
  assert.deepEqual(new Map(chunks.map(r => [r.parent_id, r.content])), memories);
  const ids = chunks.map(({ chunk_rowid }) => ({ chunk_rowid }));
  const [{ vecTableName }] = await vault.namespaces.list();
  assert.match(vecTableName, /^vec_ns_[0-9a-f]{12}$/);
  assert.deepEqual(await query(`SELECT chunk_rowid FROM ${vecTableName} ORDER BY chunk_rowid`), ids);
  assert.deepEqual(await query("SELECT rowid AS chunk_rowid FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'stress' ORDER BY rowid"), ids);
  const steps = await vault.checkpoints.list(session.id);
  assert.deepEqual(steps.map(cp => ({ id: cp.id, parent: cp.parentCheckpointId, step: cp.state.step })), graph);
  const paths = [];
  for (const [id, bytes] of blobs) {
    assert.ok(bytes.equals(await vault.blobs.get(id)));
    paths.push(join(path, "blobs", id.slice(0, 2), id.slice(2, 4), id + ".lblob"));
  }
  assert.deepEqual(files().filter(file => file.endsWith(".lblob")).sort(), paths.sort());
  assert.deepEqual((await query("SELECT blob_id FROM blobs WHERE deleted_at IS NULL")).map(r => r.blob_id).sort(), [...blobs.keys()].sort());
}

for (const boundary of ["before", "after"]) {
  const writer = fileURLToPath(new URL("./crash.mjs", import.meta.url));
  const args = [writer, path, boundary, session.id, graph.at(-1).id, String(graph.length + 1)];
  const child = spawnSync(process.execPath, args, {
    env: { ...process.env, STRESS_KEY: key.toString("hex") }, timeout: 15000, encoding: "utf8",
  });
  assert.equal(child.status, boundary === "before" ? 66 : 67, child.stderr);
  const receipt = JSON.parse(child.stdout);
  const text = boundary === "before" ? "stress 42" : "stress 43";
  memories.set(receipt.memory, text);
  blobs.set(receipt.blob, Buffer.from(text));
  graph.push({ id: receipt.checkpoint, step: graph.length + 1, parent: graph.at(-1).id });
  assert.ok(wal() > 32);
  if (boundary === "after") {
    ledger.unshift({ step: -1, value: boundary });
  }
  const reopened = await createLocus(config);
  await reconcile(reopened);
  await reopened.close();
  assert.equal(wal(), 0, "WAL remained after the last close");
}

const windows = [resources()];
for (let i = 1; i <= reopens; i++) {
  const vault = await createLocus(config);
  await vault.memory.search(probes[0].query, { k: 1 });
  await vault.close();
  if (i % (reopens / 3) === 0) windows.push(resources());
}
metrics.idleGrowth = Math.max(0, windows.at(-1).rss - windows[0].rss);
metrics.peakRss = process.resourceUsage().maxRSS * 1024;
if (process.platform === "win32") {
  metrics.handleGrowth = Math.max(initialHandles, loaded.handles, ...windows.map(w => w.handles)) - initialHandles;
} else {
  metrics.descriptors = Math.max(loaded.fds, ...windows.map(w => w.fds));
}
writeFileSync(join(path, "result.json"), JSON.stringify({
  metrics, windows, reconciled: { memories: memories.size, blobs: blobs.size, checkpoints: graph.length, ledger: ledger.length },
}));
