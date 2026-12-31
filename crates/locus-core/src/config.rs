use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::traits::Quantization;

/// Encryption configuration for a Locus vault.
#[derive(Debug, Clone)]
pub enum EncryptionMode {
    /// 32-byte Master Vault Key used for SQLCipher page encryption and derived blob subkeys.
    Key([u8; 32]),
    /// Unencrypted development/debugging mode.
    None,
}

/// High-level encryption configuration accepted by [`VaultConfig`] and `Locus`/`ReadOnlyLocus`.
#[derive(Debug, Clone)]
pub enum VaultEncryption {
    /// Caller-provided 32-byte Master Vault Key.
    Key([u8; 32]),
    /// Auto-create/load the 32-byte Master Vault Key from the OS Keychain.
    Keychain,
    /// Unencrypted development/debugging mode.
    None,
}

impl From<EncryptionMode> for VaultEncryption {
    fn from(mode: EncryptionMode) -> Self {
        match mode {
            EncryptionMode::Key(k) => VaultEncryption::Key(k),
            EncryptionMode::None => VaultEncryption::None,
        }
    }
}

/// Top-level configuration used to open a Locus vault.
#[derive(Debug, Clone)]
pub struct VaultConfig {
    pub path: PathBuf,
    pub default_namespace: String,
    pub encryption: VaultEncryption,
    pub default_quantization: Quantization,
    pub audit_enabled: bool,
}

impl VaultConfig {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            default_namespace: "default".to_string(),
            encryption: VaultEncryption::Keychain,
            default_quantization: Quantization::Int8,
            audit_enabled: true,
        }
    }

    pub fn with_namespace(mut self, namespace: impl Into<String>) -> Self {
        self.default_namespace = namespace.into();
        self
    }

    pub fn with_encryption(mut self, encryption: impl Into<VaultEncryption>) -> Self {
        self.encryption = encryption.into();
        self
    }

    pub fn with_quantization(mut self, quantization: Quantization) -> Self {
        self.default_quantization = quantization;
        self
    }

    pub fn with_audit(mut self, enabled: bool) -> Self {
        self.audit_enabled = enabled;
        self
    }
}

/// Runtime metadata returned by `engine_info()`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineInfo {
    pub core_version: String,
    pub sqlite_version: String,
    pub vec_version: String,
    pub cipher_version: String,
}

/// Output of the Milestone 1 end-to-end smoke check.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SmokeReport {
    pub db_path: String,
    pub encrypted: bool,
    pub journal_mode: String,
    pub fts_hits: Vec<String>,
    pub vec_hits: Vec<(i64, f32)>,
}
