export type LocusErrorCode =
  | "ENCRYPTION_KEY_INVALID"
  | "EMBEDDING_DIMENSION_MISMATCH"
  | "NAMESPACE_NOT_FOUND"
  | "MEMORY_NOT_FOUND"
  | "BLOB_NOT_FOUND"
  | "BLOB_CORRUPTED"
  | "SQL_ERROR"
  | "STORAGE_LOCKED"
  | "VAULT_CLOSED"
  | "IO_ERROR"
  | "NATIVE_LOAD_ERROR";

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<LocusErrorCode>([
  "ENCRYPTION_KEY_INVALID",
  "EMBEDDING_DIMENSION_MISMATCH",
  "NAMESPACE_NOT_FOUND",
  "MEMORY_NOT_FOUND",
  "BLOB_NOT_FOUND",
  "BLOB_CORRUPTED",
  "SQL_ERROR",
  "STORAGE_LOCKED",
  "VAULT_CLOSED",
  "IO_ERROR",
  "NATIVE_LOAD_ERROR",
]);

const CODE_PREFIX_RE = /^\[([A-Z0-9_]+)\]\s*(.*)$/s;

export class LocusError extends Error {
  readonly code: LocusErrorCode;

  constructor(code: LocusErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LocusError";
    this.code = code;
  }
}

export function wrapNativeError(err: unknown): LocusError {
  if (err instanceof LocusError) {
    return err;
  }
  const raw = err instanceof Error ? err.message : String(err);
  const match = CODE_PREFIX_RE.exec(raw);
  if (match && VALID_ERROR_CODES.has(match[1])) {
    return new LocusError(match[1] as LocusErrorCode, match[2], { cause: err });
  }
  return new LocusError("IO_ERROR", raw, { cause: err });
}
