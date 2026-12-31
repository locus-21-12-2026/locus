//! Forward-only migrations. Append new versions without editing shipped SQL.
use rusqlite::{Connection, Transaction, TransactionBehavior};

use super::DbHandle;
use crate::LocusError;

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    /// Trusted, compiled SQL. Leave transaction control to the runner.
    pub sql: &'static str,
}

pub const MIGRATIONS: &[Migration] = &[Migration {
    version: 1,
    name: "v0_1_base_schema",
    sql: include_str!("schema_v1.sql"),
}];

fn table_exists(conn: &Connection, name: &str) -> Result<bool, LocusError> {
    Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?1 COLLATE NOCASE)",[name],|row| row.get(0))?)
}

/// Reading a fresh vault must not create the migration table.
pub fn current_version(conn: &Connection) -> Result<i64, LocusError> {
    if !table_exists(conn, "schema_migrations")? {
        return Ok(0);
    }
    recorded_version(conn)
}

/// Check both version markers before changing the journal mode or bootstrapping a vault.
/// An unversioned database can still be upgraded by the writer.
pub(crate) fn check_vault_version(conn: &Connection) -> Result<(), LocusError> {
    let version = current_version(conn)?;
    if version != 0 && !MIGRATIONS.iter().any(|m| m.version == version) {
        return Err(LocusError::SqlError(format!(
            "unsupported vault schema version {version}"
        )));
    }
    if table_exists(conn, "_locus_meta")? {
        let unsupported: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM main._locus_meta WHERE key='format_version' AND value <> '1')",
            [],
            |row| row.get(0),
        )?;
        if unsupported {
            return Err(LocusError::SqlError(
                "unsupported vault format version".into(),
            ));
        }
    }
    Ok(())
}

fn recorded_version(conn: &Connection) -> Result<i64, LocusError> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM main.schema_migrations",
        [],
        |row| row.get(0),
    )?)
}

pub fn run_migrations(
    conn: &mut Connection,
    migrations: &[Migration],
) -> Result<usize, LocusError> {
    apply(conn, migrations)
}

// DbHandle already serializes access through with_conn, which lends a shared reference.
fn apply(conn: &Connection, migrations: &[Migration]) -> Result<usize, LocusError> {
    let mut previous = 0;
    for migration in migrations {
        if migration.version <= previous {
            return Err(LocusError::SqlError(format!(
                "migration version {} must be greater than {previous}",
                migration.version
            )));
        }
        previous = migration.version;
    }

    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS main.schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
    )",
    )?;
    let current = recorded_version(conn)?;
    let mut applied = 0;
    for migration in migrations.iter().filter(|m| m.version > current) {
        // Another process may have upgraded the vault while we waited for the writer.
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        if migration.version <= recorded_version(&tx)? {
            tx.rollback()?;
            continue;
        }
        tx.execute_batch(migration.sql)?;
        tx.execute(
            "INSERT INTO main.schema_migrations(version, name, applied_at)
                    VALUES (?1, ?2, CAST(unixepoch('subsec') * 1000 AS INTEGER))",
            (migration.version, migration.name),
        )?;
        tx.commit()?;
        applied += 1;
    }
    Ok(applied)
}

impl DbHandle {
    pub fn apply_migrations(&self, migrations: &[Migration]) -> Result<usize, LocusError> {
        self.with_conn(|conn| apply(conn, migrations))
    }

    pub fn schema_version(&self) -> Result<i64, LocusError> {
        self.with_conn(current_version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EncryptionMode;

    const V1: Migration = Migration {
        version: 1,
        name: "first",
        sql: "CREATE TABLE first(id INTEGER PRIMARY KEY);",
    };
    const V2: Migration = Migration {
        version: 2,
        name: "second",
        sql: "CREATE TABLE second(value TEXT);",
    };
    const V3: Migration = Migration {
        version: 3,
        name: "third",
        sql: "ALTER TABLE first ADD COLUMN note TEXT;",
    };

    #[test]
    fn encrypted_wal_upgrade_and_replay() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let key = EncryptionMode::Key([42; 32]);
        let db = DbHandle::open(&path, key.clone())?;
        assert_eq!(db.schema_version()?, 0);
        assert_eq!(db.apply_migrations(&[V1, V2])?, 2);
        db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT version,name,applied_at FROM schema_migrations ORDER BY version",
            )?;
            let mut rows = stmt.query([])?;
            for m in [V1, V2] {
                let row = rows.next()?.unwrap();
                assert_eq!(row.get::<_, i64>(0)?, m.version);
                assert_eq!(row.get::<_, String>(1)?, m.name);
                assert!(row.get::<_, i64>(2)? > 0);
            }
            assert!(rows.next()?.is_none());
            conn.execute("INSERT INTO first VALUES (?1)", [7])?;
            conn.execute("INSERT INTO second VALUES (?1)", ["kept"])?;
            Ok(())
        })?;
        db.close()?;
        let db = DbHandle::open(&path, key)?;
        assert_eq!(db.apply_migrations(&[V1, V2])?, 0);
        assert_eq!(db.apply_migrations(&[V1, V2, V3])?, 1);
        assert_eq!(db.schema_version()?, 3);
        db.with_conn(|conn| {
            assert_eq!(
                conn.query_row("SELECT id FROM first WHERE note IS NULL", [], |r| r
                    .get::<_, i64>(0))?,
                7
            );
            assert_eq!(
                conn.query_row("SELECT value FROM second", [], |r| r.get::<_, String>(0))?,
                "kept"
            );
            Ok(())
        })
    }

    #[test]
    fn failed_batch_rolls_back_only_pending_version() -> Result<(), LocusError> {
        let mut conn = Connection::open_in_memory()?;
        let bad = Migration {
            sql: "CREATE TABLE second(value TEXT); INSERT INTO missing VALUES (1);",
            ..V2
        };
        assert!(run_migrations(&mut conn, &[V1, bad, V3]).is_err());
        assert_eq!(current_version(&conn)?, 1);
        assert!(table_exists(&conn, "first")?);
        assert!(!table_exists(&conn, "second")?);
        assert_eq!(run_migrations(&mut conn, &[V1, V2])?, 1);
        Ok(())
    }

    #[test]
    fn invalid_versions_fail_before_any_writes() -> Result<(), LocusError> {
        let mut conn = Connection::open_in_memory()?;
        for pair in [
            [V1, V1],
            [V2, V1],
            [Migration { version: 0, ..V1 }, V2],
            [Migration { version: -1, ..V1 }, V2],
        ] {
            assert_eq!(
                run_migrations(&mut conn, &pair).unwrap_err().code(),
                "SQL_ERROR"
            );
        }
        assert_eq!(current_version(&conn)?, 0);
        assert!(!table_exists(&conn, "schema_migrations")?);
        assert_eq!(run_migrations(&mut conn, &[])?, 0);
        assert_eq!(current_version(&conn)?, 0);
        Ok(())
    }

    #[test]
    fn failed_version_record_rolls_back_schema_change() -> Result<(), LocusError> {
        let mut conn = Connection::open_in_memory()?;
        run_migrations(&mut conn, &[V1])?;
        conn.execute_batch(
            "CREATE TRIGGER reject_record BEFORE INSERT ON schema_migrations
            BEGIN SELECT RAISE(ABORT, 'record rejected'); END;",
        )?;
        assert!(run_migrations(&mut conn, &[V1, V2]).is_err());
        assert_eq!(current_version(&conn)?, 1);
        assert!(!table_exists(&conn, "second")?);
        Ok(())
    }
}
