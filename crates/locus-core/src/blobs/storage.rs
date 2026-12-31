//! Content-addressed storage beneath a trusted vault directory.
use super::format;
use crate::{EncryptionMode, LocusError};
use chacha20poly1305::{ChaCha20Poly1305, KeyInit};
use std::{
    fs::{self, File},
    io::{BufReader, BufWriter, ErrorKind, Write},
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrittenBlob {
    pub blob_id: String,
    pub size_bytes: u64,
    pub stored_bytes: u64,
    pub dedup_hit: bool,
}

pub struct BlobDiskStore {
    root: PathBuf,
    cipher: Option<ChaCha20Poly1305>,
    #[cfg(test)]
    pub(super) before: Box<dyn Fn(PublishStep) -> std::io::Result<()> + Send + Sync>,
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PublishStep {
    Write,
    Sync,
    Rename,
    SyncDestination,
}

fn digest(id: &str) -> Result<blake3::Hash, LocusError> {
    if id.bytes().any(|b| b.is_ascii_uppercase()) {
        return Err(LocusError::BlobCorrupted("invalid blob ID".into()));
    }
    blake3::Hash::from_hex(id).map_err(|_| LocusError::BlobCorrupted("invalid blob ID".into()))
}

fn check_dir(path: &Path) -> Result<(), LocusError> {
    match fs::symlink_metadata(path) {
        Ok(m) if !m.is_dir() => Err(LocusError::IoError("expected a blob directory".into())),
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

// Rust's portable file API only supports opening directories this way on Unix.
#[cfg(unix)]
fn sync_dir(dir: &Path) -> std::io::Result<()> {
    let dir = if dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        dir
    };
    File::open(dir)?.sync_all()
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> std::io::Result<()> {
    Ok(())
}

// The caller may supply a vault path whose parents do not exist yet.
fn ensure_vault(dir: &Path) -> std::io::Result<()> {
    if dir.as_os_str().is_empty() || dir.try_exists()? {
        return Ok(());
    }
    if let Some(parent) = dir.parent() {
        ensure_vault(parent)?;
        fs::create_dir_all(dir)?;
        sync_dir(parent)?;
    }
    Ok(())
}

impl BlobDiskStore {
    pub fn new(vault_dir: impl AsRef<Path>, encryption: EncryptionMode) -> Self {
        let cipher = match encryption {
            EncryptionMode::Key(key) => Some(ChaCha20Poly1305::new(
                &format::derive_blob_subkey(&key).into(),
            )),
            EncryptionMode::None => None,
        };
        Self {
            root: vault_dir.as_ref().join("blobs"),
            cipher,
            #[cfg(test)]
            before: Box::new(|_| Ok(())),
        }
    }

    fn path(&self, id: &blake3::Hash) -> Result<PathBuf, LocusError> {
        let hex = id.to_hex();
        let first = self.root.join(&hex[..2]);
        let shard = first.join(&hex[2..4]);
        for dir in [&self.root, &first, &shard] {
            check_dir(dir)?;
        }
        let path = shard.join(format!("{hex}.lblob"));
        match fs::symlink_metadata(&path) {
            Ok(m) if !m.is_file() => {
                Err(LocusError::IoError("expected a regular blob file".into()))
            }
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e.into()),
            _ => Ok(path),
        }
    }

    // Persist the final name, both shard entries and the blobs entry in the vault.
    // Repeat on dedup hits: a prior rename may have succeeded before an fsync failed.
    fn sync_destination(&self, target: &Path) -> std::io::Result<()> {
        for dir in target.ancestors().skip(1) {
            sync_dir(dir)?;
            if Some(dir) == self.root.parent() {
                break;
            }
        }
        Ok(())
    }

    /// Compression is best effort. Builds without zstd always write uncompressed chunks.
    pub fn write_blob(&self, plaintext: &[u8], compress: bool) -> Result<WrittenBlob, LocusError> {
        let id = blake3::hash(plaintext);
        let target = self.path(&id)?;
        let result = |stored_bytes, dedup_hit| WrittenBlob {
            blob_id: id.to_hex().to_string(),
            size_bytes: plaintext.len() as u64,
            stored_bytes,
            dedup_hit,
        };
        match fs::metadata(&target) {
            Ok(meta) => {
                self.sync_destination(&target)?;
                return Ok(result(meta.len(), true));
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let tmp = self.root.join(".tmp");
        check_dir(&tmp)?;
        if let Some(vault) = self.root.parent() {
            ensure_vault(vault)?;
        }
        fs::create_dir_all(&tmp)?;
        let name = crate::encode_hex(&format::random::<16>()?);
        let staging = tmp.join(format!("{name}.tmp"));
        let file = File::create_new(&staging)?;
        let written = (|| {
            let mut writer = BufWriter::new(file);
            #[cfg(test)]
            (self.before)(PublishStep::Write)?;
            format::encode(&mut writer, plaintext, &id, self.cipher.as_ref(), compress)?;
            writer.flush()?;
            #[cfg(test)]
            (self.before)(PublishStep::Sync)?;
            writer.get_ref().sync_all()?;
            let size = writer.get_ref().metadata()?.len();
            drop(writer);
            let parent = target
                .parent()
                .ok_or_else(|| LocusError::IoError("missing shard directory".into()))?;
            fs::create_dir_all(parent)?;
            #[cfg(test)]
            (self.before)(PublishStep::Rename)?;
            fs::rename(&staging, &target)?;
            #[cfg(test)]
            (self.before)(PublishStep::SyncDestination)?;
            self.sync_destination(&target)?;
            sync_dir(&tmp)?;
            Ok(result(size, false))
        })();
        if written.is_err() {
            let _ = fs::remove_file(staging);
        }
        written
    }

    pub fn read_blob(&self, blob_id: &str) -> Result<Vec<u8>, LocusError> {
        let id = digest(blob_id)?;
        let file = File::open(self.path(&id)?).map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                LocusError::BlobNotFound(blob_id.into())
            } else {
                e.into()
            }
        })?;
        format::decode(BufReader::new(file), &id, self.cipher.as_ref())
    }

    pub fn remove_blob_file(&self, blob_id: &str) -> Result<bool, LocusError> {
        match fs::remove_file(self.path(&digest(blob_id)?)?) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// Run at exclusive vault startup before admitting writers.
    pub fn cleanup_tmp(&self) -> Result<usize, LocusError> {
        let tmp = self.root.join(".tmp");
        check_dir(&self.root)?;
        check_dir(&tmp)?;
        let entries = match fs::read_dir(tmp) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e.into()),
        };
        let mut count = 0;
        for entry in entries {
            let entry = entry?;
            if entry.file_type()?.is_file() && entry.path().extension() == Some("tmp".as_ref()) {
                fs::remove_file(entry.path())?;
                count += 1;
            }
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: EncryptionMode = EncryptionMode::Key([9; 32]);

    #[test]
    fn publish_into_new_vault_and_retry() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let vault = dir.path().join("nested/vault");
        let store = BlobDiskStore::new(&vault, KEY);
        let written = store.write_blob(b"durable", false)?;
        let reopened = BlobDiskStore::new(&vault, KEY);
        assert_eq!(reopened.read_blob(&written.blob_id)?, b"durable");
        assert!(reopened.write_blob(b"durable", false)?.dedup_hit);
        assert_eq!(reopened.cleanup_tmp()?, 0);
        Ok(())
    }

    #[test]
    fn encrypted_shards_dedup_and_delete() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let store = BlobDiskStore::new(dir.path(), KEY);
        let secret = b"private text that should never appear on disk";
        let first = store.write_blob(secret, false)?;
        let id = &first.blob_id;
        assert_eq!(id, &blake3::hash(secret).to_hex().to_string());
        let file = dir
            .path()
            .join(format!("blobs/{}/{}/{id}.lblob", &id[..2], &id[2..4]));
        let raw = fs::read(&file)?;
        assert!(!first.dedup_hit);
        assert_eq!(first.size_bytes, secret.len() as u64);
        assert_eq!(first.stored_bytes, raw.len() as u64);
        assert!(!raw.windows(secret.len()).any(|w| w == secret));
        assert_eq!(store.read_blob(id)?, secret);
        fs::remove_dir(store.root.join(".tmp"))?;
        let second = store.write_blob(secret, true)?;
        assert!(second.dedup_hit);
        assert_eq!(first.stored_bytes, second.stored_bytes);
        assert!(!store.root.join(".tmp").exists());
        assert_eq!(raw, fs::read(&file)?);
        let wrong = BlobDiskStore::new(dir.path(), EncryptionMode::Key([2; 32]));
        assert_eq!(wrong.read_blob(id).unwrap_err().code(), "BLOB_CORRUPTED");
        let other = store.write_blob(b"other", false)?;
        fs::rename(file, store.path(&digest(&other.blob_id)?)?)?;
        assert_eq!(
            store.read_blob(&other.blob_id).unwrap_err().code(),
            "BLOB_CORRUPTED"
        );
        assert!(store.remove_blob_file(&other.blob_id)?);
        assert!(!store.remove_blob_file(&other.blob_id)?);
        assert_eq!(store.read_blob(id).unwrap_err().code(), "BLOB_NOT_FOUND");
        Ok(())
    }

    #[test]
    fn dev_roundtrip_and_safe_cleanup() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let store = BlobDiskStore::new(dir.path(), EncryptionMode::None);
        assert_eq!(store.cleanup_tmp()?, 0);
        let blob = store.write_blob(b"example", false)?;
        assert_eq!(store.read_blob(&blob.blob_id)?, b"example");
        let tmp = store.root.join(".tmp");
        fs::write(tmp.join("orphan.tmp"), b"partial")?;
        fs::write(tmp.join("keep"), b"unrelated")?;
        fs::create_dir(tmp.join("nested.tmp"))?;
        assert_eq!(store.cleanup_tmp()?, 1);
        assert!(tmp.join("keep").exists() && tmp.join("nested.tmp").is_dir());
        for id in [
            "",
            "../vault.db",
            &"A".repeat(64),
            &"z".repeat(64),
            &"0".repeat(65),
        ] {
            assert!(store.read_blob(id).is_err());
            assert!(store.remove_blob_file(id).is_err());
        }
        Ok(())
    }
}
