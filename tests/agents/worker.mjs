import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createLocus, createOllamaEmbedder } from "@locus/sdk";
import { plans } from "./contract.mjs";
import { runPhase, scripted, snapshot } from "./scenario.mjs";
import { checkInvoice, checkTrip, embedding } from "./tools.mjs";

const phase = process.argv[2];
const adapter = process.argv[3] && await import(process.argv[3]);
const config = {
  path: (process.argv[4] ?? "agent") + "-vault", encryption: { key: readFileSync("key") }, namespace: "rahul",
  embedder: adapter?.embedder?.(createOllamaEmbedder) ?? embedding(), chunking: text => text.split("|"), audit: true,
};
const db = await createLocus(config);

try {
  if (phase === "learn") assert.deepEqual(await snapshot(db), [[], []]);
  const runner = await adapter?.restore(db, phase);
  const ids = runner?.ids ?? JSON.parse(readFileSync(0, "utf8"));
  if (runner) assert.equal(runner.name, process.argv[4]);
  const steps = await runPhase(db, ids, phase, { runner });
  await runner?.save();
  if (phase === "verify") {
    for (const city of ["Bangalore", "Pune"]) {
      assert.deepEqual(await db.memory.search(city, { hybrid: false }), []);
    }
    const hits = await db.memory.search("city: Pune", { vectorOnly: true, k: 100 });
    assert.ok(hits.every(hit => hit.id !== ids["rahul.city"]));
    assert.equal(await db.memory.get(ids["rahul.city"]), null);
    await checkInvoice(db, ids, true);
    await checkTrip(db, ids);
    const [rahul, priya] = await snapshot(db);
    assert.deepEqual(rahul.map(m => m.id).sort(), [ids.note, ids["rahul.name"], ids["rahul.project"], ids["rahul.language"]].sort());
    const expected = ["name", "city", "project", "language", "invoice"].map(field => ids["priya." + field]);
    assert.deepEqual(priya.map(m => m.id).sort(), expected.sort());
  }
  writeFileSync(phase + ".json", JSON.stringify({ steps, ids: runner ? undefined : ids }), { mode: 0o600 });
  if (phase === "learn") {
    const interrupt = () => db.sql.transaction(async tx => {
      await tx.exec("INSERT INTO bookings VALUES (?, ?)", ["expenses", 7]);
      process.exit(50);
    });
    if (runner) {
      const index = plans.resume.findIndex(step => step.tool === "trip" && step.args.action === "expenses");
      const step = plans.resume[index];
      await runner.invoke(step.user, await scripted({ step, phase: "resume", index }), interrupt);
    } else await interrupt();
  }
} finally {
  await db.close();
}
if (phase === "verify") {
  for (const [embedder, code] of [[embedding(8), "EMBEDDING_DIMENSION_MISMATCH"],
    [{ ...config.embedder, modelId: "incompatible" }, "SQL_ERROR"]]) {
    const other = await createLocus({ ...config, embedder });
    try {
      await assert.rejects(other.memory.search("project"), { code });
    } finally {
      await other.close();
    }
  }
}
