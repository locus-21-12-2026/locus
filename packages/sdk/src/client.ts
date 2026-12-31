import { validateVectors } from "./embedders/validate.js";
import { resolveChunks } from "./chunker.js";
import { LocusError, wrapNativeError } from "./errors.js";
import {
  loadNative,
  type NativeAuditEntry,
  type NativeBlobStat,
  type NativeCheckpoint,
  type NativeExecResult,
  type NativeMemoryRecord,
  type NativeMemorySearchHit,
  type NativeNamespaceInfo,
  type NativeNamespaceStats,
  type NativeOverviewStats,
  type NativeSession,
  type NativeSqlCell,
  type NativeSqlParam,
  type NativeTableInfo,
} from "./native.js";
import type {
  AuditEntry,
  AuditListOptions,
  AuditTailOptions,
  BlobListOptions,
  BlobPutOptions,
  BlobStat,
  Checkpoint,
  CheckpointForkOptions,
  CheckpointLoadOptions,
  CheckpointSaveInput,
  ChunkOptions,
  Embedder,
  EncryptionConfig,
  ForkResult,
  LocusClient,
  LocusConfig,
  MemoryListOptions,
  MemoryPutItem,
  MemoryPutOptions,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchOptions,
  MemoryUpdatePatch,
  NamespaceInfo,
  NamespaceStats,
  OverviewStats,
  QuantizationMode,
  ReadOnlyLocusClient,
  ReadOnlyLocusConfig,
  Session,
  SessionCreateOptions,
  SessionListOptions,
  SqlExecResult,
  SqlParam,
  SqlTx,
  TableInfo,
} from "./types.js";

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw wrapNativeError(err);
  }
}

function encodeEncryption(
  encryption: EncryptionConfig | undefined
): { encryption: string; keyHex?: string } {
  if (encryption === undefined || encryption === "keychain") {
    return { encryption: "keychain" };
  }
  if (encryption === "none") {
    return { encryption: "none" };
  }
  if (typeof encryption === "object" && encryption !== null && encryption.key instanceof Uint8Array) {
    if (encryption.key.byteLength !== 32) {
      throw new LocusError(
        "ENCRYPTION_KEY_INVALID",
        `Expected a 32-byte encryption key, got ${encryption.key.byteLength} bytes`
      );
    }
    return {
      encryption: "key",
      keyHex: Buffer.from(encryption.key).toString("hex"),
    };
  }
  throw new LocusError(
    "ENCRYPTION_KEY_INVALID",
    "Encryption config must be 'keychain', 'none', or { key: Uint8Array(32) }"
  );
}

function serializeMetadata(meta: Record<string, unknown> | undefined): string {
  if (meta === undefined) return "{}";
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    throw new LocusError("SQL_ERROR", "Metadata must be a plain JSON object");
  }
  return JSON.stringify(meta);
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function fromNativeMemory(r: NativeMemoryRecord): MemoryRecord {
  return {
    id: r.id,
    namespace: r.namespace,
    content: r.content,
    tags: r.tags,
    source: r.source ?? null,
    metadata: parseJsonObject(r.metadataJson),
    expiresAt: r.expiresAt ?? null,
    chunkCount: r.chunkCount,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function fromNativeSearchHit(h: NativeMemorySearchHit): MemorySearchHit {
  return {
    id: h.id,
    chunkId: h.chunkId,
    chunkIndex: h.chunkIndex,
    content: h.content,
    ...(h.parentContent != null ? { parentContent: h.parentContent } : {}),
    score: h.score,
    vectorScore: h.vectorScore ?? null,
    ftsScore: h.ftsScore ?? null,
    tags: h.tags,
    source: h.source ?? null,
    metadata: parseJsonObject(h.metadataJson),
    createdAt: h.createdAt,
  };
}

function fromNativeBlobStat(s: NativeBlobStat): BlobStat {
  return {
    blobId: s.blobId,
    namespace: s.namespace,
    mime: s.mime,
    sizeBytes: s.sizeBytes,
    storedBytes: s.storedBytes,
    metadata: parseJsonObject(s.metadataJson),
    createdAt: s.createdAt,
  };
}

function fromNativeSession(s: NativeSession): Session {
  return {
    id: s.id,
    namespace: s.namespace,
    title: s.title ?? null,
    metadata: parseJsonObject(s.metadataJson),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function fromNativeCheckpoint(c: NativeCheckpoint): Checkpoint {
  return {
    id: c.id,
    sessionId: c.sessionId,
    parentCheckpointId: c.parentCpId ?? null,
    namespace: c.namespace,
    step: c.step,
    state: parseJsonValue(c.stateJson),
    createdAt: c.createdAt,
  };
}

function fromNativeNamespace(n: NativeNamespaceInfo): NamespaceInfo {
  return {
    name: n.name,
    embeddingModel: n.embeddingModel ?? null,
    embeddingDim: n.embeddingDim ?? null,
    quantization: n.quantization as QuantizationMode,
    vecTableName: n.vecTableName ?? null,
    createdAt: n.createdAt,
  };
}

function fromNativeNamespaceStats(s: NativeNamespaceStats): NamespaceStats {
  return {
    namespace: s.namespace,
    memoryCount: s.memoryCount,
    chunkCount: s.chunkCount,
    blobCount: s.blobCount,
    blobBytes: s.blobBytes,
    sessionCount: s.sessionCount,
    embeddingModel: s.embeddingModel ?? null,
    embeddingDim: s.embeddingDim ?? null,
    quantization: s.quantization as QuantizationMode,
  };
}

function fromNativeAudit(e: NativeAuditEntry): AuditEntry {
  return {
    id: e.id,
    namespace: e.namespace ?? null,
    operation: e.operation,
    targetId: e.targetId ?? null,
    detail: parseJsonValue(e.detailJson),
    durationMs: e.durationMs ?? null,
    createdAt: e.createdAt,
  };
}

function fromNativeOverview(s: NativeOverviewStats): OverviewStats {
  return {
    encrypted: s.encrypted,
    dbBytes: s.dbBytes,
    walBytes: s.walBytes,
    shmBytes: s.shmBytes,
    blobsBytes: s.blobsBytes,
    memoryCount: s.memoryCount,
    chunkCount: s.chunkCount,
    blobCount: s.blobCount,
    sessionCount: s.sessionCount,
    checkpointCount: s.checkpointCount,
    namespaces: s.namespaces.map(fromNativeNamespace),
  };
}

function fromNativeTable(t: NativeTableInfo): TableInfo {
  return {
    name: t.name,
    columns: t.columns.map((c) => ({
      name: c.name,
      type: c.colType,
      notnull: c.notnull,
      pk: c.pk,
    })),
  };
}

function narrowBigInt(value: bigint): number | bigint {
  if (value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT) {
    return Number(value);
  }
  return value;
}

function encodeSqlParams(params?: SqlParam[]): NativeSqlParam[] | undefined {
  if (!params || params.length === 0) return undefined;
  return params.map((param): NativeSqlParam => {
    if (param === null || param === undefined) {
      return { kind: "null" };
    }
    if (typeof param === "bigint") {
      return { kind: "integer", intValue: param };
    }
    if (typeof param === "number") {
      if (!Number.isFinite(param)) {
        throw new LocusError("SQL_ERROR", `SQL parameter must be finite, got ${param}`);
      }
      if (Number.isInteger(param) && Number.isSafeInteger(param)) {
        return { kind: "integer", intValue: param };
      }
      return { kind: "real", realValue: param };
    }
    if (typeof param === "string") {
      return { kind: "text", textValue: param };
    }
    if (param instanceof Uint8Array) {
      return { kind: "blob", blobValue: Buffer.from(param) };
    }
    throw new LocusError("SQL_ERROR", `Unsupported SQL parameter type: ${typeof param}`);
  });
}

function decodeSqlRows<T>(rows: NativeSqlCell[][]): T[] {
  return rows.map((cells) => {
    const obj: Record<string, unknown> = {};
    for (const cell of cells) {
      switch (cell.kind) {
        case "null":
          obj[cell.name] = null;
          break;
        case "integer":
          obj[cell.name] = cell.intValue != null ? narrowBigInt(cell.intValue) : null;
          break;
        case "real":
          obj[cell.name] = cell.realValue ?? null;
          break;
        case "text":
          obj[cell.name] = cell.textValue ?? null;
          break;
        case "blob":
          obj[cell.name] = cell.blobValue ? new Uint8Array(cell.blobValue) : null;
          break;
        default:
          obj[cell.name] = null;
      }
    }
    return obj as T;
  });
}

function decodeExecResult(res: NativeExecResult): SqlExecResult {
  return {
    changes: res.changes,
    lastInsertRowid: narrowBigInt(res.lastInsertRowid),
  };
}

function toChunkConfig(
  chunking: boolean | ChunkOptions | undefined
): { enabled?: boolean; maxChars?: number; overlap?: number; separators?: string[] } | undefined {
  if (chunking === undefined || chunking === true) return undefined;
  if (chunking === false) return { enabled: false };
  return {
    maxChars: chunking.maxChars,
    overlap: chunking.overlap,
    separators: chunking.separators,
  };
}

async function assertNamespaceEmbeddingModel(
  listNamespaces: () => Promise<NativeNamespaceInfo[]>,
  targets: string[],
  embedder: Embedder | undefined,
  opts?: MemorySearchOptions
): Promise<void> {
  if (!embedder) return;
  const shouldEmbed = opts?.vectorOnly === true || (opts?.hybrid ?? true);
  if (!shouldEmbed) return;
  const namespaces = await wrap(listNamespaces);
  const requested = new Set(targets);
  for (const ns of namespaces) {
    if (!requested.has(ns.name)) continue;
    if (ns.embeddingDim != null && ns.embeddingDim !== embedder.dimensions) {
      throw new LocusError("EMBEDDING_DIMENSION_MISMATCH",
        `Expected ${ns.embeddingDim} dimensions for namespace '${ns.name}'`);
    }
    if (ns.embeddingModel && ns.embeddingModel !== embedder.modelId) {
      throw new LocusError("SQL_ERROR",
        `Embedding model mismatch for namespace '${ns.name}'. Reindex before changing models.`);
    }
  }
}

async function embedBatch(embedder: Embedder, texts: string[]): Promise<number[][]> {
  const count = texts.length;
  try {
    return validateVectors(await embedder.embed(texts), count, embedder.dimensions);
  } catch (error) {
    if (error instanceof LocusError) throw error;
    throw new LocusError("IO_ERROR", "Embedding callback failed");
  }
}

async function resolveQueryVector(
  embedder: Embedder | undefined,
  query: string,
  opts?: MemorySearchOptions
): Promise<number[] | null> {
  if (!embedder) return null;
  const shouldEmbed = opts?.vectorOnly === true || (opts?.hybrid ?? true);
  if (!shouldEmbed) return null;
  const [vector] = await embedBatch(embedder, [query]);
  return vector;
}

/**
 * Opens or creates a Locus vault and returns the full async TypeScript client.
 * Pre-lock chunking and embedding always run before entering native write calls.
 */
export async function createLocus(config: LocusConfig): Promise<LocusClient> {
  const enc = encodeEncryption(config.encryption);
  const defaultNamespace = config.namespace ?? "default";
  const embedder = config.embedder;
  const defaultChunking = config.chunking;
  const native = loadNative();

  const vault = await wrap(() =>
    native.NativeVault.open({
      path: config.path,
      namespace: defaultNamespace,
      encryption: enc.encryption,
      ...(enc.keyHex ? { keyHex: enc.keyHex } : {}),
      ...(config.quantization ? { quantization: config.quantization } : {}),
      ...(config.audit !== undefined ? { audit: config.audit } : {}),
    })
  );

  const rustChunker = (text: string, opts?: ChunkOptions): string[] => {
    try {
      return native.chunkText(text, toChunkConfig(opts));
    } catch (err) {
      throw wrapNativeError(err);
    }
  };

  const activeTails = new Set<() => void>();

  async function prepareChunksAndEmbeddings(
    items: Array<{ content: string; namespace?: string; chunking?: boolean | ChunkOptions }>
  ): Promise<Array<{ chunks: string[]; vectors?: number[][] }>> {
    const resolved: string[][] = [];
    for (const item of items) {
      const effectiveChunking = item.chunking !== undefined ? item.chunking : defaultChunking;
      const chunks = await resolveChunks(item.content, effectiveChunking, rustChunker);
      resolved.push(chunks);
    }
    if (!embedder) {
      return resolved.map((chunks) => ({ chunks }));
    }

    // Check every target before sending any batch text to a different model.
    // The native write still verifies the namespace inside its transaction.
    await assertNamespaceEmbeddingModel(() => vault.namespacesList(),
      items.map(item => item.namespace ?? defaultNamespace), embedder);
    const allVectors = await embedBatch(embedder, resolved.flat());

    let cursor = 0;
    return resolved.map((chunks) => {
      const vectors = allVectors.slice(cursor, cursor + chunks.length);
      cursor += chunks.length;
      return { chunks, vectors };
    });
  }

  return {
    memory: {
      async put(content: string, opts?: MemoryPutOptions): Promise<MemoryRecord> {
        const [prepared] = await prepareChunksAndEmbeddings([
          { content, namespace: opts?.namespace, chunking: opts?.chunking },
        ]);
        const record = await wrap(() =>
          vault.memoryPut({
            content,
            namespace: opts?.namespace ?? defaultNamespace,
            tags: opts?.tags,
            source: opts?.source,
            metadataJson: serializeMetadata(opts?.metadata),
            expiresAt: opts?.expiresAt,
            precomputedChunks: prepared.chunks,
            ...(embedder && prepared.vectors
              ? { embeddings: { modelId: embedder.modelId, vectors: prepared.vectors } }
              : {}),
          })
        );
        return fromNativeMemory(record);
      },

      async putMany(items: MemoryPutItem[]): Promise<MemoryRecord[]> {
        if (items.length === 0) return [];
        const prepared = await prepareChunksAndEmbeddings(items);
        const records = await wrap(() =>
          vault.memoryPutMany(
            items.map((item, idx) => ({
              content: item.content,
              namespace: item.namespace ?? defaultNamespace,
              tags: item.tags,
              source: item.source,
              metadataJson: serializeMetadata(item.metadata),
              expiresAt: item.expiresAt,
              precomputedChunks: prepared[idx].chunks,
              ...(embedder && prepared[idx].vectors
                ? { embeddings: { modelId: embedder.modelId, vectors: prepared[idx].vectors } }
                : {}),
            }))
          )
        );
        return records.map(fromNativeMemory);
      },

      async get(id: string): Promise<MemoryRecord | null> {
        const record = await wrap(() => vault.memoryGet(id));
        return record ? fromNativeMemory(record) : null;
      },

      async search(query: string, opts?: MemorySearchOptions): Promise<MemorySearchHit[]> {
        const namespace = opts?.namespace ?? defaultNamespace;
        await assertNamespaceEmbeddingModel(() => vault.namespacesList(), [namespace], embedder, opts);
        const queryVector = await resolveQueryVector(embedder, query, opts);
        const hits = await wrap(() =>
          vault.memorySearch(query, queryVector, {
            namespace,
            k: opts?.k,
            hybrid: opts?.hybrid,
            vectorOnly: opts?.vectorOnly,
            rrf: opts?.rrf,
            dedupeByParent: opts?.dedupeByParent,
            includeParentContent: opts?.includeParentContent,
            filter: opts?.filter,
          })
        );
        return hits.map(fromNativeSearchHit);
      },

      async list(opts?: MemoryListOptions): Promise<MemoryRecord[]> {
        const records = await wrap(() =>
          vault.memoryList({
            namespace: opts?.namespace ?? defaultNamespace,
            limit: opts?.limit,
            offset: opts?.offset,
            tag: opts?.tag,
          })
        );
        return records.map(fromNativeMemory);
      },

      async update(id: string, patch: MemoryUpdatePatch): Promise<MemoryRecord> {
        let prepared: { chunks: string[]; vectors?: number[][] } | undefined;
        if (patch.content !== undefined) {
          let namespace: string | undefined;
          if (embedder) {
            // An update may revive expired content hidden by memory.get().
            const rows = await wrap(() => vault.sqlQuery(
              "SELECT namespace FROM memories WHERE id=? AND deleted_at IS NULL", encodeSqlParams([id])
            ));
            const [current] = decodeSqlRows<{ namespace: string }>(rows);
            if (!current) throw new LocusError("MEMORY_NOT_FOUND", "Memory not found");
            namespace = current.namespace;
          }
          [prepared] = await prepareChunksAndEmbeddings([
            { content: patch.content, namespace, chunking: patch.chunking },
          ]);
        }
        const record = await wrap(() =>
          vault.memoryUpdate(id, {
            content: patch.content,
            tags: patch.tags,
            ...(patch.metadata !== undefined
              ? { metadataJson: serializeMetadata(patch.metadata) }
              : {}),
            ...(patch.source === null
              ? { clearSource: true }
              : patch.source !== undefined
                ? { source: patch.source }
                : {}),
            ...(patch.expiresAt === null
              ? { clearExpiresAt: true }
              : patch.expiresAt !== undefined
                ? { expiresAt: patch.expiresAt }
                : {}),
            ...(prepared ? { precomputedChunks: prepared.chunks } : {}),
            ...(embedder && prepared?.vectors
              ? { embeddings: { modelId: embedder.modelId, vectors: prepared.vectors } }
              : {}),
          })
        );
        return fromNativeMemory(record);
      },

      async delete(id: string): Promise<boolean> {
        return wrap(() => vault.memoryDelete(id));
      },
    },

    blobs: {
      async put(data: Uint8Array | Buffer, opts?: BlobPutOptions): Promise<BlobStat> {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const stat = await wrap(() =>
          vault.blobPut(buf, {
            namespace: opts?.namespace ?? defaultNamespace,
            mime: opts?.mime,
            metadataJson: opts?.metadata !== undefined ? serializeMetadata(opts.metadata) : undefined,
            compress: opts?.compress,
          })
        );
        return fromNativeBlobStat(stat);
      },

      async get(blobId: string): Promise<Uint8Array | null> {
        const buf = await wrap(() => vault.blobGet(blobId));
        return buf ? new Uint8Array(buf) : null;
      },

      async stat(blobId: string): Promise<BlobStat | null> {
        const stat = await wrap(() => vault.blobStat(blobId));
        return stat ? fromNativeBlobStat(stat) : null;
      },

      async list(opts?: BlobListOptions): Promise<BlobStat[]> {
        const stats = await wrap(() =>
          vault.blobList({
            namespace: opts?.namespace,
            limit: opts?.limit,
            offset: opts?.offset,
          })
        );
        return stats.map(fromNativeBlobStat);
      },

      async delete(blobId: string): Promise<boolean> {
        return wrap(() => vault.blobDelete(blobId));
      },
    },

    sessions: {
      async create(opts?: SessionCreateOptions): Promise<Session> {
        const session = await wrap(() =>
          vault.sessionCreate({
            id: opts?.id,
            namespace: opts?.namespace ?? defaultNamespace,
            title: opts?.title,
            metadataJson: opts?.metadata !== undefined ? serializeMetadata(opts.metadata) : undefined,
          })
        );
        return fromNativeSession(session);
      },

      async get(sessionId: string): Promise<Session | null> {
        const session = await wrap(() => vault.sessionGet(sessionId));
        return session ? fromNativeSession(session) : null;
      },

      async list(opts?: SessionListOptions): Promise<Session[]> {
        const sessions = await wrap(() =>
          vault.sessionList({
            namespace: opts?.namespace,
            limit: opts?.limit,
            offset: opts?.offset,
          })
        );
        return sessions.map(fromNativeSession);
      },
    },

    checkpoints: {
      async save(sessionId: string, input: CheckpointSaveInput): Promise<Checkpoint> {
        const cp = await wrap(() =>
          vault.checkpointSave(sessionId, {
            step: input.step,
            stateJson: JSON.stringify(input.state),
            parentCpId: input.parentCheckpointId,
          })
        );
        return fromNativeCheckpoint(cp);
      },

      async load(sessionId: string, opts?: CheckpointLoadOptions): Promise<Checkpoint | null> {
        const cp = await wrap(() => vault.checkpointLoad(sessionId, opts?.checkpointId ?? null));
        return cp ? fromNativeCheckpoint(cp) : null;
      },

      async list(sessionId: string): Promise<Checkpoint[]> {
        const cps = await wrap(() => vault.checkpointList(sessionId));
        return cps.map(fromNativeCheckpoint);
      },

      async fork(checkpointId: string, opts?: CheckpointForkOptions): Promise<ForkResult> {
        const forked = await wrap(() => vault.checkpointFork(checkpointId, opts?.title ?? null));
        return {
          session: fromNativeSession(forked.session),
          checkpoint: fromNativeCheckpoint(forked.checkpoint),
        };
      },
    },

    sql: {
      async query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]> {
        const encoded = encodeSqlParams(params);
        const rows = await wrap(() => vault.sqlQuery(sql, encoded));
        return decodeSqlRows<T>(rows);
      },

      async exec(sql: string, params?: SqlParam[]): Promise<SqlExecResult> {
        const encoded = encodeSqlParams(params);
        const res = await wrap(() => vault.sqlExec(sql, encoded));
        return decodeExecResult(res);
      },

      async transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T> {
        const txId = await wrap(() => vault.sqlBeginTx());
        const tx: SqlTx = {
          async query<R = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<R[]> {
            const encoded = encodeSqlParams(params);
            const rows = await wrap(() => vault.sqlTxQuery(txId, sql, encoded));
            return decodeSqlRows<R>(rows);
          },
          async exec(sql: string, params?: SqlParam[]): Promise<SqlExecResult> {
            const encoded = encodeSqlParams(params);
            const res = await wrap(() => vault.sqlTxExec(txId, sql, encoded));
            return decodeExecResult(res);
          },
        };
        try {
          const result = await fn(tx);
          await wrap(() => vault.sqlCommitTx(txId));
          return result;
        } catch (err) {
          try {
            await wrap(() => vault.sqlRollbackTx(txId));
          } catch {
            // Preserve the original error if the transaction was already rolled back.
          }
          throw wrapNativeError(err);
        }
      },
    },

    namespaces: {
      async list(): Promise<NamespaceInfo[]> {
        const items = await wrap(() => vault.namespacesList());
        return items.map(fromNativeNamespace);
      },

      async stats(namespace: string): Promise<NamespaceStats> {
        const stats = await wrap(() => vault.namespaceStats(namespace));
        return fromNativeNamespaceStats(stats);
      },

      async delete(namespace: string): Promise<void> {
        await wrap(() => vault.namespaceDelete(namespace));
      },
    },

    audit: {
      async list(opts?: AuditListOptions): Promise<AuditEntry[]> {
        const entries = await wrap(() => vault.auditList(opts ?? null));
        return entries.map(fromNativeAudit);
      },

      tail(opts: AuditTailOptions): () => void {
        const intervalMs = opts.intervalMs ?? 250;
        let cursor = opts.afterId ?? 0;
        let stopped = false;
        let polling = false;
        let timer: ReturnType<typeof setInterval> | null = null;

        const stop = () => {
          if (stopped) return;
          stopped = true;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          activeTails.delete(stop);
        };

        const poll = async () => {
          if (stopped || polling) return;
          polling = true;
          try {
            const entries = await wrap(() =>
              vault.auditList({
                namespace: opts.namespace,
                operation: opts.operation,
                afterId: cursor,
                limit: 100,
              })
            );
            for (const nativeEntry of entries) {
              if (stopped) break;
              const entry = fromNativeAudit(nativeEntry);
              if (entry.id > cursor) {
                cursor = entry.id;
              }
              opts.onEntry(entry);
            }
          } catch (err) {
            const locusErr = wrapNativeError(err);
            if (locusErr.code === "VAULT_CLOSED") {
              stop();
              return;
            }
            opts.onError?.(locusErr);
          } finally {
            polling = false;
          }
        };

        activeTails.add(stop);
        timer = setInterval(() => {
          void poll();
        }, intervalMs);
        timer.unref?.();
        void poll();
        return stop;
      },
    },

    async close(): Promise<void> {
      for (const stop of [...activeTails]) {
        stop();
      }
      await wrap(() => vault.close());
    },
  };
}

/** Opens an existing vault in strictly read-only WAL mode for inspection (`locus dev` / `inspect` / `export`). */
export async function openReadOnlyLocus(config: ReadOnlyLocusConfig): Promise<ReadOnlyLocusClient> {
  const enc = encodeEncryption(config.encryption);
  const embedder = config.embedder;
  const native = loadNative();

  const ro = await wrap(() =>
    native.NativeReadOnlyVault.open({
      path: config.path,
      encryption: enc.encryption,
      ...(enc.keyHex ? { keyHex: enc.keyHex } : {}),
    })
  );

  return {
    async overview(): Promise<OverviewStats> {
      const stats = await wrap(() => ro.overview());
      return fromNativeOverview(stats);
    },

    async tables(): Promise<TableInfo[]> {
      const tables = await wrap(() => ro.tables());
      return tables.map(fromNativeTable);
    },

    sql: {
      async query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]> {
        const encoded = encodeSqlParams(params);
        const rows = await wrap(() => ro.sqlQuery(sql, encoded));
        return decodeSqlRows<T>(rows);
      },
    },

    memory: {
      async get(id: string): Promise<MemoryRecord | null> {
        const record = await wrap(() => ro.memoryGet(id));
        return record ? fromNativeMemory(record) : null;
      },

      async list(opts?: MemoryListOptions): Promise<MemoryRecord[]> {
        const records = await wrap(() =>
          ro.memoryList({
            namespace: opts?.namespace ?? "default",
            limit: opts?.limit,
            offset: opts?.offset,
            tag: opts?.tag,
          })
        );
        return records.map(fromNativeMemory);
      },

      async search(query: string, opts?: MemorySearchOptions): Promise<MemorySearchHit[]> {
        const namespace = opts?.namespace ?? "default";
        await assertNamespaceEmbeddingModel(() => ro.namespacesList(), [namespace], embedder, opts);
        const queryVector = await resolveQueryVector(embedder, query, opts);
        const hits = await wrap(() =>
          ro.memorySearch(query, queryVector, {
            namespace,
            k: opts?.k,
            hybrid: opts?.hybrid,
            vectorOnly: opts?.vectorOnly,
            rrf: opts?.rrf,
            dedupeByParent: opts?.dedupeByParent,
            includeParentContent: opts?.includeParentContent,
            filter: opts?.filter,
          })
        );
        return hits.map(fromNativeSearchHit);
      },
    },

    blobs: {
      async get(blobId: string): Promise<Uint8Array | null> {
        const buf = await wrap(() => ro.blobGet(blobId));
        return buf ? new Uint8Array(buf) : null;
      },

      async stat(blobId: string): Promise<BlobStat | null> {
        const stat = await wrap(() => ro.blobStat(blobId));
        return stat ? fromNativeBlobStat(stat) : null;
      },

      async list(opts?: BlobListOptions): Promise<BlobStat[]> {
        const stats = await wrap(() => ro.blobList(opts ?? null));
        return stats.map(fromNativeBlobStat);
      },
    },

    sessions: {
      async get(sessionId: string): Promise<Session | null> {
        const session = await wrap(() => ro.sessionGet(sessionId));
        return session ? fromNativeSession(session) : null;
      },

      async list(opts?: SessionListOptions): Promise<Session[]> {
        const sessions = await wrap(() => ro.sessionList(opts ?? null));
        return sessions.map(fromNativeSession);
      },
    },

    checkpoints: {
      async load(sessionId: string, opts?: CheckpointLoadOptions): Promise<Checkpoint | null> {
        const cp = await wrap(() => ro.checkpointLoad(sessionId, opts?.checkpointId ?? null));
        return cp ? fromNativeCheckpoint(cp) : null;
      },

      async list(sessionId: string): Promise<Checkpoint[]> {
        const cps = await wrap(() => ro.checkpointList(sessionId));
        return cps.map(fromNativeCheckpoint);
      },
    },

    namespaces: {
      async list(): Promise<NamespaceInfo[]> {
        const items = await wrap(() => ro.namespacesList());
        return items.map(fromNativeNamespace);
      },

      async stats(namespace: string): Promise<NamespaceStats> {
        const stats = await wrap(() => ro.namespaceStats(namespace));
        return fromNativeNamespaceStats(stats);
      },
    },

    audit: {
      async list(opts?: AuditListOptions): Promise<AuditEntry[]> {
        const entries = await wrap(() => ro.auditList(opts ?? null));
        return entries.map(fromNativeAudit);
      },
    },

    async close(): Promise<void> {
      await wrap(() => ro.close());
    },
  };
}
