//! Namespace registry and transactional lifecycle operations.
use crate::{
    hlc::{parse_hlc, HlcClock},
    LocusError, Quantization,
};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use serde::Serialize;

#[derive(Debug, Serialize, PartialEq)]
pub struct NamespaceInfo {
    pub name: String,
    pub embedding_model: Option<String>,
    pub embedding_dim: Option<usize>,
    pub quantization: Quantization,
    pub vec_table_name: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct NamespaceStats {
    pub namespace: String,
    pub memory_count: u64,
    pub chunk_count: u64,
    pub blob_count: u64,
    pub blob_bytes: u64,
    pub session_count: u64,
    pub embedding_model: Option<String>,
    pub embedding_dim: Option<usize>,
    pub quantization: Quantization,
}

fn info(row: &Row<'_>) -> rusqlite::Result<NamespaceInfo> {
    let quantization = match row.get::<_, String>("quantization")?.as_str() {
        "int8" => Quantization::Int8,
        "float32" => Quantization::Float32,
        "binary" => Quantization::Binary,
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(NamespaceInfo {
        name: row.get("name")?,
        embedding_model: row.get("embedding_model")?,
        embedding_dim: row.get("embedding_dim")?,
        quantization,
        vec_table_name: row.get("vec_table_name")?,
        created_at: row.get("created_at")?,
    })
}

pub fn get_namespace(conn: &Connection, name: &str) -> Result<Option<NamespaceInfo>, LocusError> {
    Ok(conn
        .query_row(
            "SELECT * FROM namespaces WHERE name=?1 AND deleted_at IS NULL",
            [name],
            info,
        )
        .optional()?)
}

pub fn list_namespaces(conn: &Connection) -> Result<Vec<NamespaceInfo>, LocusError> {
    let mut stmt =
        conn.prepare("SELECT * FROM namespaces WHERE deleted_at IS NULL ORDER BY name ASC")?;
    let rows = stmt.query_map([], info)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn ensure_namespace(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    name: &str,
    default_quantization: Quantization,
) -> Result<NamespaceInfo, LocusError> {
    if name.trim().is_empty() {
        return Err(LocusError::SqlError(
            "namespace name cannot be empty".into(),
        ));
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    if let Some(existing) = get_namespace(&tx, name)? {
        tx.commit()?;
        return Ok(existing);
    }
    let mode = match default_quantization {
        Quantization::Int8 => "int8",
        Quantization::Float32 => "float32",
        Quantization::Binary => "binary",
    };
    let stamp = hlc.tick();
    let ms = parse_hlc(&stamp)?.ms;
    let created = tx.query_row(
        "INSERT INTO namespaces(name,quantization,created_at,hlc,device_id)
  VALUES (?1,?2,?3,?4,?5)
  ON CONFLICT(name) DO UPDATE SET deleted_at=NULL, embedding_model=NULL,
           embedding_dim=NULL, vec_table_name=NULL, quantization=excluded.quantization,
           created_at=excluded.created_at, hlc=excluded.hlc, device_id=excluded.device_id
  RETURNING *",
        (name, mode, ms, stamp, device_id),
        info,
    )?;
    tx.commit()?;
    Ok(created)
}

pub fn namespace_stats(conn: &Connection, name: &str) -> Result<NamespaceStats, LocusError> {
    // One statement keeps all counts on the same SQLite snapshot.
    conn.query_row(
        "SELECT n.*,
         (SELECT count(*) FROM memories WHERE namespace=?1 AND deleted_at IS NULL) AS memories_live,
         (SELECT count(*) FROM memory_chunks WHERE namespace=?1 AND deleted_at IS NULL) AS chunks_live,
         (SELECT count(*) FROM sessions WHERE namespace=?1 AND deleted_at IS NULL) AS sessions_live,
         b.blob_count,b.blob_bytes
         FROM namespaces n CROSS JOIN (
         SELECT count(*) AS blob_count, coalesce(sum(stored_bytes),0) AS blob_bytes
         FROM blobs WHERE namespace=?1 AND deleted_at IS NULL) b
         WHERE n.name=?1 AND n.deleted_at IS NULL",
        [name],
        |row| {
            let ns = info(row)?;
            Ok(NamespaceStats {
                namespace: ns.name,
                memory_count: row.get("memories_live")?,
                chunk_count: row.get("chunks_live")?,
                blob_count: row.get("blob_count")?,
                blob_bytes: row.get("blob_bytes")?,
                session_count: row.get("sessions_live")?,
                embedding_model: ns.embedding_model,
                embedding_dim: ns.embedding_dim,
                quantization: ns.quantization,
            })
        },
    )
    .optional()?
    .ok_or_else(|| LocusError::NamespaceNotFound(name.into()))
}

pub fn delete_namespace(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    name: &str,
) -> Result<(), LocusError> {
    delete_namespace_with_audit(conn, hlc, device_id, name, true)
}

pub(crate) fn delete_namespace_with_audit(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    name: &str,
    audit_enabled: bool,
) -> Result<(), LocusError> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let ns = get_namespace(&tx, name)?.ok_or_else(|| LocusError::NamespaceNotFound(name.into()))?;
    let stamp = hlc.tick();
    let ms = parse_hlc(&stamp)?.ms;
    // External-content FTS5 requires the original text to remove its postings.
    tx.execute(
        "INSERT INTO memory_chunks_fts(memory_chunks_fts,rowid,content,namespace)
         SELECT 'delete',chunk_rowid,content,namespace FROM memory_chunks
         WHERE namespace=?1 AND deleted_at IS NULL",
        [name],
    )?;
    for table in [
        "memories",
        "memory_chunks",
        "blobs",
        "sessions",
        "checkpoints",
    ] {
        tx.execute(
            &format!(
                "UPDATE {table} SET deleted_at=?1,hlc=?2,device_id=?3
         WHERE namespace=?4 AND deleted_at IS NULL"
            ),
            (ms, &stamp, device_id, name),
        )?;
    }
    if let Some(table) = ns.vec_table_name {
        // Only interpolate the derived identifier, never the stored SQL text.
        let hash = blake3::hash(name.as_bytes()).to_hex();
        let expected = format!("vec_ns_{}", &hash[..12]);
        if table != expected {
            return Err(LocusError::SqlError(
                "unexpected namespace vector table".into(),
            ));
        }
        tx.execute_batch(&format!("DROP TABLE IF EXISTS main.{expected}"))?;
    }
    tx.execute(
        "UPDATE namespaces SET deleted_at=?1,hlc=?2,device_id=?3 WHERE name=?4",
        (ms, stamp, device_id, name),
    )?;
    if audit_enabled {
        let created_at = i64::try_from(ms)
            .map_err(|_| LocusError::SqlError("namespace timestamp out of range".into()))?;
        super::sessions::audit(&tx, name, "namespace.delete", name, created_at)?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::migrations::{run_migrations, MIGRATIONS},
        init_extensions,
    };

    fn setup() -> Result<(Connection, HlcClock), LocusError> {
        init_extensions();
        let mut conn = Connection::open_in_memory()?;
        run_migrations(&mut conn, MIGRATIONS)?;
        let clock = HlcClock::new("dev")?;
        ensure_namespace(&conn, &clock, "dev", "work", Quantization::Int8)?;
        Ok((conn, clock))
    }

    #[test]
    fn ensure_and_list() -> Result<(), LocusError> {
        let (c, h) = setup()?;
        for name in ["", "  "] {
            assert!(ensure_namespace(&c, &h, "dev", name, Quantization::Int8).is_err());
        }
        let original = get_namespace(&c, "work")?.unwrap();
        assert_eq!(
            ensure_namespace(&c, &h, "dev", "work", Quantization::Binary)?,
            original
        );
        for name in ["z", "a"] {
            ensure_namespace(&c, &h, "dev", name, Quantization::Float32)?;
        }
        delete_namespace(&c, &h, "dev", "work")?;
        assert_eq!(
            list_namespaces(&c)?
                .into_iter()
                .map(|n| n.name)
                .collect::<Vec<_>>(),
            ["a", "z"]
        );
        assert!(get_namespace(&c, "work")?.is_none());
        Ok(())
    }

    fn seed(c: &Connection) -> Result<(), LocusError> {
        c.execute_batch(
            "
         INSERT INTO memories(id,namespace,content,created_at,updated_at,hlc,device_id)
         VALUES ('m','work','coffee',1,1,'old','old');
         INSERT INTO memory_chunks(chunk_id,parent_id,namespace,chunk_index,content,hlc,device_id)
         VALUES ('c','m','work',0,'coffee','old','old');
         INSERT INTO memory_chunks_fts(rowid,content,namespace)
         SELECT chunk_rowid,content,namespace FROM memory_chunks;
         INSERT INTO blobs(blob_id,namespace,size_bytes,stored_bytes,created_at,hlc,device_id)
         VALUES ('b','work',10,15,1,'old','old');
         INSERT INTO sessions(id,namespace,created_at,updated_at,hlc,device_id)
         VALUES ('s','work',1,1,'old','old');
         INSERT INTO checkpoints(id,session_id,namespace,step,state_json,created_at,hlc,device_id)
         VALUES ('cp','s','work',1,'{}',1,'old','old');",
        )?;
        Ok(())
    }

    fn hits(c: &Connection) -> rusqlite::Result<i64> {
        c.query_row(
            "SELECT count(*) FROM memory_chunks_fts WHERE memory_chunks_fts MATCH ?1",
            ["coffee"],
            |r| r.get(0),
        )
    }

    #[test]
    fn cascade_and_revive() -> Result<(), LocusError> {
        let (c, h) = setup()?;
        seed(&c)?;
        let table = format!("vec_ns_{}", &blake3::hash(b"work").to_hex()[..12]);
        c.execute_batch(&format!(
            "CREATE VIRTUAL TABLE {table} USING vec0(embedding float[8])"
        ))?;
        c.execute(
            "UPDATE namespaces SET embedding_model='model',embedding_dim=8,vec_table_name=?1",
            [&table],
        )?;
        let stats = namespace_stats(&c, "work")?;
        assert_eq!(
            (
                stats.memory_count,
                stats.chunk_count,
                stats.blob_count,
                stats.blob_bytes,
                stats.session_count
            ),
            (1, 1, 1, 15, 1)
        );
        assert_eq!(hits(&c)?, 1);
        c.execute_batch(
            "CREATE TEMP TRIGGER deny_log BEFORE INSERT ON audit_log
             WHEN NEW.operation='namespace.delete' BEGIN SELECT RAISE(ABORT,'offline'); END;",
        )?;
        assert!(matches!(
            delete_namespace(&c, &h, "dev", "work"),
            Err(LocusError::SqlError(_))
        ));
        assert_eq!(namespace_stats(&c, "work")?, stats);
        assert_eq!(hits(&c)?, 1);
        c.prepare(&format!("SELECT * FROM {table}"))?;
        c.execute_batch("DROP TRIGGER deny_log")?;
        delete_namespace(&c, &h, "dev", "work")?;
        let events = crate::audit::list_audit_entries(&c, &Default::default())?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].operation, "namespace.delete");
        assert_eq!(events[0].namespace.as_deref(), Some("work"));
        assert_eq!(events[0].target_id.as_deref(), Some("work"));
        assert_eq!(hits(&c)?, 0);
        assert!(!c.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=?1)",
            [table],
            |r| r.get::<_, bool>(0)
        )?);
        for child in [
            "memories",
            "memory_chunks",
            "blobs",
            "sessions",
            "checkpoints",
        ] {
            assert_eq!(
                c.query_row(
                    &format!(
                        "SELECT count(*) FROM {child} JOIN namespaces n ON namespace=n.name
         WHERE {child}.deleted_at=n.deleted_at AND {child}.hlc=n.hlc AND {child}.device_id='dev'"
                    ),
                    [],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
        }
        for name in ["work", "missing"] {
            assert_eq!(
                namespace_stats(&c, name).unwrap_err().code(),
                "NAMESPACE_NOT_FOUND"
            );
            assert_eq!(
                delete_namespace(&c, &h, "dev", name).unwrap_err().code(),
                "NAMESPACE_NOT_FOUND"
            );
        }
        let ns = ensure_namespace(&c, &h, "dev", "work", Quantization::Binary)?;
        assert_eq!(ns.quantization, Quantization::Binary);
        assert_eq!(
            (ns.embedding_model, ns.embedding_dim, ns.vec_table_name),
            (None, None, None)
        );
        let stats = namespace_stats(&c, "work")?;
        assert_eq!(
            (
                stats.memory_count,
                stats.chunk_count,
                stats.blob_count,
                stats.blob_bytes,
                stats.session_count
            ),
            (0, 0, 0, 0, 0)
        );
        Ok(())
    }

    #[test]
    fn invalid_vector_table_rolls_back_deletion() -> Result<(), LocusError> {
        let (c, h) = setup()?;
        seed(&c)?;
        c.execute("UPDATE namespaces SET vec_table_name=?1", ["sessions"])?;
        assert!(delete_namespace(&c, &h, "dev", "work").is_err());
        assert_eq!(namespace_stats(&c, "work")?.session_count, 1);
        assert_eq!(hits(&c)?, 1);
        Ok(())
    }
}
