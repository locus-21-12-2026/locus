//! Local audit recording and ID-based event polling.
use std::sync::Arc;

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::{db::DbHandle, AuditEvent, AuditSink, LocusError};

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AuditEntry {
    pub id: i64,
    pub namespace: Option<String>,
    pub operation: String,
    pub target_id: Option<String>,
    pub detail_json: String,
    pub duration_ms: Option<f64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct AuditListOptions {
    pub namespace: Option<String>,
    pub operation: Option<String>,
    /// Defaults to 100 and is capped at 1000.
    pub limit: Option<usize>,
    /// Exclusive cursor. Supplying it switches to oldest-first polling.
    pub after_id: Option<i64>,
}

/// Use the caller's connection so the event commits or rolls back with its operation.
pub fn insert_audit_event(conn: &Connection, event: &AuditEvent) -> Result<i64, LocusError> {
    Ok(conn.query_row(
        "INSERT INTO audit_log(namespace, operation, target_id, detail_json, duration_ms, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) RETURNING id",
        params![event.namespace, event.operation, event.target_id, event.detail_json,
                event.duration_ms, event.created_at],
        |row| row.get(0),
    )?)
}

/// Recording acquires the writer lock. Inside with_conn or with_tx use
/// [insert_audit_event] directly to avoid re-entering that lock.
pub struct SqliteAuditSink {
    db: Arc<DbHandle>,
}

impl SqliteAuditSink {
    pub fn new(db: Arc<DbHandle>) -> Self {
        Self { db }
    }
}

impl AuditSink for SqliteAuditSink {
    fn record(&self, event: &AuditEvent) -> Result<(), LocusError> {
        self.db
            .with_conn(|conn| insert_audit_event(conn, event).map(|_| ()))
    }
}

pub fn list_audit_entries(
    conn: &Connection,
    opts: &AuditListOptions,
) -> Result<Vec<AuditEntry>, LocusError> {
    let limit = opts.limit.unwrap_or(100).min(1000);
    // Keep the cursor predicate directly on the primary key for a range seek.
    let mut sql = String::from(
        "SELECT id, namespace, operation, target_id, detail_json, duration_ms, created_at
         FROM audit_log
         WHERE (?1 IS NULL OR namespace = ?1) AND (?2 IS NULL OR operation = ?2)",
    );
    sql.push_str(if opts.after_id.is_some() {
        " AND id > ?4 ORDER BY id ASC LIMIT ?3"
    } else {
        " ORDER BY id DESC LIMIT ?3"
    });
    let mut stmt = conn.prepare_cached(&sql)?;
    let mut rows = match opts.after_id {
        Some(cursor) => stmt.query(params![opts.namespace, opts.operation, limit, cursor])?,
        None => stmt.query(params![opts.namespace, opts.operation, limit])?,
    };
    let mut entries = Vec::new();
    while let Some(row) = rows.next()? {
        entries.push(AuditEntry {
            id: row.get(0)?,
            namespace: row.get(1)?,
            operation: row.get(2)?,
            target_id: row.get(3)?,
            detail_json: row.get(4)?,
            duration_ms: row.get(5)?,
            created_at: row.get(6)?,
        });
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::migrations::MIGRATIONS, EncryptionMode, NoopAuditSink};

    fn setup() -> Result<Arc<DbHandle>, LocusError> {
        let db = Arc::new(DbHandle::open_in_memory(EncryptionMode::Key([42; 32]))?);
        db.apply_migrations(MIGRATIONS)?;
        Ok(db)
    }

    fn event() -> AuditEvent {
        AuditEvent {
            namespace: Some("work".into()),
            operation: "memory.put".into(),
            target_id: Some("m1".into()),
            detail_json: r#"{"count":1}"#.into(),
            duration_ms: Some(1.25),
            created_at: 1700000000000,
        }
    }

    fn ids(c: &Connection, opts: &AuditListOptions) -> Result<Vec<i64>, LocusError> {
        Ok(list_audit_entries(c, opts)?
            .into_iter()
            .map(|e| e.id)
            .collect())
    }

    #[test]
    fn sink_round_trip_and_noop() -> Result<(), LocusError> {
        let db = setup()?;
        let e = event();
        NoopAuditSink.record(&e)?;
        let opts = AuditListOptions::default();
        assert!(db.with_conn(|c| ids(c, &opts))?.is_empty());
        let sink: Box<dyn AuditSink> = Box::new(SqliteAuditSink::new(db.clone()));
        sink.record(&e)?;
        sink.record(&e)?;
        let entries = db.with_conn(|c| list_audit_entries(c, &opts))?;
        assert_eq!(entries.len(), 2);
        assert!(entries[0].id > entries[1].id);
        assert_eq!(
            entries[1],
            AuditEntry {
                id: 1,
                namespace: e.namespace,
                operation: e.operation,
                target_id: e.target_id,
                detail_json: e.detail_json,
                duration_ms: e.duration_ms,
                created_at: e.created_at
            }
        );
        db.close()?;
        assert!(matches!(
            sink.record(&event()),
            Err(LocusError::VaultClosed)
        ));
        Ok(())
    }

    #[test]
    fn direct_insert_rolls_back_with_transaction() -> Result<(), LocusError> {
        let db = setup()?;
        let result: Result<(), _> = db.with_tx(|tx| {
            let id = insert_audit_event(tx, &event())?;
            assert_eq!(ids(tx, &Default::default())?, [id]);
            Err(LocusError::SqlError("cancel".into()))
        });
        assert!(matches!(result,Err(LocusError::SqlError(msg)) if msg=="cancel"));
        assert!(db.with_conn(|c| ids(c, &Default::default()))?.is_empty());
        Ok(())
    }

    #[test]
    fn filters_combine_with_cursor() -> Result<(), LocusError> {
        setup()?.with_conn(|c| {
            let mut e = event();
            insert_audit_event(c, &e)?;
            e.operation = "memory.get".into();
            insert_audit_event(c, &e)?;
            e.namespace = None;
            insert_audit_event(c, &e)?;
            let mut opts = AuditListOptions {
                operation: Some(e.operation),
                ..Default::default()
            };
            assert_eq!(ids(c, &opts)?, [3, 2]);
            opts.namespace = Some("work".into());
            assert_eq!(ids(c, &opts)?, [2]);
            opts.operation = None;
            assert_eq!(ids(c, &opts)?, [2, 1]);
            opts.after_id = Some(1);
            assert_eq!(ids(c, &opts)?, [2]);
            opts.namespace = Some("' OR 1=1 --".into());
            assert!(ids(c, &opts)?.is_empty());
            Ok(())
        })
    }

    #[test]
    fn cursor_pages_and_limits() -> Result<(), LocusError> {
        setup()?.with_tx(|tx| {
            let e = event();
            let expected = (0..1001)
                .map(|_| insert_audit_event(tx, &e))
                .collect::<Result<Vec<_>, _>>()?;
            let mut opts = AuditListOptions::default();
            assert_eq!(
                ids(tx, &opts)?,
                expected.iter().rev().take(100).copied().collect::<Vec<_>>()
            );
            opts.limit = Some(usize::MAX);
            opts.after_id = Some(0);
            let first = ids(tx, &opts)?;
            assert_eq!(first, expected[..1000]);
            opts.after_id = first.last().copied();
            assert_eq!(ids(tx, &opts)?, expected[1000..]);
            opts.after_id = expected.last().copied();
            assert!(ids(tx, &opts)?.is_empty());
            Ok(())
        })
    }
}
