//! Immutable snapshots and transactional forks.
use super::{
    namespaces::get_namespace,
    sessions::{audit, get_session, insert_session, validate_json, Session, SessionCreateInput},
};
use crate::{
    hlc::{generate_id, parse_hlc, HlcClock},
    LocusError,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;

#[derive(Debug, Serialize, PartialEq)]
pub struct Checkpoint {
    pub id: String,
    pub session_id: String,
    pub parent_cp_id: Option<String>,
    pub namespace: String,
    pub step: i64,
    pub state_json: String,
    pub created_at: i64,
}
#[derive(Debug, Serialize)]
pub struct CheckpointSaveInput {
    pub step: i64,
    pub state_json: String,
    pub parent_cp_id: Option<String>,
}
#[derive(Debug, Serialize)]
pub struct ForkResult {
    pub session: Session,
    pub checkpoint: Checkpoint,
}

fn checkpoint(r: &Row<'_>) -> rusqlite::Result<Checkpoint> {
    Ok(Checkpoint {
        id: r.get("id")?,
        session_id: r.get("session_id")?,
        parent_cp_id: r.get("parent_cp_id")?,
        namespace: r.get("namespace")?,
        step: r.get("step")?,
        state_json: r.get("state_json")?,
        created_at: r.get("created_at")?,
    })
}

pub fn load_checkpoint(
    conn: &Connection,
    session_id: &str,
    checkpoint_id: Option<&str>,
) -> Result<Option<Checkpoint>, LocusError> {
    Ok(conn
        .query_row(
            "SELECT * FROM checkpoints WHERE session_id=?1 AND deleted_at IS NULL
         AND (?2 IS NULL OR id=?2)
 ORDER BY step DESC,created_at DESC,hlc DESC,id DESC LIMIT 1",
            params![session_id, checkpoint_id],
            checkpoint,
        )
        .optional()?)
}
pub fn list_checkpoints(
    conn: &Connection,
    session_id: &str,
) -> Result<Vec<Checkpoint>, LocusError> {
    let mut stmt=conn.prepare("SELECT * FROM checkpoints WHERE session_id=?1 AND deleted_at IS NULL ORDER BY step,created_at,hlc,id")?;
    let rows = stmt.query_map([session_id], checkpoint)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn save_checkpoint(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    session_id: &str,
    input: &CheckpointSaveInput,
) -> Result<Checkpoint, LocusError> {
    save_checkpoint_with_audit(conn, hlc, device_id, session_id, input, true)
}

pub(crate) fn save_checkpoint_with_audit(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    session_id: &str,
    input: &CheckpointSaveInput,
    audit_enabled: bool,
) -> Result<Checkpoint, LocusError> {
    validate_json(&input.state_json)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let session = get_session(&tx, session_id)?
        .ok_or_else(|| LocusError::SqlError("Session not found".into()))?;
    if let Some(parent) = &input.parent_cp_id {
        let live: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM checkpoints WHERE id=?1
             AND namespace=?2 AND deleted_at IS NULL)",
            params![parent, session.namespace],
            |r| r.get(0),
        )?;
        if !live {
            return Err(LocusError::SqlError(
                "Parent checkpoint not found in namespace".into(),
            ));
        }
    }
    let cp = insert_checkpoint(&tx, hlc, device_id, &session, input, audit_enabled)?;
    tx.commit()?;
    Ok(cp)
}

fn insert_checkpoint(
    tx: &Transaction<'_>,
    hlc: &HlcClock,
    device_id: &str,
    session: &Session,
    input: &CheckpointSaveInput,
    audit_enabled: bool,
) -> Result<Checkpoint, LocusError> {
    let stamp = hlc.tick();
    let ms = parse_hlc(&stamp)?.ms;
    let cp = tx.query_row(
        "INSERT INTO checkpoints(id,session_id,parent_cp_id,namespace,
         step,state_json,created_at,hlc,device_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) RETURNING *",
        params![
            generate_id()?,
            session.id,
            input.parent_cp_id,
            session.namespace,
            input.step,
            input.state_json,
            ms,
            stamp,
            device_id,
        ],
        checkpoint,
    )?;
    tx.execute(
        "UPDATE sessions SET updated_at=max(updated_at+1,?1),hlc=?2,device_id=?3 WHERE id=?4",
        params![ms, hlc.tick(), device_id, session.id],
    )?;
    if audit_enabled {
        audit(tx, &cp.namespace, "checkpoint.save", &cp.id, cp.created_at)?;
    }
    Ok(cp)
}

pub fn fork_checkpoint(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    checkpoint_id: &str,
    title: Option<String>,
) -> Result<ForkResult, LocusError> {
    fork_checkpoint_with_audit(conn, hlc, device_id, checkpoint_id, title, true)
}

pub(crate) fn fork_checkpoint_with_audit(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    checkpoint_id: &str,
    title: Option<String>,
    audit_enabled: bool,
) -> Result<ForkResult, LocusError> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    // Namespace deletion also tombstones its checkpoints. Report the namespace first.
    let (source, deleted) = tx
        .query_row(
            "SELECT * FROM checkpoints WHERE id=?1",
            [checkpoint_id],
            |row| Ok((checkpoint(row)?, row.get::<_, Option<i64>>("deleted_at")?)),
        )
        .optional()?
        .ok_or_else(|| LocusError::SqlError("Checkpoint not found".into()))?;
    if get_namespace(&tx, &source.namespace)?.is_none() {
        return Err(LocusError::NamespaceNotFound(source.namespace));
    }
    if deleted.is_some() {
        return Err(LocusError::SqlError("Checkpoint deleted".into()));
    }
    validate_json(&source.state_json)?;
    let mut session = insert_session(
        &tx,
        hlc,
        device_id,
        &SessionCreateInput {
            namespace: source.namespace,
            title,
            ..Default::default()
        },
        audit_enabled,
    )?;
    let checkpoint = insert_checkpoint(
        &tx,
        hlc,
        device_id,
        &session,
        &CheckpointSaveInput {
            step: source.step,
            state_json: source.state_json,
            parent_cp_id: Some(source.id),
        },
        audit_enabled,
    )?;
    session = get_session(&tx, &session.id)?
        .ok_or_else(|| LocusError::SqlError("Fork session missing".into()))?;
    if audit_enabled {
        audit(
            &tx,
            &session.namespace,
            "checkpoint.fork",
            &checkpoint.id,
            checkpoint.created_at,
        )?;
    }
    tx.commit()?;
    Ok(ForkResult {
        session,
        checkpoint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{
        namespaces::delete_namespace,
        sessions::tests::{create, setup},
    };
    fn input(step: i64) -> CheckpointSaveInput {
        CheckpointSaveInput {
            step,
            state_json: format!(r#"{{"step":{step}}}"#),
            parent_cp_id: None,
        }
    }
    fn counts(c: &Connection) -> (i64, i64, i64) {
        c.query_row(
            "SELECT (SELECT count(*) FROM sessions),
             (SELECT count(*) FROM checkpoints),
             (SELECT count(*) FROM audit_log)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }
    #[test]
    fn ordering_latest_explicit_and_session_update() {
        let (c, h) = setup();
        let s = create(&c, &h, "work", Some("a"));
        assert_eq!(load_checkpoint(&c, "a", None).unwrap(), None);
        assert_eq!(load_checkpoint(&c, "missing", None).unwrap(), None);
        let save = |step| save_checkpoint(&c, &h, "new", "a", &input(step)).unwrap();
        let first = save(4);
        let last = save(4);
        let low = save(1);
        assert_eq!(
            load_checkpoint(&c, "a", None).unwrap().as_ref(),
            Some(&last)
        );
        assert_eq!(
            load_checkpoint(&c, "a", Some(&first.id)).unwrap().as_ref(),
            Some(&first)
        );
        assert_eq!(load_checkpoint(&c, "b", Some(&first.id)).unwrap(), None);
        assert_eq!(list_checkpoints(&c, "a").unwrap(), vec![low, first, last]);
        assert!(get_session(&c, "a").unwrap().unwrap().updated_at > s.updated_at);
        assert_eq!(
            c.query_row("SELECT device_id FROM sessions", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "new"
        );
        assert_eq!(
            c.query_row(
                "SELECT group_concat(operation) FROM (SELECT operation FROM audit_log ORDER BY id)",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "session.create,checkpoint.save,checkpoint.save,checkpoint.save"
        );
    }
    #[test]
    fn fork_lineage_and_isolation() {
        let (c, h) = setup();
        create(&c, &h, "work", Some("a"));
        let root = save_checkpoint(&c, &h, "dev", "a", &input(7)).unwrap();
        let fork = fork_checkpoint(&c, &h, "dev", &root.id, Some("branch".into())).unwrap();
        assert_eq!(fork.session.title.as_deref(), Some("branch"));
        assert_eq!(
            get_session(&c, &fork.session.id).unwrap().as_ref(),
            Some(&fork.session)
        );
        let next = fork_checkpoint(&c, &h, "dev", &fork.checkpoint.id, None).unwrap();
        for (child, parent) in [(&fork, &root), (&next, &fork.checkpoint)] {
            assert_eq!(child.checkpoint.parent_cp_id.as_ref(), Some(&parent.id));
            assert_eq!(child.checkpoint.step, parent.step);
            assert_eq!(child.checkpoint.state_json, parent.state_json);
            assert_eq!(child.session.namespace, parent.namespace);
            assert_ne!(child.session.id, parent.session_id);
        }
        save_checkpoint(&c, &h, "dev", &fork.session.id, &input(8)).unwrap();
        assert_eq!(list_checkpoints(&c, "a").unwrap(), vec![root]);
        assert_eq!(list_checkpoints(&c, &fork.session.id).unwrap().len(), 2);
        assert_eq!(
            c.query_row(
                "SELECT count(*) FROM audit_log WHERE operation='checkpoint.fork'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
    }
    #[test]
    fn failed_fork_rolls_back_session_snapshot_and_audits() {
        let (c, h) = setup();
        create(&c, &h, "work", Some("a"));
        let cp = save_checkpoint(&c, &h, "dev", "a", &input(1)).unwrap();
        let before = counts(&c);
        c.execute_batch(
            "CREATE TRIGGER fail_fork BEFORE INSERT ON audit_log
             WHEN NEW.operation='checkpoint.fork' BEGIN SELECT RAISE(ABORT,'forced'); END;",
        )
        .unwrap();
        assert!(matches!(
            fork_checkpoint(&c, &h, "dev", &cp.id, None),
            Err(LocusError::SqlError(_))
        ));
        assert_eq!(counts(&c), before);
    }
    #[test]
    fn invalid_saves_and_deleted_sources() {
        let (c, h) = setup();
        create(&c, &h, "work", Some("a"));
        let cp = save_checkpoint(&c, &h, "dev", "a", &input(1)).unwrap();
        let before = counts(&c);
        for (session, data) in [
            ("missing", input(1)),
            (
                "a",
                CheckpointSaveInput {
                    state_json: "{".into(),
                    ..input(2)
                },
            ),
            (
                "a",
                CheckpointSaveInput {
                    parent_cp_id: Some("missing".into()),
                    ..input(2)
                },
            ),
        ] {
            assert!(matches!(
                save_checkpoint(&c, &h, "dev", session, &data),
                Err(LocusError::SqlError(_))
            ));
        }
        assert!(matches!(
            fork_checkpoint(&c, &h, "dev", "missing", None),
            Err(LocusError::SqlError(_))
        ));
        assert_eq!(counts(&c), before);
        delete_namespace(&c, &h, "dev", "work").unwrap();
        assert!(matches!(
            fork_checkpoint(&c, &h, "dev", &cp.id, None),
            Err(LocusError::NamespaceNotFound(_))
        ));
        assert!(save_checkpoint(&c, &h, "dev", "a", &input(2)).is_err());
        assert_eq!(load_checkpoint(&c, "a", None).unwrap(), None);
        assert!(list_checkpoints(&c, "a").unwrap().is_empty());
    }
}
