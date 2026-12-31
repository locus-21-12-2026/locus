import { LocusError, wrapNativeError } from "./errors.js";
import { loadNative } from "./native.js";
import type { EngineInfo, SmokeReport } from "./types.js";

export { createLocus, openReadOnlyLocus } from "./client.js";
export { createGeminiEmbedder, createOllamaEmbedder, createOpenAIEmbedder } from "./embedders/index.js";
export { LocusError } from "./errors.js";
export type { LocusErrorCode } from "./errors.js";
export type {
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
  ColumnInfo,
  Embedder,
  EncryptionConfig,
  EngineInfo,
  ForkResult,
  LocusClient,
  LocusConfig,
  MemoryListOptions,
  MemoryPutItem,
  MemoryPutOptions,
  MemoryRecord,
  MemorySearchFilter,
  MemorySearchHit,
  MemorySearchOptions,
  MemoryUpdatePatch,
  NamespaceInfo,
  NamespaceStats,
  OverviewStats,
  QuantizationMode,
  ReadOnlyLocusClient,
  ReadOnlyLocusConfig,
  RrfOptions,
  Session,
  SessionCreateOptions,
  SessionListOptions,
  SmokeReport,
  SqlExecResult,
  SqlParam,
  SqlTx,
  TableInfo,
  VecHit,
} from "./types.js";

/** Returns live runtime versions for locus-core, SQLite, sqlite-vec, and SQLCipher. */
export function getEngineInfo(): EngineInfo {
  try {
    return loadNative().engineInfo();
  } catch (err) {
    throw wrapNativeError(err);
  }
}

/**
 * Milestone 1 end-to-end smoke test verifying SQLCipher + WAL + FTS5 + sqlite-vec (int8)
 * across the TypeScript -> napi-rs -> Rust boundary.
 */
export async function runSmokeTest(
  dbPath: string,
  options?: { key?: Uint8Array }
): Promise<SmokeReport> {
  let keyHex: string | null = null;
  if (options?.key) {
    if (options.key.byteLength !== 32) {
      throw new LocusError(
        "ENCRYPTION_KEY_INVALID",
        `Expected a 32-byte encryption key, got ${options.key.byteLength} bytes`
      );
    }
    keyHex = Buffer.from(options.key).toString("hex");
  }

  try {
    return await loadNative().runSmokeTest(dbPath, keyHex);
  } catch (err) {
    throw wrapNativeError(err);
  }
}
