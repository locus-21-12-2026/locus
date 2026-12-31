//! Unified `Locus` and `ReadOnlyLocus` Rust facades over all `locus-core` subsystems.
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde::Serialize;

use crate::audit::{list_audit_entries, AuditEntry, AuditListOptions};
use crate::blobs::storage::BlobDiskStore;
use crate::blobs::store::{blob_list_conn, blob_stat_conn};
use crate::blobs::{BlobListOptions, BlobPutOptions, BlobStat, BlobStore};
use crate::db::bootstrap::ensure_meta;
use crate::db::migrations::MIGRATIONS;
use crate::db::sql::{ExecResult, SqlRow, SqlTx, SqlValue};
use crate::db::{DbHandle, ReadOnlyDb};
use crate::hlc::HlcClock;
use crate::keychain::KeychainKeyProvider;
use crate::memory::search::memory_search_conn;
use crate::memory::store::{memory_get_conn, memory_list_conn};
use crate::memory::{
    memory_delete, memory_get, memory_list, memory_put, memory_put_many, memory_search,
    memory_update, MemoryListOptions, MemoryPutInput, MemoryRecord, MemorySearchHit,
    MemorySearchOptions, MemoryStore, MemoryUpdatePatch,
};
use crate::state::checkpoints::{
    fork_checkpoint_with_audit, list_checkpoints, load_checkpoint, save_checkpoint_with_audit,
    Checkpoint, CheckpointSaveInput, ForkResult,
};
use crate::state::namespaces::{
    delete_namespace_with_audit, ensure_namespace, list_namespaces, namespace_stats, NamespaceInfo,
    NamespaceStats,
};
use crate::state::sessions::{
    create_session_with_audit, get_session, list_sessions, Session, SessionCreateInput,
    SessionListOptions,
};
use crate::{
    AuditEvent, AuditSink, EncryptionMode, KeyProvider, LocusError, NoopAuditSink,
    NoopOperationHook, OperationHook, Quantization, RawKeyProvider, VaultConfig, VaultEncryption,
};

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewStats {
    pub encrypted: bool,
    pub db_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub blobs_bytes: u64,
    pub memory_count: u64,
    pub chunk_count: u64,
    pub blob_count: u64,
    pub session_count: u64,
    pub checkpoint_count: u64,
    pub namespaces: Vec<NamespaceInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ColumnInfo {
    pub name: String,
    pub col_type: String,
    pub notnull: bool,
    pub pk: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TableInfo {
    pub name: String,
    pub columns: Vec<ColumnInfo>,
}

fn now_ms() -> Result<i64, LocusError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .map_err(|e| LocusError::IoError(e.to_string()))
}

fn file_size_or_zero(path: &Path) -> Result<u64, LocusError> {
    match fs::metadata(path) {
        Ok(meta) => Ok(meta.len()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(0),
        Err(err) => Err(err.into()),
    }
}

fn blobs_disk_bytes(vault_dir: &Path) -> Result<u64, LocusError> {
    let root = vault_dir.join("blobs");
    let mut total = 0u64;
    let mut stack = vec![(root, 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if name_str == ".tmp" {
                continue;
            }
            let file_type = entry.file_type()?;
            if depth < 2 && file_type.is_dir() {
                stack.push((entry.path(), depth + 1));
            } else if depth == 2 && file_type.is_file() && name_str.ends_with(".lblob") {
                total = total.saturating_add(entry.metadata()?.len());
            }
        }
    }
    Ok(total)
}

fn query_overview_stats(
    conn: &Connection,
    vault_dir: &Path,
    encrypted: bool,
) -> Result<OverviewStats, LocusError> {
    let (memory_count, chunk_count, blob_count, session_count, checkpoint_count) = conn.query_row(
        "SELECT
            (SELECT count(*) FROM memories WHERE deleted_at IS NULL),
            (SELECT count(*) FROM memory_chunks WHERE deleted_at IS NULL),
            (SELECT count(*) FROM blobs WHERE deleted_at IS NULL),
            (SELECT count(*) FROM sessions WHERE deleted_at IS NULL),
            (SELECT count(*) FROM checkpoints WHERE deleted_at IS NULL)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    let namespaces = list_namespaces(conn)?;
    let db_path = vault_dir.join("vault.db");
    Ok(OverviewStats {
        encrypted,
        db_bytes: file_size_or_zero(&db_path)?,
        wal_bytes: file_size_or_zero(&vault_dir.join("vault.db-wal"))?,
        shm_bytes: file_size_or_zero(&vault_dir.join("vault.db-shm"))?,
        blobs_bytes: blobs_disk_bytes(vault_dir)?,
        memory_count,
        chunk_count,
        blob_count,
        session_count,
        checkpoint_count,
        namespaces,
    })
}

fn query_tables(conn: &Connection) -> Result<Vec<TableInfo>, LocusError> {
    let mut table_stmt = conn.prepare(
        "SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name ASC",
    )?;
    let names = table_stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut col_stmt = conn.prepare(
        "SELECT name, type, \"notnull\", pk FROM pragma_table_info(?1) ORDER BY cid ASC",
    )?;
    let mut tables = Vec::with_capacity(names.len());
    for name in names {
        let columns = col_stmt
            .query_map([&name], |r| {
                Ok(ColumnInfo {
                    name: r.get(0)?,
                    col_type: r.get(1)?,
                    notnull: r.get::<_, i64>(2)? != 0,
                    pk: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        tables.push(TableInfo { name, columns });
    }
    Ok(tables)
}

fn resolve_encryption(
    vault_dir: &Path,
    encryption: &VaultEncryption,
    auto_create_keychain: bool,
    override_provider: Option<&dyn KeyProvider>,
) -> Result<EncryptionMode, LocusError> {
    if let Some(provider) = override_provider {
        return Ok(EncryptionMode::Key(provider.master_key()?));
    }
    match encryption {
        VaultEncryption::Key(key) => Ok(EncryptionMode::Key(RawKeyProvider::new(*key).master_key()?)),
        VaultEncryption::Keychain => {
            let provider = KeychainKeyProvider::new(&vault_dir.join("vault.db"), auto_create_keychain);
            Ok(EncryptionMode::Key(provider.master_key()?))
        }
        VaultEncryption::None => Ok(EncryptionMode::None),
    }
}

/// Primary read/write facade wrapping all `locus-core` subsystems behind one handle.
pub struct Locus {
    vault_dir: PathBuf,
    db: Arc<DbHandle>,
    hlc: Arc<HlcClock>,
    device_id: String,
    default_namespace: String,
    default_quantization: Quantization,
    audit_enabled: bool,
    encrypted: bool,
    blob_disk: Arc<BlobDiskStore>,
    audit_sink: Arc<dyn AuditSink>,
    operation_hook: Arc<dyn OperationHook>,
    closed: AtomicBool,
}

impl Locus {
    /// Opens or creates a vault with default OSS hooks (`NoopAuditSink`, `NoopOperationHook`).
    pub fn open(config: VaultConfig) -> Result<Self, LocusError> {
        Self::open_with_hooks(
            config,
            None,
            Arc::new(NoopAuditSink),
            Arc::new(NoopOperationHook),
        )
    }

    /// Opens or creates a vault with pluggable open-core trait hooks.
    pub fn open_with_hooks(
        config: VaultConfig,
        key_provider: Option<Arc<dyn KeyProvider>>,
        audit_sink: Arc<dyn AuditSink>,
        operation_hook: Arc<dyn OperationHook>,
    ) -> Result<Self, LocusError> {
        if config.default_namespace.trim().is_empty() {
            return Err(LocusError::SqlError(
                "default namespace cannot be empty".into(),
            ));
        }

        let encryption = resolve_encryption(
            &config.path,
            &config.encryption,
            true,
            key_provider.as_deref(),
        )?;
        let encrypted = matches!(encryption, EncryptionMode::Key(_));

        fs::create_dir_all(&config.path)?;
        let db = Arc::new(DbHandle::open_vault(
            &config.path.join("vault.db"),
            encryption.clone(),
        )?);
        db.apply_migrations(MIGRATIONS)?;
        let meta = db.with_conn(ensure_meta)?;
        let hlc = Arc::new(HlcClock::new(&meta.device_id)?);

        db.with_conn(|c| {
            ensure_namespace(
                c,
                &hlc,
                &meta.device_id,
                &config.default_namespace,
                config.default_quantization,
            )
            .map(|_| ())
        })?;

        let blob_disk = Arc::new(BlobDiskStore::new(&config.path, encryption));
        blob_disk.cleanup_tmp()?;

        Ok(Self {
            vault_dir: config.path,
            db,
            hlc,
            device_id: meta.device_id,
            default_namespace: config.default_namespace,
            default_quantization: config.default_quantization,
            audit_enabled: config.audit_enabled,
            encrypted,
            blob_disk,
            audit_sink,
            operation_hook,
            closed: AtomicBool::new(false),
        })
    }

    fn ensure_open(&self) -> Result<(), LocusError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(LocusError::VaultClosed);
        }
        Ok(())
    }

    fn memory_store(&self) -> MemoryStore<'_> {
        MemoryStore {
            db: &self.db,
            hlc: &self.hlc,
            device_id: &self.device_id,
            hook: self.operation_hook.as_ref(),
            default_quantization: self.default_quantization,
            audit_enabled: self.audit_enabled,
        }
    }

    fn blob_store(&self) -> BlobStore<'_> {
        BlobStore::from_parts(
            &self.db,
            Arc::clone(&self.blob_disk),
            self.vault_dir.join("blobs"),
            self.device_id.clone(),
            Arc::clone(&self.hlc),
            self.default_quantization,
            self.audit_enabled,
        )
    }

    fn record_external_audit(
        &self,
        namespace: Option<String>,
        operation: &str,
        target_id: Option<String>,
        detail_json: &str,
        duration_ms: Option<f64>,
    ) -> Result<(), LocusError> {
        if !self.audit_enabled {
            return Ok(());
        }
        self.audit_sink.record(&AuditEvent {
            namespace,
            operation: operation.to_string(),
            target_id,
            detail_json: detail_json.to_string(),
            duration_ms,
            created_at: now_ms()?,
        })
    }

    pub fn vault_dir(&self) -> &Path {
        &self.vault_dir
    }

    pub fn default_namespace(&self) -> &str {
        &self.default_namespace
    }

    pub fn is_encrypted(&self) -> bool {
        self.encrypted
    }

    /// Exposes the underlying `DbHandle` for advanced FFI transaction leasing.
    pub fn db_handle(&self) -> Result<Arc<DbHandle>, LocusError> {
        self.ensure_open()?;
        Ok(Arc::clone(&self.db))
    }

    // --- Memory ---

    pub fn memory_put(&self, input: MemoryPutInput) -> Result<MemoryRecord, LocusError> {
        self.ensure_open()?;
        let record = memory_put(&self.memory_store(), input)?;
        self.record_external_audit(
            Some(record.namespace.clone()),
            "memory.put",
            Some(record.id.clone()),
            "{}",
            None,
        )?;
        Ok(record)
    }

    pub fn memory_put_many(
        &self,
        inputs: Vec<MemoryPutInput>,
    ) -> Result<Vec<MemoryRecord>, LocusError> {
        self.ensure_open()?;
        let records = memory_put_many(&self.memory_store(), inputs)?;
        for record in &records {
            self.record_external_audit(
                Some(record.namespace.clone()),
                "memory.put",
                Some(record.id.clone()),
                "{}",
                None,
            )?;
        }
        Ok(records)
    }

    pub fn memory_get(&self, id: &str) -> Result<Option<MemoryRecord>, LocusError> {
        self.ensure_open()?;
        memory_get(&self.memory_store(), id)
    }

    pub fn memory_search(
        &self,
        query: &str,
        query_vector: Option<&[f32]>,
        opts: &MemorySearchOptions,
    ) -> Result<Vec<MemorySearchHit>, LocusError> {
        self.ensure_open()?;
        let hits = memory_search(&self.memory_store(), query, query_vector, opts)?;
        self.record_external_audit(
            Some(opts.namespace.clone()),
            "memory.search",
            None,
            "{}",
            None,
        )?;
        Ok(hits)
    }

    pub fn memory_list(&self, opts: &MemoryListOptions) -> Result<Vec<MemoryRecord>, LocusError> {
        self.ensure_open()?;
        memory_list(&self.memory_store(), opts)
    }

    pub fn memory_update(
        &self,
        id: &str,
        patch: MemoryUpdatePatch,
    ) -> Result<MemoryRecord, LocusError> {
        self.ensure_open()?;
        let record = memory_update(&self.memory_store(), id, patch)?;
        self.record_external_audit(
            Some(record.namespace.clone()),
            "memory.update",
            Some(record.id.clone()),
            "{}",
            None,
        )?;
        Ok(record)
    }

    pub fn memory_delete(&self, id: &str) -> Result<bool, LocusError> {
        self.ensure_open()?;
        let deleted = memory_delete(&self.memory_store(), id)?;
        if deleted {
            self.record_external_audit(None, "memory.delete", Some(id.to_string()), "{}", None)?;
        }
        Ok(deleted)
    }

    // --- Blobs ---

    pub fn blob_put(&self, data: &[u8], opts: BlobPutOptions) -> Result<BlobStat, LocusError> {
        self.ensure_open()?;
        let stat = self.blob_store().put(data, opts)?;
        self.record_external_audit(
            Some(stat.namespace.clone()),
            "blob.put",
            Some(stat.blob_id.clone()),
            "{}",
            None,
        )?;
        Ok(stat)
    }

    pub fn blob_get(&self, id: &str) -> Result<Option<Vec<u8>>, LocusError> {
        self.ensure_open()?;
        let bytes = self.blob_store().get(id)?;
        if bytes.is_some() {
            self.record_external_audit(None, "blob.get", Some(id.to_string()), "{}", None)?;
        }
        Ok(bytes)
    }

    pub fn blob_stat(&self, id: &str) -> Result<Option<BlobStat>, LocusError> {
        self.ensure_open()?;
        self.blob_store().stat(id)
    }

    pub fn blob_list(&self, opts: &BlobListOptions) -> Result<Vec<BlobStat>, LocusError> {
        self.ensure_open()?;
        self.blob_store().list(opts)
    }

    pub fn blob_delete(&self, id: &str) -> Result<bool, LocusError> {
        self.ensure_open()?;
        let deleted = self.blob_store().delete(id)?;
        if deleted {
            self.record_external_audit(None, "blob.delete", Some(id.to_string()), "{}", None)?;
        }
        Ok(deleted)
    }

    pub fn blob_gc(&self) -> Result<usize, LocusError> {
        self.ensure_open()?;
        self.blob_store().gc()
    }

    // --- Sessions ---

    pub fn session_create(&self, input: &SessionCreateInput) -> Result<Session, LocusError> {
        self.ensure_open()?;
        let session = self.db.with_conn(|c| {
            create_session_with_audit(
                c,
                &self.hlc,
                &self.device_id,
                input,
                self.default_quantization,
                self.audit_enabled,
            )
        })?;
        self.record_external_audit(
            Some(session.namespace.clone()),
            "session.create",
            Some(session.id.clone()),
            "{}",
            None,
        )?;
        Ok(session)
    }

    pub fn session_get(&self, session_id: &str) -> Result<Option<Session>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| get_session(c, session_id))
    }

    pub fn session_list(&self, opts: &SessionListOptions) -> Result<Vec<Session>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_sessions(c, opts))
    }

    // --- Checkpoints ---

    pub fn checkpoint_save(
        &self,
        session_id: &str,
        input: &CheckpointSaveInput,
    ) -> Result<Checkpoint, LocusError> {
        self.ensure_open()?;
        let cp = self.db.with_conn(|c| {
            save_checkpoint_with_audit(
                c,
                &self.hlc,
                &self.device_id,
                session_id,
                input,
                self.audit_enabled,
            )
        })?;
        self.record_external_audit(
            Some(cp.namespace.clone()),
            "checkpoint.save",
            Some(cp.id.clone()),
            "{}",
            None,
        )?;
        Ok(cp)
    }

    pub fn checkpoint_load(
        &self,
        session_id: &str,
        checkpoint_id: Option<&str>,
    ) -> Result<Option<Checkpoint>, LocusError> {
        self.ensure_open()?;
        self.db
            .with_conn(|c| load_checkpoint(c, session_id, checkpoint_id))
    }

    pub fn checkpoint_list(&self, session_id: &str) -> Result<Vec<Checkpoint>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_checkpoints(c, session_id))
    }

    pub fn checkpoint_fork(
        &self,
        checkpoint_id: &str,
        title: Option<String>,
    ) -> Result<ForkResult, LocusError> {
        self.ensure_open()?;
        let forked = self.db.with_conn(|c| {
            fork_checkpoint_with_audit(
                c,
                &self.hlc,
                &self.device_id,
                checkpoint_id,
                title,
                self.audit_enabled,
            )
        })?;
        self.record_external_audit(
            Some(forked.session.namespace.clone()),
            "checkpoint.fork",
            Some(forked.checkpoint.id.clone()),
            "{}",
            None,
        )?;
        Ok(forked)
    }

    // --- Raw SQL ---

    pub fn sql_query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
        self.ensure_open()?;
        self.db.sql_query(sql, params)
    }

    pub fn sql_exec(&self, sql: &str, params: &[SqlValue]) -> Result<ExecResult, LocusError> {
        self.ensure_open()?;
        self.db.sql_exec(sql, params)
    }

    pub fn sql_transaction<T>(
        &self,
        f: impl FnOnce(&SqlTx<'_>) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        self.ensure_open()?;
        self.db.sql_transaction(f)
    }

    // --- Namespaces ---

    pub fn namespaces_list(&self) -> Result<Vec<NamespaceInfo>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(list_namespaces)
    }

    pub fn namespace_stats(&self, name: &str) -> Result<NamespaceStats, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| namespace_stats(c, name))
    }

    pub fn namespace_delete(&self, name: &str) -> Result<(), LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| {
            delete_namespace_with_audit(c, &self.hlc, &self.device_id, name, self.audit_enabled)
        })?;
        self.record_external_audit(
            Some(name.to_string()),
            "namespace.delete",
            Some(name.to_string()),
            "{}",
            None,
        )
    }

    // --- Audit & Inspection ---

    pub fn audit_list(&self, opts: &AuditListOptions) -> Result<Vec<AuditEntry>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_audit_entries(c, opts))
    }

    pub fn overview_stats(&self) -> Result<OverviewStats, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| {
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Deferred)?;
            let stats = query_overview_stats(&tx, &self.vault_dir, self.encrypted)?;
            tx.finish()?;
            Ok(stats)
        })
    }

    pub fn list_tables(&self) -> Result<Vec<TableInfo>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(query_tables)
    }

    /// Closes the vault handle. All subsequent operations return [`LocusError::VaultClosed`].
    pub fn close(&self) -> Result<(), LocusError> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Err(LocusError::VaultClosed);
        }
        self.db.close()
    }
}

/// Strictly read-only WAL facade for `locus dev`, `locus inspect`, and `locus export`.
/// Never writes, migrates, creates directories, or modifies `.tmp/`.
pub struct ReadOnlyLocus {
    vault_dir: PathBuf,
    db: Arc<ReadOnlyDb>,
    blob_disk: BlobDiskStore,
    encrypted: bool,
    closed: AtomicBool,
}

impl ReadOnlyLocus {
    pub fn open(
        vault_dir: impl AsRef<Path>,
        encryption: VaultEncryption,
    ) -> Result<Self, LocusError> {
        let dir = vault_dir.as_ref().to_path_buf();
        let mode = resolve_encryption(&dir, &encryption, false, None)?;
        Self::open_with_mode(dir, mode)
    }

    pub fn open_with_key_provider(
        vault_dir: impl AsRef<Path>,
        key_provider: Arc<dyn KeyProvider>,
    ) -> Result<Self, LocusError> {
        let dir = vault_dir.as_ref().to_path_buf();
        let mode = EncryptionMode::Key(key_provider.master_key()?);
        Self::open_with_mode(dir, mode)
    }

    fn open_with_mode(dir: PathBuf, mode: EncryptionMode) -> Result<Self, LocusError> {
        let encrypted = matches!(mode, EncryptionMode::Key(_));
        let db = Arc::new(ReadOnlyDb::open(dir.join("vault.db"), mode.clone())?);
        db.with_conn(crate::db::migrations::check_vault_version)?;
        let blob_disk = BlobDiskStore::new(&dir, mode);
        Ok(Self {
            vault_dir: dir,
            db,
            blob_disk,
            encrypted,
            closed: AtomicBool::new(false),
        })
    }

    fn ensure_open(&self) -> Result<(), LocusError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(LocusError::VaultClosed);
        }
        Ok(())
    }

    pub fn vault_dir(&self) -> &Path {
        &self.vault_dir
    }

    pub fn is_encrypted(&self) -> bool {
        self.encrypted
    }

    pub fn overview_stats(&self) -> Result<OverviewStats, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| {
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Deferred)?;
            let stats = query_overview_stats(&tx, &self.vault_dir, self.encrypted)?;
            tx.finish()?;
            Ok(stats)
        })
    }

    pub fn list_tables(&self) -> Result<Vec<TableInfo>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(query_tables)
    }

    pub fn sql_query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
        self.ensure_open()?;
        self.db.sql_query(sql, params)
    }

    pub fn memory_get(&self, id: &str) -> Result<Option<MemoryRecord>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| memory_get_conn(c, id))
    }

    pub fn memory_list(&self, opts: &MemoryListOptions) -> Result<Vec<MemoryRecord>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| memory_list_conn(c, opts))
    }

    pub fn memory_search(
        &self,
        query: &str,
        query_vector: Option<&[f32]>,
        opts: &MemorySearchOptions,
    ) -> Result<Vec<MemorySearchHit>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| {
            let tx = Transaction::new_unchecked(c, TransactionBehavior::Deferred)?;
            let hits = memory_search_conn(&tx, query, query_vector, opts)?;
            tx.finish()?;
            Ok(hits)
        })
    }

    pub fn blob_stat(&self, id: &str) -> Result<Option<BlobStat>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| blob_stat_conn(c, id))
    }

    pub fn blob_list(&self, opts: &BlobListOptions) -> Result<Vec<BlobStat>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| blob_list_conn(c, opts))
    }

    pub fn blob_get(&self, id: &str) -> Result<Option<Vec<u8>>, LocusError> {
        self.ensure_open()?;
        let Some(_stat) = self.blob_stat(id)? else {
            return Ok(None);
        };
        Ok(Some(self.blob_disk.read_blob(id)?))
    }

    pub fn session_get(&self, session_id: &str) -> Result<Option<Session>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| get_session(c, session_id))
    }

    pub fn session_list(&self, opts: &SessionListOptions) -> Result<Vec<Session>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_sessions(c, opts))
    }

    pub fn checkpoint_load(
        &self,
        session_id: &str,
        checkpoint_id: Option<&str>,
    ) -> Result<Option<Checkpoint>, LocusError> {
        self.ensure_open()?;
        self.db
            .with_conn(|c| load_checkpoint(c, session_id, checkpoint_id))
    }

    pub fn checkpoint_list(&self, session_id: &str) -> Result<Vec<Checkpoint>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_checkpoints(c, session_id))
    }

    pub fn namespaces_list(&self) -> Result<Vec<NamespaceInfo>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(list_namespaces)
    }

    pub fn namespace_stats(&self, name: &str) -> Result<NamespaceStats, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| namespace_stats(c, name))
    }

    pub fn audit_list(&self, opts: &AuditListOptions) -> Result<Vec<AuditEntry>, LocusError> {
        self.ensure_open()?;
        self.db.with_conn(|c| list_audit_entries(c, opts))
    }

    pub fn close(&self) -> Result<(), LocusError> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Err(LocusError::VaultClosed);
        }
        self.db.close()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::ChunkEmbeddings;
    use std::sync::Mutex;
    use tempfile::tempdir;

    const KEY: [u8; 32] = [0x5a; 32];

    fn test_config(path: &Path) -> VaultConfig {
        VaultConfig::new(path)
            .with_namespace("work")
            .with_encryption(VaultEncryption::Key(KEY))
            .with_quantization(Quantization::Int8)
            .with_audit(true)
    }

    #[test]
    fn full_encrypted_vault_lifecycle() -> Result<(), LocusError> {
        let dir = tempdir()?;
        let locus = Locus::open(test_config(dir.path()))?;
        assert!(locus.is_encrypted());
        assert_eq!(locus.default_namespace(), "work");

        // Memory put, put_many, get, search (hybrid + FTS), list, update, delete
        let marker = "LOCUS_FACADE_SECRET_MARKER";
        let m1 = locus.memory_put(MemoryPutInput {
            content: format!("{marker} rust embedded sqlite vector search"),
            namespace: "work".into(),
            tags: vec!["rust".into()],
            embeddings: Some(ChunkEmbeddings {
                model_id: "test-model".into(),
                vectors: vec![vec![1.0, 0.0, 0.0, 0.0]],
            }),
            ..Default::default()
        })?;
        let batch = locus.memory_put_many(vec![
            MemoryPutInput {
                content: "second note about checkpoints".into(),
                namespace: "work".into(),
                embeddings: Some(ChunkEmbeddings {
                    model_id: "test-model".into(),
                    vectors: vec![vec![0.0, 1.0, 0.0, 0.0]],
                }),
                ..Default::default()
            },
            MemoryPutInput {
                content: "third note about encrypted blobs".into(),
                namespace: "temp".into(),
                ..Default::default()
            },
        ])?;
        assert_eq!(batch.len(), 2);

        assert_eq!(locus.memory_get(&m1.id)?.as_ref().map(|r| r.id.as_str()), Some(m1.id.as_str()));

        let search_opts = MemorySearchOptions {
            namespace: "work".into(),
            k: 5,
            ..Default::default()
        };
        let hybrid_hits = locus.memory_search("sqlite", Some(&[1.0, 0.0, 0.0, 0.0]), &search_opts)?;
        assert!(!hybrid_hits.is_empty());
        assert_eq!(hybrid_hits[0].id, m1.id);

        let fts_hits = locus.memory_search("checkpoints", None, &search_opts)?;
        assert_eq!(fts_hits.len(), 1);
        assert_eq!(fts_hits[0].id, batch[0].id);

        let listed = locus.memory_list(&MemoryListOptions {
            namespace: "work".into(),
            ..Default::default()
        })?;
        assert_eq!(listed.len(), 2);

        let updated = locus.memory_update(
            &m1.id,
            MemoryUpdatePatch {
                tags: Some(vec!["rust".into(), "updated".into()]),
                ..Default::default()
            },
        )?;
        assert_eq!(updated.tags, vec!["rust", "updated"]);
        assert!(locus.memory_delete(&batch[0].id)?);
        assert!(locus.memory_get(&batch[0].id)?.is_none());

        // Blob put, stat, get, list, delete, gc
        let payload = b"encrypted-facade-blob-payload";
        let blob = locus.blob_put(
            payload,
            BlobPutOptions {
                namespace: "work".into(),
                mime: Some("text/plain".into()),
                metadata_json: None,
                compress: false,
            },
        )?;
        assert_eq!(locus.blob_stat(&blob.blob_id)?, Some(blob.clone()));
        assert_eq!(locus.blob_get(&blob.blob_id)?, Some(payload.to_vec()));
        assert_eq!(locus.blob_list(&BlobListOptions::default())?.len(), 1);
        assert!(locus.blob_delete(&blob.blob_id)?);
        assert!(locus.blob_stat(&blob.blob_id)?.is_none());
        let _ = locus.blob_gc()?;

        // Sessions & checkpoints & fork
        let session = locus.session_create(&SessionCreateInput {
            namespace: "work".into(),
            title: Some("Main".into()),
            ..Default::default()
        })?;
        assert_eq!(locus.session_get(&session.id)?.as_ref().map(|s| s.id.as_str()), Some(session.id.as_str()));
        assert_eq!(locus.session_list(&SessionListOptions::default())?.len(), 1);

        let cp = locus.checkpoint_save(
            &session.id,
            &CheckpointSaveInput {
                step: 1,
                state_json: r#"{"step":1}"#.into(),
                parent_cp_id: None,
            },
        )?;
        assert_eq!(locus.checkpoint_load(&session.id, None)?.as_ref().map(|c| c.id.as_str()), Some(cp.id.as_str()));
        assert_eq!(locus.checkpoint_list(&session.id)?.len(), 1);

        let forked = locus.checkpoint_fork(&cp.id, Some("Forked".into()))?;
        assert_eq!(forked.checkpoint.parent_cp_id.as_deref(), Some(cp.id.as_str()));

        // Raw SQL query / exec / transaction
        locus.sql_exec(
            "CREATE TABLE custom_notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
            &[],
        )?;
        locus.sql_transaction(|tx| {
            tx.exec(
                "INSERT INTO custom_notes(body) VALUES (?1)",
                &[SqlValue::Text("from-tx".into())],
            )?;
            Ok(())
        })?;
        let rows = locus.sql_query("SELECT body FROM custom_notes", &[])?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get("body"), Some(&SqlValue::Text("from-tx".into())));

        // Namespaces & delete
        let nss = locus.namespaces_list()?;
        assert!(nss.iter().any(|n| n.name == "work"));
        assert!(nss.iter().any(|n| n.name == "temp"));
        let stats = locus.namespace_stats("work")?;
        assert_eq!(stats.memory_count, 1);
        assert_eq!(stats.session_count, 2);
        locus.namespace_delete("temp")?;
        assert!(!locus.namespaces_list()?.iter().any(|n| n.name == "temp"));

        // Audit & inspection
        let audit = locus.audit_list(&AuditListOptions::default())?;
        assert!(!audit.is_empty());
        let overview = locus.overview_stats()?;
        assert!(overview.encrypted);
        assert!(overview.db_bytes > 0);
        let tables = locus.list_tables()?;
        assert!(tables.iter().any(|t| t.name == "custom_notes"));

        locus.close()?;

        // Confirm no plaintext marker leaked into encrypted vault.db
        let raw_db = fs::read(dir.path().join("vault.db"))?;
        assert!(!raw_db.windows(marker.len()).any(|w| w == marker.as_bytes()));
        Ok(())
    }

    #[test]
    fn post_close_returns_vault_closed() -> Result<(), LocusError> {
        let dir = tempdir()?;
        let locus = Locus::open(test_config(dir.path()))?;
        locus.close()?;

        assert_eq!(locus.close().unwrap_err().code(), "VAULT_CLOSED");
        assert_eq!(
            locus.memory_get("any").unwrap_err().code(),
            "VAULT_CLOSED"
        );
        assert_eq!(
            locus.sql_query("SELECT 1", &[]).unwrap_err().code(),
            "VAULT_CLOSED"
        );
        assert_eq!(
            locus.namespaces_list().unwrap_err().code(),
            "VAULT_CLOSED"
        );
        assert_eq!(
            locus.audit_list(&AuditListOptions::default()).unwrap_err().code(),
            "VAULT_CLOSED"
        );

        let ro = ReadOnlyLocus::open(dir.path(), VaultEncryption::Key(KEY))?;
        ro.close()?;
        assert_eq!(ro.close().unwrap_err().code(), "VAULT_CLOSED");
        assert_eq!(ro.overview_stats().unwrap_err().code(), "VAULT_CLOSED");
        assert_eq!(ro.list_tables().unwrap_err().code(), "VAULT_CLOSED");
        assert_eq!(
            ro.sql_query("SELECT 1", &[]).unwrap_err().code(),
            "VAULT_CLOSED"
        );
        Ok(())
    }

    #[test]
    fn concurrent_read_only_wal_inspection() -> Result<(), LocusError> {
        let dir = tempdir()?;
        let locus = Locus::open(test_config(dir.path()))?;

        // Place a sentinel file in .tmp to verify ReadOnlyLocus never touches it.
        let tmp_dir = dir.path().join("blobs").join(".tmp");
        fs::create_dir_all(&tmp_dir)?;
        let sentinel = tmp_dir.join("stale.tmp");
        fs::write(&sentinel, b"stale")?;

        let ro = ReadOnlyLocus::open(dir.path(), VaultEncryption::Key(KEY))?;
        assert!(sentinel.exists(), "ReadOnlyLocus must never clean .tmp");

        let m = locus.memory_put(MemoryPutInput {
            content: "wal visible memory entry".into(),
            namespace: "work".into(),
            ..Default::default()
        })?;
        let blob = locus.blob_put(
            b"wal-blob-data",
            BlobPutOptions {
                namespace: "work".into(),
                mime: Some("application/octet-stream".into()),
                metadata_json: None,
                compress: false,
            },
        )?;
        let session = locus.session_create(&SessionCreateInput {
            namespace: "work".into(),
            title: Some("WAL Session".into()),
            ..Default::default()
        })?;
        let cp = locus.checkpoint_save(
            &session.id,
            &CheckpointSaveInput {
                step: 0,
                state_json: r#"{"ok":true}"#.into(),
                parent_cp_id: None,
            },
        )?;

        let overview = ro.overview_stats()?;
        assert_eq!(overview.memory_count, 1);
        assert_eq!(overview.blob_count, 1);
        assert_eq!(overview.session_count, 1);
        assert_eq!(overview.checkpoint_count, 1);
        assert!(overview.blobs_bytes > 0);

        let tables = ro.list_tables()?;
        assert!(tables.iter().any(|t| t.name == "memories"));

        assert_eq!(ro.memory_get(&m.id)?.as_ref().map(|r| r.id.as_str()), Some(m.id.as_str()));
        assert_eq!(
            ro.memory_list(&MemoryListOptions {
                namespace: "work".into(),
                ..Default::default()
            })?
            .len(),
            1
        );
        let hits = ro.memory_search(
            "visible",
            None,
            &MemorySearchOptions {
                namespace: "work".into(),
                ..Default::default()
            },
        )?;
        assert_eq!(hits.len(), 1);

        assert_eq!(ro.blob_get(&blob.blob_id)?, Some(b"wal-blob-data".to_vec()));
        assert_eq!(ro.blob_list(&BlobListOptions::default())?.len(), 1);
        assert_eq!(ro.session_get(&session.id)?.as_ref().map(|s| s.id.as_str()), Some(session.id.as_str()));
        assert_eq!(ro.session_list(&SessionListOptions::default())?.len(), 1);
        assert_eq!(ro.checkpoint_load(&session.id, None)?.as_ref().map(|c| c.id.as_str()), Some(cp.id.as_str()));
        assert_eq!(ro.checkpoint_list(&session.id)?.len(), 1);
        assert!(!ro.namespaces_list()?.is_empty());
        assert_eq!(ro.namespace_stats("work")?.memory_count, 1);
        assert!(!ro.audit_list(&AuditListOptions::default())?.is_empty());

        // Mutating SQL and PRAGMAs must be rejected
        assert!(ro
            .sql_query("DELETE FROM memories", &[])
            .is_err());
        assert!(ro
            .sql_query("INSERT INTO namespaces(name,quantization,created_at,hlc,device_id) VALUES ('x','int8',0,'h','d')", &[])
            .is_err());
        assert!(ro.sql_query("PRAGMA user_version = 99", &[]).is_err());

        ro.close()?;
        locus.close()?;
        Ok(())
    }

    struct RecordingAuditSink {
        events: Mutex<Vec<String>>,
    }

    impl AuditSink for RecordingAuditSink {
        fn record(&self, event: &AuditEvent) -> Result<(), LocusError> {
            self.events
                .lock()
                .map_err(|_| LocusError::StorageLocked("poisoned".into()))?
                .push(event.operation.clone());
            Ok(())
        }
    }

    struct GuardingHook {
        searches: Mutex<Vec<(String, usize)>>,
    }

    impl OperationHook for GuardingHook {
        fn before_write(&self, _namespace: &str, content: &str) -> Result<(), LocusError> {
            if content.contains("FORBIDDEN") {
                return Err(LocusError::SqlError("blocked by policy hook".into()));
            }
            Ok(())
        }

        fn after_search(
            &self,
            namespace: &str,
            _query: &str,
            result_count: usize,
        ) -> Result<(), LocusError> {
            self.searches
                .lock()
                .map_err(|_| LocusError::StorageLocked("poisoned".into()))?
                .push((namespace.to_string(), result_count));
            Ok(())
        }
    }

    #[test]
    fn custom_hooks_and_key_provider() -> Result<(), LocusError> {
        let dir = tempdir()?;
        let key_provider: Arc<dyn KeyProvider> = Arc::new(RawKeyProvider::new(KEY));
        let sink = Arc::new(RecordingAuditSink {
            events: Mutex::new(Vec::new()),
        });
        let hook = Arc::new(GuardingHook {
            searches: Mutex::new(Vec::new()),
        });

        let locus = Locus::open_with_hooks(
            VaultConfig::new(dir.path()).with_namespace("hooks"),
            Some(key_provider),
            sink.clone(),
            hook.clone(),
        )?;

        let blocked = locus.memory_put(MemoryPutInput {
            content: "FORBIDDEN secret".into(),
            namespace: "hooks".into(),
            ..Default::default()
        });
        assert!(blocked.is_err());

        locus.memory_put(MemoryPutInput {
            content: "allowed memory".into(),
            namespace: "hooks".into(),
            ..Default::default()
        })?;
        let hits = locus.memory_search(
            "allowed",
            None,
            &MemorySearchOptions {
                namespace: "hooks".into(),
                ..Default::default()
            },
        )?;
        assert_eq!(hits.len(), 1);

        let recorded_ops = sink
            .events
            .lock()
            .map_err(|_| LocusError::StorageLocked("poisoned".into()))?
            .clone();
        assert_eq!(recorded_ops, vec!["memory.put", "memory.search"]);

        let searches = hook
            .searches
            .lock()
            .map_err(|_| LocusError::StorageLocked("poisoned".into()))?
            .clone();
        assert_eq!(searches, vec![("hooks".to_string(), 1)]);

        locus.close()?;
        Ok(())
    }

    #[test]
    fn audit_disabled_suppresses_all_subsystem_audit_rows() -> Result<(), LocusError> {
        let dir = tempdir()?;
        let sink = Arc::new(RecordingAuditSink {
            events: Mutex::new(Vec::new()),
        });
        let locus = Locus::open_with_hooks(
            test_config(dir.path()).with_audit(false),
            None,
            sink.clone(),
            Arc::new(NoopOperationHook),
        )?;

        let m = locus.memory_put(MemoryPutInput {
            content: "silent memory".into(),
            namespace: "work".into(),
            ..Default::default()
        })?;
        let _ = locus.memory_search(
            "silent",
            None,
            &MemorySearchOptions {
                namespace: "work".into(),
                ..Default::default()
            },
        )?;
        let _ = locus.memory_update(
            &m.id,
            MemoryUpdatePatch {
                tags: Some(vec!["quiet".into()]),
                ..Default::default()
            },
        )?;
        assert!(locus.memory_delete(&m.id)?);

        let blob = locus.blob_put(
            b"quiet-blob",
            BlobPutOptions {
                namespace: "work".into(),
                mime: Some("application/octet-stream".into()),
                metadata_json: None,
                compress: false,
            },
        )?;
        assert_eq!(locus.blob_get(&blob.blob_id)?, Some(b"quiet-blob".to_vec()));
        assert!(locus.blob_delete(&blob.blob_id)?);

        let session = locus.session_create(&SessionCreateInput {
            namespace: "work".into(),
            title: Some("Quiet".into()),
            ..Default::default()
        })?;
        let cp = locus.checkpoint_save(
            &session.id,
            &CheckpointSaveInput {
                step: 1,
                state_json: r#"{"quiet":true}"#.into(),
                parent_cp_id: None,
            },
        )?;
        let _ = locus.checkpoint_fork(&cp.id, Some("Quiet Fork".into()))?;
        locus.namespace_delete("work")?;

        assert!(locus.audit_list(&AuditListOptions::default())?.is_empty());
        let recorded = sink
            .events
            .lock()
            .map_err(|_| LocusError::StorageLocked("poisoned".into()))?;
        assert!(recorded.is_empty());
        drop(recorded);

        locus.close()?;
        Ok(())
    }
}
