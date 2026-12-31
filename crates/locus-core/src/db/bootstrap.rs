//! Vault identity initialization after the base migration.
use crate::{hlc::generate_device_id, LocusError};
use rusqlite::{Connection, OptionalExtension};

#[derive(Debug, PartialEq, Eq)]
pub struct VaultMeta {
    pub format_version: String,
    pub device_id: String,
    pub vault_id: String,
    pub created_at: i64,
}

fn read_meta(conn: &Connection) -> Result<Option<VaultMeta>, LocusError> {
    let row = conn.query_row(
        "SELECT f.value, d.value, v.value, c.value
         FROM main._locus_meta f, main._locus_meta d, main._locus_meta v, main._locus_meta c
         WHERE f.key='format_version' AND d.key='device_id' AND v.key='vault_id' AND c.key='created_at'",
        [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get::<_,String>(3)?))
    ).optional()?;
    let Some((format_version, device_id, vault_id, created_at)) = row else {
        return Ok(None);
    };
    Ok(Some(VaultMeta {
        format_version,
        device_id,
        vault_id,
        created_at: created_at
            .parse()
            .map_err(|_| LocusError::SqlError("invalid vault creation timestamp".into()))?,
    }))
}

/// Preserve existing keys, including an assigned vault ID, across opens.
pub fn ensure_meta(conn: &Connection) -> Result<VaultMeta, LocusError> {
    if let Some(meta) = read_meta(conn)? {
        return Ok(meta);
    }
    // One atomic insert. If another opener won the race, read its identity back.
    conn.execute(
        "INSERT OR IGNORE INTO main._locus_meta(key,value) VALUES
        ('format_version','1'), ('device_id',?1), ('vault_id',''),
        ('created_at',CAST(unixepoch('subsec') * 1000 AS INTEGER))",
        [generate_device_id()?],
    )?;
    read_meta(conn)?.ok_or_else(|| LocusError::SqlError("incomplete vault metadata".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::{migrations::MIGRATIONS, DbHandle},
        EncryptionMode,
    };

    const KEY: EncryptionMode = EncryptionMode::Key([33; 32]);

    #[test]
    fn encrypted_schema_and_identity_survive_reopen() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        assert_eq!(db.apply_migrations(MIGRATIONS)?, 1);
        assert_eq!(db.schema_version()?, 1);
        db.with_conn(|conn| {
            for (kind, names) in [
                ("table", &["_locus_meta","namespaces","memories","memory_chunks","memory_chunks_fts","blobs","sessions","checkpoints","audit_log"][..]),
                ("index", &["idx_memories_ns_live","idx_memories_expires","idx_chunks_parent","idx_chunks_ns_live","idx_blobs_ns_live","idx_checkpoints_session","idx_audit_created"][..])
            ] {
                for name in names {
                    assert!(conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type=?1 AND name=?2)",(kind,name),|r|r.get::<_,bool>(0))?, "{name}");
                }
            }
            for table in ["namespaces","memories","memory_chunks","blobs","sessions","checkpoints"] {
                let count:i64=conn.query_row("SELECT count(*) FROM pragma_table_info(?1) WHERE name IN ('hlc','device_id','deleted_at')",[table],|r|r.get(0))?;
                assert_eq!(count,3,"{table}");
            }
            Ok(())
        })?;
        let meta = db.with_conn(ensure_meta)?;
        assert_eq!(meta.format_version, "1");
        assert_eq!(meta.device_id.len(), 12);
        assert!(meta.vault_id.is_empty());
        assert!(meta.created_at > 1_000_000_000_000);
        db.close()?;
        let db = DbHandle::open(path, KEY)?;
        assert_eq!(db.apply_migrations(MIGRATIONS)?, 0);
        assert_eq!(db.with_conn(ensure_meta)?, meta);
        Ok(())
    }

    #[test]
    fn rejects_invalid_quantization_and_orphans() -> Result<(), LocusError> {
        let db = DbHandle::open_in_memory(KEY)?;
        db.apply_migrations(MIGRATIONS)?;
        db.with_conn(|conn| {
            for (sql,code) in [
                ("INSERT INTO namespaces(name,quantization,created_at,hlc,device_id) VALUES ('test','invalid',0,'h','d')", rusqlite::ffi::SQLITE_CONSTRAINT_CHECK),
                ("INSERT INTO sessions(id,namespace,created_at,updated_at,hlc,device_id) VALUES ('s','missing',0,0,'h','d')", rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY)
            ] {
                assert_eq!(conn.execute(sql,[]).unwrap_err().sqlite_error().unwrap().extended_code,code);
            }
            Ok(())
        })
    }

    #[test]
    fn fills_missing_keys_without_replacing_identity() -> Result<(), LocusError> {
        let db = DbHandle::open_in_memory(KEY)?;
        db.apply_migrations(MIGRATIONS)?;
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO _locus_meta VALUES ('vault_id','assigned'),('device_id','existing')",
                [],
            )?;
            let meta = ensure_meta(conn)?;
            assert_eq!(meta.device_id, "existing");
            assert_eq!(meta.vault_id, "assigned");
            conn.execute(
                "UPDATE _locus_meta SET value='bad' WHERE key='created_at'",
                [],
            )?;
            assert!(matches!(ensure_meta(conn), Err(LocusError::SqlError(_))));
            Ok(())
        })
    }
}
