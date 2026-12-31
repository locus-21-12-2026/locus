//! Vault keys shared by SDK creation and read-only CLI access.
use std::path::{Component, Path, PathBuf};

use rand::{rngs::OsRng, RngCore};

use crate::{encode_hex, parse_key_hex, KeyProvider, LocusError};

const SERVICE: &str = "locus-vault";

/// Resolve symlinks in the existing prefix even before the vault is created.
pub fn keychain_account_for_vault(vault_path: &Path) -> String {
    let absolute = std::path::absolute(vault_path).unwrap_or_else(|_| vault_path.to_owned());
    let mut path = absolute.clone();
    for prefix in absolute.ancestors() {
        if let Ok(mut resolved) = prefix.canonicalize() {
            if let Ok(suffix) = absolute.strip_prefix(prefix) {
                for part in suffix.components() {
                    match part {
                        Component::ParentDir => {
                            resolved.pop();
                        }
                        Component::Normal(name) => resolved.push(name),
                        _ => {}
                    }
                }
            }
            path = resolved;
            break;
        }
    }
    let hash = blake3::hash(path.as_os_str().as_encoded_bytes());
    format!("vault-{}", &hash.to_hex()[..16])
}

#[doc(hidden)]
pub trait KeychainBackend: Send + Sync {
    fn get_secret(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, LocusError>;
    /// Insert only. Return false if another opener already created the key.
    fn set_secret(&self, service: &str, account: &str, secret: &[u8]) -> Result<bool, LocusError>;
    fn delete_secret(&self, service: &str, account: &str) -> Result<(), LocusError>;
}

pub struct OsKeychainBackend;

pub struct KeychainKeyProvider<B = OsKeychainBackend> {
    backend: B,
    account: String,
    vault_path: PathBuf,
    auto_create: bool,
}

impl KeychainKeyProvider {
    /// Pass false for read-only inspection so missing keys are never generated.
    pub fn new(vault_path: &Path, auto_create: bool) -> Self {
        Self::with_backend(vault_path, auto_create, OsKeychainBackend)
    }
}

impl<B: KeychainBackend> KeychainKeyProvider<B> {
    fn with_backend(path: &Path, auto_create: bool, backend: B) -> Self {
        Self {
            backend,
            account: keychain_account_for_vault(path),
            vault_path: path.to_owned(),
            auto_create,
        }
    }
}

impl<B: KeychainBackend> KeyProvider for KeychainKeyProvider<B> {
    fn master_key(&self) -> Result<[u8; 32], LocusError> {
        // Check before lookup: a concurrent creator stores the credential before opening SQLite.
        let may_create = self.auto_create && !self.vault_path.try_exists()?;
        let mut entry = self.backend.get_secret(SERVICE, &self.account)?;
        if entry.is_none() && may_create {
            let mut key = [0; 32];
            OsRng
                .try_fill_bytes(&mut key)
                .map_err(|_| LocusError::IoError("OS randomness unavailable".into()))?;
            if self
                .backend
                .set_secret(SERVICE, &self.account, encode_hex(&key).as_bytes())?
            {
                return Ok(key);
            }
            // A concurrent creator won. Only its persisted key can open this vault.
            entry = self.backend.get_secret(SERVICE, &self.account)?;
        }
        let bytes = entry.ok_or_else(|| {
            LocusError::EncryptionKeyInvalid(
                "No vault key found in the OS keychain. Supply LOCUS_KEY or encryption: { key }"
                    .into(),
            )
        })?;
        // Keychain entries must use the exact stored representation without padding.
        let hex = std::str::from_utf8(&bytes)
            .ok()
            .filter(|s| s.len() == 64)
            .ok_or_else(|| LocusError::EncryptionKeyInvalid("Invalid keychain entry".into()))?;
        parse_key_hex(hex)
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use security_framework::{
        base::Error,
        os::macos::keychain::SecKeychain,
        passwords::{delete_generic_password, get_generic_password},
    };
    use security_framework_sys::base::{errSecDuplicateItem, errSecItemNotFound};

    fn failure(error: Error) -> LocusError {
        LocusError::IoError(format!("macOS Keychain failed (OSStatus {})", error.code()))
    }

    impl KeychainBackend for OsKeychainBackend {
        fn get_secret(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, LocusError> {
            match get_generic_password(service, account) {
                Ok(secret) => Ok(Some(secret)),
                Err(e) if e.code() == errSecItemNotFound => Ok(None),
                Err(e) => Err(failure(e)),
            }
        }

        fn set_secret(
            &self,
            service: &str,
            account: &str,
            secret: &[u8],
        ) -> Result<bool, LocusError> {
            let keychain = SecKeychain::default().map_err(failure)?;
            match keychain.add_generic_password(service, account, secret) {
                Ok(()) => Ok(true),
                Err(e) if e.code() == errSecDuplicateItem => Ok(false),
                Err(e) => Err(failure(e)),
            }
        }

        fn delete_secret(&self, service: &str, account: &str) -> Result<(), LocusError> {
            delete_generic_password(service, account).map_err(failure)
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn unavailable() -> LocusError {
    LocusError::EncryptionKeyInvalid(
        "OS keychain unavailable on this platform. Supply LOCUS_KEY or encryption: { key }".into(),
    )
}

#[cfg(not(target_os = "macos"))]
impl KeychainBackend for OsKeychainBackend {
    fn get_secret(&self, _: &str, _: &str) -> Result<Option<Vec<u8>>, LocusError> {
        Err(unavailable())
    }
    fn set_secret(&self, _: &str, _: &str, _: &[u8]) -> Result<bool, LocusError> {
        Err(unavailable())
    }
    fn delete_secret(&self, _: &str, _: &str) -> Result<(), LocusError> {
        Err(unavailable())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::{hash_map::Entry, HashMap},
        sync::{Barrier, Mutex},
    };

    #[derive(Default)]
    struct InMemoryKeychainBackend {
        entries: Mutex<HashMap<(String, String), Vec<u8>>>,
        race: Option<Barrier>,
    }
    impl KeychainBackend for InMemoryKeychainBackend {
        fn get_secret(&self, s: &str, a: &str) -> Result<Option<Vec<u8>>, LocusError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .get(&(s.into(), a.into()))
                .cloned())
        }
        fn set_secret(&self, s: &str, a: &str, key: &[u8]) -> Result<bool, LocusError> {
            if let Some(b) = &self.race {
                b.wait();
            }
            if let Entry::Vacant(slot) = self.entries.lock().unwrap().entry((s.into(), a.into())) {
                slot.insert(key.to_vec());
                return Ok(true);
            }
            Ok(false)
        }
        fn delete_secret(&self, s: &str, a: &str) -> Result<(), LocusError> {
            self.entries.lock().unwrap().remove(&(s.into(), a.into()));
            Ok(())
        }
    }
    fn provider(create: bool) -> KeychainKeyProvider<InMemoryKeychainBackend> {
        KeychainKeyProvider::with_backend(Path::new("vault.db"), create, Default::default())
    }
    #[test]
    fn creates_once_and_reopens() {
        let mut p = provider(true);
        let key = p.master_key().unwrap();
        assert_eq!(p.master_key().unwrap(), key);
        assert_eq!(
            p.backend
                .get_secret("locus-vault", &p.account)
                .unwrap()
                .unwrap(),
            encode_hex(&key).as_bytes()
        );
        p.auto_create = false;
        let reader: Box<dyn KeyProvider> = Box::new(p);
        assert_eq!(reader.master_key().unwrap(), key);
    }
    #[test]
    fn read_only_never_creates() {
        let p = provider(false);
        assert!(matches!(
            p.master_key(),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert!(p.backend.entries.lock().unwrap().is_empty());
        p.backend
            .set_secret(SERVICE, &p.account, "ab".repeat(32).as_bytes())
            .unwrap();
        assert_eq!(p.master_key().unwrap(), [0xab; 32]);
    }
    #[test]
    fn concurrent_creation_uses_winning_key() {
        let mut p = provider(true);
        p.backend.race = Some(Barrier::new(2));
        std::thread::scope(|scope| {
            let other = scope.spawn(|| p.master_key().unwrap());
            let key = p.master_key().unwrap();
            assert_eq!(other.join().unwrap(), key);
            assert_eq!(p.master_key().unwrap(), key);
        });
    }
    #[test]
    fn corrupt_entries_are_never_replaced() {
        let p = provider(true);
        for secret in [
            vec![b'a'; 2],
            vec![b'g'; 64],
            vec![0xff; 64],
            format!("aé{}", "0".repeat(61)).into_bytes(),
            format!(" {}", "0".repeat(64)).into_bytes(),
        ] {
            p.backend.set_secret(SERVICE, &p.account, &secret).unwrap();
            assert!(matches!(
                p.master_key(),
                Err(LocusError::EncryptionKeyInvalid(_))
            ));
            assert_eq!(
                p.backend.get_secret(SERVICE, &p.account).unwrap(),
                Some(secret)
            );
            p.backend.delete_secret(SERVICE, &p.account).unwrap();
        }
    }
    #[test]
    fn missing_credential_never_replaces_an_existing_vault_key() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let backend = InMemoryKeychainBackend::default();
        let first = KeychainKeyProvider::with_backend(&path, true, backend);
        let key = first.master_key()?;
        let db = crate::db::DbHandle::open(&path, crate::EncryptionMode::Key(key))?;
        db.apply_migrations(crate::db::migrations::MIGRATIONS)?;
        db.close()?;
        let before = std::fs::read(&path)?;
        first.backend.delete_secret(SERVICE, &first.account)?;
        assert!(matches!(
            first.master_key(),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        let reopen = KeychainKeyProvider::with_backend(&path, true, first.backend);
        assert!(matches!(
            reopen.master_key(),
            Err(LocusError::EncryptionKeyInvalid(_))
        ));
        assert!(reopen.backend.entries.lock().unwrap().is_empty());
        assert!(before == std::fs::read(&path)?);
        reopen
            .backend
            .set_secret(SERVICE, &reopen.account, encode_hex(&key).as_bytes())?;
        let reader =
            crate::ReadOnlyLocus::open_with_key_provider(dir.path(), std::sync::Arc::new(reopen))?;
        assert!(reader.is_encrypted());
        reader.close()
    }

    #[test]
    fn locked_and_denied_keychains_fail_closed() -> Result<(), LocusError> {
        struct Unavailable(bool);
        impl KeychainBackend for Unavailable {
            fn get_secret(&self, _: &str, _: &str) -> Result<Option<Vec<u8>>, LocusError> {
                if self.0 {
                    Err(LocusError::IoError("locked".into()))
                } else {
                    Ok(None)
                }
            }
            fn set_secret(&self, _: &str, _: &str, _: &[u8]) -> Result<bool, LocusError> {
                assert!(!self.0, "attempted write to locked keychain");
                Err(LocusError::IoError("denied".into()))
            }
            fn delete_secret(&self, _: &str, _: &str) -> Result<(), LocusError> {
                panic!("unexpected deletion")
            }
        }
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        for locked in [false, true] {
            let provider = KeychainKeyProvider::with_backend(&path, true, Unavailable(locked));
            let config = crate::VaultConfig::new(dir.path());
            assert!(matches!(
                config.encryption,
                crate::VaultEncryption::Keychain
            ));
            let result = crate::Locus::open_with_hooks(
                config,
                Some(std::sync::Arc::new(provider)),
                std::sync::Arc::new(crate::NoopAuditSink),
                std::sync::Arc::new(crate::NoopOperationHook),
            );
            assert!(matches!(result, Err(LocusError::IoError(_))));
            assert!(!path.exists());
        }
        Ok(())
    }

    #[test]
    fn stable_account_before_and_after_creation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.db");
        let id = keychain_account_for_vault(&path);
        assert_eq!(
            id,
            keychain_account_for_vault(&dir.path().join("missing/../vault.db"))
        );
        assert_ne!(id, keychain_account_for_vault(&dir.path().join("other.db")));
        std::fs::File::create(&path).unwrap();
        assert_eq!(id, keychain_account_for_vault(&path));
        let hash = blake3::hash(path.canonicalize().unwrap().as_os_str().as_encoded_bytes());
        assert_eq!(id, format!("vault-{}", &hash.to_hex()[..16]));
    }
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn unavailable_backend_guides_callers() {
        for create in [false, true] {
            let err = KeychainKeyProvider::new(Path::new("vault.db"), create)
                .master_key()
                .unwrap_err();
            assert!(err.to_string().contains("LOCUS_KEY"));
        }
    }
}
