use thiserror::Error;

/// Unified error type for `locus-core` with stable codes mapped across FFI boundaries.
#[derive(Debug, Error)]
pub enum LocusError {
    #[error("encryption key is invalid or failed to decrypt vault: {0}")]
    EncryptionKeyInvalid(String),

    #[error("embedding dimension mismatch: expected {expected}, got {got}")]
    EmbeddingDimensionMismatch { expected: usize, got: usize },

    #[error("namespace not found: {0}")]
    NamespaceNotFound(String),

    #[error("memory not found: {0}")]
    MemoryNotFound(String),

    #[error("blob not found: {0}")]
    BlobNotFound(String),

    #[error("blob integrity check failed: {0}")]
    BlobCorrupted(String),

    #[error("sql error: {0}")]
    SqlError(String),

    #[error("storage is locked: {0}")]
    StorageLocked(String),

    #[error("vault is closed")]
    VaultClosed,

    #[error("io error: {0}")]
    IoError(String),
}

impl LocusError {
    /// Stable uppercase error code exported to `@locus/sdk` and other bindings.
    pub fn code(&self) -> &'static str {
        match self {
            LocusError::EncryptionKeyInvalid(_) => "ENCRYPTION_KEY_INVALID",
            LocusError::EmbeddingDimensionMismatch { .. } => "EMBEDDING_DIMENSION_MISMATCH",
            LocusError::NamespaceNotFound(_) => "NAMESPACE_NOT_FOUND",
            LocusError::MemoryNotFound(_) => "MEMORY_NOT_FOUND",
            LocusError::BlobNotFound(_) => "BLOB_NOT_FOUND",
            LocusError::BlobCorrupted(_) => "BLOB_CORRUPTED",
            LocusError::SqlError(_) => "SQL_ERROR",
            LocusError::StorageLocked(_) => "STORAGE_LOCKED",
            LocusError::VaultClosed => "VAULT_CLOSED",
            LocusError::IoError(_) => "IO_ERROR",
        }
    }

    /// Formatted string prefixed with `[CODE]` for clean FFI error parsing.
    pub fn to_coded_message(&self) -> String {
        format!("[{}] {}", self.code(), self)
    }
}

impl From<std::io::Error> for LocusError {
    fn from(err: std::io::Error) -> Self {
        LocusError::IoError(err.to_string())
    }
}

impl From<rusqlite::Error> for LocusError {
    fn from(err: rusqlite::Error) -> Self {
        match &err {
            rusqlite::Error::SqliteFailure(ffi_err, _) => match ffi_err.code {
                rusqlite::ErrorCode::NotADatabase => {
                    LocusError::EncryptionKeyInvalid(err.to_string())
                }
                rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked => {
                    LocusError::StorageLocked(err.to_string())
                }
                _ => LocusError::SqlError(err.to_string()),
            },
            _ => LocusError::SqlError(err.to_string()),
        }
    }
}
