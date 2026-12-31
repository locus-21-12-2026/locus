import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LocusError } from "./errors.js";

export interface NativeEngineInfo {
  coreVersion: string;
  sqliteVersion: string;
  vecVersion: string;
  cipherVersion: string;
}

export interface NativeSmokeReport {
  dbPath: string;
  encrypted: boolean;
  journalMode: string;
  ftsHits: string[];
  vecHits: Array<{ chunkRowid: number; distance: number }>;
}

export interface NativeChunkOptions {
  enabled?: boolean;
  maxChars?: number;
  overlap?: number;
  separators?: string[];
}

export interface NativeVaultConfig {
  path: string;
  namespace?: string;
  encryption?: string;
  keyHex?: string;
  quantization?: string;
  audit?: boolean;
}

export interface NativeReadOnlyConfig {
  path: string;
  encryption?: string;
  keyHex?: string;
}

export interface NativeChunkEmbeddings {
  modelId: string;
  vectors: number[][];
}

export interface NativeMemoryPutInput {
  content: string;
  namespace: string;
  tags?: string[];
  source?: string;
  metadataJson?: string;
  expiresAt?: number;
  precomputedChunks?: string[];
  chunkConfig?: NativeChunkOptions;
  embeddings?: NativeChunkEmbeddings;
}

export interface NativeMemoryUpdatePatch {
  content?: string;
  tags?: string[];
  metadataJson?: string;
  source?: string;
  clearSource?: boolean;
  expiresAt?: number;
  clearExpiresAt?: boolean;
  precomputedChunks?: string[];
  chunkConfig?: NativeChunkOptions;
  embeddings?: NativeChunkEmbeddings;
}

export interface NativeMemoryRecord {
  id: string;
  namespace: string;
  content: string;
  tags: string[];
  source?: string | null;
  metadataJson: string;
  expiresAt?: number | null;
  chunkCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface NativeMemoryListOptions {
  namespace: string;
  limit?: number;
  offset?: number;
  tag?: string;
}

export interface NativeMemorySearchOptions {
  namespace: string;
  k?: number;
  hybrid?: boolean;
  vectorOnly?: boolean;
  rrf?: { k?: number; vectorWeight?: number; ftsWeight?: number };
  dedupeByParent?: boolean;
  includeParentContent?: boolean;
  filter?: {
    tags?: string[];
    source?: string;
    createdAfter?: number;
    createdBefore?: number;
  };
}

export interface NativeMemorySearchHit {
  id: string;
  chunkId: string;
  chunkIndex: number;
  content: string;
  parentContent?: string | null;
  score: number;
  vectorScore?: { rank: number; distance: number } | null;
  ftsScore?: { rank: number; bm25: number } | null;
  tags: string[];
  source?: string | null;
  metadataJson: string;
  createdAt: number;
}

export interface NativeBlobPutOptions {
  namespace: string;
  mime?: string;
  metadataJson?: string;
  compress?: boolean;
}

export interface NativeBlobStat {
  blobId: string;
  namespace: string;
  mime: string;
  sizeBytes: number;
  storedBytes: number;
  metadataJson: string;
  createdAt: number;
}

export interface NativeBlobListOptions {
  namespace?: string;
  limit?: number;
  offset?: number;
}

export interface NativeSessionCreateInput {
  id?: string;
  namespace: string;
  title?: string;
  metadataJson?: string;
}

export interface NativeSession {
  id: string;
  namespace: string;
  title?: string | null;
  metadataJson: string;
  createdAt: number;
  updatedAt: number;
}

export interface NativeSessionListOptions {
  namespace?: string;
  limit?: number;
  offset?: number;
}

export interface NativeCheckpointSaveInput {
  step: number;
  stateJson: string;
  parentCpId?: string;
}

export interface NativeCheckpoint {
  id: string;
  sessionId: string;
  parentCpId?: string | null;
  namespace: string;
  step: number;
  stateJson: string;
  createdAt: number;
}

export interface NativeForkResult {
  session: NativeSession;
  checkpoint: NativeCheckpoint;
}

export interface NativeSqlParam {
  kind: "null" | "integer" | "real" | "text" | "blob";
  intValue?: number | bigint;
  realValue?: number;
  textValue?: string;
  blobValue?: Buffer;
}

export interface NativeSqlCell {
  name: string;
  kind: "null" | "integer" | "real" | "text" | "blob";
  intValue?: bigint | null;
  realValue?: number | null;
  textValue?: string | null;
  blobValue?: Buffer | null;
}

export interface NativeExecResult {
  changes: number;
  lastInsertRowid: bigint;
}

export interface NativeNamespaceInfo {
  name: string;
  embeddingModel?: string | null;
  embeddingDim?: number | null;
  quantization: string;
  vecTableName?: string | null;
  createdAt: number;
}

export interface NativeNamespaceStats {
  namespace: string;
  memoryCount: number;
  chunkCount: number;
  blobCount: number;
  blobBytes: number;
  sessionCount: number;
  embeddingModel?: string | null;
  embeddingDim?: number | null;
  quantization: string;
}

export interface NativeAuditListOptions {
  namespace?: string;
  operation?: string;
  limit?: number;
  afterId?: number;
}

export interface NativeAuditEntry {
  id: number;
  namespace?: string | null;
  operation: string;
  targetId?: string | null;
  detailJson: string;
  durationMs?: number | null;
  createdAt: number;
}

export interface NativeColumnInfo {
  name: string;
  colType: string;
  notnull: boolean;
  pk: number;
}

export interface NativeTableInfo {
  name: string;
  columns: NativeColumnInfo[];
}

export interface NativeOverviewStats {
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
  namespaces: NativeNamespaceInfo[];
}

export interface NativeVaultInstance {
  memoryPut(input: NativeMemoryPutInput): Promise<NativeMemoryRecord>;
  memoryPutMany(inputs: NativeMemoryPutInput[]): Promise<NativeMemoryRecord[]>;
  memoryGet(id: string): Promise<NativeMemoryRecord | null>;
  memorySearch(
    query: string,
    queryVector: number[] | null,
    opts: NativeMemorySearchOptions
  ): Promise<NativeMemorySearchHit[]>;
  memoryList(opts: NativeMemoryListOptions): Promise<NativeMemoryRecord[]>;
  memoryUpdate(id: string, patch: NativeMemoryUpdatePatch): Promise<NativeMemoryRecord>;
  memoryDelete(id: string): Promise<boolean>;

  blobPut(data: Buffer, opts: NativeBlobPutOptions): Promise<NativeBlobStat>;
  blobGet(id: string): Promise<Buffer | null>;
  blobStat(id: string): Promise<NativeBlobStat | null>;
  blobList(opts?: NativeBlobListOptions): Promise<NativeBlobStat[]>;
  blobDelete(id: string): Promise<boolean>;
  blobGc(): Promise<number>;

  sessionCreate(input: NativeSessionCreateInput): Promise<NativeSession>;
  sessionGet(sessionId: string): Promise<NativeSession | null>;
  sessionList(opts?: NativeSessionListOptions): Promise<NativeSession[]>;

  checkpointSave(sessionId: string, input: NativeCheckpointSaveInput): Promise<NativeCheckpoint>;
  checkpointLoad(sessionId: string, checkpointId?: string | null): Promise<NativeCheckpoint | null>;
  checkpointList(sessionId: string): Promise<NativeCheckpoint[]>;
  checkpointFork(checkpointId: string, title?: string | null): Promise<NativeForkResult>;

  sqlQuery(sql: string, params?: NativeSqlParam[] | null): Promise<NativeSqlCell[][]>;
  sqlExec(sql: string, params?: NativeSqlParam[] | null): Promise<NativeExecResult>;
  sqlBeginTx(): Promise<number>;
  sqlTxQuery(txId: number, sql: string, params?: NativeSqlParam[] | null): Promise<NativeSqlCell[][]>;
  sqlTxExec(txId: number, sql: string, params?: NativeSqlParam[] | null): Promise<NativeExecResult>;
  sqlCommitTx(txId: number): Promise<void>;
  sqlRollbackTx(txId: number): Promise<void>;

  namespacesList(): Promise<NativeNamespaceInfo[]>;
  namespaceStats(name: string): Promise<NativeNamespaceStats>;
  namespaceDelete(name: string): Promise<void>;

  auditList(opts?: NativeAuditListOptions | null): Promise<NativeAuditEntry[]>;
  overview(): Promise<NativeOverviewStats>;
  tables(): Promise<NativeTableInfo[]>;
  close(): Promise<void>;
}

export interface NativeReadOnlyVaultInstance {
  overview(): Promise<NativeOverviewStats>;
  tables(): Promise<NativeTableInfo[]>;
  sqlQuery(sql: string, params?: NativeSqlParam[] | null): Promise<NativeSqlCell[][]>;

  memoryGet(id: string): Promise<NativeMemoryRecord | null>;
  memoryList(opts: NativeMemoryListOptions): Promise<NativeMemoryRecord[]>;
  memorySearch(
    query: string,
    queryVector: number[] | null,
    opts: NativeMemorySearchOptions
  ): Promise<NativeMemorySearchHit[]>;

  blobGet(id: string): Promise<Buffer | null>;
  blobStat(id: string): Promise<NativeBlobStat | null>;
  blobList(opts?: NativeBlobListOptions | null): Promise<NativeBlobStat[]>;

  sessionGet(sessionId: string): Promise<NativeSession | null>;
  sessionList(opts?: NativeSessionListOptions | null): Promise<NativeSession[]>;

  checkpointLoad(sessionId: string, checkpointId?: string | null): Promise<NativeCheckpoint | null>;
  checkpointList(sessionId: string): Promise<NativeCheckpoint[]>;

  namespacesList(): Promise<NativeNamespaceInfo[]>;
  namespaceStats(name: string): Promise<NativeNamespaceStats>;
  auditList(opts?: NativeAuditListOptions | null): Promise<NativeAuditEntry[]>;
  close(): Promise<void>;
}

export interface NativeBinding {
  engineInfo(): NativeEngineInfo;
  runSmokeTest(dbPath: string, keyHex?: string | null): Promise<NativeSmokeReport>;
  chunkText(content: string, opts?: NativeChunkOptions): string[];
  NativeVault: {
    open(config: NativeVaultConfig): Promise<NativeVaultInstance>;
  };
  NativeReadOnlyVault: {
    open(config: NativeReadOnlyConfig): Promise<NativeReadOnlyVaultInstance>;
  };
}

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));

let cached: NativeBinding | null = null;

function usesGlibc(): boolean {
  const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return Boolean(report.header.glibcVersionRuntime);
}

function platformBinaryName(): { file: string; pkg: string } {
  const os = platform();
  const cpu = arch();
  let target: string;
  if (os === "darwin" && (cpu === "arm64" || cpu === "x64")) {
    target = `darwin-${cpu}`;
  } else if (os === "win32" && cpu === "x64") {
    target = "win32-x64-msvc";
  } else if (os === "linux" && cpu === "x64" && usesGlibc()) {
    target = "linux-x64-gnu";
  } else {
    throw new LocusError(
      "NATIVE_LOAD_ERROR",
      `Unsupported target ${os}-${cpu}. Use macOS arm64/x64, glibc Linux x64 or Windows x64.`
    );
  }
  return { file: `locus-napi.${target}.node`, pkg: `@locus/core-${target}` };
}

export function loadNative(): NativeBinding {
  if (cached) return cached;

  const { file, pkg } = platformBinaryName();
  const local = join(__dirname, "..", "..", "..", "crates", "locus-napi", file);
  // Only the source checkout includes the SDK project file.
  const workspace = existsSync(join(__dirname, "..", "tsconfig.json"));
  const source = workspace && existsSync(local) ? local : pkg;
  try {
    cached = require(source) as NativeBinding;
    return cached;
  } catch (cause) {
    const missing = source === pkg && (cause as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND";
    throw new LocusError(
      "NATIVE_LOAD_ERROR",
      missing
        ? `Missing ${pkg}. Reinstall @locus/sdk with optional dependencies enabled (npm install --include=optional) or run pnpm build:native in the workspace.`
        : `Failed to load ${source}. Reinstall for this Node platform or rebuild the workspace addon.`,
      { cause }
    );
  }
}
