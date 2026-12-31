import {
  createLocus, getEngineInfo, openReadOnlyLocus, runSmokeTest, LocusError,
  type Embedder, type EngineInfo, type LocusClient, type LocusErrorCode,
  type MemoryRecord, type ReadOnlyLocusClient, type SmokeReport, type SqlParam,
} from "@locus/sdk";

const embedder: Embedder = {
  modelId: "fixture-v1", dimensions: 2,
  async embed(texts) { return texts.map(text => [text.length, 1]); },
};
const config = { path: "fixture", encryption: { key: new Uint8Array(32) }, embedder };
const info: EngineInfo = getEngineInfo();
const smoke: Promise<SmokeReport> = runSmokeTest("fixture.db", config.encryption);
const client: LocusClient = await createLocus({ ...config, chunking: async text => [text] });
const saved: MemoryRecord = await client.memory.put("test");
const params: SqlParam[] = [null, 1, 2n, saved.id, new Uint8Array()];
const ids: string[] = await client.sql.transaction(async tx =>
  (await tx.query<{ id: string }>("SELECT ? AS id", [saved.id])).map(row => row.id));
const reader: ReadOnlyLocusClient = await openReadOnlyLocus(config);
const record: MemoryRecord | null = await reader.memory.get(ids[0]);
const code: LocusErrorCode = new LocusError("VAULT_CLOSED", "closed").code;
// @ts-expect-error A reader cannot issue writes.
reader.sql.exec("DELETE FROM data");
// @ts-expect-error SQL parameters are scalar values or bytes.
params.push({ id: saved.id });
// @ts-expect-error Embedding batches must be asynchronous.
createLocus({ ...config, embedder: { ...embedder, embed: () => [[1, 2]] } });
// @ts-expect-error A missing record is nullable.
const required: MemoryRecord = record;
