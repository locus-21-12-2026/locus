use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::error::LocusError;

/// Vector quantization mode tracked per namespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Quantization {
    Int8,
    Float32,
    Binary,
}

/// Raw hit returned by a `VectorIndex` implementation.
#[derive(Debug, Clone, PartialEq)]
pub struct VectorHit {
    pub chunk_rowid: i64,
    pub distance: f32,
}

/// Neutral trait socket for vector storage and KNN search.
/// Default OSS implementation (Milestone 4) uses `sqlite-vec` inside the same SQLite transaction.
pub trait VectorIndex: Send + Sync {
    fn dimensions(&self) -> usize;
    fn quantization(&self) -> Quantization;
    fn upsert(&mut self, conn: &Connection, rowid: i64, vector: &[f32]) -> Result<(), LocusError>;
    fn delete(&mut self, conn: &Connection, rowid: i64) -> Result<(), LocusError>;
    fn search(
        &self,
        conn: &Connection,
        query: &[f32],
        k: usize,
        allowed_rowids: Option<&[i64]>,
    ) -> Result<Vec<VectorHit>, LocusError>;
}

/// Neutral trait socket for resolving the 32-byte Master Vault Key.
/// Commercial/enterprise extensions can plug in MDM revocation or remote-wipe checks without forking.
pub trait KeyProvider: Send + Sync {
    fn master_key(&self) -> Result<[u8; 32], LocusError>;
}

/// Default OSS `KeyProvider` wrapping a caller-provided raw 32-byte key.
pub struct RawKeyProvider {
    key: [u8; 32],
}

impl RawKeyProvider {
    pub fn new(key: [u8; 32]) -> Self {
        Self { key }
    }
}

impl KeyProvider for RawKeyProvider {
    fn master_key(&self) -> Result<[u8; 32], LocusError> {
        Ok(self.key)
    }
}

/// Operational event emitted for auditing and observability hooks.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEvent {
    pub namespace: Option<String>,
    pub operation: String,
    pub target_id: Option<String>,
    pub detail_json: String,
    pub duration_ms: Option<f64>,
    pub created_at: i64,
}

/// Neutral trait socket for recording audit events.
/// Default OSS implementation writes to local `audit_log`; enterprise extensions can stream to SIEM.
pub trait AuditSink: Send + Sync {
    fn record(&self, event: &AuditEvent) -> Result<(), LocusError>;
}

/// No-op `AuditSink` used when auditing is disabled.
pub struct NoopAuditSink;

impl AuditSink for NoopAuditSink {
    fn record(&self, _event: &AuditEvent) -> Result<(), LocusError> {
        Ok(())
    }
}

/// Neutral lifecycle hook invoked around reads/writes (e.g., for future DLP or policy plugins).
pub trait OperationHook: Send + Sync {
    fn before_write(&self, _namespace: &str, _content: &str) -> Result<(), LocusError> {
        Ok(())
    }

    fn after_search(&self, _namespace: &str, _query: &str, _result_count: usize) -> Result<(), LocusError> {
        Ok(())
    }
}

/// Default OSS no-op `OperationHook`.
pub struct NoopOperationHook;

impl OperationHook for NoopOperationHook {}
