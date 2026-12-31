//! Serialized vault writes and independent, read-only WAL inspection.
use std::{
    path::Path,
    sync::{Mutex, MutexGuard},
};

use rusqlite::{Connection, OpenFlags, Transaction};

use crate::{EncryptionMode, LocusError};

fn vault_key(mode: EncryptionMode) -> Option<[u8; 32]> {
    match mode {
        EncryptionMode::Key(key) => Some(key),
        EncryptionMode::None => {
            use std::io::Write;
            let _ = writeln!(
                std::io::stderr(),
                "WARNING: Locus vault encryption is disabled. Use only for development."
            );
            None
        }
    }
}

struct Handle(Mutex<Option<Connection>>);

impl Handle {
    fn new(conn: Connection) -> Self {
        Self(Mutex::new(Some(conn)))
    }

    fn lock(&self) -> Result<MutexGuard<'_, Option<Connection>>, LocusError> {
        self.0
            .lock()
            .map_err(|_| LocusError::StorageLocked("connection mutex poisoned".into()))
    }

    fn with_conn<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        let guard = self.lock()?;
        f(guard.as_ref().ok_or(LocusError::VaultClosed)?)
    }

    fn close(&self) -> Result<(), LocusError> {
        let mut guard = self.lock()?;
        let conn = guard.take().ok_or(LocusError::VaultClosed)?;
        if let Err((conn, err)) = conn.close() {
            *guard = Some(conn);
            return Err(err.into());
        }
        Ok(())
    }
}

/// Share one handle per vault. Callbacks hold the writer lock and must not re-enter it.
pub struct DbHandle(Handle);

impl DbHandle {
    pub fn open(db_path: impl AsRef<Path>, encryption: EncryptionMode) -> Result<Self, LocusError> {
        Self::connect(Some(db_path.as_ref()), encryption)
    }

    pub(crate) fn open_vault(path: &Path, encryption: EncryptionMode) -> Result<Self, LocusError> {
        let conn = crate::open_connection(Some(path), vault_key(encryption))?;
        super::migrations::check_vault_version(&conn)?;
        Self::configure(conn, true)
    }

    pub fn open_in_memory(encryption: EncryptionMode) -> Result<Self, LocusError> {
        Self::connect(None, encryption)
    }

    fn connect(path: Option<&Path>, encryption: EncryptionMode) -> Result<Self, LocusError> {
        let conn = crate::open_connection(path, vault_key(encryption))?;
        Self::configure(conn, path.is_some())
    }

    fn configure(conn: Connection, on_disk: bool) -> Result<Self, LocusError> {
        // SQLite can silently fall back to read-only when write access is denied.
        if conn.is_readonly(rusqlite::DatabaseName::Main)? {
            return Err(LocusError::IoError("vault is read-only".into()));
        }
        let journal: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        // SQLite keeps in-memory databases in MEMORY journal mode.
        if on_disk && journal != "wal" {
            return Err(LocusError::SqlError("could not enable WAL".into()));
        }
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA busy_timeout = 5000;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;",
        )?;
        Ok(Self(Handle::new(conn)))
    }

    pub fn with_conn<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        self.0.with_conn(f)
    }

    pub fn with_tx<T>(
        &self,
        f: impl FnOnce(&Transaction<'_>) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        let mut guard = self.0.lock()?;
        let tx = guard
            .as_mut()
            .ok_or(LocusError::VaultClosed)?
            .transaction()?;
        match f(&tx) {
            Ok(value) => {
                tx.commit()?;
                Ok(value)
            }
            Err(err) => {
                // SQLite may already have rolled back on a constraint or I/O error.
                if !tx.is_autocommit() {
                    tx.rollback()?;
                }
                Err(err)
            }
        }
    }

    pub fn close(&self) -> Result<(), LocusError> {
        self.0.close()
    }
}

/// Independent connection for inspection while the application writes to the WAL.
pub struct ReadOnlyDb(Handle);

impl ReadOnlyDb {
    pub fn open(db_path: impl AsRef<Path>, encryption: EncryptionMode) -> Result<Self, LocusError> {
        crate::init_extensions();
        let conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        crate::verify_key(&conn, vault_key(encryption))?;
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;")?;
        Ok(Self(Handle::new(conn)))
    }

    pub fn with_conn<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        self.0.with_conn(f)
    }

    pub fn close(&self) -> Result<(), LocusError> {
        self.0.close()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: EncryptionMode = EncryptionMode::Key([0x42; 32]);
    const WRONG: EncryptionMode = EncryptionMode::Key([0x13; 32]);
    const MARKER: &str = "locus-private-test-record";

    fn seed(db: &DbHandle) -> Result<(), LocusError> {
        db.with_conn(|conn| {
            conn.execute("CREATE TABLE records(value TEXT)", [])?;
            conn.execute("INSERT INTO records VALUES (?)", [MARKER])?;
            Ok(())
        })
    }

    fn count(conn: &Connection) -> Result<i64, LocusError> {
        Ok(conn.query_row("SELECT count(*) FROM records", [], |row| row.get(0))?)
    }

    #[test]
    fn encrypted_reopen_rejects_wrong_keys_without_damage() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("nested/vault.db");
        let db = DbHandle::open(&path, KEY)?;
        seed(&db)?;
        db.close()?;
        let bytes = std::fs::read(&path)?;
        assert!(bytes.len() > MARKER.len());
        assert!(!bytes.windows(MARKER.len()).any(|w| w == MARKER.as_bytes()));
        assert!(matches!(
            DbHandle::open(&path, WRONG),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert!(matches!(
            ReadOnlyDb::open(&path, WRONG),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert_eq!(std::fs::read(&path)?, bytes);
        DbHandle::open(&path, KEY)?.with_conn(|conn| {
            let value: String = conn.query_row("SELECT value FROM records", [], |r| r.get(0))?;
            assert_eq!(value, MARKER);
            Ok(())
        })
    }

    #[test]
    fn verify_key_rejects_before_setup_and_preserves_live_wal() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        seed(&db)?;
        let snapshot = || -> std::io::Result<_> {
            Ok((
                std::fs::read(&path)?,
                std::fs::read(dir.path().join("vault.db-wal"))?,
            ))
        };
        let before = snapshot()?;
        assert!(before.1.len() > 32);
        let raw = Connection::open(&path)?;
        assert!(matches!(
            crate::verify_key(&raw, vault_key(WRONG)),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        drop(raw);
        assert!(matches!(
            DbHandle::open(&path, WRONG),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert!(matches!(
            ReadOnlyDb::open(&path, WRONG),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert!(before == snapshot()?);
        assert_eq!(ReadOnlyDb::open(&path, KEY)?.with_conn(count)?, 1);
        db.close()
    }

    #[test]
    fn development_mode_and_runtime_pragmas() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, EncryptionMode::None)?;
        seed(&db)?;
        db.with_conn(|conn| {
            let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
            assert_eq!(mode, "wal");
            for (pragma, expected) in [
                ("foreign_keys", 1),
                ("busy_timeout", 5000),
                ("synchronous", 1),
                ("temp_store", 2),
            ] {
                let value: i64 = conn.pragma_query_value(None, pragma, |r| r.get(0))?;
                assert_eq!(value, expected, "{pragma}");
            }
            let version: String = conn.query_row("SELECT vec_version()", [], |r| r.get(0))?;
            assert!(!version.is_empty());
            Ok(())
        })?;
        db.close()?;
        assert_eq!(
            Connection::open(&path)?
                .query_row("SELECT value FROM records", [], |r| r.get::<_, String>(0))?,
            MARKER
        );
        Ok(())
    }

    #[test]
    fn reader_sees_only_committed_wal_data() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        seed(&db)?;
        let reader = ReadOnlyDb::open(&path, KEY)?;
        db.with_tx(|tx| {
            tx.execute("INSERT INTO records VALUES (?)", ["pending"])?;
            assert_eq!(reader.with_conn(count)?, 1);
            Ok(())
        })?;
        assert_eq!(reader.with_conn(count)?, 2);
        reader.with_conn(|conn| {
            assert!(conn.is_readonly(rusqlite::DatabaseName::Main)?);
            assert_eq!(
                conn.query_row("PRAGMA query_only", [], |r| r.get::<_, i64>(0))?,
                1
            );
            assert_eq!(
                conn.query_row("PRAGMA busy_timeout", [], |r| r.get::<_, i64>(0))?,
                5000
            );
            assert_eq!(
                conn.execute("DELETE FROM records", [])
                    .unwrap_err()
                    .sqlite_error_code(),
                Some(rusqlite::ErrorCode::ReadOnly)
            );
            Ok(())
        })?;
        reader.close()?;
        assert!(matches!(
            reader.with_conn(count),
            Err(LocusError::VaultClosed)
        ));
        Ok(())
    }

    #[test]
    fn rollback_and_close() -> Result<(), LocusError> {
        let db = DbHandle::open_in_memory(KEY)?;
        seed(&db)?;
        let result: Result<(), _> = db.with_tx(|tx| {
            tx.execute("DELETE FROM records", [])?;
            Err(LocusError::SqlError("cancel".into()))
        });
        assert!(matches!(result, Err(LocusError::SqlError(msg)) if msg == "cancel"));
        assert_eq!(db.with_conn(count)?, 1);
        db.close()?;
        assert!(matches!(db.with_conn(count), Err(LocusError::VaultClosed)));
        assert!(matches!(
            db.with_tx(|_| Ok(())),
            Err(LocusError::VaultClosed)
        ));
        assert!(matches!(db.close(), Err(LocusError::VaultClosed)));
        Ok(())
    }

    #[test]
    fn shared_writer_serializes_transactions() -> Result<(), LocusError> {
        let db = DbHandle::open_in_memory(EncryptionMode::None)?;
        seed(&db)?;
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..25 {
                        db.with_tx(|tx| {
                            tx.execute("INSERT INTO records VALUES (?)", ["event"])?;
                            Ok(())
                        })
                        .unwrap();
                    }
                });
            }
        });
        assert_eq!(db.with_conn(count)?, 101);
        Ok(())
    }
}
