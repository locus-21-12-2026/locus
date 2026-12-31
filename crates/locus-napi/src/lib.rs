mod tasks;
mod types;
mod vault;

use std::path::PathBuf;

use locus_core::memory::chunker::ChunkConfig;
use napi::bindgen_prelude::{AsyncTask, Env, Result, Task};
use napi_derive::napi;

pub use types::*;
pub use vault::{NativeReadOnlyVault, NativeVault};

#[napi(object)]
pub struct JsEngineInfo {
    pub core_version: String,
    pub sqlite_version: String,
    pub vec_version: String,
    pub cipher_version: String,
}

#[napi(object)]
pub struct JsVecHit {
    pub chunk_rowid: i64,
    pub distance: f64,
}

#[napi(object)]
pub struct JsSmokeReport {
    pub db_path: String,
    pub encrypted: bool,
    pub journal_mode: String,
    pub fts_hits: Vec<String>,
    pub vec_hits: Vec<JsVecHit>,
}

#[napi]
pub fn engine_info() -> Result<JsEngineInfo> {
    let info = locus_core::engine_info().map_err(to_napi_err)?;
    Ok(JsEngineInfo {
        core_version: info.core_version,
        sqlite_version: info.sqlite_version,
        vec_version: info.vec_version,
        cipher_version: info.cipher_version,
    })
}

/// Pure text chunking helper so `@locus/sdk` can chunk and embed before acquiring write locks.
#[napi]
pub fn chunk_text(content: String, opts: Option<JsChunkOptions>) -> Result<Vec<String>> {
    let cfg = opts.map(ChunkConfig::from).unwrap_or_default();
    locus_core::memory::chunker::chunk_text(&content, &cfg).map_err(to_napi_err)
}

pub struct SmokeTask {
    db_path: String,
    key_hex: Option<String>,
}

#[napi]
impl Task for SmokeTask {
    type Output = locus_core::SmokeReport;
    type JsValue = JsSmokeReport;

    fn compute(&mut self) -> Result<Self::Output> {
        let key = match &self.key_hex {
            Some(hex) => Some(locus_core::parse_key_hex(hex).map_err(to_napi_err)?),
            None => None,
        };
        let path = PathBuf::from(&self.db_path);
        locus_core::run_smoke_test(&path, key).map_err(to_napi_err)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(JsSmokeReport {
            db_path: output.db_path,
            encrypted: output.encrypted,
            journal_mode: output.journal_mode,
            fts_hits: output.fts_hits,
            vec_hits: output
                .vec_hits
                .into_iter()
                .map(|(chunk_rowid, distance)| JsVecHit {
                    chunk_rowid,
                    distance: distance as f64,
                })
                .collect(),
        })
    }
}

#[napi]
pub fn run_smoke_test(db_path: String, key_hex: Option<String>) -> AsyncTask<SmokeTask> {
    AsyncTask::new(SmokeTask { db_path, key_hex })
}
