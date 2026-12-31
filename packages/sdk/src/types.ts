export type EncryptionConfig =
  | "keychain"
  | { key: Uint8Array }
  | "none";

export type QuantizationMode = "int8" | "float32" | "binary";

export interface Embedder {
  readonly modelId: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

export interface ChunkOptions {
  maxChars?: number;
  overlap?: number;
  separators?: string[];
}

export interface LocusConfig {
  path: string;
  namespace?: string;
  encryption?: EncryptionConfig;
  embedder?: Embedder;
  quantization?: QuantizationMode;
  chunking?: boolean | ChunkOptions | ((text: string) => string[] | Promise<string[]>);
  audit?: boolean;
}

export interface ReadOnlyLocusConfig {
  path: string;
  encryption?: EncryptionConfig;
  embedder?: Embedder;
}

export interface EngineInfo {
  coreVersion: string;
  sqliteVersion: string;
  vecVersion: string;
  cipherVersion: string;
}

export interface VecHit {
  chunkRowid: number;
  distance: number;
}

export interface SmokeReport {
  dbPath: string;
  encrypted: boolean;
  journalMode: string;
  ftsHits: string[];
  vecHits: VecHit[];
}

// --- Memory ---

export interface MemoryPutOptions {
  namespace?: string;
  tags?: string[];
  source?: string;
  metadata?: Record<string, unknown>;
  expiresAt?: number;
  chunking?: boolean | ChunkOptions;
}

export interface MemoryPutItem extends MemoryPutOptions {
  content: string;
}

export interface MemoryUpdatePatch {
  content?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  source?: string | null;
  expiresAt?: number | null;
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

export interface MemoryListOptions {
  namespace?: string;
  limit?: number;
  offset?: number;
  tag?: string;
}

export interface RrfOptions {
  k?: number;
  vectorWeight?: number;
  ftsWeight?: number;
}

export interface MemorySearchFilter {
  tags?: string[];
  source?: string;
  createdAfter?: number;
  createdBefore?: number;
}

export interface MemorySearchOptions {
  namespace?: string;
  k?: number;
  hybrid?: boolean;
  vectorOnly?: boolean;
  rrf?: RrfOptions;
  dedupeByParent?: boolean;
  includeParentContent?: boolean;
  filter?: MemorySearchFilter;
}

export interface MemorySearchHit {
  id: string;
  chunkId: string;
  chunkIndex: number;
  content: string;
  parentContent?: string;
  score: number;
  vectorScore: { rank: number; distance: number } | null;
  ftsScore: { rank: number; bm25: number } | null;
  tags: string[];
  source: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

// --- Blobs ---

export interface BlobPutOptions {
  namespace?: string;
  mime?: string;
  metadata?: Record<string, unknown>;
  compress?: boolean;
}

export interface BlobListOptions {
  namespace?: string;
  limit?: number;
  offset?: number;
}

export interface BlobStat {
  blobId: string;
  namespace: string;
  mime: string;
  sizeBytes: number;
  storedBytes: number;
  metadata: Record<string, unknown>;
  createdAt: number;
}

// --- Sessions & Checkpoints ---

export interface SessionCreateOptions {
  id?: string;
  namespace?: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionListOptions {
  namespace?: string;
  limit?: number;
  offset?: number;
}

export interface Session {
  id: string;
  namespace: string;
  title: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface CheckpointSaveInput {
  step: number;
  state: unknown;
  parentCheckpointId?: string;
}

export interface CheckpointLoadOptions {
  checkpointId?: string;
}

export interface CheckpointForkOptions {
  title?: string;
}

export interface Checkpoint {
  id: string;
  sessionId: string;
  parentCheckpointId: string | null;
  namespace: string;
  step: number;
  state: unknown;
  createdAt: number;
}

export interface ForkResult {
  session: Session;
  checkpoint: Checkpoint;
}

// --- SQL ---

export type SqlParam = null | number | bigint | string | Uint8Array;

export interface SqlExecResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqlTx {
  query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  exec(sql: string, params?: SqlParam[]): Promise<SqlExecResult>;
}

// --- Namespaces & Audit ---

export interface NamespaceInfo {
  name: string;
  embeddingModel: string | null;
  embeddingDim: number | null;
  quantization: QuantizationMode;
  vecTableName: string | null;
  createdAt: number;
}

export interface NamespaceStats {
  namespace: string;
  memoryCount: number;
  chunkCount: number;
  blobCount: number;
  blobBytes: number;
  sessionCount: number;
  embeddingModel: string | null;
  embeddingDim: number | null;
  quantization: QuantizationMode;
}

export interface AuditListOptions {
  namespace?: string;
  operation?: string;
  limit?: number;
  afterId?: number;
}

export interface AuditEntry {
  id: number;
  namespace: string | null;
  operation: string;
  targetId: string | null;
  detail: unknown;
  durationMs: number | null;
  createdAt: number;
}

export interface AuditTailOptions {
  intervalMs?: number;
  afterId?: number;
  namespace?: string;
  operation?: string;
  onEntry: (entry: AuditEntry) => void;
  onError?: (err: Error) => void;
}

// --- Inspection ---

export interface ColumnInfo {
  name: string;
  type: string;
  notnull: boolean;
  pk: number;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
}

export interface OverviewStats {
  encrypted: boolean;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  blobsBytes: number;
  memoryCount: number;
  chunkCount: number;
  blobCount: number;
  sessionCount: number;
  checkpointCount: number;
  namespaces: NamespaceInfo[];
}

// --- Clients ---

export interface LocusClient {
  readonly memory: {
    put(content: string, opts?: MemoryPutOptions): Promise<MemoryRecord>;
    putMany(items: MemoryPutItem[]): Promise<MemoryRecord[]>;
    get(id: string): Promise<MemoryRecord | null>;
    search(query: string, opts?: MemorySearchOptions): Promise<MemorySearchHit[]>;
    list(opts?: MemoryListOptions): Promise<MemoryRecord[]>;
    update(id: string, patch: MemoryUpdatePatch): Promise<MemoryRecord>;
    delete(id: string): Promise<boolean>;
  };
  readonly blobs: {
    put(data: Uint8Array | Buffer, opts?: BlobPutOptions): Promise<BlobStat>;
    get(blobId: string): Promise<Uint8Array | null>;
    stat(blobId: string): Promise<BlobStat | null>;
    list(opts?: BlobListOptions): Promise<BlobStat[]>;
    delete(blobId: string): Promise<boolean>;
  };
  readonly sessions: {
    create(opts?: SessionCreateOptions): Promise<Session>;
    get(sessionId: string): Promise<Session | null>;
    list(opts?: SessionListOptions): Promise<Session[]>;
  };
  readonly checkpoints: {
    save(sessionId: string, input: CheckpointSaveInput): Promise<Checkpoint>;
    load(sessionId: string, opts?: CheckpointLoadOptions): Promise<Checkpoint | null>;
    list(sessionId: string): Promise<Checkpoint[]>;
    fork(checkpointId: string, opts?: CheckpointForkOptions): Promise<ForkResult>;
  };
  readonly sql: {
    query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
    exec(sql: string, params?: SqlParam[]): Promise<SqlExecResult>;
    transaction<T>(fn: (tx: SqlTx) => Promise<T>): Promise<T>;
  };
  readonly namespaces: {
    list(): Promise<NamespaceInfo[]>;
    stats(namespace: string): Promise<NamespaceStats>;
    delete(namespace: string): Promise<void>;
  };
  readonly audit: {
    list(opts?: AuditListOptions): Promise<AuditEntry[]>;
    tail(opts: AuditTailOptions): () => void;
  };
  close(): Promise<void>;
}

export interface ReadOnlyLocusClient {
  overview(): Promise<OverviewStats>;
  tables(): Promise<TableInfo[]>;
  readonly sql: {
    query<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  };
  readonly memory: {
    get(id: string): Promise<MemoryRecord | null>;
    list(opts?: MemoryListOptions): Promise<MemoryRecord[]>;
    search(query: string, opts?: MemorySearchOptions): Promise<MemorySearchHit[]>;
  };
  readonly blobs: {
    get(blobId: string): Promise<Uint8Array | null>;
    stat(blobId: string): Promise<BlobStat | null>;
    list(opts?: BlobListOptions): Promise<BlobStat[]>;
  };
  readonly sessions: {
    get(sessionId: string): Promise<Session | null>;
    list(opts?: SessionListOptions): Promise<Session[]>;
  };
  readonly checkpoints: {
    load(sessionId: string, opts?: CheckpointLoadOptions): Promise<Checkpoint | null>;
    list(sessionId: string): Promise<Checkpoint[]>;
  };
  readonly namespaces: {
    list(): Promise<NamespaceInfo[]>;
    stats(namespace: string): Promise<NamespaceStats>;
  };
  readonly audit: {
    list(opts?: AuditListOptions): Promise<AuditEntry[]>;
  };
  close(): Promise<void>;
}
