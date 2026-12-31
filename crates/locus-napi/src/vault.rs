use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use locus_core::audit::AuditListOptions;
use locus_core::blobs::{BlobListOptions, BlobPutOptions};
use locus_core::db::sql::{sql_exec, sql_query, SqlRow};
use locus_core::memory::{
    MemoryListOptions, MemoryPutInput, MemorySearchOptions, MemoryUpdatePatch,
};
use locus_core::state::checkpoints::CheckpointSaveInput;
use locus_core::state::sessions::{SessionCreateInput, SessionListOptions};
use locus_core::{Locus, LocusError, ReadOnlyLocus, VaultConfig};
use napi::bindgen_prelude::{AsyncTask, Buffer};
use napi_derive::napi;

use crate::tasks::{spawn_task, CoreTask};
use crate::types::{
    decode_sql_params, encode_sql_rows, parse_encryption, JsAuditEntry, JsAuditListOptions,
    JsBlobListOptions, JsBlobPutOptions, JsBlobStat, JsCheckpoint, JsCheckpointSaveInput,
    JsExecResult, JsForkResult, JsMemoryListOptions, JsMemoryPutInput, JsMemoryRecord,
    JsMemorySearchHit, JsMemorySearchOptions, JsMemoryUpdatePatch, JsNamespaceInfo,
    JsNamespaceStats, JsOverviewStats, JsReadOnlyConfig, JsSession, JsSessionCreateInput,
    JsSessionListOptions, JsSqlCell, JsSqlParam, JsTableInfo, JsVaultConfig,
};

fn first_sql_keyword(mut sql: &str) -> &str {
    loop {
        sql = sql
            .trim_start_matches(|c: char| c.is_ascii_whitespace() || matches!(c, ';' | '\u{feff}'));
        if let Some(comment) = sql.strip_prefix("--") {
            sql = comment.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(comment) = sql.strip_prefix("/*") {
            sql = comment.split_once("*/").map_or("", |(_, rest)| rest);
        } else {
            break;
        }
    }
    let end = sql
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(sql.len());
    &sql[..end]
}

fn reject_tx_control(sql: &str) -> Result<(), LocusError> {
    if matches!(
        first_sql_keyword(sql).to_ascii_uppercase().as_str(),
        "BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE"
    ) {
        return Err(LocusError::SqlError(
            "transaction control belongs to sqlBeginTx/sqlCommitTx/sqlRollbackTx".into(),
        ));
    }
    Ok(())
}

/// Ensures no leased SQL transaction is active on this vault while `f` executes.
/// Lock ordering is always `active_tx` -> `db`.
fn with_no_active_tx<T>(
    active_tx: &Mutex<Option<u64>>,
    f: impl FnOnce() -> Result<T, LocusError>,
) -> Result<T, LocusError> {
    let guard = active_tx
        .lock()
        .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
    if guard.is_some() {
        return Err(LocusError::StorageLocked(
            "another SQL transaction is active on this vault".into(),
        ));
    }
    f()
}

fn clear_active_tx(guard: &mut Option<u64>, flag: &AtomicBool) {
    *guard = None;
    flag.store(false, Ordering::Release);
}

fn rollback_best_effort(locus: &Locus, active_tx: &Mutex<Option<u64>>, flag: &AtomicBool) {
    let mut guard = match active_tx.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if guard.is_none() {
        flag.store(false, Ordering::Release);
        return;
    }
    match locus.db_handle() {
        Ok(db) => {
            let mut ended = false;
            let _ = db.with_conn(|conn| {
                if !conn.is_autocommit() {
                    let _ = conn.execute_batch("ROLLBACK");
                }
                ended = conn.is_autocommit();
                Ok(())
            });
            if ended {
                clear_active_tx(&mut guard, flag);
            }
        }
        Err(LocusError::VaultClosed) => {
            clear_active_tx(&mut guard, flag);
        }
        Err(_) => {}
    }
}

fn parse_tx_id(tx_id: i64) -> Result<u64, LocusError> {
    u64::try_from(tx_id).map_err(|_| LocusError::SqlError("invalid transaction id".into()))
}

#[napi]
pub struct NativeVault {
    inner: Option<Arc<Locus>>,
    closed: Arc<AtomicBool>,
    active_tx: Arc<Mutex<Option<u64>>>,
    tx_active_flag: Arc<AtomicBool>,
    next_tx_id: Arc<AtomicU64>,
}

impl Drop for NativeVault {
    fn drop(&mut self) {
        let Some(locus) = self.inner.take() else {
            return;
        };
        if self.closed.load(Ordering::Acquire) && !self.tx_active_flag.load(Ordering::Acquire) {
            return;
        }
        // Always transfer vault ownership off the JS finalizer thread so rollback and
        // last-connection SQLite close/WAL checkpoint never block the event loop.
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        let _ = std::thread::Builder::new()
            .name("locus-vault-drop".into())
            .spawn(move || {
                rollback_best_effort(&locus, &active_tx, &flag);
                drop(locus);
            });
    }
}

fn clone_inner<T>(inner: &Option<Arc<T>>) -> Result<Arc<T>, LocusError> {
    inner.as_ref().cloned().ok_or(LocusError::VaultClosed)
}

#[napi]
impl NativeVault {
    #[napi]
    pub fn open(config: JsVaultConfig) -> AsyncTask<CoreTask<Arc<Locus>, NativeVault>> {
        spawn_task(
            move || {
                let cfg = VaultConfig::try_from(config)?;
                Ok(Arc::new(Locus::open(cfg)?))
            },
            |inner| {
                Ok(NativeVault {
                    inner: Some(inner),
                    closed: Arc::new(AtomicBool::new(false)),
                    active_tx: Arc::new(Mutex::new(None)),
                    tx_active_flag: Arc::new(AtomicBool::new(false)),
                    next_tx_id: Arc::new(AtomicU64::new(1)),
                })
            },
        )
    }

    // --- Memory ---

    #[napi]
    pub fn memory_put(
        &self,
        input: JsMemoryPutInput,
    ) -> AsyncTask<CoreTask<locus_core::memory::MemoryRecord, JsMemoryRecord>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.memory_put(MemoryPutInput::from(input))) },
            |r| Ok(r.into()),
        )
    }

    #[napi]
    pub fn memory_put_many(
        &self,
        inputs: Vec<JsMemoryPutInput>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::memory::MemoryRecord>, Vec<JsMemoryRecord>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let converted = inputs.into_iter().map(MemoryPutInput::from).collect();
                    locus.memory_put_many(converted)
                })
            },
            |records| Ok(records.into_iter().map(JsMemoryRecord::from).collect()),
        )
    }

    #[napi]
    pub fn memory_get(
        &self,
        id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::memory::MemoryRecord>, Option<JsMemoryRecord>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.memory_get(&id)) },
            |opt| Ok(opt.map(JsMemoryRecord::from)),
        )
    }

    #[napi]
    pub fn memory_search(
        &self,
        query: String,
        query_vector: Option<Vec<f64>>,
        opts: JsMemorySearchOptions,
    ) -> AsyncTask<CoreTask<Vec<locus_core::memory::MemorySearchHit>, Vec<JsMemorySearchHit>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let vec_f32 =
                        query_vector.map(|v| v.into_iter().map(|x| x as f32).collect::<Vec<_>>());
                    let options = MemorySearchOptions::from(opts);
                    locus.memory_search(&query, vec_f32.as_deref(), &options)
                })
            },
            |hits| {
                hits.into_iter()
                    .map(JsMemorySearchHit::try_from)
                    .collect::<napi::Result<Vec<_>>>()
            },
        )
    }

    #[napi]
    pub fn memory_list(
        &self,
        opts: JsMemoryListOptions,
    ) -> AsyncTask<CoreTask<Vec<locus_core::memory::MemoryRecord>, Vec<JsMemoryRecord>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let options = MemoryListOptions::from(opts);
                    locus.memory_list(&options)
                })
            },
            |records| Ok(records.into_iter().map(JsMemoryRecord::from).collect()),
        )
    }

    #[napi]
    pub fn memory_update(
        &self,
        id: String,
        patch: JsMemoryUpdatePatch,
    ) -> AsyncTask<CoreTask<locus_core::memory::MemoryRecord, JsMemoryRecord>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    locus.memory_update(&id, MemoryUpdatePatch::from(patch))
                })
            },
            |r| Ok(r.into()),
        )
    }

    #[napi]
    pub fn memory_delete(&self, id: String) -> AsyncTask<CoreTask<bool, bool>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.memory_delete(&id)) },
            Ok,
        )
    }

    // --- Blobs ---

    #[napi]
    pub fn blob_put(
        &self,
        data: Buffer,
        opts: JsBlobPutOptions,
    ) -> AsyncTask<CoreTask<locus_core::blobs::BlobStat, JsBlobStat>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let bytes = data.to_vec();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.blob_put(&bytes, BlobPutOptions::from(opts))) },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn blob_get(&self, id: String) -> AsyncTask<CoreTask<Option<Vec<u8>>, Option<Buffer>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.blob_get(&id)) },
            |opt| Ok(opt.map(Buffer::from)),
        )
    }

    #[napi]
    pub fn blob_stat(
        &self,
        id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::blobs::BlobStat>, Option<JsBlobStat>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.blob_stat(&id)) },
            |opt| Ok(opt.map(JsBlobStat::from)),
        )
    }

    #[napi]
    pub fn blob_list(
        &self,
        opts: Option<JsBlobListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::blobs::BlobStat>, Vec<JsBlobStat>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let options = opts.map(BlobListOptions::from).unwrap_or_default();
                    locus.blob_list(&options)
                })
            },
            |stats| Ok(stats.into_iter().map(JsBlobStat::from).collect()),
        )
    }

    #[napi]
    pub fn blob_delete(&self, id: String) -> AsyncTask<CoreTask<bool, bool>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.blob_delete(&id)) },
            Ok,
        )
    }

    #[napi]
    pub fn blob_gc(&self) -> AsyncTask<CoreTask<usize, u32>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.blob_gc()) },
            |n| Ok(n as u32),
        )
    }

    // --- Sessions ---

    #[napi]
    pub fn session_create(
        &self,
        input: JsSessionCreateInput,
    ) -> AsyncTask<CoreTask<locus_core::state::sessions::Session, JsSession>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let conv = SessionCreateInput::from(input);
                    locus.session_create(&conv)
                })
            },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn session_get(
        &self,
        session_id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::state::sessions::Session>, Option<JsSession>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.session_get(&session_id)) },
            |opt| Ok(opt.map(JsSession::from)),
        )
    }

    #[napi]
    pub fn session_list(
        &self,
        opts: Option<JsSessionListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::sessions::Session>, Vec<JsSession>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let options = opts.map(SessionListOptions::from).unwrap_or_default();
                    locus.session_list(&options)
                })
            },
            |sessions| Ok(sessions.into_iter().map(JsSession::from).collect()),
        )
    }

    // --- Checkpoints ---

    #[napi]
    pub fn checkpoint_save(
        &self,
        session_id: String,
        input: JsCheckpointSaveInput,
    ) -> AsyncTask<CoreTask<locus_core::state::checkpoints::Checkpoint, JsCheckpoint>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let conv = CheckpointSaveInput::from(input);
                    locus.checkpoint_save(&session_id, &conv)
                })
            },
            |c| Ok(c.into()),
        )
    }

    #[napi]
    pub fn checkpoint_load(
        &self,
        session_id: String,
        checkpoint_id: Option<String>,
    ) -> AsyncTask<CoreTask<Option<locus_core::state::checkpoints::Checkpoint>, Option<JsCheckpoint>>>
    {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    locus.checkpoint_load(&session_id, checkpoint_id.as_deref())
                })
            },
            |opt| Ok(opt.map(JsCheckpoint::from)),
        )
    }

    #[napi]
    pub fn checkpoint_list(
        &self,
        session_id: String,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::checkpoints::Checkpoint>, Vec<JsCheckpoint>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.checkpoint_list(&session_id)) },
            |items| Ok(items.into_iter().map(JsCheckpoint::from).collect()),
        )
    }

    #[napi]
    pub fn checkpoint_fork(
        &self,
        checkpoint_id: String,
        title: Option<String>,
    ) -> AsyncTask<CoreTask<locus_core::state::checkpoints::ForkResult, JsForkResult>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.checkpoint_fork(&checkpoint_id, title)) },
            |r| Ok(r.into()),
        )
    }

    // --- SQL ---

    #[napi]
    pub fn sql_query(
        &self,
        sql: String,
        params: Option<Vec<JsSqlParam>>,
    ) -> AsyncTask<CoreTask<Vec<SqlRow>, Vec<Vec<JsSqlCell>>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let decoded = decode_sql_params(params);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.sql_query(&sql, &decoded?)) },
            |rows| Ok(encode_sql_rows(rows)),
        )
    }

    #[napi]
    pub fn sql_exec(
        &self,
        sql: String,
        params: Option<Vec<JsSqlParam>>,
    ) -> AsyncTask<CoreTask<locus_core::db::sql::ExecResult, JsExecResult>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let decoded = decode_sql_params(params);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.sql_exec(&sql, &decoded?)) },
            |r| Ok(r.into()),
        )
    }

    #[napi]
    pub fn sql_begin_tx(&self) -> AsyncTask<CoreTask<u64, i64>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        let next_tx_id = Arc::clone(&self.next_tx_id);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let db = locus.db_handle()?;
                let mut guard = active_tx
                    .lock()
                    .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
                if guard.is_some() {
                    return Err(LocusError::StorageLocked(
                        "another SQL transaction is already active".into(),
                    ));
                }
                db.with_conn(|conn| Ok(conn.execute_batch("BEGIN IMMEDIATE")?))?;
                let id = next_tx_id.fetch_add(1, Ordering::Relaxed);
                *guard = Some(id);
                flag.store(true, Ordering::Release);
                Ok(id)
            },
            |id| Ok(id as i64),
        )
    }

    #[napi]
    pub fn sql_tx_query(
        &self,
        tx_id: i64,
        sql: String,
        params: Option<Vec<JsSqlParam>>,
    ) -> AsyncTask<CoreTask<Vec<SqlRow>, Vec<Vec<JsSqlCell>>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        let decoded = decode_sql_params(params);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let expected = parse_tx_id(tx_id)?;
                reject_tx_control(&sql)?;
                let params = decoded?;
                let mut guard = active_tx
                    .lock()
                    .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
                if *guard != Some(expected) {
                    return Err(LocusError::SqlError("no matching active transaction".into()));
                }
                let db = locus.db_handle()?;
                let mut ended = false;
                let res = db.with_conn(|conn| {
                    if conn.is_autocommit() {
                        ended = true;
                        return Err(LocusError::SqlError(
                            "transaction already rolled back".into(),
                        ));
                    }
                    let rows = sql_query(conn, &sql, &params);
                    ended = conn.is_autocommit();
                    rows
                });
                if ended {
                    clear_active_tx(&mut guard, &flag);
                }
                res
            },
            |rows| Ok(encode_sql_rows(rows)),
        )
    }

    #[napi]
    pub fn sql_tx_exec(
        &self,
        tx_id: i64,
        sql: String,
        params: Option<Vec<JsSqlParam>>,
    ) -> AsyncTask<CoreTask<locus_core::db::sql::ExecResult, JsExecResult>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        let decoded = decode_sql_params(params);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let expected = parse_tx_id(tx_id)?;
                reject_tx_control(&sql)?;
                let params = decoded?;
                let mut guard = active_tx
                    .lock()
                    .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
                if *guard != Some(expected) {
                    return Err(LocusError::SqlError("no matching active transaction".into()));
                }
                let db = locus.db_handle()?;
                let mut ended = false;
                let res = db.with_conn(|conn| {
                    if conn.is_autocommit() {
                        ended = true;
                        return Err(LocusError::SqlError(
                            "transaction already rolled back".into(),
                        ));
                    }
                    let exec_res = sql_exec(conn, &sql, &params);
                    ended = conn.is_autocommit();
                    exec_res
                });
                if ended {
                    clear_active_tx(&mut guard, &flag);
                }
                res
            },
            |r| Ok(r.into()),
        )
    }

    #[napi]
    pub fn sql_commit_tx(&self, tx_id: i64) -> AsyncTask<CoreTask<(), ()>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let expected = parse_tx_id(tx_id)?;
                let mut guard = active_tx
                    .lock()
                    .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
                if *guard != Some(expected) {
                    return Err(LocusError::SqlError("no matching active transaction".into()));
                }
                let db = locus.db_handle()?;
                let mut ended = false;
                let result = db.with_conn(|conn| {
                    if conn.is_autocommit() {
                        ended = true;
                        return Err(LocusError::SqlError(
                            "transaction already rolled back".into(),
                        ));
                    }
                    let commit_res = conn.execute_batch("COMMIT");
                    ended = conn.is_autocommit();
                    commit_res.map_err(LocusError::from)
                });
                // Keep transaction ownership if SQLite left the transaction open after COMMIT failed.
                if ended {
                    clear_active_tx(&mut guard, &flag);
                }
                result
            },
            Ok,
        )
    }

    #[napi]
    pub fn sql_rollback_tx(&self, tx_id: i64) -> AsyncTask<CoreTask<(), ()>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let expected = parse_tx_id(tx_id)?;
                let mut guard = active_tx
                    .lock()
                    .map_err(|_| LocusError::StorageLocked("transaction mutex poisoned".into()))?;
                if *guard != Some(expected) {
                    return Err(LocusError::SqlError("no matching active transaction".into()));
                }
                let mut ended = false;
                let result = match locus.db_handle() {
                    Ok(db) => db.with_conn(|conn| {
                        let rb_res = if !conn.is_autocommit() {
                            conn.execute_batch("ROLLBACK")
                        } else {
                            Ok(())
                        };
                        ended = conn.is_autocommit();
                        rb_res.map_err(LocusError::from)
                    }),
                    Err(LocusError::VaultClosed) => {
                        ended = true;
                        Err(LocusError::VaultClosed)
                    }
                    Err(err) => Err(err),
                };
                if ended {
                    clear_active_tx(&mut guard, &flag);
                }
                result
            },
            Ok,
        )
    }

    // --- Namespaces ---

    #[napi]
    pub fn namespaces_list(
        &self,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::namespaces::NamespaceInfo>, Vec<JsNamespaceInfo>>>
    {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.namespaces_list()) },
            |items| Ok(items.into_iter().map(JsNamespaceInfo::from).collect()),
        )
    }

    #[napi]
    pub fn namespace_stats(
        &self,
        name: String,
    ) -> AsyncTask<CoreTask<locus_core::state::namespaces::NamespaceStats, JsNamespaceStats>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.namespace_stats(&name)) },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn namespace_delete(&self, name: String) -> AsyncTask<CoreTask<(), ()>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.namespace_delete(&name)) },
            Ok,
        )
    }

    // --- Audit & Inspection ---

    #[napi]
    pub fn audit_list(
        &self,
        opts: Option<JsAuditListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::audit::AuditEntry>, Vec<JsAuditEntry>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                with_no_active_tx(&active_tx, || {
                    let options = opts.map(AuditListOptions::from).unwrap_or_default();
                    locus.audit_list(&options)
                })
            },
            |items| Ok(items.into_iter().map(JsAuditEntry::from).collect()),
        )
    }

    #[napi]
    pub fn overview(&self) -> AsyncTask<CoreTask<locus_core::OverviewStats, JsOverviewStats>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.overview_stats()) },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn tables(&self) -> AsyncTask<CoreTask<Vec<locus_core::TableInfo>, Vec<JsTableInfo>>> {
        let locus = self.inner.clone();
        let active_tx = Arc::clone(&self.active_tx);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; with_no_active_tx(&active_tx, || locus.list_tables()) },
            |items| Ok(items.into_iter().map(JsTableInfo::from).collect()),
        )
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<CoreTask<(), ()>> {
        let locus = self.inner.clone();
        let closed = Arc::clone(&self.closed);
        let active_tx = Arc::clone(&self.active_tx);
        let flag = Arc::clone(&self.tx_active_flag);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                rollback_best_effort(&locus, &active_tx, &flag);
                let res = locus.close();
                if res.is_ok() {
                    closed.store(true, Ordering::Release);
                }
                res
            },
            Ok,
        )
    }
}

#[napi]
pub struct NativeReadOnlyVault {
    inner: Option<Arc<ReadOnlyLocus>>,
    closed: Arc<AtomicBool>,
}

impl Drop for NativeReadOnlyVault {
    fn drop(&mut self) {
        let Some(locus) = self.inner.take() else {
            return;
        };
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("locus-ro-drop".into())
            .spawn(move || drop(locus));
    }
}

#[napi]
impl NativeReadOnlyVault {
    #[napi]
    pub fn open(
        config: JsReadOnlyConfig,
    ) -> AsyncTask<CoreTask<Arc<ReadOnlyLocus>, NativeReadOnlyVault>> {
        spawn_task(
            move || {
                let encryption =
                    parse_encryption(config.encryption.as_deref(), config.key_hex.as_deref())?;
                Ok(Arc::new(ReadOnlyLocus::open(&config.path, encryption)?))
            },
            |inner| {
                Ok(NativeReadOnlyVault {
                    inner: Some(inner),
                    closed: Arc::new(AtomicBool::new(false)),
                })
            },
        )
    }

    #[napi]
    pub fn overview(&self) -> AsyncTask<CoreTask<locus_core::OverviewStats, JsOverviewStats>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                locus.overview_stats()
            },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn tables(&self) -> AsyncTask<CoreTask<Vec<locus_core::TableInfo>, Vec<JsTableInfo>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.list_tables() },
            |items| Ok(items.into_iter().map(JsTableInfo::from).collect()),
        )
    }

    #[napi]
    pub fn sql_query(
        &self,
        sql: String,
        params: Option<Vec<JsSqlParam>>,
    ) -> AsyncTask<CoreTask<Vec<SqlRow>, Vec<Vec<JsSqlCell>>>> {
        let locus = self.inner.clone();
        let decoded = decode_sql_params(params);
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.sql_query(&sql, &decoded?) },
            |rows| Ok(encode_sql_rows(rows)),
        )
    }

    #[napi]
    pub fn memory_get(
        &self,
        id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::memory::MemoryRecord>, Option<JsMemoryRecord>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.memory_get(&id) },
            |opt| Ok(opt.map(JsMemoryRecord::from)),
        )
    }

    #[napi]
    pub fn memory_list(
        &self,
        opts: JsMemoryListOptions,
    ) -> AsyncTask<CoreTask<Vec<locus_core::memory::MemoryRecord>, Vec<JsMemoryRecord>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let options = MemoryListOptions::from(opts);
                locus.memory_list(&options)
            },
            |records| Ok(records.into_iter().map(JsMemoryRecord::from).collect()),
        )
    }

    #[napi]
    pub fn memory_search(
        &self,
        query: String,
        query_vector: Option<Vec<f64>>,
        opts: JsMemorySearchOptions,
    ) -> AsyncTask<CoreTask<Vec<locus_core::memory::MemorySearchHit>, Vec<JsMemorySearchHit>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let vec_f32 =
                    query_vector.map(|v| v.into_iter().map(|x| x as f32).collect::<Vec<_>>());
                let options = MemorySearchOptions::from(opts);
                locus.memory_search(&query, vec_f32.as_deref(), &options)
            },
            |hits| {
                hits.into_iter()
                    .map(JsMemorySearchHit::try_from)
                    .collect::<napi::Result<Vec<_>>>()
            },
        )
    }

    #[napi]
    pub fn blob_get(&self, id: String) -> AsyncTask<CoreTask<Option<Vec<u8>>, Option<Buffer>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.blob_get(&id) },
            |opt| Ok(opt.map(Buffer::from)),
        )
    }

    #[napi]
    pub fn blob_stat(
        &self,
        id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::blobs::BlobStat>, Option<JsBlobStat>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.blob_stat(&id) },
            |opt| Ok(opt.map(JsBlobStat::from)),
        )
    }

    #[napi]
    pub fn blob_list(
        &self,
        opts: Option<JsBlobListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::blobs::BlobStat>, Vec<JsBlobStat>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let options = opts.map(BlobListOptions::from).unwrap_or_default();
                locus.blob_list(&options)
            },
            |stats| Ok(stats.into_iter().map(JsBlobStat::from).collect()),
        )
    }

    #[napi]
    pub fn session_get(
        &self,
        session_id: String,
    ) -> AsyncTask<CoreTask<Option<locus_core::state::sessions::Session>, Option<JsSession>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.session_get(&session_id) },
            |opt| Ok(opt.map(JsSession::from)),
        )
    }

    #[napi]
    pub fn session_list(
        &self,
        opts: Option<JsSessionListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::sessions::Session>, Vec<JsSession>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let options = opts.map(SessionListOptions::from).unwrap_or_default();
                locus.session_list(&options)
            },
            |sessions| Ok(sessions.into_iter().map(JsSession::from).collect()),
        )
    }

    #[napi]
    pub fn checkpoint_load(
        &self,
        session_id: String,
        checkpoint_id: Option<String>,
    ) -> AsyncTask<CoreTask<Option<locus_core::state::checkpoints::Checkpoint>, Option<JsCheckpoint>>>
    {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.checkpoint_load(&session_id, checkpoint_id.as_deref()) },
            |opt| Ok(opt.map(JsCheckpoint::from)),
        )
    }

    #[napi]
    pub fn checkpoint_list(
        &self,
        session_id: String,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::checkpoints::Checkpoint>, Vec<JsCheckpoint>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.checkpoint_list(&session_id) },
            |items| Ok(items.into_iter().map(JsCheckpoint::from).collect()),
        )
    }

    #[napi]
    pub fn namespaces_list(
        &self,
    ) -> AsyncTask<CoreTask<Vec<locus_core::state::namespaces::NamespaceInfo>, Vec<JsNamespaceInfo>>>
    {
        let locus = self.inner.clone();
        spawn_task(
            move || { let locus = clone_inner(&locus)?; locus.namespaces_list() },
            |items| Ok(items.into_iter().map(JsNamespaceInfo::from).collect()),
        )
    }

    #[napi]
    pub fn namespace_stats(
        &self,
        name: String,
    ) -> AsyncTask<CoreTask<locus_core::state::namespaces::NamespaceStats, JsNamespaceStats>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                locus.namespace_stats(&name)
            },
            |s| Ok(s.into()),
        )
    }

    #[napi]
    pub fn audit_list(
        &self,
        opts: Option<JsAuditListOptions>,
    ) -> AsyncTask<CoreTask<Vec<locus_core::audit::AuditEntry>, Vec<JsAuditEntry>>> {
        let locus = self.inner.clone();
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let options = opts.map(AuditListOptions::from).unwrap_or_default();
                locus.audit_list(&options)
            },
            |items| Ok(items.into_iter().map(JsAuditEntry::from).collect()),
        )
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<CoreTask<(), ()>> {
        let locus = self.inner.clone();
        let closed = Arc::clone(&self.closed);
        spawn_task(
            move || {
                let locus = clone_inner(&locus)?;
                let res = locus.close();
                if res.is_ok() {
                    closed.store(true, Ordering::Release);
                }
                res
            },
            Ok,
        )
    }
}
