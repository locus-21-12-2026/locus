//! Parent records, chunk postings and vectors share a single write transaction.
use rusqlite::{params, Connection, Row};
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

use super::chunker::{chunk_text, ChunkConfig};
use crate::{
    audit::insert_audit_event,
    db::DbHandle,
    hlc::{generate_id, HlcClock},
    vector::registry::{ensure_namespace_vector_index, get_namespace_vector_index},
    AuditEvent, LocusError, OperationHook, Quantization, VectorIndex,
};

pub struct MemoryStore<'a> {
    pub db: &'a DbHandle,
    pub hlc: &'a HlcClock,
    pub device_id: &'a str,
    pub hook: &'a dyn OperationHook,
    pub default_quantization: Quantization,
    pub audit_enabled: bool,
}

#[derive(Debug, Clone)]
pub struct ChunkEmbeddings {
    pub model_id: String,
    pub vectors: Vec<Vec<f32>>,
}

#[derive(Debug, Clone)]
pub struct MemoryPutInput {
    pub content: String,
    pub namespace: String,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub metadata_json: String,
    pub expires_at: Option<i64>,
    pub precomputed_chunks: Option<Vec<String>>,
    pub chunk_config: ChunkConfig,
    pub embeddings: Option<ChunkEmbeddings>,
}

impl Default for MemoryPutInput {
    fn default() -> Self {
        Self {
            content: String::new(),
            namespace: "default".into(),
            tags: vec![],
            source: None,
            metadata_json: "{}".into(),
            expires_at: None,
            precomputed_chunks: None,
            chunk_config: ChunkConfig::default(),
            embeddings: None,
        }
    }
}

/// For nullable fields, Some(None) clears the field and None leaves it unchanged.
#[derive(Debug, Default)]
pub struct MemoryUpdatePatch {
    pub content: Option<String>,
    pub tags: Option<Vec<String>>,
    pub metadata_json: Option<String>,
    pub source: Option<Option<String>>,
    pub expires_at: Option<Option<i64>>,
    pub precomputed_chunks: Option<Vec<String>>,
    pub chunk_config: ChunkConfig,
    pub embeddings: Option<ChunkEmbeddings>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    pub id: String,
    pub namespace: String,
    pub content: String,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub metadata_json: String,
    pub expires_at: Option<i64>,
    pub chunk_count: usize,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct MemoryListOptions {
    pub namespace: String,
    pub limit: usize,
    pub offset: usize,
    pub tag: Option<String>,
}
impl Default for MemoryListOptions {
    fn default() -> Self {
        Self {
            namespace: "default".into(),
            limit: 100,
            offset: 0,
            tag: None,
        }
    }
}

pub(super) fn now_ms() -> Result<i64, LocusError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .map_err(|e| LocusError::IoError(e.to_string()))
}

impl MemoryStore<'_> {
    pub(super) fn audit(
        &self,
        c: &Connection,
        ns: &str,
        op: &str,
        id: Option<&str>,
    ) -> Result<(), LocusError> {
        if self.audit_enabled {
            insert_audit_event(
                c,
                &AuditEvent {
                    namespace: Some(ns.into()),
                    operation: op.into(),
                    target_id: id.map(str::to_owned),
                    detail_json: "{}".into(),
                    duration_ms: None,
                    created_at: now_ms()?,
                },
            )?;
        }
        Ok(())
    }
}

pub(super) fn tags_json(tags: &[String]) -> Result<String, LocusError> {
    serde_json::to_string(tags).map_err(|e| LocusError::SqlError(e.to_string()))
}
pub(super) fn read_tags(row: &Row<'_>) -> Result<Vec<String>, LocusError> {
    serde_json::from_str(
        row.get_ref("tags_json")?
            .as_str()
            .map_err(|e| LocusError::SqlError(e.to_string()))?,
    )
    .map_err(|e| LocusError::SqlError(e.to_string()))
}

fn validate_metadata(raw: &str) -> Result<(), LocusError> {
    serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(raw)
        .map(|_| ())
        .map_err(|e| LocusError::SqlError(e.to_string()))
}

const RECORD: &str = "SELECT m.*, (SELECT count(*) FROM memory_chunks c WHERE c.parent_id=m.id
    AND c.deleted_at IS NULL) AS chunk_count FROM memories m WHERE m.deleted_at IS NULL";

fn record(row: &Row<'_>) -> Result<MemoryRecord, LocusError> {
    Ok(MemoryRecord {
        id: row.get("id")?,
        namespace: row.get("namespace")?,
        content: row.get("content")?,
        tags: read_tags(row)?,
        source: row.get("source")?,
        metadata_json: row.get("metadata_json")?,
        expires_at: row.get("expires_at")?,
        chunk_count: row.get("chunk_count")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn load(c: &Connection, id: &str) -> Result<Option<MemoryRecord>, LocusError> {
    let mut stmt = c.prepare_cached(&format!("{RECORD} AND m.id=?1"))?;
    let mut rows = stmt.query([id])?;
    rows.next()?.map(record).transpose()
}

pub(crate) fn memory_get_conn(
    c: &Connection,
    id: &str,
) -> Result<Option<MemoryRecord>, LocusError> {
    let now = now_ms()?;
    Ok(load(c, id)?.filter(|m| !m.expires_at.is_some_and(|t| t <= now)))
}

pub(crate) fn memory_list_conn(
    c: &Connection,
    opts: &MemoryListOptions,
) -> Result<Vec<MemoryRecord>, LocusError> {
    let mut stmt = c.prepare_cached(&format!(
        "{RECORD} AND m.namespace=?1
        AND (m.expires_at IS NULL OR m.expires_at>?2)
        AND (?3 IS NULL OR EXISTS(SELECT 1 FROM json_each(m.tags_json) WHERE value=?3))
        ORDER BY m.created_at DESC,m.id DESC LIMIT ?4 OFFSET ?5"
    ))?;
    let mut rows = stmt.query(params![
        opts.namespace,
        now_ms()?,
        opts.tag,
        opts.limit,
        opts.offset
    ])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        result.push(record(row)?);
    }
    Ok(result)
}

pub fn memory_get(store: &MemoryStore<'_>, id: &str) -> Result<Option<MemoryRecord>, LocusError> {
    store.db.with_conn(|c| memory_get_conn(c, id))
}

pub fn memory_list(
    store: &MemoryStore<'_>,
    opts: &MemoryListOptions,
) -> Result<Vec<MemoryRecord>, LocusError> {
    store.db.with_conn(|c| memory_list_conn(c, opts))
}

struct Chunks {
    parts: Vec<String>,
    embeddings: Option<ChunkEmbeddings>,
}

impl Chunks {
    fn new(
        content: &str,
        config: &ChunkConfig,
        precomputed: Option<Vec<String>>,
        embeddings: Option<ChunkEmbeddings>,
    ) -> Result<Self, LocusError> {
        let parts = match precomputed {
            Some(parts) => parts,
            None => chunk_text(content, config)?,
        };
        if parts.is_empty()
            || embeddings
                .as_ref()
                .is_some_and(|e| e.vectors.len() != parts.len())
        {
            return Err(LocusError::SqlError(
                "expected nonempty chunk list and one embedding per chunk when supplied".into(),
            ));
        }
        Ok(Self { parts, embeddings })
    }

    fn insert(
        &self,
        c: &Connection,
        store: &MemoryStore<'_>,
        m: &MemoryRecord,
    ) -> Result<(), LocusError> {
        let mut index = if let Some(e) = &self.embeddings {
            let dim = e.vectors.first().map_or(0, Vec::len);
            Some(ensure_namespace_vector_index(
                c,
                store.hlc,
                store.device_id,
                &m.namespace,
                &e.model_id,
                dim,
                store.default_quantization,
            )?)
        } else {
            None
        };
        let mut insert = c.prepare_cached(
            "INSERT INTO memory_chunks
            (chunk_id,parent_id,namespace,chunk_index,content,hlc,device_id)
            VALUES (?1,?2,?3,?4,?5,?6,?7) RETURNING chunk_rowid",
        )?;
        let mut fts = c.prepare_cached(
            "INSERT INTO memory_chunks_fts(rowid,content,namespace) VALUES (?1,?2,?3)",
        )?;
        for (i, part) in self.parts.iter().enumerate() {
            let rowid: i64 = insert.query_row(
                params![
                    generate_id()?,
                    m.id,
                    m.namespace,
                    i,
                    part,
                    store.hlc.tick(),
                    store.device_id
                ],
                |r| r.get(0),
            )?;
            fts.execute(params![rowid, part, m.namespace])?;
            if let (Some(index), Some(e)) = (&mut index, &self.embeddings) {
                index.upsert(c, rowid, &e.vectors[i])?;
            }
        }
        Ok(())
    }
}

// ensure_namespace starts its own transaction. Create or revive the namespace in
// this transaction instead, preserving any existing live model registration.
fn ensure_namespace(
    c: &Connection,
    store: &MemoryStore<'_>,
    ns: &str,
    now: i64,
) -> Result<(), LocusError> {
    let mode = match store.default_quantization {
        Quantization::Int8 => "int8",
        Quantization::Binary => "binary",
        Quantization::Float32 => "float32",
    };
    c.execute("INSERT INTO namespaces(name,quantization,created_at,hlc,device_id)
        VALUES (?1,?2,?3,?4,?5) ON CONFLICT(name) DO UPDATE SET deleted_at=NULL,
        embedding_dim=NULL,embedding_model=NULL,vec_table_name=NULL,quantization=excluded.quantization,
        created_at=excluded.created_at,hlc=excluded.hlc,device_id=excluded.device_id
        WHERE namespaces.deleted_at IS NOT NULL",
        params![ns,mode,now,store.hlc.tick(),store.device_id],
    )?;
    Ok(())
}

pub fn memory_put(
    store: &MemoryStore<'_>,
    input: MemoryPutInput,
) -> Result<MemoryRecord, LocusError> {
    memory_put_many(store, vec![input])?
        .pop()
        .ok_or_else(|| LocusError::SqlError("missing inserted memory".into()))
}

pub fn memory_put_many(
    store: &MemoryStore<'_>,
    inputs: Vec<MemoryPutInput>,
) -> Result<Vec<MemoryRecord>, LocusError> {
    let mut prepared = Vec::with_capacity(inputs.len());
    for input in inputs {
        if input.namespace.trim().is_empty() {
            return Err(LocusError::SqlError("empty namespace".into()));
        }
        store.hook.before_write(&input.namespace, &input.content)?;
        validate_metadata(&input.metadata_json)?;
        let chunks = Chunks::new(
            &input.content,
            &input.chunk_config,
            input.precomputed_chunks,
            input.embeddings,
        )?;
        let now = now_ms()?;
        let m = MemoryRecord {
            id: generate_id()?,
            namespace: input.namespace,
            content: input.content,
            tags: input.tags,
            source: input.source,
            metadata_json: input.metadata_json,
            expires_at: input.expires_at,
            chunk_count: chunks.parts.len(),
            created_at: now,
            updated_at: now,
        };
        prepared.push((m, chunks));
    }
    store.db.with_tx(|c| {
        let mut records = Vec::with_capacity(prepared.len());
        for (m, chunks) in prepared {
            ensure_namespace(c, store, &m.namespace, m.created_at)?;
            c.execute(
                "INSERT INTO memories(id,namespace,content,tags_json,source,metadata_json,
                  expires_at,created_at,updated_at,hlc,device_id)
                VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8,?9,?10)",
                params![
                    m.id,
                    m.namespace,
                    m.content,
                    tags_json(&m.tags)?,
                    m.source,
                    m.metadata_json,
                    m.expires_at,
                    m.created_at,
                    store.hlc.tick(),
                    store.device_id
                ],
            )?;
            chunks.insert(c, store, &m)?;
            store.audit(c, &m.namespace, "memory.put", Some(&m.id))?;
            records.push(m);
        }
        Ok(records)
    })
}

fn retire_chunks(
    c: &Connection,
    store: &MemoryStore<'_>,
    m: &MemoryRecord,
    now: i64,
) -> Result<(), LocusError> {
    if let Some(mut index) = get_namespace_vector_index(c, &m.namespace, None)? {
        let mut stmt = c.prepare(
            "SELECT chunk_rowid FROM memory_chunks WHERE parent_id=?1 AND deleted_at IS NULL",
        )?;
        for id in stmt.query_map([&m.id], |r| r.get(0))? {
            index.delete(c, id?)?;
        }
    }
    c.execute("INSERT INTO memory_chunks_fts(memory_chunks_fts,rowid,content,namespace)
        SELECT 'delete',chunk_rowid,content,namespace FROM memory_chunks WHERE parent_id=?1 AND deleted_at IS NULL",
        [&m.id],
    )?;
    c.execute("UPDATE memory_chunks SET deleted_at=?1,hlc=?2,device_id=?3 WHERE parent_id=?4 AND deleted_at IS NULL",
        params![now,store.hlc.tick(),store.device_id,m.id],
    )?;
    Ok(())
}

// Run policy hooks without holding the handle mutex. Recheck the approved
// content inside the transaction in case another writer changed it meanwhile.
fn approved(
    store: &MemoryStore<'_>,
    id: &str,
    replacement: Option<&str>,
) -> Result<Option<(String, String)>, LocusError> {
    let Some(m) = store.db.with_conn(|c| load(c, id))? else {
        return Ok(None);
    };
    let content = replacement.map(str::to_owned).unwrap_or(m.content);
    store.hook.before_write(&m.namespace, &content)?;
    Ok(Some((m.namespace, content)))
}

fn verify_approval(m: &MemoryRecord, approval: &(String, String)) -> Result<(), LocusError> {
    if m.namespace != approval.0 || m.content != approval.1 {
        return Err(LocusError::StorageLocked(
            "memory changed during write approval".into(),
        ));
    }
    Ok(())
}

pub fn memory_update(
    store: &MemoryStore<'_>,
    id: &str,
    patch: MemoryUpdatePatch,
) -> Result<MemoryRecord, LocusError> {
    let approval = approved(store, id, patch.content.as_deref())?
        .ok_or_else(|| LocusError::MemoryNotFound(id.into()))?;
    store.db.with_tx(|c| {
        let mut m = load(c, id)?.ok_or_else(|| LocusError::MemoryNotFound(id.into()))?;
        let replace = patch.content.as_ref().is_some_and(|s| s != &m.content)
            || patch.precomputed_chunks.is_some()
            || patch.embeddings.is_some();
        if let Some(content) = patch.content {
            m.content = content;
        }
        verify_approval(&m, &approval)?;
        if let Some(tags) = patch.tags {
            m.tags = tags;
        }
        if let Some(source) = patch.source {
            m.source = source;
        }
        if let Some(ttl) = patch.expires_at {
            m.expires_at = ttl;
        }
        if let Some(json) = patch.metadata_json {
            validate_metadata(&json)?;
            m.metadata_json = json;
        }
        m.updated_at = now_ms()?;
        if replace {
            let chunks = Chunks::new(
                &m.content,
                &patch.chunk_config,
                patch.precomputed_chunks,
                patch.embeddings,
            )?;
            retire_chunks(c, store, &m, m.updated_at)?;
            chunks.insert(c, store, &m)?;
            m.chunk_count = chunks.parts.len();
        }
        c.execute(
            "UPDATE memories SET content=?1,tags_json=?2,source=?3,metadata_json=?4,expires_at=?5,
            updated_at=?6,hlc=?7,device_id=?8 WHERE id=?9",
            params![
                m.content,
                tags_json(&m.tags)?,
                m.source,
                m.metadata_json,
                m.expires_at,
                m.updated_at,
                store.hlc.tick(),
                store.device_id,
                id
            ],
        )?;
        store.audit(c, &m.namespace, "memory.update", Some(id))?;
        Ok(m)
    })
}

pub fn memory_delete(store: &MemoryStore<'_>, id: &str) -> Result<bool, LocusError> {
    let Some(approval) = approved(store, id, None)? else {
        return Ok(false);
    };
    store.db.with_tx(|c| {
        let Some(m) = load(c, id)? else {
            return Ok(false);
        };
        verify_approval(&m, &approval)?;
        let now = now_ms()?;
        retire_chunks(c, store, &m, now)?;
        c.execute(
            "UPDATE memories SET deleted_at=?1,updated_at=?1,hlc=?2,device_id=?3 WHERE id=?4",
            params![now, store.hlc.tick(), store.device_id, id],
        )?;
        store.audit(c, &m.namespace, "memory.delete", Some(id))?;
        Ok(true)
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::{
        db::migrations::MIGRATIONS, vector::vec_table_name_for_namespace, EncryptionMode,
        NoopOperationHook,
    };

    pub struct Fixture {
        db: DbHandle,
        clock: HlcClock,
    }
    impl Fixture {
        pub fn new() -> Result<Self, LocusError> {
            let db = DbHandle::open_in_memory(EncryptionMode::Key([17; 32]))?;
            db.apply_migrations(MIGRATIONS)?;
            Ok(Self {
                db,
                clock: HlcClock::new("dev")?,
            })
        }
        pub fn store(&self) -> MemoryStore<'_> {
            MemoryStore {
                db: &self.db,
                hlc: &self.clock,
                device_id: "dev",
                hook: &NoopOperationHook,
                default_quantization: Quantization::Int8,
                audit_enabled: true,
            }
        }
    }

    pub fn input(content: &str) -> MemoryPutInput {
        MemoryPutInput {
            content: content.into(),
            ..Default::default()
        }
    }
    pub fn embeddings(vectors: Vec<Vec<f32>>) -> Option<ChunkEmbeddings> {
        Some(ChunkEmbeddings {
            model_id: "test".into(),
            vectors,
        })
    }
    pub fn embedded(content: &str, v: Vec<f32>) -> MemoryPutInput {
        MemoryPutInput {
            embeddings: embeddings(vec![v]),
            ..input(content)
        }
    }
    pub fn count(s: &MemoryStore<'_>, sql: &str) -> Result<usize, LocusError> {
        s.db.with_conn(|c| Ok(c.query_row(sql, [], |r| r.get(0))?))
    }

    #[test]
    fn records_and_pagination() -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let mut long = input(&"abc".repeat(1000));
        long.tags = vec!["exact".into()];
        let mut short = input("short");
        short.tags = long.tags.clone();
        let records = memory_put_many(&s, vec![short, long, input("skip")])?;
        assert_eq!(records[0].chunk_count, 1);
        assert_eq!(records[1].chunk_count, 3);
        assert_eq!(memory_get(&s, &records[1].id)?.as_ref(), Some(&records[1]));
        let mut opts = MemoryListOptions {
            tag: Some("exact".into()),
            ..Default::default()
        };
        let all = memory_list(&s, &opts)?;
        assert_eq!(all.len(), 2);
        opts.limit = 1;
        opts.offset = 1;
        assert_eq!(memory_list(&s, &opts)?, all[1..]);
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM audit_log WHERE operation='memory.put'"
            )?,
            3
        );
        Ok(())
    }

    #[test]
    fn hook_rejection_and_late_vector_failure_leave_no_batch_rows() -> Result<(), LocusError> {
        struct Reject;
        impl OperationHook for Reject {
            fn before_write(&self, _: &str, text: &str) -> Result<(), LocusError> {
                if text == "reject" {
                    return Err(LocusError::SqlError("denied".into()));
                }
                Ok(())
            }
        }
        let fixture = Fixture::new()?;
        let mut s = fixture.store();
        s.hook = &Reject;
        assert!(memory_put_many(&s, vec![input("ok"), input("reject")]).is_err());
        assert!(memory_put_many(
            &s,
            vec![embedded("alpha", vec![1., 0.]), embedded("beta", vec![1.])]
        )
        .is_err());
        let mut bad = embedded("bad", vec![1.]);
        bad.precomputed_chunks = Some(vec!["a".into(), "b".into()]);
        assert!(memory_put(&s, bad).is_err());
        for table in ["memories", "memory_chunks", "audit_log", "namespaces"] {
            assert_eq!(count(&s, &format!("SELECT count(*) FROM {table}"))?, 0);
        }
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'alpha'"
            )?,
            0
        );
        Ok(())
    }

    #[test]
    fn metadata_patch_keeps_chunks_and_text_replacement_drops_stale_vectors(
    ) -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let mut item = embedded("before", vec![1., 0.]);
        item.source = Some("file".into());
        item.expires_at = Some(i64::MAX);
        let id = memory_put(&s, item)?.id;
        let original = count(&s, "SELECT chunk_rowid FROM memory_chunks")?;
        let patch = MemoryUpdatePatch {
            source: Some(None),
            expires_at: Some(None),
            tags: Some(vec!["tag".into()]),
            metadata_json: Some(r#"{"x":1}"#.into()),
            ..Default::default()
        };
        let m = memory_update(&s, &id, patch)?;
        assert_eq!(m.source, None);
        assert_eq!(m.expires_at, None);
        assert_eq!(m.tags, ["tag"]);
        assert_eq!(memory_get(&s, &id)?, Some(m));
        assert_eq!(
            count(
                &s,
                "SELECT chunk_rowid FROM memory_chunks WHERE deleted_at IS NULL"
            )?,
            original
        );
        let vectors = format!(
            "SELECT count(*) FROM {}",
            vec_table_name_for_namespace("default")
        );
        assert_eq!(count(&s, &vectors)?, 1);
        memory_update(
            &s,
            &id,
            MemoryUpdatePatch {
                content: Some("changed".into()),
                ..Default::default()
            },
        )?;
        assert_eq!(count(&s, &vectors)?, 0);
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'changed'"
            )?,
            1
        );
        assert!(memory_delete(&s, &id)?);
        Ok(())
    }

    #[test]
    fn audit_failure_rolls_back_delete() -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let m = memory_put(&s, embedded("original", vec![1., 0.]))?;
        s.db.with_conn(|c| {
            Ok(c.execute_batch(
                "CREATE TRIGGER reject_audit BEFORE INSERT ON audit_log
            BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
            )?)
        })?;
        assert!(memory_delete(&s, &m.id).is_err());
        assert_eq!(memory_get(&s, &m.id)?.as_ref(), Some(&m));
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'original'"
            )?,
            1
        );
        assert_eq!(
            count(
                &s,
                &format!(
                    "SELECT count(*) FROM {}",
                    vec_table_name_for_namespace("default")
                )
            )?,
            1
        );
        Ok(())
    }

    #[test]
    fn replacement_and_delete_retire_both_indexes() -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let mut item = input("old text");
        item.precomputed_chunks = Some(vec!["old first".into(), "old second".into()]);
        item.embeddings = embeddings(vec![vec![1., 0.], vec![0., 1.]]);
        let id = memory_put(&s, item)?.id;
        let vec_count = format!(
            "SELECT count(*) FROM {}",
            vec_table_name_for_namespace("default")
        );
        let old = "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'old'";
        let bad = MemoryUpdatePatch {
            content: Some("new".into()),
            embeddings: embeddings(vec![vec![1.]]),
            ..Default::default()
        };
        assert!(memory_update(&s, &id, bad).is_err());
        assert_eq!(count(&s, old)?, 2);
        assert_eq!(count(&s, &vec_count)?, 2);
        let patch = MemoryUpdatePatch {
            content: Some("new".into()),
            embeddings: embeddings(vec![vec![1., 1.]]),
            ..Default::default()
        };
        let m = memory_update(&s, &id, patch)?;
        assert_eq!(m.id, id);
        assert_eq!(m.chunk_count, 1);
        assert_eq!(count(&s, old)?, 0);
        assert_eq!(count(&s, &vec_count)?, 1);
        assert!(memory_delete(&s, &id)?);
        assert!(!memory_delete(&s, &id)?);
        assert!(memory_get(&s, &id)?.is_none());
        assert_eq!(count(&s, &vec_count)?, 0);
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH 'new'"
            )?,
            0
        );
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM memory_chunks WHERE deleted_at IS NOT NULL"
            )?,
            3
        );
        assert_eq!(count(&s, "SELECT count(*) FROM audit_log")?, 3);
        for missing in [&id[..], "missing"] {
            assert_eq!(
                memory_update(&s, missing, Default::default())
                    .unwrap_err()
                    .code(),
                "MEMORY_NOT_FOUND"
            );
        }
        Ok(())
    }
}
