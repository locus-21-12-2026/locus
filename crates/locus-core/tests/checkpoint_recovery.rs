//! Terminate a real encrypted writer at SQLite's pre-commit hook.
use locus_core::{
    db::DbHandle,
    hlc::HlcClock,
    state::{
        checkpoints::{save_checkpoint, CheckpointSaveInput},
        sessions::SessionCreateInput,
    },
    EncryptionMode, Locus, LocusError, VaultConfig, VaultEncryption,
};
use std::process::{exit, Command};

const KEY: [u8; 32] = [57; 32];
const WRITER: &str = "LOC57_CHILD_DB";

fn snapshot(step: i64) -> CheckpointSaveInput {
    CheckpointSaveInput {
        step,
        state_json: format!(r#"{{"step":{step}}}"#),
        parent_cp_id: None,
    }
}

#[test]
fn interrupted_save_preserves_session_snapshot_and_audit() -> Result<(), LocusError> {
    if let Some(path) = std::env::var_os(WRITER) {
        let db = DbHandle::open(path, EncryptionMode::Key(KEY))?;
        db.with_conn(|conn| {
            let clock = HlcClock::new("writer")?;
            // All three mutations have run. Exit without rollback or connection cleanup.
            conn.commit_hook(Some(|| -> bool { exit(57) }));
            save_checkpoint(conn, &clock, "writer", "agent", &snapshot(2))?;
            panic!("checkpoint committed without invoking the hook");
        })?;
    }

    let dir = tempfile::tempdir()?;
    let config = VaultConfig::new(dir.path()).with_encryption(VaultEncryption::Key(KEY));
    let vault = Locus::open(config.clone())?;
    vault.session_create(&SessionCreateInput {
        id: Some("agent".into()),
        namespace: "trips".into(),
        ..Default::default()
    })?;
    let saved = vault.checkpoint_save("agent", &snapshot(1))?;
    let session = vault.session_get("agent")?;
    let audit = "SELECT target_id FROM audit_log WHERE operation='checkpoint.save' ORDER BY id";
    let events = vault.sql_query(audit, &[])?;
    vault.close()?;

    let status = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "interrupted_save_preserves_session_snapshot_and_audit",
        ])
        .env(WRITER, dir.path().join("vault.db"))
        .status()?;
    assert_eq!(status.code(), Some(57));

    let vault = Locus::open(config)?;
    assert_eq!(vault.session_get("agent")?, session);
    assert_eq!(vault.checkpoint_load("agent", None)?.as_ref(), Some(&saved));
    assert_eq!(vault.checkpoint_list("agent")?, vec![saved]);
    assert_eq!(vault.sql_query(audit, &[])?, events);
    let retry = vault.checkpoint_save("agent", &snapshot(2))?;
    assert_eq!(vault.checkpoint_load("agent", None)?, Some(retry));
    vault.close()
}
