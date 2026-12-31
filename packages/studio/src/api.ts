export interface Overview {
  allowWrite: boolean;
  encrypted: boolean;
  disk: { dbBytes: number; walBytes: number; shmBytes?: number; blobsBytes: number };
  counts: { memories: number; chunks: number; blobs: number; sessions: number };
  namespaces: {
    name: string;
    embedding_model: string | null;
    embedding_dim: number | null;
    quantization: string | null;
  }[];
  budgets: { label: string; usedBytes: number; limitBytes: number }[];
}

type Page = { limit?: number; offset?: number };
type Results<T> = { items: T[]; total: number };
type Row = Record<string, unknown>;
type Memory = { id: string; namespace: string; content: string; metadata: Row };
type Chunk = { id: string; content: string };
type Table = { name: string; columns: { name: string; type: string; notnull: boolean; pk: number }[] };
type Search = {
  source?: string; hybrid?: boolean; vectorOnly?: boolean; dedupeByParent?: boolean;
  query: string; namespace?: string; tags?: string[];
  k?: number; w_vec?: number; w_fts?: number; r0?: number;
};
type Hit = Memory & {
  score: number; vectorScore: number | null; ftsScore: number | null;
  chunks: (Chunk & { bm25?: number | null; ftsRank: number | null; vectorRank: number | null; distance: number | null; score: number })[];
};
type BlobInfo = { id: string; blobId?: string; mime: string; sizeBytes: number; storedBytes: number; dedupRatio: number };
type Session = { id: string; checkpointCount: number; updatedAt: number };
type Checkpoint = { step?: number; state_json?: string; parentCpId?: string | null; stateJson?: string; id: string; parent_cp_id: string | null; state: unknown; created_at: number };
export type AuditEntry = {
  id: number; namespace: string | null; operation: string; target_id: string | null;
  detail_json: string; duration_ms: number | null; created_at: number;
};

export class ApiError extends Error {
  constructor(public status: number) {
    super(status === 401 ? "Session expired. Reopen Studio from the locus dev link."
      : status === 403 ? "Access denied. Check the Studio origin and vault permissions."
      : `Studio request failed (HTTP ${status}).`);
  }
}

async function request(path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch("/api/" + path, {
    credentials: "same-origin", cache: "no-store", signal,
    ...(body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
  });
  if (!response.ok) throw new ApiError(response.status);
  return response;
}

async function json<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await request(path, body, signal)).json();
}

function query(params: Record<string, string | number | boolean | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  return search.size ? "?" + search : "";
}

function segment(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Invalid resource ID");
  return encodeURIComponent(id);
}

async function overview(signal?: AbortSignal) {
  const data = await json<Overview>("overview", undefined, signal);
  const valid = (n: number) => Number.isFinite(n) && n >= 0;
  if (typeof data?.allowWrite !== "boolean" || typeof data.encrypted !== "boolean" ||
      !data.disk || !data.counts ||
      ![data.disk.dbBytes, data.disk.walBytes, data.disk.blobsBytes, data.disk.shmBytes ?? 0,
        data.counts.memories, data.counts.chunks, data.counts.blobs, data.counts.sessions].every(valid) ||
      !Array.isArray(data.namespaces) || !data.namespaces.every(n => typeof n?.name === "string" &&
        (n.embedding_model == null || typeof n.embedding_model === "string") &&
        (n.embedding_dim == null || valid(n.embedding_dim)) &&
        (n.quantization == null || typeof n.quantization === "string")) ||
      !Array.isArray(data.budgets) || !data.budgets.every(b => typeof b?.label === "string" &&
        valid(b.usedBytes) && valid(b.limitBytes))) {
    throw new Error("Invalid overview response");
  }
  return data;
}

export const api = {
  overview,
  tables: () => json<Table[]>("tables"),
  sql: (sql: string, params?: (string | number | null)[]) =>
    json<{ rows: Row[]; changes?: number }>("sql", { sql, params }),
  memories: (filters: Page & { namespace?: string; tag?: string; source?: string; includeDeleted?: boolean } = {}) =>
    json<Results<Memory>>("memories" + query(filters)),
  memory: (id: string) => json<Memory & { chunks: Chunk[] }>("memories/" + segment(id)),
  search: (options: Search, signal?: AbortSignal) => json<Hit[]>("search", options, signal),
  blobs: (page: Page & { namespace?: string } = {}) => json<Results<BlobInfo>>("blobs" + query(page)),
  blob: async (id: string) => (await request("blobs/" + segment(id))).blob(),
  sessions: () => json<Session[]>("sessions"),
  checkpoints: (id: string) => json<Checkpoint[]>(`sessions/${segment(id)}/checkpoints`),
  auditStream(onEntry: (entry: AuditEntry, eventId: string) => void, onError: (message: string) => void, afterId?: number | string, onOpen?: () => void,
    onReset?: () => void) {
    // Relative EventSource URLs include same-origin cookies by default.
    const stream = new EventSource("/api/audit/stream" + query({ afterId }), { withCredentials: true });
    stream.onopen = () => onOpen?.();
    // Sent when vault.db is replaced and audit ids restart from a lower value.
    stream.addEventListener("reset", () => onReset?.());
    stream.onmessage = event => {
      let entry: AuditEntry;
      try {
        entry = JSON.parse(event.data);
      } catch {
        onError("Invalid audit event.");
        return;
      }
      if (!Number.isSafeInteger(entry?.id) || typeof entry.operation !== "string" ||
          (entry.namespace != null && typeof entry.namespace !== "string")) {
        onError("Invalid audit event.");
        return;
      }
      onEntry(entry, event.lastEventId || String(entry.id));
    };
    stream.onerror = () => onError(stream.readyState === EventSource.CLOSED
      ? "Audit stream closed. Check access and reopen Studio." : "Audit stream interrupted. Reconnecting…");
    return () => stream.close();
  },
};
