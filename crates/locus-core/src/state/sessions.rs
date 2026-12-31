//! Session storage and shared transactional state helpers.
use super::namespaces::{ensure_namespace, get_namespace};
use crate::{
    audit::insert_audit_event,
    hlc::{generate_id, parse_hlc, HlcClock},
    AuditEvent, LocusError, Quantization,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Session {
    pub id: String,
    pub namespace: String,
    pub title: Option<String>,
    pub metadata_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}
#[derive(Debug, Serialize, Default)]
pub struct SessionCreateInput {
    pub id: Option<String>,
    pub namespace: String,
    pub title: Option<String>,
    pub metadata_json: Option<String>,
}
#[derive(Debug, Serialize, Default)]
pub struct SessionListOptions {
    pub namespace: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}
fn session(row: &Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get("id")?,
        namespace: row.get("namespace")?,
        title: row.get("title")?,
        metadata_json: row.get("metadata_json")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}
pub(super) fn validate_json(value: &str) -> Result<(), LocusError> {
    serde_json::from_str::<serde_json::Value>(value)
        .map(|_| ())
        .map_err(|e| LocusError::SqlError(format!("Invalid JSON: {e}")))
}
pub(super) fn audit(
    tx: &Transaction<'_>,
    namespace: &str,
    operation: &str,
    id: &str,
    created_at: i64,
) -> Result<(), LocusError> {
    insert_audit_event(
        tx,
        &AuditEvent {
            namespace: Some(namespace.into()),
            operation: operation.into(),
            target_id: Some(id.into()),
            detail_json: "{}".into(),
            duration_ms: None,
            created_at,
        },
    )?;
    Ok(())
}

pub fn create_session(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    input: &SessionCreateInput,
    default_quantization: Quantization,
) -> Result<Session, LocusError> {
    create_session_with_audit(conn, hlc, device_id, input, default_quantization, true)
}

pub(crate) fn create_session_with_audit(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    input: &SessionCreateInput,
    default_quantization: Quantization,
    audit_enabled: bool,
) -> Result<Session, LocusError> {
    if let Some(id) = &input.id {
        if id.trim().is_empty() {
            return Err(LocusError::SqlError("Empty session ID".into()));
        }
        if conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?1)",
            [id],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(LocusError::SqlError("Session ID already exists".into()));
        }
    }
    if let Some(json) = &input.metadata_json {
        validate_json(json)?;
    }
    // ensure_namespace owns its transaction. Recheck liveness under the write lock.
    ensure_namespace(conn, hlc, device_id, &input.namespace, default_quantization)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if get_namespace(&tx, &input.namespace)?.is_none() {
        return Err(LocusError::NamespaceNotFound(input.namespace.clone()));
    }
    let result = insert_session(&tx, hlc, device_id, input, audit_enabled)?;
    tx.commit()?;
    Ok(result)
}
pub(super) fn insert_session(
    tx: &Transaction<'_>,
    hlc: &HlcClock,
    device_id: &str,
    input: &SessionCreateInput,
    audit_enabled: bool,
) -> Result<Session, LocusError> {
    let id = match &input.id {
        Some(id) => id.clone(),
        None => generate_id()?,
    };
    let stamp = hlc.tick();
    let ms = parse_hlc(&stamp)?.ms;
    let result = tx.query_row(
        "INSERT INTO sessions(id,namespace,title,metadata_json,created_at,updated_at,hlc,device_id)
 VALUES (?1,?2,?3,?4,?5,?5,?6,?7) RETURNING *",
        params![
            id,
            input.namespace,
            input.title,
            input.metadata_json.as_deref().unwrap_or("{}"),
            ms,
            stamp,
            device_id
        ],
        session,
    )?;
    if audit_enabled {
        audit(
            tx,
            &result.namespace,
            "session.create",
            &result.id,
            result.created_at,
        )?;
    }
    Ok(result)
}

pub fn get_session(conn: &Connection, session_id: &str) -> Result<Option<Session>, LocusError> {
    Ok(conn
        .query_row(
            "SELECT * FROM sessions WHERE id=?1 AND deleted_at IS NULL",
            [session_id],
            session,
        )
        .optional()?)
}
pub fn list_sessions(
    conn: &Connection,
    opts: &SessionListOptions,
) -> Result<Vec<Session>, LocusError> {
    let mut stmt = conn.prepare(
        "SELECT * FROM sessions WHERE deleted_at IS NULL AND (?1 IS NULL OR namespace=?1)
 ORDER BY updated_at DESC,created_at DESC,hlc DESC,id DESC LIMIT COALESCE(?2,-1) OFFSET ?3",
    )?;
    let rows = stmt.query_map(
        params![opts.namespace, opts.limit, opts.offset.unwrap_or(0)],
        session,
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::{
        db::migrations::{run_migrations, MIGRATIONS},
        init_extensions,
    };

    pub(crate) fn setup() -> (Connection, HlcClock) {
        init_extensions();
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("PRAGMA foreign_keys=ON").unwrap();
        run_migrations(&mut c, MIGRATIONS).unwrap();
        (c, HlcClock::new("dev").unwrap())
    }

    pub(crate) fn create(c: &Connection, h: &HlcClock, ns: &str, id: Option<&str>) -> Session {
        create_session(
            c,
            h,
            "dev",
            &SessionCreateInput {
                namespace: ns.into(),
                id: id.map(String::from),
                ..Default::default()
            },
            Quantization::Int8,
        )
        .unwrap()
    }

    #[test]
    fn ids_lookup_and_pagination() {
        let (c, h) = setup();
        assert_eq!(get_session(&c, "missing").unwrap(), None);
        let a = create(&c, &h, "work", None);
        assert_eq!(a.id.len(), 36);
        assert_eq!(&a.id[14..15], "7");
        assert_eq!(a.metadata_json, "{}");
        let b = create(&c, &h, "work", Some("custom"));
        assert_eq!(get_session(&c, "custom").unwrap().as_ref(), Some(&b));
        let other = create(&c, &h, "other", None);
        assert_eq!(
            list_sessions(&c, &Default::default()).unwrap(),
            vec![other, b, a.clone()]
        );
        assert_eq!(
            list_sessions(
                &c,
                &SessionListOptions {
                    namespace: Some("work".into()),
                    offset: Some(1),
                    limit: Some(1)
                }
            )
            .unwrap(),
            vec![a]
        );
        c.execute("UPDATE sessions SET deleted_at=1 WHERE id='custom'", [])
            .unwrap();
        assert_eq!(get_session(&c, "custom").unwrap(), None);
        assert_eq!(list_sessions(&c, &Default::default()).unwrap().len(), 2);
    }

    #[test]
    fn invalid_input_does_not_create_namespace() {
        let (c, h) = setup();
        for (id, json) in [(" ", "{}"), ("ok", "{")] {
            let input = SessionCreateInput {
                id: Some(id.into()),
                namespace: "unused".into(),
                metadata_json: Some(json.into()),
                title: None,
            };
            assert!(matches!(
                create_session(&c, &h, "dev", &input, Quantization::Int8),
                Err(LocusError::SqlError(_))
            ));
        }
        assert!(get_namespace(&c, "unused").unwrap().is_none());
    }
}
