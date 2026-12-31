//! Transactional metadata for content-addressed vault files.
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
};

use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::storage::BlobDiskStore;
use crate::{
    audit::insert_audit_event,
    db::{bootstrap::ensure_meta, DbHandle},
    hlc::{parse_hlc, HlcClock},
    AuditEvent, EncryptionMode, LocusError, Quantization,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlobStat {
    pub blob_id: String,
    pub namespace: String,
    pub mime: String,
    pub size_bytes: u64,
    pub stored_bytes: u64,
    pub metadata_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlobPutOptions {
    pub namespace: String,
    pub mime: Option<String>,
    pub metadata_json: Option<String>,
    #[serde(default)]
    pub compress: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BlobListOptions {
    pub namespace: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

pub struct BlobStore<'a> {
    db: &'a DbHandle,
    disk: Arc<BlobDiskStore>,
    root: PathBuf,
    device: String,
    clock: Arc<HlcClock>,
    default_quantization: Quantization,
    audit_enabled: bool,
}

const ENSURE_NAMESPACE: &str = "INSERT INTO namespaces(name,created_at,hlc,device_id,quantization)
    VALUES (?1,?2,?3,?4,?5)
    ON CONFLICT(name) DO UPDATE SET deleted_at=NULL,embedding_model=NULL,
    embedding_dim=NULL,vec_table_name=NULL,quantization=excluded.quantization,
    created_at=excluded.created_at,hlc=excluded.hlc,device_id=excluded.device_id
    WHERE namespaces.deleted_at IS NOT NULL";

const UPSERT_BLOB: &str = "INSERT INTO blobs(
    blob_id,namespace,mime,size_bytes,stored_bytes,metadata_json,created_at,hlc,device_id)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
    ON CONFLICT(blob_id) DO UPDATE SET deleted_at=NULL,namespace=excluded.namespace,
    mime=excluded.mime,size_bytes=excluded.size_bytes,stored_bytes=excluded.stored_bytes,
    metadata_json=excluded.metadata_json,created_at=excluded.created_at,
    hlc=excluded.hlc,device_id=excluded.device_id RETURNING *";

const LIST: &str = "SELECT * FROM blobs WHERE deleted_at IS NULL
    AND (?1 IS NULL OR namespace=?1) ORDER BY created_at DESC,blob_id ASC LIMIT ?2 OFFSET ?3";

const DELETE: &str = "UPDATE blobs SET deleted_at=?2,hlc=?3,device_id=?4
    WHERE blob_id=?1 AND deleted_at IS NULL RETURNING *";

fn stat_row(row: &Row<'_>) -> rusqlite::Result<BlobStat> {
    Ok(BlobStat {
        blob_id: row.get("blob_id")?,
        namespace: row.get("namespace")?,
        mime: row.get("mime")?,
        size_bytes: row.get("size_bytes")?,
        stored_bytes: row.get("stored_bytes")?,
        metadata_json: row.get("metadata_json")?,
        created_at: row.get("created_at")?,
    })
}

pub(crate) fn blob_stat_conn(conn: &Connection, id: &str) -> Result<Option<BlobStat>, LocusError> {
    live(conn, id)
}

pub(crate) fn blob_list_conn(
    conn: &Connection,
    opts: &BlobListOptions,
) -> Result<Vec<BlobStat>, LocusError> {
    let mut stmt = conn.prepare(LIST)?;
    let rows = stmt.query_map(
        params![
            opts.namespace,
            opts.limit.and_then(|n| i64::try_from(n).ok()).unwrap_or(-1),
            opts.offset.unwrap_or(0)
        ],
        stat_row,
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn live(conn: &Connection, id: &str) -> Result<Option<BlobStat>, LocusError> {
    Ok(conn
        .query_row(
            "SELECT * FROM blobs WHERE blob_id=?1 AND deleted_at IS NULL",
            [id],
            stat_row,
        )
        .optional()?)
}

fn audit(conn: &Connection, operation: &str, stat: &BlobStat, now: i64) -> Result<(), LocusError> {
    insert_audit_event(
        conn,
        &AuditEvent {
            namespace: Some(stat.namespace.clone()),
            operation: operation.into(),
            target_id: Some(stat.blob_id.clone()),
            detail_json: "{}".into(),
            duration_ms: None,
            created_at: now,
        },
    )?;
    Ok(())
}

impl<'a> BlobStore<'a> {
    /// Call once at exclusive vault startup, after migrations and before accepting writes.
    pub fn open(
        db: &'a DbHandle,
        vault: impl AsRef<Path>,
        encryption: EncryptionMode,
        default_quantization: Quantization,
    ) -> Result<Self, LocusError> {
        let device = db.with_conn(ensure_meta)?.device_id;
        let disk = Arc::new(BlobDiskStore::new(&vault, encryption));
        disk.cleanup_tmp()?;
        let clock = Arc::new(HlcClock::new(&device)?);
        Ok(Self::from_parts(
            db,
            disk,
            vault.as_ref().join("blobs"),
            device,
            clock,
            default_quantization,
            true,
        ))
    }

    pub(crate) fn from_parts(
        db: &'a DbHandle,
        disk: Arc<BlobDiskStore>,
        root: PathBuf,
        device: String,
        clock: Arc<HlcClock>,
        default_quantization: Quantization,
        audit_enabled: bool,
    ) -> Self {
        Self {
            db,
            disk,
            root,
            device,
            clock,
            default_quantization,
            audit_enabled,
        }
    }

    fn stamp(&self) -> Result<(String, i64), LocusError> {
        let stamp = self.clock.tick();
        let ms = parse_hlc(&stamp)?.ms as i64;
        Ok((stamp, ms))
    }

    // Only called with a canonical BLAKE3 id produced by the disk store.
    fn path(&self, id: &str) -> PathBuf {
        self.root
            .join(&id[..2])
            .join(&id[2..4])
            .join(format!("{id}.lblob"))
    }

    pub fn put(&self, data: &[u8], opts: BlobPutOptions) -> Result<BlobStat, LocusError> {
        if opts.namespace.trim().is_empty() {
            return Err(LocusError::SqlError(
                "namespace name cannot be empty".into(),
            ));
        }
        let metadata = opts.metadata_json.as_deref().unwrap_or("{}");
        if !matches!(
            serde_json::from_str::<serde_json::Value>(metadata),
            Ok(serde_json::Value::Object(_))
        ) {
            return Err(LocusError::SqlError(
                "blob metadata must be a JSON object".into(),
            ));
        }
        loop {
            let file = self.disk.write_blob(data, opts.compress)?;
            let result = self.db.with_conn(|conn| {
                let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
                // GC may have won the writer lock between publication and registration.
                // Retry outside SQLite if it removed the file. Another put may also
                // have replaced it with a differently compressed copy.
                let stored = match fs::symlink_metadata(self.path(&file.blob_id)) {
                    Ok(meta) if meta.is_file() => meta.len(),
                    Ok(_) => return Err(LocusError::BlobCorrupted(file.blob_id.clone())),
                    Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
                    Err(e) => return Err(e.into()),
                };
                let (stamp, now) = self.stamp()?;
                // Schema v1 has one owner per digest. A live dedup hit keeps its metadata.
                let stat = if let Some(mut existing) = live(&tx, &file.blob_id)? {
                    // A re-put can repair a missing file with a new compression setting.
                    if existing.stored_bytes != stored {
                        tx.execute(
                            "UPDATE blobs SET stored_bytes=?2, hlc=?3, device_id=?4 WHERE blob_id=?1",
                            params![file.blob_id, stored, stamp, self.device],
                        )?;
                        existing.stored_bytes = stored;
                    }
                    existing
                } else {
                    // state::ensure_namespace starts its own transaction. Use its creation
                    // and revival rules here so namespace, blob and audit roll back together.
                    let mode = match self.default_quantization {
                        Quantization::Int8 => "int8",
                        Quantization::Float32 => "float32",
                        Quantization::Binary => "binary",
                    };
                    tx.execute(
                        ENSURE_NAMESPACE,
                        params![opts.namespace, now, stamp, self.device, mode],
                    )?;
                    tx.query_row(
                        UPSERT_BLOB,
                        params![
                            file.blob_id,
                            opts.namespace,
                            opts.mime.as_deref().unwrap_or("application/octet-stream"),
                            file.size_bytes,
                            stored,
                            metadata,
                            now,
                            stamp,
                            self.device,
                        ],
                        stat_row,
                    )?
                };
                if self.audit_enabled {
                    audit(&tx, "blob.put", &stat, now)?;
                }
                tx.commit()?;
                Ok(Some(stat))
            })?;
            if let Some(stat) = result {
                return Ok(stat);
            }
        }
    }

    pub fn stat(&self, id: &str) -> Result<Option<BlobStat>, LocusError> {
        self.db.with_conn(|conn| live(conn, id))
    }

    pub fn get(&self, id: &str) -> Result<Option<Vec<u8>>, LocusError> {
        let Some(stat) = self.stat(id)? else {
            return Ok(None);
        };
        let bytes = self.disk.read_blob(id)?;
        if self.audit_enabled {
            self.db
                .with_conn(|conn| audit(conn, "blob.get", &stat, self.stamp()?.1))?;
        }
        Ok(Some(bytes))
    }

    pub fn list(&self, opts: &BlobListOptions) -> Result<Vec<BlobStat>, LocusError> {
        self.db.with_conn(|conn| blob_list_conn(conn, opts))
    }

    pub fn delete(&self, id: &str) -> Result<bool, LocusError> {
        let deleted = self.db.with_tx(|tx| {
            let (stamp, now) = self.stamp()?;
            let row = tx
                .query_row(DELETE, params![id, now, stamp, self.device], stat_row)
                .optional()?;
            let Some(stat) = row else { return Ok(false) };
            if self.audit_enabled {
                audit(tx, "blob.delete", &stat, now)?;
            }
            Ok(true)
        })?;
        if deleted {
            self.remove_unreferenced(id)?;
        }
        Ok(deleted)
    }

    // Commit the tombstone before unlinking. Recheck under a writer lock so
    // concurrent revivals cannot register the file between check and unlink.
    fn remove_unreferenced(&self, id: &str) -> Result<bool, LocusError> {
        self.db.with_conn(|conn| {
            let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
            let count: i64 = tx.query_row(
                "SELECT count(*) FROM blobs WHERE blob_id=?1 AND deleted_at IS NULL",
                [id],
                |r| r.get(0),
            )?;
            let removed = count == 0 && self.disk.remove_blob_file(id)?;
            tx.commit()?;
            Ok(removed)
        })
    }

    pub fn gc(&self) -> Result<usize, LocusError> {
        let mut removed = 0;
        let mut dirs = vec![(self.root.clone(), 0)];
        while let Some((dir, depth)) = dirs.pop() {
            match fs::symlink_metadata(&dir) {
                Ok(meta) if meta.is_dir() => {}
                Ok(_) => continue,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            }
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                if depth < 2 {
                    if name.len() == 2
                        && name.bytes().all(|c| c.is_ascii_hexdigit())
                        && entry.file_type()?.is_dir()
                    {
                        dirs.push((entry.path(), depth + 1));
                    }
                    continue;
                }
                let Some(id) = name.strip_suffix(".lblob") else {
                    continue;
                };
                if id.len() == 64
                    && id
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                    && entry.file_type()?.is_file()
                    && entry.path() == self.path(id)
                    && self.remove_unreferenced(id)?
                {
                    removed += 1;
                }
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    mod lifecycle;
    use super::*;
    use crate::db::migrations::MIGRATIONS;
    const KEY: EncryptionMode = EncryptionMode::Key([42; 32]);

    fn vault() -> Result<(tempfile::TempDir, DbHandle), LocusError> {
        let dir = tempfile::tempdir()?;
        let db = DbHandle::open(dir.path().join("vault.db"), KEY)?;
        db.apply_migrations(MIGRATIONS)?;
        Ok((dir, db))
    }

    fn options(ns: &str) -> BlobPutOptions {
        BlobPutOptions {
            namespace: ns.into(),
            mime: None,
            metadata_json: None,
            compress: false,
        }
    }

    #[test]
    fn blob_first_namespace_uses_configured_vector_mode() -> Result<(), LocusError> {
        use crate::{vector::registry::ensure_namespace_vector_index, VectorIndex};

        let (dir, db) = vault()?;
        {
            let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Float32)?;
            store.put(b"first", options("live"))?;
            store.put(b"old", options("revived"))?;
        }
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE namespaces SET deleted_at=1 WHERE name='revived'",
                [],
            )?;
            Ok(())
        })?;

        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Binary)?;
        for (name, expected) in [
            ("live", Quantization::Float32),
            ("revived", Quantization::Binary),
            ("fresh", Quantization::Binary),
        ] {
            store.put(name.as_bytes(), options(name))?;
            db.with_conn(|conn| {
                let index = ensure_namespace_vector_index(
                    conn,
                    &store.clock,
                    &store.device,
                    name,
                    "model",
                    16,
                    Quantization::Int8,
                )?;
                assert_eq!(index.quantization(), expected, "{name}");
                Ok(())
            })?;
        }
        Ok(())
    }

    #[test]
    fn encrypted_lifecycle_and_audit() -> Result<(), LocusError> {
        let (dir, db) = vault()?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let data = b"private blob payload";
        let stat = store.put(data, options("docs"))?;
        let id = &stat.blob_id;
        assert_eq!(stat.mime, "application/octet-stream");
        assert_eq!(stat.metadata_json, "{}");
        assert_eq!(stat.size_bytes, data.len() as u64);
        assert_eq!(store.stat(id)?.as_ref(), Some(&stat));
        assert_eq!(store.list(&Default::default())?, [stat.clone()]);
        assert_eq!(store.get(id)?, Some(data.to_vec()));
        let raw = fs::read(store.path(id))?;
        assert!(!raw.windows(data.len()).any(|w| w == data));
        assert!(store.delete(id)?);
        assert!(!store.delete(id)?);
        assert!(!store.path(id).exists());
        assert_eq!(store.stat(id)?, None);
        assert_eq!(store.get(id)?, None);
        assert!(store.list(&Default::default())?.is_empty());
        db.with_conn(|c| {
            let mode: String = c.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
            assert_eq!(mode, "wal");
            let deleted: bool = c.query_row(
                "SELECT deleted_at IS NOT NULL FROM blobs WHERE blob_id=?1",
                [id],
                |r| r.get(0),
            )?;
            assert!(deleted);
            let mut stmt = c.prepare(
                "SELECT operation FROM audit_log
                 WHERE target_id=?1 AND namespace='docs' ORDER BY id",
            )?;
            let ops = stmt
                .query_map([id], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(ops, ["blob.put", "blob.get", "blob.delete"]);
            Ok(())
        })
    }

    #[test]
    fn dedup_revival_and_pagination() -> Result<(), LocusError> {
        let (dir, db) = vault()?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let a = store.put(b"a", options("first"))?;
        assert_eq!(store.put(b"a", options("other"))?, a);
        assert!(store.disk.write_blob(b"a", false)?.dedup_hit);
        assert!(store.delete(&a.blob_id)?);
        let revived = store.put(
            b"a",
            BlobPutOptions {
                mime: Some("text/plain".into()),
                metadata_json: Some(r#"{"v":2}"#.into()),
                ..options("other")
            },
        )?;
        assert_eq!(revived.blob_id, a.blob_id);
        assert_eq!(revived.namespace, "other");
        assert_eq!(revived.mime, "text/plain");
        assert_eq!(revived.metadata_json, r#"{"v":2}"#);
        assert_eq!(store.get(&a.blob_id)?, Some(vec![b'a']));
        store.put(b"b", options("other"))?;
        store.put(b"c", options("first"))?;
        let mut opts = BlobListOptions {
            namespace: Some("other".into()),
            ..Default::default()
        };
        let all = store.list(&opts)?;
        assert_eq!(all.len(), 2);
        assert!(all[0].created_at >= all[1].created_at);
        opts.offset = Some(1);
        opts.limit = Some(1);
        assert_eq!(store.list(&opts)?, all[1..]);
        Ok(())
    }

    #[test]
    fn missing_and_tampered_files() -> Result<(), LocusError> {
        let (dir, db) = vault()?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let id = store.put(b"payload", options("test"))?.blob_id;
        let path = store.path(&id);
        let mut bytes = fs::read(&path)?;
        bytes[0] ^= 1;
        fs::write(&path, bytes)?;
        assert!(matches!(store.get(&id), Err(LocusError::BlobCorrupted(_))));
        fs::remove_file(path)?;
        assert!(matches!(store.get(&id), Err(LocusError::BlobNotFound(_))));
        Ok(())
    }

    #[test]
    fn startup_and_gc_preserve_live_files() -> Result<(), LocusError> {
        let (dir, db) = vault()?;
        let tmp = dir.path().join("blobs/.tmp/stale.tmp");
        fs::create_dir_all(dir.path().join("blobs/.tmp"))?;
        fs::write(&tmp, b"partial")?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        assert!(!tmp.exists());
        let id = store.put(b"live", options("docs"))?.blob_id;
        let orphan = store.disk.write_blob(b"orphan", false)?;
        assert_eq!(store.gc()?, 1);
        assert!(!store.path(&orphan.blob_id).exists());
        assert_eq!(store.gc()?, 0);
        assert_eq!(store.get(&id)?, Some(b"live".to_vec()));
        Ok(())
    }

    #[test]
    fn audit_failure_rolls_back_namespace_write_and_delete() -> Result<(), LocusError> {
        let (dir, db) = vault()?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let id = store.put(b"live", options("docs"))?.blob_id;
        db.with_conn(|c| {
            c.execute_batch(
                "CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_log
                 BEGIN SELECT RAISE(ABORT,'audit failed'); END;",
            )?;
            Ok(())
        })?;
        assert!(store.put(b"failed", options("new")).is_err());
        assert!(store.delete(&id).is_err());
        assert!(store.stat(&id)?.is_some());
        assert!(store.path(&id).exists());
        assert_eq!(store.gc()?, 1);
        db.with_conn(|c| {
            assert_eq!(
                c.query_row(
                    "SELECT count(*) FROM namespaces WHERE name='new'",
                    [],
                    |r| r.get::<_, i64>(0)
                )?,
                0
            );
            Ok(())
        })
    }
}
