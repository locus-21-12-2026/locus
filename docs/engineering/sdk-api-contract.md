# SDK API Contract

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

This document describes the TypeScript API and its Rust implementation.

---

## Initialization (`createLocus`)

```ts
import { createLocus } from "@locus/sdk";

export type EncryptionConfig =
  | "keychain"                 // auto-create/load 32-byte key from OS Keychain
  | { key: Uint8Array }        // caller-provided 32-byte Master Vault Key
  | "none";                    // dev/debugging only (emits warning)

export type QuantizationMode = "int8" | "float32" | "binary";

export interface LocusConfig {
  /** Directory path holding vault.db and blobs/ */
  path: string;
  /** Default namespace for convenience calls (defaults to "default") */
  namespace?: string;
  /** Encryption at rest configuration (defaults to "keychain") */
  encryption?: EncryptionConfig;
  /** Pluggable embedder (Ollama, OpenAI, Gemini, or custom). Optional for FTS/SQL-only use. */
  embedder?: Embedder;
  /** Default quantization for newly created namespaces (defaults to "int8") */
  quantization?: QuantizationMode;
  /** Built-in recursive chunker (true), disabled (false), options, or custom fn */
  chunking?: boolean | ChunkOptions | ((text: string) => string[] | Promise<string[]>);
  /** Enable local audit_log writes (defaults to true) */
  audit?: boolean;
}

const locus = await createLocus(config);
```

---

## `locus.memory` (Semantic + Keyword Hybrid Memory)

```ts
export interface MemoryPutOptions {
  namespace?: string;
  tags?: string[];
  source?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: number; // epoch ms
  chunking?: boolean | ChunkOptions;
}

export interface MemoryRecord {
  id: string;
  namespace: string;
  content: string;
  tags: string[];
  source: string | null;
  metadata: Record<string, unknown>;
  expiresAt: number | null;
  chunkCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface MemorySearchOptions {
  namespace?: string;
  k?: number;                 // default 10
  hybrid?: boolean;           // default true when embedder is set
  vectorOnly?: boolean;
  rrf?: { k?: number; vectorWeight?: number; ftsWeight?: number }; // defaults: 60, 0.6, 0.4
  dedupeByParent?: boolean;   // default true
  includeParentContent?: boolean;
  filter?: {
    tags?: string[];
    source?: string;
    createdAfter?: number;
    createdBefore?: number;
  };
}

export interface MemorySearchHit {
  id: string;                 // parent memory id
  chunkId: string;
  chunkIndex: number;
  content: string;            // matching chunk content
  parentContent?: string;
  score: number;              // fused RRF score
  vectorScore: { rank: number; distance: number } | null;
  ftsScore: { rank: number; bm25: number } | null;
  tags: string[];
  source: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

// Methods:
await locus.memory.put(content: string, opts?: MemoryPutOptions): Promise<MemoryRecord>;
await locus.memory.putMany(items: Array<{ content: string } & MemoryPutOptions>): Promise<MemoryRecord[]>;
await locus.memory.get(id: string): Promise<MemoryRecord | null>;
await locus.memory.search(query: string, opts?: MemorySearchOptions): Promise<MemorySearchHit[]>;
await locus.memory.list(opts?: { namespace?: string; limit?: number; offset?: number; tag?: string }): Promise<MemoryRecord[]>;
await locus.memory.update(id: string, patch: { content?: string; tags?: string[]; metadata?: Record<string, unknown>; source?: string | null; expiresAt?: number | null }): Promise<MemoryRecord>;
await locus.memory.delete(id: string): Promise<boolean>;
```

---

## `locus.blobs` (Encrypted Content-Addressed Artifacts)

```ts
export interface BlobStat {
  blobId: string;       // BLAKE3 hex
  namespace: string;
  mime: string;
  sizeBytes: number;    // plaintext size
  storedBytes: number;  // encrypted/compressed .lblob size
  metadata: Record<string, unknown>;
  createdAt: number;
}

await locus.blobs.put(data: Uint8Array | Buffer, opts?: { namespace?: string; mime?: string; metadata?: Record<string, unknown>; compress?: boolean }): Promise<BlobStat>;
await locus.blobs.get(blobId: string): Promise<Uint8Array | null>;
await locus.blobs.stat(blobId: string): Promise<BlobStat | null>;
await locus.blobs.list(opts?: { namespace?: string; limit?: number; offset?: number }): Promise<BlobStat[]>;
await locus.blobs.delete(blobId: string): Promise<boolean>;
```

---

## `locus.sessions` & `locus.checkpoints` (Agent State)

```ts
await locus.sessions.create(opts?: { id?: string; namespace?: string; title?: string; metadata?: Record<string, unknown> }): Promise<Session>;
await locus.sessions.get(sessionId: string): Promise<Session | null>;
await locus.sessions.list(opts?: { namespace?: string; limit?: number; offset?: number }): Promise<Session[]>;

await locus.checkpoints.save(sessionId: string, input: { step: number; state: unknown; parentCheckpointId?: string }): Promise<Checkpoint>;
await locus.checkpoints.load(sessionId: string, opts?: { checkpointId?: string }): Promise<Checkpoint | null>; // latest if omitted
await locus.checkpoints.list(sessionId: string): Promise<Checkpoint[]>;
await locus.checkpoints.fork(checkpointId: string, opts?: { title?: string }): Promise<{ session: Session; checkpoint: Checkpoint }>;
```

---

## `locus.sql` (Parameterized Raw SQL Escape Hatch)

Use trusted, single-statement SQL and bind data through parameters. On a writable client, even `query()` can change data through statements with `RETURNING`. Raw SQL has vault-wide access, including Locus-managed tables. Keep writes to your own tables and use SDK methods for managed records so indexes, audit entries and sync metadata stay consistent. Never pass arbitrary model or user input as SQL text.

Use the callback's `tx` handle throughout a transaction. Throwing or rejecting rolls back the transaction. For inspection, `openReadOnlyLocus` exposes `sql.query()` and rejects writes and transaction control with `SQL_ERROR`. Read-only access still allows reading data across namespaces.

```ts
export type SqlParam = null | number | bigint | string | Uint8Array;

await locus.sql.query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
await locus.sql.exec(sql: string, params?: SqlParam[]): Promise<{ changes: number; lastInsertRowid: number | bigint }>;
await locus.sql.transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>;
```

---

## `locus.namespaces`, `locus.audit` & Lifecycle

The configured namespace supplies the default for writes and memory list/search. ID lookups and unfiltered session, blob, namespace and audit lists span the vault. Pass a namespace filter when listing a single application's records. Namespace statistics count live rows and sum stored blob bytes.

With auditing enabled, namespace deletion writes one `namespace.delete` event with the namespace name as its target in the same transaction as the tombstones and index removal. A failed local audit insert rolls back the deletion. Recreating the namespace starts with empty collections and keeps prior audit history.

Audit lists return newest first unless `afterId` is provided. The cursor is exclusive and selects ascending ID order. Tails start at zero by default and advance before calling the synchronous listener. A thrown listener error is reported to `onError` and polling continues with the next entry. To replay, subscribe again from the last successfully processed ID. Stop a tail with the returned function or close the client.

```ts
await locus.namespaces.list(): Promise<NamespaceInfo[]>;
await locus.namespaces.stats(namespace: string): Promise<NamespaceStats>;
await locus.namespaces.delete(namespace: string): Promise<void>;

await locus.audit.list(opts?: { namespace?: string; operation?: string; limit?: number; afterId?: number }): Promise<AuditEntry[]>;
locus.audit.tail(opts: { intervalMs?: number; afterId?: number; namespace?: string; operation?: string; onEntry: (entry: AuditEntry) => void; onError?: (err: Error) => void }): () => void;

await locus.close(): Promise<void>;
```

---

## Stable Error Contract (`LocusError`)

Every Rust error maps through `locus-napi` to a typed JS `LocusError` carrying a stable `code`:

| Code | Trigger |
| :--- | :--- |
| `ENCRYPTION_KEY_INVALID` | Invalid or unavailable key, missing credential for an existing vault, or SQLCipher failed to decrypt `vault.db`. |
| `EMBEDDING_DIMENSION_MISMATCH` | Vector length differs from the declared or registered embedding dimension. |
| `NAMESPACE_NOT_FOUND` | Explicit operation targeted a missing/deleted namespace. |
| `MEMORY_NOT_FOUND` | `memory.update` called on a missing/deleted ID. |
| `BLOB_NOT_FOUND` | Referenced `.lblob` file is missing on disk. |
| `BLOB_CORRUPTED` | Magic/version mismatch, AEAD auth tag failure, or truncated/reordered chunk. |
| `SQL_ERROR` | Invalid SQL syntax, constraint violation, denied read-only operation, incompatible embedding model or unsupported vault version. |
| `IO_ERROR` | Storage I/O failed, the OS denied keychain access or an [embedding request](memory-and-search.md#namespace-model--dimension-safety) failed. |
| `STORAGE_LOCKED` | `busy_timeout` exceeded waiting on another writer. |
| `NATIVE_LOAD_ERROR` | Unsupported target, missing optional package, or native load failure. Module resolution and loader errors retain the original `cause`. See [installation and recovery](repo-and-build.md#installing-the-sdk). |
| `VAULT_CLOSED` | Method invoked after `locus.close()`. |

---

## `locus-core` & `napi-rs` Concurrency Model

- **Non-blocking Node / Electron main thread:** All `locus-napi` methods execute heavy work (SQLite I/O, `sqlite-vec` scans, `BLAKE3` hashing, `ChaCha20-Poly1305` encryption, `zstd`) asynchronously on worker threads via `napi::Task` / `tokio::task::spawn_blocking`.
- **Rust API parity:** `locus-core` exposes matching synchronous/async methods directly on `Locus::open(config)` so Tauri / Rust apps get the exact same interface with zero FFI overhead.
- **No JS callbacks held inside SQLite locks:** Async `embedder.embed()` and custom JS chunker calls always execute **before** acquiring the SQLite write lock so slow API calls never block other database operations.
