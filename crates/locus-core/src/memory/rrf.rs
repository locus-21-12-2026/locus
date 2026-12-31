//! Keyword query preparation and rank fusion for hybrid memory search.
use crate::VectorHit;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::hash::Hash;

/// Build a literal OR expression to bind as a MATCH parameter.
/// Skip the keyword branch when there are no searchable terms.
pub fn sanitize_fts5_query(raw: &str) -> Option<String> {
    let mut query = String::new();
    // Keep combining diacritics attached so unicode61 can fold decomposed accents.
    let is_diacritic = |c: char| ('\u{0300}'..='\u{036f}').contains(&c);
    for token in raw.split(|c: char| !c.is_alphanumeric() && c != '"' && !is_diacritic(c)) {
        let term = token
            .trim_start_matches(|c| c == '"' || is_diacritic(c))
            .trim_end_matches('"');
        if term.is_empty() {
            continue;
        }
        if !query.is_empty() {
            query.push_str(" OR ");
        }
        query.push('"');
        query.push_str(&term.replace('"', "\"\""));
        query.push('"');
    }
    (!query.is_empty()).then_some(query)
}

/// Number of candidates to retrieve from each branch before fusion.
pub fn candidate_pool_size(k: usize) -> usize {
    if k == 0 {
        0
    } else {
        k.saturating_mul(4).max(40)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RrfConfig {
    #[serde(rename = "k", alias = "r0")]
    pub r0: f64,
    pub vector_weight: f64,
    pub fts_weight: f64,
}

impl Default for RrfConfig {
    fn default() -> Self {
        Self {
            r0: 60.0,
            vector_weight: 0.6,
            fts_weight: 0.4,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FtsHit {
    pub chunk_rowid: i64,
    pub bm25: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VectorScore {
    pub rank: usize,
    pub distance: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FtsScore {
    pub rank: usize,
    pub bm25: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FusedChunkHit {
    pub chunk_rowid: i64,
    pub score: f64,
    pub vector_score: Option<VectorScore>,
    pub fts_score: Option<FtsScore>,
}

fn sort_hits(hits: &mut [FusedChunkHit]) {
    hits.sort_unstable_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.chunk_rowid.cmp(&b.chunk_rowid))
    });
}

/// Fuse best-first lists using each chunk's first occurrence per branch.
/// Distances and BM25 values are retained for display only.
pub fn fuse_rrf(
    vec_hits: &[VectorHit],
    fts_hits: &[FtsHit],
    config: &RrfConfig,
) -> Vec<FusedChunkHit> {
    let mut candidates = HashMap::new();
    let empty = |chunk_rowid| FusedChunkHit {
        chunk_rowid,
        score: 0.0,
        vector_score: None,
        fts_score: None,
    };
    for (i, hit) in vec_hits.iter().enumerate() {
        let candidate = candidates
            .entry(hit.chunk_rowid)
            .or_insert_with(|| empty(hit.chunk_rowid));
        if candidate.vector_score.is_none() {
            let rank = i + 1;
            candidate.vector_score = Some(VectorScore {
                rank,
                distance: hit.distance,
            });
            candidate.score += config.vector_weight / (config.r0 + rank as f64);
        }
    }
    for (i, hit) in fts_hits.iter().enumerate() {
        let candidate = candidates
            .entry(hit.chunk_rowid)
            .or_insert_with(|| empty(hit.chunk_rowid));
        if candidate.fts_score.is_none() {
            let rank = i + 1;
            candidate.fts_score = Some(FtsScore {
                rank,
                bm25: hit.bm25,
            });
            candidate.score += config.fts_weight / (config.r0 + rank as f64);
        }
    }
    let mut hits: Vec<_> = candidates.into_values().collect();
    sort_hits(&mut hits);
    hits
}

/// Keep the best chunk per parent, applying the limit after deduplication.
pub fn dedupe_by_parent<F, P>(
    mut hits: Vec<FusedChunkHit>,
    mut parent_id_for_chunk: F,
    limit: usize,
) -> Vec<FusedChunkHit>
where
    F: FnMut(i64) -> P,
    P: Eq + Hash,
{
    sort_hits(&mut hits);
    let mut seen = HashSet::new();
    hits.into_iter()
        .filter(|hit| seen.insert(parent_id_for_chunk(hit.chunk_rowid)))
        .take(limit)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_terms_and_escapes_embedded_quotes() {
        for (raw, expected) in [
            ("gpt-4o foo:bar", r#""gpt" OR "4o" OR "foo" OR "bar""#),
            ("\"unclosed", r#""unclosed""#),
            ("C++ (test) * OR NOT", r#""C" OR "test" OR "OR" OR "NOT""#),
            ("café 東京", r#""café" OR "東京""#),
            ("a\"b", r#""a""b""#),
        ] {
            assert_eq!(sanitize_fts5_query(raw).as_deref(), Some(expected));
        }
        for raw in ["", "  ", "-:^() * \"\"…"] {
            assert_eq!(sanitize_fts5_query(raw), None);
        }
    }

    #[test]
    fn decomposed_accents_match_precomposed_words() -> rusqlite::Result<()> {
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE VIRTUAL TABLE docs USING fts5(body, tokenize='unicode61 remove_diacritics 2');
             INSERT INTO docs VALUES ('naïve'), ('nai'), ('ve');",
        )?;
        for raw in ["naïve", "nai\u{0308}ve"] {
            let query = sanitize_fts5_query(raw).unwrap();
            let mut stmt = db.prepare("SELECT body FROM docs WHERE docs MATCH ?1")?;
            let matches = stmt
                .query_map([query], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(matches, ["naïve"]);
        }
        assert_eq!(sanitize_fts5_query("\u{0308}"), None);
        Ok(())
    }

    #[test]
    fn literal_terms_match_in_fts5() -> rusqlite::Result<()> {
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE VIRTUAL TABLE docs USING fts5(body);
            INSERT INTO docs VALUES ('café 東京 AND user gpt test unclosed a b');",
        )?;
        for raw in [
            "gpt-4o",
            "user:42",
            "\"unclosed",
            "C++ (test) * OR NOT",
            "^AND NEAR()",
            "café 東京",
            "a\"b",
            "user\0test",
        ] {
            let query = sanitize_fts5_query(raw).unwrap();
            let count: i64 = db.query_row(
                "SELECT count(*) FROM docs WHERE docs MATCH ?1",
                [query],
                |row| row.get(0),
            )?;
            assert_eq!(count, 1, "{raw}");
        }
        Ok(())
    }

    fn vector(chunk_rowid: i64) -> VectorHit {
        VectorHit {
            chunk_rowid,
            distance: 0.25,
        }
    }
    fn keyword(chunk_rowid: i64) -> FtsHit {
        FtsHit {
            chunk_rowid,
            bm25: -2.0,
        }
    }

    #[test]
    fn default_scores_include_only_present_branches() {
        let hits = fuse_rrf(
            &[vector(1), vector(2)],
            &[keyword(3), keyword(2)],
            &RrfConfig::default(),
        );
        assert_eq!(
            hits.iter().map(|h| h.chunk_rowid).collect::<Vec<_>>(),
            [2, 1, 3]
        );
        assert_eq!(hits[0].score, 0.6 / 62.0 + 0.4 / 62.0);
        assert_eq!(
            hits[0].vector_score,
            Some(VectorScore {
                rank: 2,
                distance: 0.25
            })
        );
        assert_eq!(
            hits[0].fts_score,
            Some(FtsScore {
                rank: 2,
                bm25: -2.0
            })
        );
        assert_eq!(hits[1].score, 0.6 / 61.0);
        assert_eq!(hits[1].fts_score, None);
        assert_eq!(hits[2].score, 0.4 / 61.0);
        assert_eq!(hits[2].vector_score, None);
    }

    #[test]
    fn custom_weights_and_duplicate_candidates() {
        let config = RrfConfig {
            r0: 2.0,
            vector_weight: 0.25,
            fts_weight: 0.75,
        };
        let hits = fuse_rrf(
            &[vector(5), vector(5), vector(6)],
            &[keyword(7), keyword(5)],
            &config,
        );
        assert_eq!(hits.len(), 3);
        assert_eq!(hits[0].score, 0.25 / 3.0 + 0.75 / 4.0);
        assert_eq!(hits[1].score, 0.75 / 3.0);
        assert_eq!(hits[2].score, 0.25 / 5.0);
    }

    #[test]
    fn equal_scores_prefer_lower_rowid() {
        let config = RrfConfig {
            vector_weight: 0.5,
            fts_weight: 0.5,
            ..Default::default()
        };
        let hits = fuse_rrf(&[vector(8)], &[keyword(3)], &config);
        assert_eq!(hits[0].chunk_rowid, 3);
        assert_eq!(hits[1].chunk_rowid, 8);
    }

    #[test]
    fn best_chunk_per_parent_before_limit() {
        let mut hits = fuse_rrf(
            &[vector(1), vector(2), vector(3), vector(4)],
            &[],
            &RrfConfig::default(),
        );
        let expected = vec![hits[0].clone(), hits[2].clone()];
        hits.reverse();
        assert!(dedupe_by_parent(hits.clone(), |id| id, 0).is_empty());
        assert_eq!(
            dedupe_by_parent(hits, |id| if id <= 2 { 1 } else { id }, 2),
            expected
        );
    }

    #[test]
    fn pool_size_has_floor_and_saturates() {
        for (k, size) in [
            (0, 0),
            (1, 40),
            (10, 40),
            (11, 44),
            (usize::MAX, usize::MAX),
        ] {
            assert_eq!(candidate_pool_size(k), size);
        }
    }
}
