//! On-disk SQLCipher fixtures. Never use the host credential store.
use locus_core::{
    db::{
        migrations::{Migration, MIGRATIONS},
        DbHandle,
    },
    hlc::parse_hlc,
    memory::store::MemoryPutInput,
    EncryptionMode, Locus, LocusError, ReadOnlyLocus, VaultConfig, VaultEncryption,
};
use std::fs;

const KEY: [u8; 32] = [37; 32];

#[test]
fn unsupported_versions_are_rejected_before_bootstrap() -> Result<(), LocusError> {
    for change in [
        "INSERT INTO schema_migrations VALUES (999,'future',0)",
        "UPDATE _locus_meta SET value='2' WHERE key='format_version'",
    ] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let config = VaultConfig::new(dir.path()).with_encryption(VaultEncryption::Key(KEY));
        let vault = Locus::open(config.clone())?;
        vault.sql_exec(change, &[])?;
        vault.close()?;
        let before = fs::read(&path)?;
        assert!(matches!(
            Locus::open(config.with_namespace("should-not-exist")),
            Err(LocusError::SqlError(message)) if message.contains("unsupported")
        ));
        assert!(matches!(
            ReadOnlyLocus::open(dir.path(), VaultEncryption::Key(KEY)),
            Err(LocusError::SqlError(message)) if message.contains("unsupported")
        ));
        assert!(before == fs::read(&path)?);
    }
    Ok(())
}

#[test]
fn interrupted_encrypted_upgrade_rolls_back_and_replays() -> Result<(), LocusError> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("vault.db");
    let open = || DbHandle::open(&path, EncryptionMode::Key(KEY));
    // Version 1 is the only shipped schema. Start with an unversioned user database.
    let db = open()?;
    db.with_conn(|conn| {
        conn.execute_batch(
            "CREATE TABLE notes(id INTEGER PRIMARY KEY, value TEXT);
             CREATE UNIQUE INDEX by_value ON notes(value);
             INSERT INTO notes VALUES(7, 'kept');",
        )?;
        Ok(())
    })?;
    assert_eq!(db.apply_migrations(MIGRATIONS)?, 1);
    db.close()?;

    let config = VaultConfig::new(dir.path()).with_encryption(VaultEncryption::Key(KEY));
    let vault = Locus::open(config.clone())?;
    let memory = vault.memory_put(MemoryPutInput {
        content: "deleted fixture".into(),
        ..Default::default()
    })?;
    let sync = "SELECT hlc, device_id, deleted_at FROM memories WHERE id=?1";
    let id = [locus_core::db::sql::SqlValue::Text(memory.id.clone())];
    let created = vault.sql_query(sync, &id)?;
    assert!(vault.memory_delete(&memory.id)?);
    let deleted = vault.sql_query(sync, &id)?;
    let timestamp = |rows: &[locus_core::db::sql::SqlRow]| match &rows[0]["hlc"] {
        locus_core::db::sql::SqlValue::Text(t) => t.clone(),
        _ => panic!("expected HLC text"),
    };
    assert!(timestamp(&created) < timestamp(&deleted));
    let schema =
        "SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name";
    let tables = vault.sql_query(schema, &[])?;
    let metadata = vault.sql_query("SELECT * FROM _locus_meta ORDER BY key", &[])?;
    vault.close()?;

    // Test-only next migration. Interrupt after DDL, during the long insert.
    let mut upgrades = MIGRATIONS.to_vec();
    upgrades.push(Migration {
        version: 2,
        name: "fixture",
        sql: "CREATE TABLE copied(id INTEGER);
              WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
              INSERT INTO copied SELECT i FROM seq;",
    });
    let db = open()?;
    db.with_conn(|conn| {
        conn.progress_handler(5000, Some(|| true));
        Ok(())
    })?;
    assert!(
        matches!(db.apply_migrations(&upgrades), Err(LocusError::SqlError(s)) if s.contains("interrupted"))
    );
    db.close()?;

    for _ in 0..2 {
        let vault = Locus::open(config.clone())?;
        assert_eq!(vault.sql_query(schema, &[])?, tables);
        assert_eq!(
            vault.sql_query("SELECT * FROM _locus_meta ORDER BY key", &[])?,
            metadata
        );
        assert_eq!(vault.sql_query(sync, &id)?, deleted);
        assert!(vault.memory_get(&memory.id)?.is_none());
        let db = vault.db_handle()?;
        assert_eq!(db.apply_migrations(MIGRATIONS)?, 0);
        db.with_conn(|conn| {
            let value: String = conn.query_row(
                "SELECT value FROM notes INDEXED BY by_value WHERE id=7",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(value, "kept");
            let (hlc, device, deleted_at): (String, String, i64) = conn.query_row(
                "SELECT hlc,device_id,deleted_at FROM memories WHERE id=?1",
                [&memory.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert!(deleted_at > 0);
            assert_eq!(parse_hlc(&hlc)?.device_id, device);
            assert_eq!(
                device,
                conn.query_row(
                    "SELECT value FROM _locus_meta WHERE key='device_id'",
                    [],
                    |r| r.get::<_, String>(0)
                )?
            );
            Ok(())
        })?;
        vault.close()?;
    }
    let db = open()?;
    assert_eq!(db.apply_migrations(&upgrades)?, 1);
    db.close()?;
    assert_eq!(open()?.apply_migrations(&upgrades)?, 0);
    Ok(())
}
