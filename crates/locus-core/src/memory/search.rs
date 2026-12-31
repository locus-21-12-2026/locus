//! Retrieve both ranked lists from one SQLite snapshot, then fuse and hydrate.
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashSet;

use super::{
    rrf::{
        candidate_pool_size, fuse_rrf, sanitize_fts5_query, FtsHit, FtsScore, RrfConfig,
        VectorScore,
    },
    store::{now_ms, read_tags, tags_json, MemoryStore},
};
use crate::{vector::registry::get_namespace_vector_index, LocusError, VectorIndex};

#[derive(Debug, Default, Clone)]
pub struct MemorySearchFilter {
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub created_after: Option<i64>,
    pub created_before: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct MemorySearchOptions {
    pub namespace: String,
    pub k: usize,
    pub hybrid: bool,
    pub vector_only: bool,
    pub rrf: RrfConfig,
    pub dedupe_by_parent: bool,
    pub include_parent_content: bool,
    pub filter: MemorySearchFilter,
}
impl Default for MemorySearchOptions {
    fn default() -> Self {
        Self {
            namespace: "default".into(),
            k: 10,
            hybrid: true,
            vector_only: false,
            rrf: RrfConfig::default(),
            dedupe_by_parent: true,
            include_parent_content: false,
            filter: MemorySearchFilter::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchHit {
    pub id: String,
    pub chunk_id: String,
    pub chunk_index: usize,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_content: Option<String>,
    pub score: f64,
    pub vector_score: Option<VectorScore>,
    pub fts_score: Option<FtsScore>,
    pub tags: Vec<String>,
    pub source: Option<String>,
    pub metadata: serde_json::Value,
    pub created_at: i64,
}

// Apply every predicate before either branch limits its candidates.
const ELIGIBLE: &str = "FROM memory_chunks c JOIN memories m ON m.id=c.parent_id
    WHERE m.namespace=?1 AND c.namespace=?1 AND m.deleted_at IS NULL AND c.deleted_at IS NULL
    AND (m.expires_at IS NULL OR m.expires_at>?2)
    AND (?3 IS NULL OR m.source=?3)
    AND (?4 IS NULL OR m.created_at>?4)
    AND (?5 IS NULL OR m.created_at<?5)
    AND (?6='[]' OR NOT EXISTS (SELECT value FROM json_each(?6)
        EXCEPT SELECT value FROM json_each(m.tags_json)))";

pub fn memory_search(
    store: &MemoryStore<'_>,
    query: &str,
    query_vector: Option<&[f32]>,
    opts: &MemorySearchOptions,
) -> Result<Vec<MemorySearchHit>, LocusError> {
    let hits = store
        .db
        .with_tx(|c| retrieve(c, query, query_vector, opts))?;
    store
        .hook
        .after_search(&opts.namespace, query, hits.len())?;
    store
        .db
        .with_conn(|c| store.audit(c, &opts.namespace, "memory.search", None))?;
    Ok(hits)
}

pub(crate) fn memory_search_conn(
    c: &Connection,
    query: &str,
    query_vector: Option<&[f32]>,
    opts: &MemorySearchOptions,
) -> Result<Vec<MemorySearchHit>, LocusError> {
    retrieve(c, query, query_vector, opts)
}

fn retrieve(
    c: &Connection,
    query: &str,
    query_vector: Option<&[f32]>,
    opts: &MemorySearchOptions,
) -> Result<Vec<MemorySearchHit>, LocusError> {
    let n = candidate_pool_size(opts.k);
    if n == 0 {
        return Ok(Vec::new());
    }
    let now = now_ms()?;
    let f = &opts.filter;
    let tags = tags_json(&f.tags)?;
    let mut vectors = vec![];
    if let Some(v) = query_vector.filter(|_| opts.hybrid || opts.vector_only) {
        if let Some(index) = get_namespace_vector_index(c, &opts.namespace, Some(v.len()))? {
            let mut stmt = c.prepare_cached(&format!("SELECT c.chunk_rowid {ELIGIBLE}"))?;
            let allowed = stmt
                .query_map(
                    params![
                        opts.namespace,
                        now,
                        f.source,
                        f.created_after,
                        f.created_before,
                        tags
                    ],
                    |r| r.get(0),
                )?
                .collect::<rusqlite::Result<Vec<i64>>>()?;
            vectors = index.search(c, v, n, Some(&allowed))?;
        }
    }
    let mut keywords = vec![];
    if !opts.vector_only {
        if let Some(terms) = sanitize_fts5_query(query) {
            let mut stmt = c.prepare_cached(&format!(
                "SELECT rowid,bm25(memory_chunks_fts) AS score
                FROM memory_chunks_fts WHERE memory_chunks_fts MATCH ?7
                AND rowid IN (SELECT c.chunk_rowid {ELIGIBLE})
                ORDER BY score ASC,rowid ASC LIMIT ?8"
            ))?;
            keywords = stmt
                .query_map(
                    params![
                        opts.namespace,
                        now,
                        f.source,
                        f.created_after,
                        f.created_before,
                        tags,
                        terms,
                        i64::try_from(n).unwrap_or(i64::MAX)
                    ],
                    |r| {
                        Ok(FtsHit {
                            chunk_rowid: r.get(0)?,
                            bm25: r.get(1)?,
                        })
                    },
                )?
                .collect::<rusqlite::Result<_>>()?;
        }
    }

    let mut hydrate = c.prepare_cached(
        "SELECT m.id,c.chunk_id,c.chunk_index,c.content,
        CASE WHEN ?2 THEN m.content END,m.tags_json,m.source,m.metadata_json,m.created_at
        FROM memory_chunks c JOIN memories m ON m.id=c.parent_id WHERE c.chunk_rowid=?1",
    )?;
    let mut seen = HashSet::new();
    let mut hits = Vec::new();
    for hit in fuse_rrf(&vectors, &keywords, &opts.rrf) {
        let mut rows = hydrate.query(params![hit.chunk_rowid, opts.include_parent_content])?;
        let row = rows
            .next()?
            .ok_or_else(|| LocusError::SqlError("missing ranked chunk".into()))?;
        let id: String = row.get(0)?;
        if opts.dedupe_by_parent && !seen.insert(id.clone()) {
            continue;
        }
        hits.push(MemorySearchHit {
            id,
            chunk_id: row.get(1)?,
            chunk_index: row.get(2)?,
            content: row.get(3)?,
            parent_content: row.get(4)?,
            score: hit.score,
            vector_score: hit.vector_score,
            fts_score: hit.fts_score,
            tags: read_tags(row)?,
            source: row.get(6)?,
            metadata: serde_json::from_str(&row.get::<_, String>(7)?)
                .map_err(|e| LocusError::SqlError(e.to_string()))?,
            created_at: row.get(8)?,
        });
        if hits.len() == opts.k {
            break;
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::{
        memory_get, memory_list, memory_put, memory_put_many,
        store::tests::{count, embedded, embeddings, input, Fixture},
    };
    use crate::OperationHook;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn hybrid_ranking_and_branch_selection() -> Result<(), LocusError> {
        struct Hook(AtomicUsize);
        impl OperationHook for Hook {
            fn after_search(&self, _: &str, _: &str, n: usize) -> Result<(), LocusError> {
                self.0.store(n, Ordering::Relaxed);
                Ok(())
            }
        }
        let fixture = Fixture::new()?;
        let hook = Hook(AtomicUsize::new(0));
        let mut s = fixture.store();
        s.hook = &hook;
        let opts = MemorySearchOptions::default();
        let keyword = memory_put(&s, input("needle"))?;
        let v = [1., 0.];
        let fallback = memory_search(&s, "needle", Some(&v), &opts)?;
        assert_eq!(fallback[0].id, keyword.id);
        assert!(fallback[0].vector_score.is_none());
        let semantic = memory_put(&s, embedded("semantic", v.to_vec()))?;
        let both = memory_put(&s, embedded("needle context", vec![0., 1.]))?;
        let hits = memory_search(&s, "needle", Some(&v), &opts)?;
        assert_eq!(hook.0.load(Ordering::Relaxed), 3);
        assert_eq!(
            hits.iter().map(|h| &h.id).collect::<Vec<_>>(),
            [&both.id, &semantic.id, &keyword.id]
        );
        assert_eq!(hits[0].fts_score.as_ref().unwrap().rank, 2);
        assert_eq!(hits[0].vector_score.as_ref().unwrap().rank, 2);
        assert_eq!(hits[0].score, 0.6 / 62.0 + 0.4 / 62.0);
        assert_eq!(hits, memory_search(&s, "needle", Some(&v), &opts)?);
        let only = MemorySearchOptions {
            vector_only: true,
            hybrid: false,
            ..Default::default()
        };
        let vectors = memory_search(&s, "needle", Some(&v), &only)?;
        assert_eq!(vectors.len(), 2);
        assert_eq!(vectors[0].id, semantic.id);
        assert!(vectors.iter().all(|h| h.fts_score.is_none()));
        let fts = MemorySearchOptions {
            hybrid: false,
            ..Default::default()
        };
        assert_eq!(
            memory_search(&s, "needle", Some(&[1.]), &fts)?,
            memory_search(&s, "needle", None, &opts)?
        );
        assert!(memory_search(&s, "(**):", None, &opts)?.is_empty());
        assert_eq!(
            memory_search(&s, "gpt-4o: \"needle* (", None, &opts)?.len(),
            2
        );
        assert_eq!(
            memory_search(&s, "needle", Some(&[1.]), &opts)
                .unwrap_err()
                .code(),
            "EMBEDDING_DIMENSION_MISMATCH"
        );
        assert_eq!(
            count(
                &s,
                "SELECT count(*) FROM audit_log WHERE operation='memory.search'"
            )?,
            8
        );
        Ok(())
    }

    #[test]
    fn all_filters_apply_before_both_candidate_limits() -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let mut good = embedded("keyword long document", vec![0., 1.]);
        good.tags = vec!["blue".into(), "red".into()];
        good.source = Some("chat".into());
        let mut wrong = good.clone();
        wrong.content = "keyword".into();
        wrong.embeddings = embeddings(vec![vec![1., 0.]]);
        let mut expired = wrong.clone();
        expired.expires_at = Some(1);
        let expired = memory_put(&s, expired)?;
        assert!(memory_get(&s, &expired.id)?.is_none());
        assert!(memory_list(&s, &Default::default())?.is_empty());
        let mut other = wrong.clone();
        other.namespace = "other".into();
        memory_put(&s, other)?;
        let mut source = wrong.clone();
        source.source = None;
        memory_put(&s, source)?;
        wrong.tags.pop();
        memory_put_many(&s, vec![wrong; 42])?;
        let keep = memory_put(&s, good)?;
        let mut opts = MemorySearchOptions {
            k: 1,
            filter: MemorySearchFilter {
                source: Some("chat".into()),
                tags: vec!["red".into(), "blue".into()],
                ..Default::default()
            },
            ..Default::default()
        };
        let search = |o: &MemorySearchOptions| memory_search(&s, "keyword", Some(&[1., 0.]), o);
        let hits = search(&opts)?;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, keep.id);
        assert_eq!(hits[0].vector_score.as_ref().unwrap().rank, 1);
        assert_eq!(hits[0].fts_score.as_ref().unwrap().rank, 1);
        opts.filter.created_after = Some(keep.created_at);
        assert!(search(&opts)?.is_empty());
        opts.filter.created_after = None;
        opts.filter.created_before = Some(keep.created_at);
        assert!(search(&opts)?.is_empty());
        Ok(())
    }

    #[test]
    fn deduplication_and_parent_hydration_are_optional() -> Result<(), LocusError> {
        let fixture = Fixture::new()?;
        let s = fixture.store();
        let mut item = input("cat one cat two");
        item.precomputed_chunks = Some(vec!["cat one".into(), "cat two".into()]);
        item.metadata_json = r#"{"origin":"local"}"#.into();
        let m = memory_put(&s, item)?;
        let mut opts = MemorySearchOptions::default();
        let hits = memory_search(&s, "cat", None, &opts)?;
        assert_eq!(hits.len(), 1);
        assert!(hits[0].parent_content.is_none());
        assert_eq!(hits[0].metadata["origin"], "local");
        opts.dedupe_by_parent = false;
        opts.include_parent_content = true;
        let hits = memory_search(&s, "cat", None, &opts)?;
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[1].chunk_index, 1);
        assert_ne!(hits[0].chunk_id, hits[1].chunk_id);
        assert!(hits
            .iter()
            .all(|h| h.id == m.id && h.parent_content.as_ref() == Some(&m.content)));
        Ok(())
    }
}
