pub mod audit;
pub mod blobs;
pub mod config;
pub mod db;
pub mod error;
pub mod hlc;
pub mod keychain;
pub mod locus;
pub mod memory;
pub mod state;
pub mod traits;
pub mod vector;

use std::path::Path;
use std::sync::Once;

use rusqlite::ffi::sqlite3_auto_extension;
use rusqlite::{params, Connection};
use sqlite_vec::sqlite3_vec_init;

pub use config::{EncryptionMode, EngineInfo, SmokeReport, VaultConfig, VaultEncryption};
pub use error::LocusError;
pub use locus::{ColumnInfo, Locus, OverviewStats, ReadOnlyLocus, TableInfo};
pub use traits::{
    AuditEvent, AuditSink, KeyProvider, NoopAuditSink, NoopOperationHook, OperationHook,
    Quantization, RawKeyProvider, VectorHit, VectorIndex,
};

static REGISTER_VEC: Once = Once::new();

/// Ensures `sqlite-vec` is registered once per process so every SQLite connection has `vec0`.
pub fn init_extensions() {
    REGISTER_VEC.call_once(|| unsafe {
        sqlite3_auto_extension(Some(std::mem::transmute::<
            *const (),
            unsafe extern "C" fn(
                *mut rusqlite::ffi::sqlite3,
                *mut *mut std::ffi::c_char,
                *const rusqlite::ffi::sqlite3_api_routines,
            ) -> std::ffi::c_int,
        >(sqlite3_vec_init as *const ())));
    });
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Decodes a 64-character hex string into a 32-byte encryption key.
pub fn parse_key_hex(key_hex: &str) -> Result<[u8; 32], LocusError> {
    let trimmed = key_hex.trim();
    if trimmed.len() != 64 {
        return Err(LocusError::EncryptionKeyInvalid(format!(
            "expected 64 hex chars (32 bytes), got {}",
            trimmed.len()
        )));
    }
    if !trimmed.as_bytes().iter().all(u8::is_ascii_hexdigit) {
        return Err(LocusError::EncryptionKeyInvalid(
            "invalid hex character".into(),
        ));
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        let byte = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16)
            .map_err(|_| LocusError::EncryptionKeyInvalid("invalid hex character".to_string()))?;
        out[i] = byte;
    }
    Ok(out)
}

fn open_connection(db_path: Option<&Path>, key: Option<[u8; 32]>) -> Result<Connection, LocusError> {
    init_extensions();
    let conn = match db_path {
        Some(path) => {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            Connection::open(path)?
        }
        None => Connection::open_in_memory()?,
    };

    verify_key(&conn, key)?;
    Ok(conn)
}

fn verify_key(conn: &Connection, key: Option<[u8; 32]>) -> Result<(), LocusError> {
    if let Some(k) = key {
        let hex = encode_hex(&k);
        conn.execute_batch(&format!("PRAGMA key = \"x'{hex}'\";"))?;
    }
    // Verify before changing the file. LocusError maps SQLITE_NOTADB to EncryptionKeyInvalid.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))?;
    Ok(())
}

/// Reports live runtime versions for core, SQLite, `sqlite-vec`, and SQLCipher.
pub fn engine_info() -> Result<EngineInfo, LocusError> {
    let conn = open_connection(None, None)?;
    let sqlite_version: String = conn.query_row("SELECT sqlite_version()", [], |r| r.get(0))?;
    let vec_version: String = conn.query_row("SELECT vec_version()", [], |r| r.get(0))?;
    let cipher_version: String = conn
        .query_row("PRAGMA cipher_version", [], |r| r.get(0))
        .unwrap_or_default();

    Ok(EngineInfo {
        core_version: env!("CARGO_PKG_VERSION").to_string(),
        sqlite_version,
        vec_version,
        cipher_version,
    })
}

/// Milestone 1 end-to-end smoke test verifying SQLCipher + WAL + FTS5 + `sqlite-vec` (`int8`).
pub fn run_smoke_test(db_path: &Path, key: Option<[u8; 32]>) -> Result<SmokeReport, LocusError> {
    let conn = open_connection(Some(db_path), key)?;

    let journal_mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA synchronous = NORMAL;

         CREATE TABLE IF NOT EXISTS smoke_docs (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           content TEXT NOT NULL
         );

         CREATE VIRTUAL TABLE IF NOT EXISTS smoke_fts USING fts5(
           content,
           content='smoke_docs',
           content_rowid='id'
         );

         CREATE VIRTUAL TABLE IF NOT EXISTS smoke_vec USING vec0(
           chunk_rowid INTEGER PRIMARY KEY,
           embedding int8[4]
         );",
    )?;

    let sample = "LOCUS_SECRET_SMOKE_MARKER user prefers concise Rust answers";
    let tx = conn.unchecked_transaction()?;
    tx.execute("INSERT INTO smoke_docs(content) VALUES (?1)", params![sample])?;
    let rowid = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO smoke_fts(rowid, content) VALUES (?1, ?2)",
        params![rowid, sample],
    )?;
    let vec_bytes: [u8; 4] = [100i8 as u8, 20i8 as u8, 0i8 as u8, 10i8 as u8];
    tx.execute(
        "INSERT INTO smoke_vec(chunk_rowid, embedding) VALUES (?1, vec_int8(?2))",
        params![rowid, &vec_bytes[..]],
    )?;
    tx.commit()?;

    let mut fts_stmt = conn.prepare(
        "SELECT d.content
         FROM smoke_fts f
         JOIN smoke_docs d ON d.id = f.rowid
         WHERE smoke_fts MATCH 'Rust'
         LIMIT 5",
    )?;
    let fts_hits = fts_stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut vec_stmt = conn.prepare(
        "SELECT chunk_rowid, distance
         FROM smoke_vec
         WHERE embedding MATCH vec_int8(?1) AND k = 5
         ORDER BY distance ASC",
    )?;
    let vec_hits = vec_stmt
        .query_map(params![&vec_bytes[..]], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, f32>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(SmokeReport {
        db_path: db_path.to_string_lossy().to_string(),
        encrypted: key.is_some(),
        journal_mode,
        fts_hits,
        vec_hits,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn malformed_key_bytes_are_rejected_before_slicing() {
        for malformed in [
            format!("aé{}", "0".repeat(61)),
            format!("+{}", "0".repeat(63)),
        ] {
            assert!(matches!(
                parse_key_hex(&malformed),
                Err(LocusError::EncryptionKeyInvalid(_))
            ));
        }
    }

    #[test]
    fn test_engine_info_reports_versions() {
        let info = engine_info().expect("engine_info should succeed");
        assert!(!info.sqlite_version.is_empty());
        assert!(!info.vec_version.is_empty());
        assert!(
            !info.cipher_version.is_empty(),
            "SQLCipher must be active and report cipher_version"
        );
    }

    #[test]
    fn test_encrypted_db_fts5_and_vec0_smoke() {
        let dir = tempdir().expect("tempdir");
        let db_path = dir.path().join("vault.db");
        let key = [0x42u8; 32];

        let report = run_smoke_test(&db_path, Some(key)).expect("smoke test should succeed");
        assert!(report.encrypted);
        assert_eq!(report.journal_mode.to_lowercase(), "wal");
        assert_eq!(report.fts_hits.len(), 1);
        assert_eq!(report.vec_hits.len(), 1);
        assert!(report.vec_hits[0].1.abs() < 1e-4);

        // Ensure plaintext marker does not appear anywhere in the encrypted db file on disk.
        let raw_bytes = std::fs::read(&db_path).expect("read raw db bytes");
        let marker = b"LOCUS_SECRET_SMOKE_MARKER";
        assert!(
            !raw_bytes.windows(marker.len()).any(|w| w == marker),
            "plaintext marker leaked into encrypted vault.db"
        );

        // Re-opening with the wrong key must fail with EncryptionKeyInvalid.
        let wrong_key = [0x99u8; 32];
        let err = run_smoke_test(&db_path, Some(wrong_key)).expect_err("wrong key must fail");
        assert_eq!(err.code(), "ENCRYPTION_KEY_INVALID");

        // Re-opening with the correct key succeeds.
        let ok = run_smoke_test(&db_path, Some(key)).expect("correct key should succeed");
        assert!(ok.fts_hits.len() >= 2);
    }
}
