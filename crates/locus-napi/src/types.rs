use std::path::PathBuf;

use locus_core::audit::{AuditEntry, AuditListOptions};
use locus_core::blobs::{BlobListOptions, BlobPutOptions, BlobStat};
use locus_core::db::sql::{ExecResult, SqlRow, SqlValue};
use locus_core::memory::chunker::ChunkConfig;
use locus_core::memory::rrf::{FtsScore, RrfConfig, VectorScore};
use locus_core::memory::{
    ChunkEmbeddings, MemoryListOptions, MemoryPutInput, MemoryRecord, MemorySearchFilter,
    MemorySearchHit, MemorySearchOptions, MemoryUpdatePatch,
};
use locus_core::state::checkpoints::{Checkpoint, CheckpointSaveInput, ForkResult};
use locus_core::state::namespaces::{NamespaceInfo, NamespaceStats};
use locus_core::state::sessions::{Session, SessionCreateInput, SessionListOptions};
use locus_core::{
    ColumnInfo, LocusError, OverviewStats, Quantization, TableInfo, VaultConfig, VaultEncryption,
};
use napi::bindgen_prelude::{BigInt, Buffer, Either, Error, Result};
use napi_derive::napi;

pub fn to_napi_err(err: LocusError) -> Error {
    Error::from_reason(err.to_coded_message())
}

pub fn parse_encryption(
    mode: Option<&str>,
    key_hex: Option<&str>,
) -> std::result::Result<VaultEncryption, LocusError> {
    match mode.map(str::trim) {
        Some("none") => Ok(VaultEncryption::None),
        Some("keychain") => Ok(VaultEncryption::Keychain),
        Some("key") => {
            let hex = key_hex.ok_or_else(|| {
                LocusError::EncryptionKeyInvalid("encryption 'key' requires keyHex".into())
            })?;
            Ok(VaultEncryption::Key(locus_core::parse_key_hex(hex)?))
        }
        None => match key_hex {
            Some(hex) => Ok(VaultEncryption::Key(locus_core::parse_key_hex(hex)?)),
            None => Ok(VaultEncryption::Keychain),
        },
        Some(other) => Err(LocusError::EncryptionKeyInvalid(format!(
            "unsupported encryption mode: {other}"
        ))),
    }
}

pub fn parse_quantization(q: Option<&str>) -> std::result::Result<Quantization, LocusError> {
    match q.map(str::trim) {
        None | Some("int8") => Ok(Quantization::Int8),
        Some("float32") => Ok(Quantization::Float32),
        Some("binary") => Ok(Quantization::Binary),
        Some(other) => Err(LocusError::SqlError(format!(
            "unsupported quantization mode: {other}"
        ))),
    }
}

pub fn quantization_str(q: Quantization) -> String {
    match q {
        Quantization::Int8 => "int8".to_string(),
        Quantization::Float32 => "float32".to_string(),
        Quantization::Binary => "binary".to_string(),
    }
}

// --- Config ---

#[napi(object)]
pub struct JsVaultConfig {
    pub path: String,
    pub namespace: Option<String>,
    pub encryption: Option<String>,
    pub key_hex: Option<String>,
    pub quantization: Option<String>,
    pub audit: Option<bool>,
}

impl TryFrom<JsVaultConfig> for VaultConfig {
    type Error = LocusError;

    fn try_from(cfg: JsVaultConfig) -> std::result::Result<Self, Self::Error> {
        let mut out = VaultConfig::new(PathBuf::from(cfg.path));
        if let Some(ns) = cfg.namespace {
            out = out.with_namespace(ns);
        }
        let encryption = parse_encryption(cfg.encryption.as_deref(), cfg.key_hex.as_deref())?;
        out = out.with_encryption(encryption);
        let quantization = parse_quantization(cfg.quantization.as_deref())?;
        out = out.with_quantization(quantization);
        if let Some(audit) = cfg.audit {
            out = out.with_audit(audit);
        }
        Ok(out)
    }
}

#[napi(object)]
pub struct JsReadOnlyConfig {
    pub path: String,
    pub encryption: Option<String>,
    pub key_hex: Option<String>,
}

// --- Chunker ---

#[napi(object)]
#[derive(Clone)]
pub struct JsChunkOptions {
    pub enabled: Option<bool>,
    pub max_chars: Option<u32>,
    pub overlap: Option<u32>,
    pub separators: Option<Vec<String>>,
}

impl From<JsChunkOptions> for ChunkConfig {
    fn from(opts: JsChunkOptions) -> Self {
        let mut cfg = ChunkConfig::default();
        if let Some(enabled) = opts.enabled {
            cfg.enabled = enabled;
        }
        if let Some(max_chars) = opts.max_chars {
            cfg.max_chars = max_chars as usize;
        }
        if let Some(overlap) = opts.overlap {
            cfg.overlap = overlap as usize;
        }
        if let Some(separators) = opts.separators {
            cfg.separators = separators;
        }
        cfg
    }
}

// --- Memory ---

#[napi(object)]
#[derive(Clone)]
pub struct JsChunkEmbeddings {
    pub model_id: String,
    pub vectors: Vec<Vec<f64>>,
}

impl From<JsChunkEmbeddings> for ChunkEmbeddings {
    fn from(e: JsChunkEmbeddings) -> Self {
        Self {
            model_id: e.model_id,
            vectors: e
                .vectors
                .into_iter()
                .map(|v| v.into_iter().map(|x| x as f32).collect())
                .collect(),
        }
    }
}

#[napi(object)]
pub struct JsMemoryPutInput {
    pub content: String,
    pub namespace: String,
    pub tags: Option<Vec<String>>,
    pub source: Option<String>,
    pub metadata_json: Option<String>,
    pub expires_at: Option<i64>,
    pub precomputed_chunks: Option<Vec<String>>,
    pub chunk_config: Option<JsChunkOptions>,
    pub embeddings: Option<JsChunkEmbeddings>,
}

impl From<JsMemoryPutInput> for MemoryPutInput {
    fn from(input: JsMemoryPutInput) -> Self {
        Self {
            content: input.content,
            namespace: input.namespace,
            tags: input.tags.unwrap_or_default(),
            source: input.source,
            metadata_json: input.metadata_json.unwrap_or_else(|| "{}".to_string()),
            expires_at: input.expires_at,
            precomputed_chunks: input.precomputed_chunks,
            chunk_config: input.chunk_config.map(ChunkConfig::from).unwrap_or_default(),
            embeddings: input.embeddings.map(ChunkEmbeddings::from),
        }
    }
}

#[napi(object)]
pub struct JsMemoryUpdatePatch {
    pub content: Option<String>,
    pub tags: Option<Vec<String>>,
    pub metadata_json: Option<String>,
    pub source: Option<String>,
    pub clear_source: Option<bool>,
    pub expires_at: Option<i64>,
    pub clear_expires_at: Option<bool>,
    pub precomputed_chunks: Option<Vec<String>>,
    pub chunk_config: Option<JsChunkOptions>,
    pub embeddings: Option<JsChunkEmbeddings>,
}

impl From<JsMemoryUpdatePatch> for MemoryUpdatePatch {
    fn from(patch: JsMemoryUpdatePatch) -> Self {
        let source = if patch.clear_source.unwrap_or(false) {
            Some(None)
        } else {
            patch.source.map(Some)
        };
        let expires_at = if patch.clear_expires_at.unwrap_or(false) {
            Some(None)
        } else {
            patch.expires_at.map(Some)
        };
        Self {
            content: patch.content,
            tags: patch.tags,
            metadata_json: patch.metadata_json,
            source,
            expires_at,
            precomputed_chunks: patch.precomputed_chunks,
            chunk_config: patch.chunk_config.map(ChunkConfig::from).unwrap_or_default(),
            embeddings: patch.embeddings.map(ChunkEmbeddings::from),
        }
    }
}

#[napi(object)]
pub struct JsMemoryRecord {
    pub id: String,
    pub namespace: String,
    pub content: String,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub metadata_json: String,
    pub expires_at: Option<i64>,
    pub chunk_count: u32,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<MemoryRecord> for JsMemoryRecord {
    fn from(r: MemoryRecord) -> Self {
        Self {
            id: r.id,
            namespace: r.namespace,
            content: r.content,
            tags: r.tags,
            source: r.source,
            metadata_json: r.metadata_json,
            expires_at: r.expires_at,
            chunk_count: r.chunk_count as u32,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

#[napi(object)]
pub struct JsMemoryListOptions {
    pub namespace: String,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub tag: Option<String>,
}

impl From<JsMemoryListOptions> for MemoryListOptions {
    fn from(opts: JsMemoryListOptions) -> Self {
        Self {
            namespace: opts.namespace,
            limit: opts.limit.map(|n| n as usize).unwrap_or(100),
            offset: opts.offset.map(|n| n as usize).unwrap_or(0),
            tag: opts.tag,
        }
    }
}

#[napi(object)]
pub struct JsRrfConfig {
    pub k: Option<f64>,
    pub vector_weight: Option<f64>,
    pub fts_weight: Option<f64>,
}

impl From<JsRrfConfig> for RrfConfig {
    fn from(c: JsRrfConfig) -> Self {
        let mut cfg = RrfConfig::default();
        if let Some(k) = c.k {
            cfg.r0 = k;
        }
        if let Some(w) = c.vector_weight {
            cfg.vector_weight = w;
        }
        if let Some(w) = c.fts_weight {
            cfg.fts_weight = w;
        }
        cfg
    }
}

#[napi(object)]
pub struct JsMemorySearchFilter {
    pub tags: Option<Vec<String>>,
    pub source: Option<String>,
    pub created_after: Option<i64>,
    pub created_before: Option<i64>,
}

impl From<JsMemorySearchFilter> for MemorySearchFilter {
    fn from(f: JsMemorySearchFilter) -> Self {
        Self {
            tags: f.tags.unwrap_or_default(),
            source: f.source,
            created_after: f.created_after,
            created_before: f.created_before,
        }
    }
}

#[napi(object)]
pub struct JsMemorySearchOptions {
    pub namespace: String,
    pub k: Option<u32>,
    pub hybrid: Option<bool>,
    pub vector_only: Option<bool>,
    pub rrf: Option<JsRrfConfig>,
    pub dedupe_by_parent: Option<bool>,
    pub include_parent_content: Option<bool>,
    pub filter: Option<JsMemorySearchFilter>,
}

impl From<JsMemorySearchOptions> for MemorySearchOptions {
    fn from(opts: JsMemorySearchOptions) -> Self {
        Self {
            namespace: opts.namespace,
            k: opts.k.map(|n| n as usize).unwrap_or(10),
            hybrid: opts.hybrid.unwrap_or(true),
            vector_only: opts.vector_only.unwrap_or(false),
            rrf: opts.rrf.map(RrfConfig::from).unwrap_or_default(),
            dedupe_by_parent: opts.dedupe_by_parent.unwrap_or(true),
            include_parent_content: opts.include_parent_content.unwrap_or(false),
            filter: opts.filter.map(MemorySearchFilter::from).unwrap_or_default(),
        }
    }
}

#[napi(object)]
pub struct JsVectorScore {
    pub rank: u32,
    pub distance: f64,
}

impl From<VectorScore> for JsVectorScore {
    fn from(s: VectorScore) -> Self {
        Self {
            rank: s.rank as u32,
            distance: s.distance as f64,
        }
    }
}

#[napi(object)]
pub struct JsFtsScore {
    pub rank: u32,
    pub bm25: f64,
}

impl From<FtsScore> for JsFtsScore {
    fn from(s: FtsScore) -> Self {
        Self {
            rank: s.rank as u32,
            bm25: s.bm25,
        }
    }
}

#[napi(object)]
pub struct JsMemorySearchHit {
    pub id: String,
    pub chunk_id: String,
    pub chunk_index: u32,
    pub content: String,
    pub parent_content: Option<String>,
    pub score: f64,
    pub vector_score: Option<JsVectorScore>,
    pub fts_score: Option<JsFtsScore>,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub metadata_json: String,
    pub created_at: i64,
}

impl TryFrom<MemorySearchHit> for JsMemorySearchHit {
    type Error = napi::Error;

    fn try_from(hit: MemorySearchHit) -> Result<Self> {
        let metadata_json = serde_json::to_string(&hit.metadata)
            .map_err(|e| to_napi_err(LocusError::SqlError(e.to_string())))?;
        Ok(Self {
            id: hit.id,
            chunk_id: hit.chunk_id,
            chunk_index: hit.chunk_index as u32,
            content: hit.content,
            parent_content: hit.parent_content,
            score: hit.score,
            vector_score: hit.vector_score.map(JsVectorScore::from),
            fts_score: hit.fts_score.map(JsFtsScore::from),
            tags: hit.tags,
            source: hit.source,
            metadata_json,
            created_at: hit.created_at,
        })
    }
}

// --- Blobs ---

#[napi(object)]
pub struct JsBlobPutOptions {
    pub namespace: String,
    pub mime: Option<String>,
    pub metadata_json: Option<String>,
    pub compress: Option<bool>,
}

impl From<JsBlobPutOptions> for BlobPutOptions {
    fn from(opts: JsBlobPutOptions) -> Self {
        Self {
            namespace: opts.namespace,
            mime: opts.mime,
            metadata_json: opts.metadata_json,
            compress: opts.compress.unwrap_or(false),
        }
    }
}

#[napi(object)]
pub struct JsBlobStat {
    pub blob_id: String,
    pub namespace: String,
    pub mime: String,
    pub size_bytes: i64,
    pub stored_bytes: i64,
    pub metadata_json: String,
    pub created_at: i64,
}

impl From<BlobStat> for JsBlobStat {
    fn from(s: BlobStat) -> Self {
        Self {
            blob_id: s.blob_id,
            namespace: s.namespace,
            mime: s.mime,
            size_bytes: s.size_bytes as i64,
            stored_bytes: s.stored_bytes as i64,
            metadata_json: s.metadata_json,
            created_at: s.created_at,
        }
    }
}

#[napi(object)]
pub struct JsBlobListOptions {
    pub namespace: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

impl From<JsBlobListOptions> for BlobListOptions {
    fn from(opts: JsBlobListOptions) -> Self {
        Self {
            namespace: opts.namespace,
            limit: opts.limit.map(|n| n as usize),
            offset: opts.offset.map(|n| n as usize),
        }
    }
}

// --- Sessions & Checkpoints ---

#[napi(object)]
pub struct JsSessionCreateInput {
    pub id: Option<String>,
    pub namespace: String,
    pub title: Option<String>,
    pub metadata_json: Option<String>,
}

impl From<JsSessionCreateInput> for SessionCreateInput {
    fn from(input: JsSessionCreateInput) -> Self {
        Self {
            id: input.id,
            namespace: input.namespace,
            title: input.title,
            metadata_json: input.metadata_json,
        }
    }
}

#[napi(object)]
pub struct JsSession {
    pub id: String,
    pub namespace: String,
    pub title: Option<String>,
    pub metadata_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Session> for JsSession {
    fn from(s: Session) -> Self {
        Self {
            id: s.id,
            namespace: s.namespace,
            title: s.title,
            metadata_json: s.metadata_json,
            created_at: s.created_at,
            updated_at: s.updated_at,
        }
    }
}

#[napi(object)]
pub struct JsSessionListOptions {
    pub namespace: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

impl From<JsSessionListOptions> for SessionListOptions {
    fn from(opts: JsSessionListOptions) -> Self {
        Self {
            namespace: opts.namespace,
            limit: opts.limit.map(|n| n as usize),
            offset: opts.offset.map(|n| n as usize),
        }
    }
}

#[napi(object)]
pub struct JsCheckpointSaveInput {
    pub step: i64,
    pub state_json: String,
    pub parent_cp_id: Option<String>,
}

impl From<JsCheckpointSaveInput> for CheckpointSaveInput {
    fn from(input: JsCheckpointSaveInput) -> Self {
        Self {
            step: input.step,
            state_json: input.state_json,
            parent_cp_id: input.parent_cp_id,
        }
    }
}

#[napi(object)]
pub struct JsCheckpoint {
    pub id: String,
    pub session_id: String,
    pub parent_cp_id: Option<String>,
    pub namespace: String,
    pub step: i64,
    pub state_json: String,
    pub created_at: i64,
}

impl From<Checkpoint> for JsCheckpoint {
    fn from(c: Checkpoint) -> Self {
        Self {
            id: c.id,
            session_id: c.session_id,
            parent_cp_id: c.parent_cp_id,
            namespace: c.namespace,
            step: c.step,
            state_json: c.state_json,
            created_at: c.created_at,
        }
    }
}

#[napi(object)]
pub struct JsForkResult {
    pub session: JsSession,
    pub checkpoint: JsCheckpoint,
}

impl From<ForkResult> for JsForkResult {
    fn from(r: ForkResult) -> Self {
        Self {
            session: r.session.into(),
            checkpoint: r.checkpoint.into(),
        }
    }
}

// --- SQL ---

#[napi(object)]
pub struct JsSqlParam {
    pub kind: String,
    pub int_value: Option<Either<i64, BigInt>>,
    pub real_value: Option<f64>,
    pub text_value: Option<String>,
    pub blob_value: Option<Buffer>,
}

pub fn decode_sql_params(params: Option<Vec<JsSqlParam>>) -> std::result::Result<Vec<SqlValue>, LocusError> {
    let Some(params) = params else {
        return Ok(Vec::new());
    };
    let mut out = Vec::with_capacity(params.len());
    for p in params {
        let value = match p.kind.as_str() {
            "null" => SqlValue::Null,
            "integer" => {
                let raw = p
                    .int_value
                    .ok_or_else(|| LocusError::SqlError("integer param missing intValue".into()))?;
                let v = match raw {
                    Either::A(v) => v,
                    Either::B(bi) => {
                        let (v, lossless) = bi.get_i64();
                        if !lossless {
                            return Err(LocusError::SqlError(
                                "integer param out of signed 64-bit range".into(),
                            ));
                        }
                        v
                    }
                };
                SqlValue::Integer(v)
            }
            "real" => SqlValue::Real(
                p.real_value
                    .ok_or_else(|| LocusError::SqlError("real param missing realValue".into()))?,
            ),
            "text" => SqlValue::Text(
                p.text_value
                    .ok_or_else(|| LocusError::SqlError("text param missing textValue".into()))?,
            ),
            "blob" => SqlValue::Blob(
                p.blob_value
                    .ok_or_else(|| LocusError::SqlError("blob param missing blobValue".into()))?
                    .to_vec(),
            ),
            other => {
                return Err(LocusError::SqlError(format!(
                    "unsupported sql param kind: {other}"
                )))
            }
        };
        out.push(value);
    }
    Ok(out)
}

#[napi(object)]
pub struct JsSqlCell {
    pub name: String,
    pub kind: String,
    pub int_value: Option<BigInt>,
    pub real_value: Option<f64>,
    pub text_value: Option<String>,
    pub blob_value: Option<Buffer>,
}

pub fn encode_sql_rows(rows: Vec<SqlRow>) -> Vec<Vec<JsSqlCell>> {
    rows.into_iter()
        .map(|row| {
            row.into_iter()
                .map(|(name, val)| match val {
                    SqlValue::Null => JsSqlCell {
                        name,
                        kind: "null".to_string(),
                        int_value: None,
                        real_value: None,
                        text_value: None,
                        blob_value: None,
                    },
                    SqlValue::Integer(v) => JsSqlCell {
                        name,
                        kind: "integer".to_string(),
                        int_value: Some(BigInt::from(v)),
                        real_value: None,
                        text_value: None,
                        blob_value: None,
                    },
                    SqlValue::Real(v) => JsSqlCell {
                        name,
                        kind: "real".to_string(),
                        int_value: None,
                        real_value: Some(v),
                        text_value: None,
                        blob_value: None,
                    },
                    SqlValue::Text(v) => JsSqlCell {
                        name,
                        kind: "text".to_string(),
                        int_value: None,
                        real_value: None,
                        text_value: Some(v),
                        blob_value: None,
                    },
                    SqlValue::Blob(v) => JsSqlCell {
                        name,
                        kind: "blob".to_string(),
                        int_value: None,
                        real_value: None,
                        text_value: None,
                        blob_value: Some(Buffer::from(v)),
                    },
                })
                .collect()
        })
        .collect()
}

#[napi(object)]
pub struct JsExecResult {
    pub changes: i64,
    pub last_insert_rowid: BigInt,
}

impl From<ExecResult> for JsExecResult {
    fn from(r: ExecResult) -> Self {
        Self {
            changes: r.changes as i64,
            last_insert_rowid: BigInt::from(r.last_insert_rowid),
        }
    }
}

// --- Namespaces & Audit ---

#[napi(object)]
pub struct JsNamespaceInfo {
    pub name: String,
    pub embedding_model: Option<String>,
    pub embedding_dim: Option<u32>,
    pub quantization: String,
    pub vec_table_name: Option<String>,
    pub created_at: i64,
}

impl From<NamespaceInfo> for JsNamespaceInfo {
    fn from(n: NamespaceInfo) -> Self {
        Self {
            name: n.name,
            embedding_model: n.embedding_model,
            embedding_dim: n.embedding_dim.map(|d| d as u32),
            quantization: quantization_str(n.quantization),
            vec_table_name: n.vec_table_name,
            created_at: n.created_at,
        }
    }
}

#[napi(object)]
pub struct JsNamespaceStats {
    pub namespace: String,
    pub memory_count: i64,
    pub chunk_count: i64,
    pub blob_count: i64,
    pub blob_bytes: i64,
    pub session_count: i64,
    pub embedding_model: Option<String>,
    pub embedding_dim: Option<u32>,
    pub quantization: String,
}

impl From<NamespaceStats> for JsNamespaceStats {
    fn from(s: NamespaceStats) -> Self {
        Self {
            namespace: s.namespace,
            memory_count: s.memory_count as i64,
            chunk_count: s.chunk_count as i64,
            blob_count: s.blob_count as i64,
            blob_bytes: s.blob_bytes as i64,
            session_count: s.session_count as i64,
            embedding_model: s.embedding_model,
            embedding_dim: s.embedding_dim.map(|d| d as u32),
            quantization: quantization_str(s.quantization),
        }
    }
}

#[napi(object)]
pub struct JsAuditListOptions {
    pub namespace: Option<String>,
    pub operation: Option<String>,
    pub limit: Option<u32>,
    pub after_id: Option<i64>,
}

impl From<JsAuditListOptions> for AuditListOptions {
    fn from(opts: JsAuditListOptions) -> Self {
        Self {
            namespace: opts.namespace,
            operation: opts.operation,
            limit: opts.limit.map(|n| n as usize),
            after_id: opts.after_id,
        }
    }
}

#[napi(object)]
pub struct JsAuditEntry {
    pub id: i64,
    pub namespace: Option<String>,
    pub operation: String,
    pub target_id: Option<String>,
    pub detail_json: String,
    pub duration_ms: Option<f64>,
    pub created_at: i64,
}

impl From<AuditEntry> for JsAuditEntry {
    fn from(e: AuditEntry) -> Self {
        Self {
            id: e.id,
            namespace: e.namespace,
            operation: e.operation,
            target_id: e.target_id,
            detail_json: e.detail_json,
            duration_ms: e.duration_ms,
            created_at: e.created_at,
        }
    }
}

// --- Inspection ---

#[napi(object)]
pub struct JsColumnInfo {
    pub name: String,
    pub col_type: String,
    pub notnull: bool,
    pub pk: i64,
}

impl From<ColumnInfo> for JsColumnInfo {
    fn from(c: ColumnInfo) -> Self {
        Self {
            name: c.name,
            col_type: c.col_type,
            notnull: c.notnull,
            pk: c.pk,
        }
    }
}

#[napi(object)]
pub struct JsTableInfo {
    pub name: String,
    pub columns: Vec<JsColumnInfo>,
}

impl From<TableInfo> for JsTableInfo {
    fn from(t: TableInfo) -> Self {
        Self {
            name: t.name,
            columns: t.columns.into_iter().map(JsColumnInfo::from).collect(),
        }
    }
}

#[napi(object)]
pub struct JsOverviewStats {
    pub encrypted: bool,
    pub db_bytes: i64,
    pub wal_bytes: i64,
    pub shm_bytes: i64,
    pub blobs_bytes: i64,
    pub memory_count: i64,
    pub chunk_count: i64,
    pub blob_count: i64,
    pub session_count: i64,
    pub checkpoint_count: i64,
    pub namespaces: Vec<JsNamespaceInfo>,
}

impl From<OverviewStats> for JsOverviewStats {
    fn from(s: OverviewStats) -> Self {
        Self {
            encrypted: s.encrypted,
            db_bytes: s.db_bytes as i64,
            wal_bytes: s.wal_bytes as i64,
            shm_bytes: s.shm_bytes as i64,
            blobs_bytes: s.blobs_bytes as i64,
            memory_count: s.memory_count as i64,
            chunk_count: s.chunk_count as i64,
            blob_count: s.blob_count as i64,
            session_count: s.session_count as i64,
            checkpoint_count: s.checkpoint_count as i64,
            namespaces: s.namespaces.into_iter().map(JsNamespaceInfo::from).collect(),
        }
    }
}
