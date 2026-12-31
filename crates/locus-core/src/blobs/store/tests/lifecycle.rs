use super::*;
use crate::blobs::{format::CHUNK_SIZE, storage::PublishStep};
use rand::{rngs::StdRng, RngCore, SeedableRng};

#[test]
fn encrypted_sizes_and_bytes_survive_reopen() -> Result<(), LocusError> {
    let (dir, db) = vault()?;
    let mut rng = StdRng::seed_from_u64(55);
    let mut fixtures = Vec::new();
    {
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        for size in [
            0,
            CHUNK_SIZE - 1,
            CHUNK_SIZE,
            CHUNK_SIZE + 1,
            CHUNK_SIZE * 16,
        ] {
            let mut data = vec![0; size];
            rng.fill_bytes(&mut data);
            let stat = store.put(&data, options("binary"))?;
            assert_eq!(stat.blob_id, blake3::hash(&data).to_hex().as_str());
            assert_eq!(stat.size_bytes, size as u64);
            assert_eq!(
                stat.stored_bytes,
                (30 + size + 20 * size.div_ceil(CHUNK_SIZE)) as u64
            );
            assert_eq!(
                stat.stored_bytes,
                fs::metadata(store.path(&stat.blob_id))?.len()
            );
            fixtures.push((stat, data));
        }
    }
    drop(db);
    let db = DbHandle::open(dir.path().join("vault.db"), KEY)?;
    let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
    assert_eq!(store.gc()?, 0);
    let listed = store.list(&BlobListOptions::default())?;
    assert_eq!(listed.len(), fixtures.len());
    for (stat, data) in fixtures {
        assert!(listed.contains(&stat));
        assert_eq!(store.stat(&stat.blob_id)?.as_ref(), Some(&stat));
        assert_eq!(store.get(&stat.blob_id)?, Some(data));
        assert!(store.delete(&stat.blob_id)?);
        assert!(!store.delete(&stat.blob_id)?);
        assert!(!store.path(&stat.blob_id).exists());
    }
    Ok(())
}

#[test]
fn failed_publication_leaves_no_live_metadata_or_partial_files() -> Result<(), LocusError> {
    use PublishStep::*;
    for step in [Write, Sync, Rename, SyncDestination] {
        let (dir, db) = vault()?;
        let mut store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let data = vec![55; CHUNK_SIZE + 1];
        let id = blake3::hash(&data).to_hex().to_string();
        Arc::get_mut(&mut store.disk).unwrap().before = Box::new(move |current| {
            if current == step {
                return Err(std::io::Error::other("injected publication failure"));
            }
            Ok(())
        });
        assert!(matches!(
            store.put(&data, options("test")),
            Err(LocusError::IoError(_))
        ));
        assert!(store.stat(&id)?.is_none());
        assert!(store.get(&id)?.is_none());
        assert_eq!(fs::read_dir(store.root.join(".tmp"))?.count(), 0);
        // A failed directory sync can leave a complete but unregistered file.
        assert_eq!(store.path(&id).exists(), step == SyncDestination);
        if step == SyncDestination {
            assert_eq!(store.disk.read_blob(&id)?, data);
        }
        drop(store);
        let retry = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        assert_eq!(retry.put(&data, options("test"))?.blob_id, id);
        assert_eq!(retry.gc()?, 0);
        assert_eq!(retry.get(&id)?, Some(data));
    }
    Ok(())
}

#[test]
fn interrupted_publication_recovery() -> Result<(), LocusError> {
    const CHILD: &str = "LOC55_TEST_CRASH_STAGE";
    const DATA: &[u8] = b"unregistered fixture";
    if let Some(stage) = std::env::var_os(CHILD) {
        let db = DbHandle::open("vault.db", KEY)?;
        let mut store = BlobStore::open(&db, ".", KEY, Quantization::Int8)?;
        Arc::get_mut(&mut store.disk).unwrap().before = Box::new(move |step| {
            if (stage == "staged" && step == PublishStep::Rename)
                || (stage == "published" && step == PublishStep::SyncDestination)
            {
                std::process::exit(55);
            }
            Ok(())
        });
        store.put(DATA, options("child"))?;
        panic!("child missed interruption");
    }
    for stage in ["staged", "published"] {
        let (dir, db) = vault()?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        let live = store.put(b"committed", options("parent"))?;
        drop(store);
        drop(db);
        // Exit without unwinding to bypass normal cleanup on either side of rename.
        let status = std::process::Command::new(std::env::current_exe()?)
            .arg("interrupted_publication_recovery")
            .current_dir(dir.path())
            .env(CHILD, stage)
            .status()?;
        assert_eq!(status.code(), Some(55));
        let tmp = dir.path().join("blobs/.tmp");
        assert_eq!(fs::read_dir(&tmp)?.count(), usize::from(stage == "staged"));
        let db = DbHandle::open(dir.path().join("vault.db"), KEY)?;
        let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
        assert_eq!(fs::read_dir(tmp)?.count(), 0);
        let id = blake3::hash(DATA).to_hex().to_string();
        assert_eq!(store.get(&id)?, None);
        assert_eq!(store.path(&id).exists(), stage == "published");
        assert_eq!(store.gc()?, usize::from(stage == "published"));
        assert_eq!(store.gc()?, 0);
        assert!(!store.path(&id).exists());
        assert_eq!(store.get(&live.blob_id)?, Some(b"committed".to_vec()));
    }
    Ok(())
}

#[test]
fn gc_rechecks_revivals_after_interrupted_unlink() -> Result<(), LocusError> {
    let (dir, db) = vault()?;
    let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
    let retired = store.put(b"retired", options("first"))?;
    let revived = store.put(b"revived", options("second"))?;
    // Recreate a crash after committing the tombstones but before either unlink.
    db.with_tx(|tx| {
        for stat in [&retired, &revived] {
            let (stamp, now) = store.stamp()?;
            tx.query_row(
                DELETE,
                params![stat.blob_id, now, stamp, store.device],
                stat_row,
            )?;
        }
        Ok(())
    })?;
    drop(store);
    drop(db);
    let db = DbHandle::open(dir.path().join("vault.db"), KEY)?;
    let store = BlobStore::open(&db, dir.path(), KEY, Quantization::Int8)?;
    assert!(store.get(&retired.blob_id)?.is_none());
    assert!(store.get(&revived.blob_id)?.is_none());
    let new = store.put(b"revived", options("first"))?;
    assert_eq!(new.namespace, "first");
    assert_eq!(new.blob_id, revived.blob_id);
    assert_eq!(store.gc()?, 1);
    assert!(!store.path(&retired.blob_id).exists());
    assert_eq!(store.get(&new.blob_id)?, Some(b"revived".to_vec()));
    assert_eq!(store.gc()?, 0);
    Ok(())
}
