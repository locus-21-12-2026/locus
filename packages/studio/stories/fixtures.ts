import type { Overview, api as studio } from "../src/api";
export { ApiError } from "../src/api";

export const overview: Overview = {
  allowWrite: false, encrypted: true,
  disk: { dbBytes: 8388608, walBytes: 262144, blobsBytes: 4194304 },
  counts: { memories: 42, chunks: 85, blobs: 2, sessions: 2 },
  namespaces: [{ name: "journal", embedding_model: null, embedding_dim: null, quantization: null }],
  budgets: [
    { label: "Database", usedBytes: 89, limitBytes: 100 },
    { label: "Attachments", usedBytes: 90, limitBytes: 100 },
    { label: "Working set", usedBytes: 125, limitBytes: 100 },
    { label: "Archive", usedBytes: 128, limitBytes: 0 },
  ],
};

const memory = { id: "memory-42", namespace: "journal", content: "Atlas itinerary", metadata: {} };
const created = Date.UTC(2026, 0, 5, 10);
const columns = ["id", "namespace", "content", "metadata", "source", "hlc", "device_id", "deleted_at", "created_at", "updated_at"];
const blobs = [
  { id: "itinerary.json", mime: "application/json", text: '{"project":"Atlas","days":7}' },
  { id: "notes.txt", mime: "text/plain", text: "Compare train and flight times." },
];

export const api = {
  async tables() {
    return [{ name: "memories", columns: columns.map((name, i) => ({ name, type: "TEXT", notnull: true, pk: i === 0 ? 1 : 0 })) }];
  },
  async sql() {
    return { rows: [1, 2, 3].map(i => ({ ...memory, id: "memory-" + i, source: "Travel notes • international connections and transfer options",
      hlc: "20260105-100000-" + i, device_id: "device-local", deleted_at: null, created_at: created, updated_at: created })) };
  },
  async search({ vectorOnly }) {
    if (vectorOnly) return [];
    return [{ ...memory, score: 0.0164, ftsScore: -1.25, vectorScore: null,
      chunks: [{ id: "chunk-1", content: memory.content, ftsRank: 1, vectorRank: null, distance: null, score: 0.0164 }] }];
  },
  async memory() { return { ...memory, chunks: [] }; },
  async blobs() {
    return { total: blobs.length, items: blobs.map(({ id, mime, text }) => ({
      id, mime, sizeBytes: text.length, storedBytes: text.length, dedupRatio: 1,
    })) };
  },
  async blob(id) {
    const entry = blobs.find(blob => blob.id === id)!;
    return new Blob([entry.text], { type: entry.mime });
  },
  async sessions() {
    return ["alternative", "original"].map(id => ({ id, checkpointCount: 1, updatedAt: created }));
  },
  async checkpoints(session) {
    const fork = session === "alternative";
    return [{ id: fork ? "rail" : "flights", parent_cp_id: fork ? "flights" : null,
      state: { route: fork ? "train" : "plane" }, created_at: created }];
  },
  auditStream(_entry, onError) {
    onError("Audit stream interrupted. Reconnecting…");
    return () => {};
  },
} satisfies Partial<typeof studio>;
