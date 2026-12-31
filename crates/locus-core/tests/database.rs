//! Exercise the public database APIs together against encrypted, on-disk vaults.
use std::path::Path;

use locus_core::{
    audit::{insert_audit_event, list_audit_entries, AuditListOptions},
    db::{
        bootstrap::ensure_meta,
        migrations::MIGRATIONS,
        sql::{sql_exec, SqlValue::Text},
        DbHandle, ReadOnlyDb,
    },
    hlc::HlcClock,
    state::{
        namespaces::{delete_namespace, ensure_namespace, list_namespaces, namespace_stats},
        sessions::{create_session, get_session, SessionCreateInput},
    },
    AuditEvent, EncryptionMode, LocusError, Quantization,
};

const KEY: EncryptionMode = EncryptionMode::Key([42; 32]);
const NS: &str = "writer's workspace";

fn open(path: &Path) -> Result<DbHandle, LocusError> {
    let db = DbHandle::open(path, KEY)?;
    db.apply_migrations(MIGRATIONS)?;
    Ok(db)
}

#[test]
fn namespace_deletion_preserves_audit_history_across_reopen() -> Result<(), LocusError> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("vault.db");
    let db = open(&path)?;
    let meta = db.with_conn(ensure_meta)?;
    let device = &meta.device_id;
    let clock = HlcClock::new(device)?;
    let session = db.with_conn(|conn| {
        ensure_namespace(conn, &clock, device, NS, Quantization::Binary)?;
        create_session(
            conn,
            &clock,
            device,
            &SessionCreateInput {
                namespace: NS.into(),
                ..Default::default()
            },
            Quantization::Int8,
        )
    })?;
    let opts = AuditListOptions {
        namespace: Some(NS.into()),
        ..Default::default()
    };
    let reader = ReadOnlyDb::open(&path, KEY)?;
    let cursor = reader.with_conn(|conn| {
        let stats = namespace_stats(conn, NS)?;
        assert_eq!(stats.session_count, 1);
        assert_eq!(stats.quantization, Quantization::Binary);
        let events = list_audit_entries(conn, &opts)?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].target_id.as_ref(), Some(&session.id));
        Ok(events[0].id)
    })?;
    db.with_conn(|conn| delete_namespace(conn, &clock, device, NS))?;
    reader.with_conn(|conn| {
        assert!(get_session(conn, &session.id)?.is_none());
        assert!(list_namespaces(conn)?.iter().all(|ns| ns.name != NS));
        let tail = list_audit_entries(
            conn,
            &AuditListOptions {
                after_id: Some(cursor),
                ..opts.clone()
            },
        )?;
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0].operation, "namespace.delete");
        assert_eq!(tail[0].target_id.as_deref(), Some(NS));
        Ok(())
    })?;
    reader.close()?;
    db.close()?;

    let reopened = open(&path)?;
    assert_eq!(reopened.with_conn(ensure_meta)?, meta);
    reopened.with_conn(|conn| {
        let events = list_audit_entries(conn, &opts)?;
        assert_eq!(events.len(), 2);
        assert_eq!(events[1].id, cursor);
        assert!(matches!(
            namespace_stats(conn, NS),
            Err(LocusError::NamespaceNotFound(_))
        ));
        Ok(())
    })
}

#[test]
fn failed_write_rolls_back_developer_data_and_audit_together() -> Result<(), LocusError> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("vault.db");
    let db = open(&path)?;
    db.sql_exec("CREATE TABLE notes (label TEXT UNIQUE)", &[])?;
    let reader = ReadOnlyDb::open(&path, KEY)?;
    let write = |label: &str| {
        db.with_tx(|tx| {
            insert_audit_event(
                tx,
                &AuditEvent {
                    namespace: None,
                    operation: "note.add".into(),
                    target_id: Some(label.into()),
                    detail_json: "{}".into(),
                    duration_ms: None,
                    created_at: 1,
                },
            )?;
            sql_exec(tx, "INSERT INTO notes VALUES (?1)", &[Text(label.into())])?;
            Ok(())
        })
    };
    write(NS)?;
    // The unique constraint fails after the second audit row has been inserted.
    assert!(matches!(write(NS), Err(LocusError::SqlError(_))));
    write("next")?;
    let rows = reader.sql_query("SELECT label FROM notes ORDER BY rowid", &[])?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["label"], Text(NS.into()));
    let events = reader.with_conn(|conn| list_audit_entries(conn, &Default::default()))?;
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].target_id.as_deref(), Some("next"));
    assert_eq!(events[1].target_id.as_deref(), Some(NS));
    Ok(())
}
