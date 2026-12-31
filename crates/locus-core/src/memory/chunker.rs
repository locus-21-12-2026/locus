use crate::LocusError;
use serde::{Deserialize, Serialize};

/// Limits and overlap count Unicode scalar values.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChunkConfig {
    pub enabled: bool,
    pub max_chars: usize,
    pub overlap: usize,
    pub separators: Vec<String>,
}

impl Default for ChunkConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_chars: 1500,
            overlap: 200,
            separators: ["\n## ", "\n### ", "\n\n", "\n", ". ", " "]
                .into_iter()
                .map(String::from)
                .collect(),
        }
    }
}

impl ChunkConfig {
    pub fn disabled() -> Self {
        Self {
            enabled: false,
            ..Self::default()
        }
    }
}

/// Split oversized text at structural boundaries, preserving all whitespace.
/// Each chunk after the first repeats the previous chunk's final overlap characters.
pub fn chunk_text(content: &str, config: &ChunkConfig) -> Result<Vec<String>, LocusError> {
    let limit = config.max_chars;
    if limit == 0 || config.overlap >= limit {
        return Err(LocusError::SqlError(
            "max_chars must be positive and overlap must be less than max_chars".into(),
        ));
    }
    if !config.enabled || content.chars().nth(limit).is_none() {
        return Ok(vec![content.to_owned()]);
    }

    // Process subsegments depth first without making call depth depend on user input.
    let mut pending = vec![(content, config.separators.as_slice())];
    let mut chunks = Vec::new();
    let mut current = String::new();
    let mut used = 0;
    while let Some((piece, separators)) = pending.pop() {
        let len = piece.chars().take(limit + 1).count();
        if len <= limit - used {
            current.push_str(piece);
            used += len;
            continue;
        }
        let capacity = if chunks.is_empty() {
            limit
        } else {
            limit - config.overlap
        };
        if len > capacity {
            if let Some((index, sep)) = separators
                .iter()
                .enumerate()
                .find(|(_, sep)| !sep.is_empty() && boundaries(piece, sep).next().is_some())
            {
                let rest = &separators[index + 1..];
                let base = pending.len();
                let mut start = 0;
                for end in boundaries(piece, sep).chain(std::iter::once(piece.len())) {
                    pending.push((&piece[start..end], rest));
                    start = end;
                }
                pending[base..].reverse();
                continue;
            }
        }

        if used > config.overlap {
            flush(&mut chunks, &mut current, config.overlap);
            used = config.overlap;
            // The overlap may leave too little room for a previously fitting piece.
            if len > limit - used {
                pending.push((piece, separators));
                continue;
            }
        }

        // With no finer separator, stream even very long tokens in one pass.
        let mut remaining = piece;
        while let Some((cut, _)) = remaining.char_indices().nth(limit - used) {
            current.push_str(&remaining[..cut]);
            remaining = &remaining[cut..];
            flush(&mut chunks, &mut current, config.overlap);
            used = config.overlap;
        }
        current.push_str(remaining);
        used += remaining.chars().count();
    }
    chunks.push(current);
    Ok(chunks)
}

fn flush(chunks: &mut Vec<String>, current: &mut String, overlap: usize) {
    let start = current
        .char_indices()
        .rev()
        .take(overlap)
        .last()
        .map_or(current.len(), |(i, _)| i);
    let tail = current[start..].to_owned();
    chunks.push(std::mem::replace(current, tail));
}

// Keep Markdown markers with their titles and other delimiters with the preceding text.
fn boundaries<'a>(text: &'a str, sep: &'a str) -> impl Iterator<Item = usize> + 'a {
    let offset = match sep {
        "\n## " | "\n### " => 1,
        _ => sep.len(),
    };
    text.match_indices(sep)
        .map(move |(i, _)| i + offset)
        .filter(move |&i| i < text.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(max_chars: usize, overlap: usize) -> ChunkConfig {
        ChunkConfig {
            max_chars,
            overlap,
            ..Default::default()
        }
    }

    #[test]
    fn verbatim_fast_paths() {
        for text in ["", " a ", "😀中文!"] {
            assert_eq!(chunk_text(text, &config(4, 0)).unwrap(), [text]);
        }
        let long = "abc ".repeat(4000);
        assert_eq!(chunk_text(&long, &ChunkConfig::disabled()).unwrap(), [long]);
    }

    #[test]
    fn headings_take_priority_over_spaces_and_lines() {
        let text = "intro text\n## One\nabc\n### Two\nxyz";
        assert_eq!(
            chunk_text(text, &config(14, 0)).unwrap(),
            ["intro text\n", "## One\nabc\n", "### Two\nxyz"]
        );
    }

    #[test]
    fn cascade_and_greedy_merge() {
        for sep in ["\n\n", "\n", ". ", " "] {
            let first = format!("abcd{sep}");
            let input = format!("{first}efgh");
            assert_eq!(
                chunk_text(&input, &config(7, 0)).unwrap(),
                [first.as_str(), "efgh"]
            );
        }
        assert_eq!(
            chunk_text("aa bb cc dd", &config(6, 0)).unwrap(),
            ["aa bb ", "cc dd"]
        );
    }

    #[test]
    fn hard_cut_long_token() {
        let chunks = chunk_text(&"a".repeat(4000), &ChunkConfig::default()).unwrap();
        assert_eq!(
            chunks.iter().map(String::len).collect::<Vec<_>>(),
            [1500, 1500, 1400]
        );
    }

    #[test]
    fn unicode_overlap_and_custom_separators() {
        let mut cfg = config(5, 2);
        cfg.separators = vec!["".into(), "|".into()];
        assert_eq!(
            chunk_text("猫😀a|中文語", &cfg).unwrap(),
            ["猫😀a|", "a|中文語"]
        );
        assert_eq!(
            chunk_text("😀中文猫犬鳥魚", &cfg).unwrap(),
            ["😀中文猫犬", "猫犬鳥魚"]
        );
    }

    #[test]
    fn overlap_always_advances_and_reconstructs_input() {
        let text = "ab cd\n## 水😀\n\nxyz. longtoken\n### End ";
        for limit in 1..=16 {
            for overlap in 0..limit {
                let chunks = chunk_text(text, &config(limit, overlap)).unwrap();
                let mut rebuilt = String::new();
                for (i, chunk) in chunks.iter().enumerate() {
                    assert!(chunk.chars().count() <= limit);
                    let skip = if i == 0 { 0 } else { overlap };
                    assert!(chunk.chars().count() > skip);
                    assert!(rebuilt.ends_with(&chunk.chars().take(skip).collect::<String>()));
                    rebuilt.extend(chunk.chars().skip(skip));
                }
                assert_eq!(rebuilt, text);
            }
        }
    }

    #[test]
    fn invalid_limits_return_errors() {
        for cfg in [config(0, 0), config(3, 3), config(3, 4)] {
            assert!(matches!(
                chunk_text("x", &cfg),
                Err(LocusError::SqlError(_))
            ));
        }
    }
}
