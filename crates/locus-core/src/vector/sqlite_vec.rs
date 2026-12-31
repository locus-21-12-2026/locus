//! Per-namespace sqlite-vec indexes on the caller's vault connection.
use rusqlite::{params, Connection};

use super::quantize::encode_vector;
use crate::{LocusError, Quantization, VectorHit, VectorIndex};

pub fn vec_table_name_for_namespace(namespace: &str) -> String {
    let digest = blake3::hash(namespace.as_bytes()).to_hex();
    format!("vec_ns_{}", &digest[..12])
}

/// SQLite cannot bind table identifiers. Only interpolate validated names.
pub fn validate_vec_table_name(name: &str) -> Result<(), LocusError> {
    if name.strip_prefix("vec_ns_").is_some_and(|suffix| {
        suffix.len() == 12
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }) {
        Ok(())
    } else {
        Err(LocusError::SqlError(
            "invalid namespace vector table name".into(),
        ))
    }
}

pub fn drop_table(conn: &Connection, table_name: &str) -> Result<(), LocusError> {
    validate_vec_table_name(table_name)?;
    conn.execute(&format!("DROP TABLE IF EXISTS {table_name}"), [])?;
    Ok(())
}

#[derive(Debug)]
pub struct SqliteVecIndex {
    table_name: String,
    dimensions: usize,
    quantization: Quantization,
}

impl SqliteVecIndex {
    pub fn new(
        table_name: impl Into<String>,
        dimensions: usize,
        quantization: Quantization,
    ) -> Result<Self, LocusError> {
        let table_name = table_name.into();
        validate_vec_table_name(&table_name)?;
        if !(1..=8192).contains(&dimensions) {
            return Err(LocusError::SqlError(
                "vec0 dimensions must be between 1 and 8192".into(),
            ));
        }
        if quantization == Quantization::Binary && dimensions % 8 != 0 {
            return Err(LocusError::SqlError(
                "binary dimensions must be a multiple of 8".into(),
            ));
        }
        Ok(Self {
            table_name,
            dimensions,
            quantization,
        })
    }

    pub fn ensure_table(&self, conn: &Connection) -> Result<(), LocusError> {
        let dim = self.dimensions;
        let column = match self.quantization {
            Quantization::Int8 => format!("int8[{dim}]"),
            Quantization::Float32 => format!("float[{dim}] distance_metric=cosine"),
            Quantization::Binary => format!("bit[{dim}]"),
        };
        conn.execute(
            &format!(
                "CREATE VIRTUAL TABLE IF NOT EXISTS {} USING vec0(
            chunk_rowid INTEGER PRIMARY KEY, embedding {column})",
                self.table_name
            ),
            [],
        )?;
        Ok(())
    }

    fn check_dimensions(&self, vector: &[f32]) -> Result<(), LocusError> {
        if vector.len() != self.dimensions {
            return Err(LocusError::EmbeddingDimensionMismatch {
                expected: self.dimensions,
                got: vector.len(),
            });
        }
        Ok(())
    }

    fn constructor(&self) -> &'static str {
        match self.quantization {
            Quantization::Int8 => "vec_int8",
            Quantization::Float32 => "vec_f32",
            Quantization::Binary => "vec_bit",
        }
    }
}

impl VectorIndex for SqliteVecIndex {
    fn dimensions(&self) -> usize {
        self.dimensions
    }
    fn quantization(&self) -> Quantization {
        self.quantization
    }

    fn upsert(&mut self, conn: &Connection, rowid: i64, vector: &[f32]) -> Result<(), LocusError> {
        self.check_dimensions(vector)?;
        let bytes = encode_vector(vector, self.quantization)?;
        let sql = format!(
            "INSERT INTO {} (chunk_rowid, embedding) VALUES (?1, {}(?2))",
            self.table_name,
            self.constructor()
        );
        // vec0 needs delete + insert. A savepoint also protects standalone replacements.
        conn.execute_batch("SAVEPOINT locus_vec_upsert")?;
        let result = self
            .delete(conn, rowid)
            .and_then(|()| {
                conn.execute(&sql, params![rowid, bytes])?;
                Ok(())
            })
            .and_then(|()| Ok(conn.execute_batch("RELEASE locus_vec_upsert")?));
        if result.is_err() && !conn.is_autocommit() {
            conn.execute_batch("ROLLBACK TO locus_vec_upsert; RELEASE locus_vec_upsert")?;
        }
        result
    }

    fn delete(&mut self, conn: &Connection, rowid: i64) -> Result<(), LocusError> {
        conn.execute(
            &format!("DELETE FROM {} WHERE chunk_rowid = ?1", self.table_name),
            [rowid],
        )?;
        Ok(())
    }

    fn search(
        &self,
        conn: &Connection,
        query: &[f32],
        k: usize,
        allowed_rowids: Option<&[i64]>,
    ) -> Result<Vec<VectorHit>, LocusError> {
        self.check_dimensions(query)?;
        if k == 0 || matches!(allowed_rowids, Some([])) {
            return Ok(Vec::new());
        }
        let bytes = encode_vector(query, self.quantization)?;
        // A single bound array avoids SQLite's parameter limit on large allowlists.
        let ids = allowed_rowids
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| LocusError::SqlError(e.to_string()))?;
        let filter = if ids.is_some() {
            " AND chunk_rowid IN (SELECT value FROM json_each(?3))"
        } else {
            ""
        };
        let table = &self.table_name;
        let ctor = self.constructor();
        let run = |sql: String, limit: i64| -> Result<Vec<VectorHit>, LocusError> {
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = if let Some(ids) = &ids {
                stmt.query(params![bytes, limit, ids])?
            } else {
                stmt.query(params![bytes, limit])?
            };
            let mut hits = Vec::new();
            while let Some(row) = rows.next()? {
                hits.push(VectorHit {
                    chunk_rowid: row.get(0)?,
                    distance: row.get(1)?,
                });
            }
            Ok(hits)
        };

        // vec0 caps k at 4096 and only accepts a single ORDER BY distance.
        // Probe one extra neighbor to detect ties straddling the cutoff.
        if k < 4096 {
            let mut hits = run(
                format!(
                    "SELECT chunk_rowid, distance FROM {table}
                WHERE embedding MATCH {ctor}(?1) AND k = ?2{filter} ORDER BY distance ASC"
                ),
                (k + 1) as i64,
            )?;
            hits.sort_unstable_by(|a, b| {
                a.distance
                    .total_cmp(&b.distance)
                    .then_with(|| a.chunk_rowid.cmp(&b.chunk_rowid))
            });
            if hits.len() <= k || hits[k - 1].distance != hits[k].distance {
                hits.truncate(k);
                return Ok(hits);
            }
        }
        // Resolve boundary ties over all eligible rows using the same distance metric.
        let metric = match self.quantization {
            Quantization::Int8 => "vec_distance_l2",
            Quantization::Float32 => "vec_distance_cosine",
            Quantization::Binary => "vec_distance_hamming",
        };
        run(
            format!(
                "SELECT chunk_rowid, {metric}(embedding, {ctor}(?1)) AS d
             FROM {table} WHERE 1{filter} ORDER BY d ASC, chunk_rowid ASC LIMIT ?2"
            ),
            i64::try_from(k).unwrap_or(i64::MAX),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MODES: [Quantization; 3] = [
        Quantization::Int8,
        Quantization::Float32,
        Quantization::Binary,
    ];
    const A: [f32; 8] = [1.; 8];
    const B: [f32; 8] = [-1.; 8];
    const C: [f32; 8] = [1., 1., 1., 1., -1., -1., -1., -1.];

    fn setup(mode: Quantization) -> Result<(Connection, SqliteVecIndex), LocusError> {
        crate::init_extensions();
        let conn = Connection::open_in_memory()?;
        let index = SqliteVecIndex::new(vec_table_name_for_namespace("notes"), 8, mode)?;
        index.ensure_table(&conn)?;
        Ok((conn, index))
    }

    fn ids(hits: &[VectorHit]) -> Vec<i64> {
        hits.iter().map(|h| h.chunk_rowid).collect()
    }

    #[test]
    fn namespace_identifiers_are_strict() -> Result<(), LocusError> {
        let name = vec_table_name_for_namespace("abc");
        assert_eq!(name, "vec_ns_6437b3ac3846");
        assert_eq!(name, vec_table_name_for_namespace("abc"));
        let (conn, index) = setup(Quantization::Int8)?;
        for bad in [
            "",
            "vec_ns_123",
            "vec_ns_00000000000A",
            "vec_ns_00000000000g",
            "vec_ns_000000000000; DROP TABLE items",
            "vec_ns_000000000000\n",
        ] {
            assert!(validate_vec_table_name(bad).is_err());
            assert!(SqliteVecIndex::new(bad, 8, Quantization::Int8).is_err());
            assert!(drop_table(&conn, bad).is_err());
        }
        drop_table(&conn, &index.table_name)?;
        assert!(index.search(&conn, &A, 1, None).is_err());
        drop_table(&conn, &index.table_name)?;
        Ok(())
    }

    #[test]
    fn rank_replace_and_delete_all_modes() -> Result<(), LocusError> {
        for mode in MODES {
            let (conn, mut index) = setup(mode)?;
            index.ensure_table(&conn)?;
            assert_eq!(index.dimensions(), 8);
            assert_eq!(index.quantization(), mode);
            index.upsert(&conn, 1, &B)?;
            index.upsert(&conn, 2, &C)?;
            index.upsert(&conn, 3, &A)?;
            let hits = index.search(&conn, &A, 3, None)?;
            assert_eq!(ids(&hits), [3, 2, 1], "{mode:?}");
            assert!(hits[0].distance.abs() < 1e-5);
            assert!(hits[1].distance < hits[2].distance);
            assert_eq!(ids(&index.search(&conn, &A, 4096, None)?), [3, 2, 1]);
            index.upsert(&conn, 3, &B)?;
            assert_eq!(ids(&index.search(&conn, &A, 3, None)?), [2, 1, 3]);
            index.delete(&conn, 2)?;
            assert_eq!(ids(&index.search(&conn, &A, 3, None)?), [1, 3]);
        }
        Ok(())
    }

    #[test]
    fn filters_before_knn_and_breaks_boundary_ties() -> Result<(), LocusError> {
        for mode in MODES {
            let (conn, mut index) = setup(mode)?;
            for id in [9, 7, 5, 3] {
                index.upsert(&conn, id, &B)?;
            }
            index.upsert(&conn, 1, &A)?;
            assert_eq!(ids(&index.search(&conn, &A, 1, Some(&[9, 7, 5, 3]))?), [3]);
            assert_eq!(ids(&index.search(&conn, &A, 2, None)?), [1, 3]);
            assert_eq!(ids(&index.search(&conn, &A, 1, Some(&[9]))?), [9]);
            assert!(index.search(&conn, &A, 1, Some(&[42]))?.is_empty());
            drop_table(&conn, &index.table_name)?;
            assert!(index.search(&conn, &A, 1, Some(&[]))?.is_empty());
            assert!(index.search(&conn, &A, 0, None)?.is_empty());
        }
        Ok(())
    }

    #[test]
    fn dimensions_and_invalid_replacements() -> Result<(), LocusError> {
        let (conn, mut index) = setup(Quantization::Float32)?;
        assert!(SqliteVecIndex::new(&index.table_name, 0, Quantization::Int8).is_err());
        assert!(SqliteVecIndex::new(&index.table_name, 7, Quantization::Binary).is_err());
        index.upsert(&conn, 1, &A)?;
        for err in [
            index.upsert(&conn, 1, &A[..7]).unwrap_err(),
            index.search(&conn, &A[..7], 1, None).unwrap_err(),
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
        assert!(index.upsert(&conn, 1, &[0.; 8]).is_err());
        assert_eq!(ids(&index.search(&conn, &A, 1, None)?), [1]);
        Ok(())
    }

    #[test]
    fn failed_insert_restores_deleted_vector() -> Result<(), LocusError> {
        let (conn, mut index) = setup(Quantization::Int8)?;
        index.upsert(&conn, 1, &A)?;
        // Simulate stale metadata. Validation succeeds but vec0 rejects the insert.
        let mut stale = SqliteVecIndex::new(&index.table_name, 16, Quantization::Int8)?;
        assert!(stale.upsert(&conn, 1, &[1.0; 16]).is_err());
        assert!(conn.is_autocommit());
        let hits = index.search(&conn, &A, 1, None)?;
        assert_eq!(ids(&hits), [1]);
        assert_eq!(hits[0].distance, 0.0);
        Ok(())
    }

    #[test]
    fn caller_rollback_reverts_inserts_and_replacements() -> Result<(), LocusError> {
        let (mut conn, mut index) = setup(Quantization::Int8)?;
        let tx = conn.transaction()?;
        index.upsert(&tx, 1, &A)?;
        index.upsert(&tx, 1, &B)?;
        assert_eq!(ids(&index.search(&tx, &B, 1, None)?), [1]);
        tx.rollback()?;
        assert!(index.search(&conn, &B, 1, None)?.is_empty());
        Ok(())
    }
}
