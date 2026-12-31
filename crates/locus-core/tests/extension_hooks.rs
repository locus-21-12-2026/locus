//! Exercise the public extension points without a platform keychain or external service.
use locus_core::{
    audit::AuditListOptions,
    memory::{MemoryPutInput, MemorySearchOptions},
    vector::{vec_table_name_for_namespace, SqliteVecIndex},
    AuditEvent, AuditSink, KeyProvider, Locus, LocusError, OperationHook, Quantization,
    ReadOnlyLocus, VaultConfig, VectorHit, VectorIndex,
};
use rusqlite::Connection;
use std::sync::{Arc, Mutex};

struct Keys(bool);
impl KeyProvider for Keys {
    fn master_key(&self) -> Result<[u8; 32], LocusError> {
        if self.0 {
            Ok([61; 32])
        } else {
            Err(LocusError::IoError("key unavailable".into()))
        }
    }
}

struct Policy;
impl OperationHook for Policy {
    fn before_write(&self, _: &str, content: &str) -> Result<(), LocusError> {
        if content == "blocked" {
            return Err(LocusError::SqlError("denied".into()));
        }
        Ok(())
    }
    fn after_search(&self, namespace: &str, _: &str, count: usize) -> Result<(), LocusError> {
        assert_eq!((namespace, count), ("default", 1));
        Err(LocusError::IoError("search hook unavailable".into()))
    }
}

#[derive(Default)]
struct OfflineSink(Mutex<Vec<AuditEvent>>);
impl AuditSink for OfflineSink {
    fn record(&self, event: &AuditEvent) -> Result<(), LocusError> {
        self.0.lock().unwrap().push(event.clone());
        Err(LocusError::IoError("sink unavailable".into()))
    }
}

#[test]
fn policy_precedes_writes_but_external_sink_follows_commit() -> Result<(), LocusError> {
    let dir = tempfile::tempdir()?;
    let sink = Arc::new(OfflineSink::default());
    let open = |available| {
        Locus::open_with_hooks(
            VaultConfig::new(dir.path()),
            Some(Arc::new(Keys(available))),
            sink.clone(),
            Arc::new(Policy),
        )
    };
    assert!(matches!(open(false), Err(LocusError::IoError(_))));
    assert!(!dir.path().join("vault.db").exists());
    let db = open(true)?;
    let input = |text: &str| MemoryPutInput {
        content: text.into(),
        metadata_json: r#"{"note":"private-marker"}"#.into(),
        ..Default::default()
    };
    assert!(matches!(
        db.memory_put_many(vec![input("allowed"), input("blocked")]),
        Err(LocusError::SqlError(_))
    ));
    assert!(db.memory_list(&Default::default())?.is_empty());
    assert!(db.audit_list(&AuditListOptions::default())?.is_empty());
    assert!(sink.0.lock().unwrap().is_empty());

    let err = db.memory_put(input("private-marker")).unwrap_err();
    assert!(matches!(err, LocusError::IoError(ref s) if s == "sink unavailable"));
    let entries = db.audit_list(&Default::default())?;
    assert_eq!(entries.len(), 1);
    let id = entries[0].target_id.as_deref().unwrap();
    assert!(matches!(
        db.memory_search("private", None, &MemorySearchOptions::default()),
        Err(LocusError::IoError(s)) if s == "search hook unavailable"
    ));
    assert_eq!(db.audit_list(&Default::default())?, entries);
    let external = sink.0.lock().unwrap().clone();
    assert_eq!(external.len(), 1);
    assert_eq!(external[0].operation, "memory.put");
    assert_eq!(external[0].target_id.as_deref(), Some(id));
    let serialized = serde_json::to_string(&(external, entries.clone())).unwrap();
    assert!(!serialized.contains("private-marker"));
    assert!(!serialized.contains(&"3d".repeat(32)));
    db.close()?;
    let reader = ReadOnlyLocus::open_with_key_provider(dir.path(), Arc::new(Keys(true)))?;
    assert_eq!(reader.memory_get(id)?.unwrap().content, "private-marker");
    reader.close()
}

// Locus has no VectorIndex injection parameter. Compare the public trait
// directly against a small reference index for unit vectors.
#[derive(Default)]
struct Reference(Vec<(i64, Vec<f32>)>);
impl VectorIndex for Reference {
    fn dimensions(&self) -> usize {
        2
    }
    fn quantization(&self) -> Quantization {
        Quantization::Float32
    }
    fn upsert(&mut self, db: &Connection, id: i64, v: &[f32]) -> Result<(), LocusError> {
        self.delete(db, id)?;
        self.0.push((id, v.to_vec()));
        Ok(())
    }
    fn delete(&mut self, _: &Connection, id: i64) -> Result<(), LocusError> {
        self.0.retain(|(key, _)| *key != id);
        Ok(())
    }
    fn search(
        &self,
        _: &Connection,
        q: &[f32],
        k: usize,
        allowed: Option<&[i64]>,
    ) -> Result<Vec<VectorHit>, LocusError> {
        let mut hits: Vec<_> = self
            .0
            .iter()
            .filter(|(id, _)| allowed.is_none_or(|ids| ids.contains(id)))
            .map(|(id, v)| VectorHit {
                chunk_rowid: *id,
                distance: 1.0 - v[0] * q[0] - v[1] * q[1],
            })
            .collect();
        hits.sort_by(|a, b| {
            a.distance
                .total_cmp(&b.distance)
                .then(a.chunk_rowid.cmp(&b.chunk_rowid))
        });
        hits.truncate(k);
        Ok(hits)
    }
}

#[test]
fn vector_trait_matches_reference_for_replace_filter_and_delete() -> Result<(), LocusError> {
    locus_core::init_extensions();
    let db = Connection::open_in_memory()?;
    let mut actual = SqliteVecIndex::new(
        &vec_table_name_for_namespace("test"),
        2,
        Quantization::Float32,
    )?;
    actual.ensure_table(&db)?;
    let mut reference = Reference::default();
    assert_eq!(actual.dimensions(), reference.dimensions());
    assert_eq!(actual.quantization(), reference.quantization());
    let q = [1., 0.];
    for index in [&mut actual as &mut dyn VectorIndex, &mut reference] {
        index.upsert(&db, 1, &q)?;
        index.upsert(&db, 2, &[0., 1.])?;
        index.upsert(&db, 3, &q)?;
        index.upsert(&db, 1, &[-1., 0.])?;
    }
    for allowed in [None, Some(&[1, 2][..]), Some(&[][..])] {
        assert_eq!(
            actual.search(&db, &q, 2, allowed)?,
            reference.search(&db, &q, 2, allowed)?
        );
    }
    actual.delete(&db, 3)?;
    reference.delete(&db, 3)?;
    assert_eq!(
        actual.search(&db, &q, 3, None)?,
        reference.search(&db, &q, 3, None)?
    );
    Ok(())
}
