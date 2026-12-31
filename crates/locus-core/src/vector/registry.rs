//! Lazy vector registration on the same connection as the memory write.
use rusqlite::{params, Connection};

use super::{vec_table_name_for_namespace, SqliteVecIndex};
use crate::{
    hlc::{parse_hlc, HlcClock},
    state::namespaces::{get_namespace, NamespaceInfo},
    LocusError, Quantization,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamespaceVectorSpec {
    pub model_id: String,
    pub dimensions: usize,
    pub quantization: Quantization,
}

/// Registration context borrowed from the current vault operation.
pub struct NamespaceVectorRegistry<'a> {
    conn: &'a Connection,
    hlc: &'a HlcClock,
    device_id: &'a str,
}

impl<'a> NamespaceVectorRegistry<'a> {
    pub fn new(conn: &'a Connection, hlc: &'a HlcClock, device_id: &'a str) -> Self {
        Self {
            conn,
            hlc,
            device_id,
        }
    }

    /// Explicit quantization applies only to the first embedded write.
    pub fn ensure_with_spec(
        &self,
        namespace: &str,
        spec: &NamespaceVectorSpec,
    ) -> Result<SqliteVecIndex, LocusError> {
        self.ensure(
            namespace,
            &spec.model_id,
            spec.dimensions,
            spec.quantization,
            true,
        )
    }

    fn ensure(
        &self,
        namespace: &str,
        model_id: &str,
        dimensions: usize,
        default: Quantization,
        override_mode: bool,
    ) -> Result<SqliteVecIndex, LocusError> {
        if namespace.trim().is_empty() || model_id.trim().is_empty() {
            return Err(LocusError::SqlError(
                "namespace and embedding model must be nonempty".into(),
            ));
        }
        let conn = self.conn;
        // A savepoint nests inside the caller's transaction and also protects
        // standalone registration if DDL or the metadata write fails.
        conn.execute_batch("SAVEPOINT locus_vector_registry")?;
        let result = self
            .register(namespace, model_id, dimensions, default, override_mode)
            .and_then(|index| {
                conn.execute_batch("RELEASE locus_vector_registry")?;
                Ok(index)
            });
        if result.is_err() && !conn.is_autocommit() {
            conn.execute_batch("ROLLBACK TO locus_vector_registry; RELEASE locus_vector_registry")?;
        }
        result
    }

    fn register(
        &self,
        namespace: &str,
        model_id: &str,
        dimensions: usize,
        default: Quantization,
        override_mode: bool,
    ) -> Result<SqliteVecIndex, LocusError> {
        let conn = self.conn;
        let existing = get_namespace(conn, namespace)?;
        if let Some(ns) = &existing {
            if let Some(index) = configured_index(ns, Some(dimensions))? {
                if ns.embedding_model.as_deref() != Some(model_id) {
                    return Err(LocusError::SqlError(
                        "embedding model mismatch: reindex the namespace before changing models"
                            .into(),
                    ));
                }
                return Ok(index);
            }
            if ns.embedding_dim.is_some() || ns.vec_table_name.is_some() {
                return Err(LocusError::SqlError(
                    "incomplete vector registration".into(),
                ));
            }
        }
        let mode = match existing {
            Some(ref ns) if !override_mode => ns.quantization,
            _ => default,
        };
        let table = vec_table_name_for_namespace(namespace);
        let index = SqliteVecIndex::new(&table, dimensions, mode)?;
        // IF NOT EXISTS alone could adopt another namespace's table on a hash collision.
        let occupied: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1 COLLATE NOCASE
                 UNION ALL SELECT 1 FROM sqlite_temp_schema WHERE name=?1 COLLATE NOCASE)",
            [&table],
            |row| row.get(0),
        )?;
        if occupied {
            return Err(LocusError::SqlError(
                "namespace vector table already exists".into(),
            ));
        }
        index.ensure_table(conn)?;
        let stamp = self.hlc.tick();
        let created_at = parse_hlc(&stamp)?.ms;
        let quantization = match mode {
            Quantization::Int8 => "int8",
            Quantization::Float32 => "float32",
            Quantization::Binary => "binary",
        };
        // ensure_namespace starts a separate transaction. Combine creation
        // or revival with registration here to keep both changes atomic.
        conn.query_row(
            "INSERT INTO namespaces
                    (name,embedding_model,embedding_dim,quantization,vec_table_name,created_at,hlc,device_id)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
                 ON CONFLICT(name) DO UPDATE SET
                    embedding_model=excluded.embedding_model, embedding_dim=excluded.embedding_dim,
                    quantization=excluded.quantization, vec_table_name=excluded.vec_table_name,
                    created_at=CASE WHEN namespaces.deleted_at IS NULL THEN namespaces.created_at ELSE excluded.created_at END,
                    hlc=excluded.hlc, device_id=excluded.device_id,
                    deleted_at=NULL
                 RETURNING 1",
            params![namespace, model_id, dimensions, quantization, table, created_at, stamp, self.device_id],
            |_| Ok(()),
        )?;
        Ok(index)
    }
}

/// Use the namespace's stored quantization when present, otherwise use the default.
pub fn ensure_namespace_vector_index(
    conn: &Connection,
    hlc: &HlcClock,
    device_id: &str,
    namespace: &str,
    model_id: &str,
    dimensions: usize,
    default_quantization: Quantization,
) -> Result<SqliteVecIndex, LocusError> {
    NamespaceVectorRegistry::new(conn, hlc, device_id).ensure(
        namespace,
        model_id,
        dimensions,
        default_quantization,
        false,
    )
}

/// Missing namespaces are errors. A live, text-only namespace has no index.
pub fn get_namespace_vector_index(
    conn: &Connection,
    namespace: &str,
    expected_dim: Option<usize>,
) -> Result<Option<SqliteVecIndex>, LocusError> {
    let ns = get_namespace(conn, namespace)?
        .ok_or_else(|| LocusError::NamespaceNotFound(namespace.into()))?;
    configured_index(&ns, expected_dim)
}

fn configured_index(
    ns: &NamespaceInfo,
    expected_dim: Option<usize>,
) -> Result<Option<SqliteVecIndex>, LocusError> {
    let Some(expected) = ns.embedding_dim else {
        return Ok(None);
    };
    if let Some(got) = expected_dim {
        if expected != got {
            return Err(LocusError::EmbeddingDimensionMismatch { expected, got });
        }
    }
    let Some(table) = &ns.vec_table_name else {
        return Ok(None);
    };
    if *table != vec_table_name_for_namespace(&ns.name) {
        return Err(LocusError::SqlError(
            "unexpected namespace vector table".into(),
        ));
    }
    SqliteVecIndex::new(table, expected, ns.quantization).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::migrations::{run_migrations, MIGRATIONS},
        state::namespaces::ensure_namespace,
        Quantization::{Binary, Float32, Int8},
        VectorIndex,
    };

    fn setup() -> Result<(Connection, HlcClock), LocusError> {
        let mut conn = crate::open_connection(None, None)?;
        run_migrations(&mut conn, MIGRATIONS)?;
        Ok((conn, HlcClock::new("dev")?))
    }

    fn stamp(conn: &Connection) -> Result<(String, String), LocusError> {
        Ok(conn.query_row(
            "SELECT hlc,device_id FROM namespaces WHERE name='notes'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    fn table_exists(conn: &Connection, name: &str) -> Result<bool, LocusError> {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
            [vec_table_name_for_namespace(name)],
            |r| r.get(0),
        )?)
    }

    #[test]
    fn lazy_registration_preserves_namespace_defaults() -> Result<(), LocusError> {
        let (conn, h) = setup()?;
        assert!(matches!(
            get_namespace_vector_index(&conn, "notes", None),
            Err(LocusError::NamespaceNotFound(_))
        ));
        let original = ensure_namespace(&conn, &h, "old", "notes", Float32)?;
        let before = stamp(&conn)?;
        assert!(get_namespace_vector_index(&conn, "notes", Some(8))?.is_none());
        assert!(!table_exists(&conn, "notes")?);
        let index = ensure_namespace_vector_index(&conn, &h, "dev", "notes", "model", 8, Int8)?;
        assert_eq!(index.quantization(), Float32);
        assert!(table_exists(&conn, "notes")?);
        let ns = get_namespace(&conn, "notes")?.unwrap();
        assert_eq!(ns.created_at, original.created_at);
        assert_eq!(ns.embedding_model.as_deref(), Some("model"));
        assert_eq!(ns.embedding_dim, Some(8));
        assert_eq!(
            ns.vec_table_name,
            Some(vec_table_name_for_namespace("notes"))
        );
        let after = stamp(&conn)?;
        assert!(after.0 > before.0);
        assert_eq!(after.1, "dev");
        let same = ensure_namespace_vector_index(&conn, &h, "other", "notes", "model", 8, Binary)?;
        assert_eq!(same.quantization(), Float32);
        assert_eq!(stamp(&conn)?, after);
        Ok(())
    }

    #[test]
    fn encrypted_namespaces_reopen_independently() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let key = Some([0x34; 32]);
        let mut conn = crate::open_connection(Some(&path), key)?;
        run_migrations(&mut conn, MIGRATIONS)?;
        let h = HlcClock::new("dev")?;
        let cases = [
            ("a", "ollama:nomic-embed-text", 768, Int8),
            ("b", "openai:small", 384, Float32),
            ("c", "binary", 128, Binary),
        ];
        for (name, model, dim, mode) in cases {
            let tx = conn.transaction()?;
            let mut index = ensure_namespace_vector_index(&tx, &h, "dev", name, model, dim, mode)?;
            index.upsert(&tx, 1, &vec![1.; dim])?;
            tx.commit()?;
        }
        drop(conn);
        let conn = crate::open_connection(Some(&path), key)?;
        for (name, model, dim, mode) in cases {
            let index = get_namespace_vector_index(&conn, name, Some(dim))?.unwrap();
            assert_eq!(index.quantization(), mode);
            assert_eq!(index.dimensions(), dim);
            assert_eq!(
                get_namespace(&conn, name)?
                    .unwrap()
                    .embedding_model
                    .as_deref(),
                Some(model)
            );
            assert_eq!(
                index.search(&conn, &vec![1.; dim], 1, None)?[0].chunk_rowid,
                1
            );
        }
        Ok(())
    }

    #[test]
    fn incompatible_writes_and_searches_leave_registration_untouched() -> Result<(), LocusError> {
        let (conn, h) = setup()?;
        ensure_namespace(&conn, &h, "dev", "notes", Int8)?;
        let spec = NamespaceVectorSpec {
            model_id: "m".into(),
            dimensions: 8,
            quantization: Binary,
        };
        let registry = NamespaceVectorRegistry::new(&conn, &h, "dev");
        assert_eq!(
            registry.ensure_with_spec("notes", &spec)?.quantization(),
            Binary
        );
        let changes = conn.total_changes();
        for err in [
            ensure_namespace_vector_index(&conn, &h, "dev", "notes", "m", 7, Int8).unwrap_err(),
            get_namespace_vector_index(&conn, "notes", Some(7)).unwrap_err(),
        ] {
            assert_eq!(err.code(), "EMBEDDING_DIMENSION_MISMATCH");
            assert!(matches!(
                err,
                LocusError::EmbeddingDimensionMismatch {
                    expected: 8,
                    got: 7
                }
            ));
        }
        assert!(
            ensure_namespace_vector_index(&conn, &h, "dev", "notes", "other", 8, Int8).is_err()
        );
        assert_eq!(conn.total_changes(), changes);
        Ok(())
    }

    #[test]
    fn rollback_reverts_registration_and_vectors() -> Result<(), LocusError> {
        let (mut conn, h) = setup()?;
        let original = ensure_namespace(&conn, &h, "dev", "notes", Int8)?;
        let before = stamp(&conn)?;
        let tx = conn.transaction()?;
        let mut index = ensure_namespace_vector_index(&tx, &h, "dev", "notes", "m", 8, Int8)?;
        index.upsert(&tx, 1, &[1.; 8])?;
        assert!(index.upsert(&tx, 2, &[1.; 7]).is_err());
        tx.rollback()?;
        assert_eq!(get_namespace(&conn, "notes")?, Some(original));
        assert_eq!(stamp(&conn)?, before);
        assert!(!table_exists(&conn, "notes")?);
        Ok(())
    }

    #[test]
    fn rejects_another_namespaces_table() -> Result<(), LocusError> {
        let (conn, h) = setup()?;
        for name in ["notes", "other"] {
            ensure_namespace_vector_index(&conn, &h, "dev", name, "m", 8, Int8)?;
        }
        conn.execute(
            "UPDATE namespaces SET vec_table_name=?1 WHERE name='notes'",
            [vec_table_name_for_namespace("other")],
        )?;
        assert!(get_namespace_vector_index(&conn, "notes", None).is_err());
        assert!(ensure_namespace_vector_index(&conn, &h, "dev", "notes", "m", 8, Int8).is_err());
        Ok(())
    }

    #[test]
    fn failed_metadata_write_leaves_no_orphan_table() -> Result<(), LocusError> {
        let (conn, h) = setup()?;
        conn.execute_batch(
            "CREATE TRIGGER reject_registration BEFORE INSERT ON namespaces
        BEGIN SELECT RAISE(ABORT, 'registration failed'); END;",
        )?;
        assert!(ensure_namespace_vector_index(&conn, &h, "dev", "notes", "m", 8, Int8).is_err());
        assert!(!table_exists(&conn, "notes")?);
        assert!(get_namespace(&conn, "notes")?.is_none());
        assert!(conn.is_autocommit());
        Ok(())
    }
}
