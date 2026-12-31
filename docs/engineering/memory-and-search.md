# Memory and Search

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

Implementation details for the Rust `VectorIndex` trait, quantization encoding, Reciprocal Rank Fusion (RRF) hybrid search, pluggable embedder contract, and recursive structure-aware chunker. Table DDL lives in [Database and Schema](database-and-schema.md).

---

## Swappable `VectorIndex` Trait (`locus-core`)

`sqlite-vec` is the v0.1 default, isolated behind a clean internal trait so an optional HNSW accelerator can be added later without changing the SDK API or storage contract:

```rust
pub enum Quantization {
    Int8,    // default
    Float32, // full precision
    Binary,  // ultra-compact sign-bit packed
}

pub struct VectorHit {
    pub chunk_rowid: i64,
    pub distance: f32, // normalized lower-is-better metric
}

pub trait VectorIndex: Send + Sync {
    fn dimensions(&self) -> usize;
    fn quantization(&self) -> Quantization;
    fn upsert(&mut self, conn: &Connection, rowid: i64, vector: &[f32]) -> Result<(), LocusError>;
    fn delete(&mut self, conn: &Connection, rowid: i64) -> Result<(), LocusError>;
    fn search(
        &self,
        conn: &Connection,
        query: &[f32],
        k: usize,
        allowed_rowids: Option<&[i64]>,
    ) -> Result<Vec<VectorHit>, LocusError>;
}
```

`SqliteVecIndex` implements `VectorIndex` against the namespace's `vec_ns_<hash>` virtual table using the caller's active SQLite transaction (`&Connection`) so row, FTS5, and vector updates stay **strictly atomic**.

---

## Quantization Encoding

Before encoding, vectors are **L2-normalized** (`v / ||v||_2`; guard zero-norm vectors with an error).

| Mode | Encoding | Size (384-dim) | `sqlite-vec` Type | Distance |
| :--- | :--- | :--- | :--- | :--- |
| **`int8`** *(default)* | `round(clamp(v[i], -1.0, 1.0) * 127.0) as i8` | **384 B** | `int8[D]` | L2 / cosine approximation on normalized `int8` |
| **`float32`** | Raw little-endian IEEE-754 `f32` | 1,536 B | `float[D]` | Cosine distance |
| **`binary`** | `bit_i = 1` if `v[i] >= 0.0` else `0`, packed LSB-first | **48 B** | `bit[D]` | Hamming distance |

---

## Hybrid Search Pipeline (RRF)

When `memory.search(query, opts)` runs with `hybrid: true` (default when an embedder is configured):

### 1. Pre-Filter Eligibility
Restrict candidates to live, non-expired records in the target namespace matching metadata filters:
- `namespace = ?`
- `deleted_at IS NULL`
- `(expires_at IS NULL OR expires_at > ?now)`
- Optional filters: `source = ?`, `tags` (every requested tag present in `tags_json`), `createdAfter`, `createdBefore`.

### 2. Dual Candidate Retrieval
Retrieve top-`N` candidates from each engine where `N = max(k * 4, 40)`:
- **Keyword branch (`FTS5`):** BM25 ranking over `memory_chunks_fts` (sanitized query tokens so punctuation like `-` or `:` never throws FTS5 syntax errors).
- **Vector branch (`sqlite-vec`):** KNN over `vec_ns_<hash>` against the embedded query vector.

*(If no embedder is configured or `hybrid: false`, gracefully run FTS5-only keyword search. If `vectorOnly: true`, skip FTS5.)*

### 3. Reciprocal Rank Fusion (RRF)

For each unique candidate `chunk_rowid` appearing in either branch (ranks are 1-indexed):

$$\text{score}(d) = \frac{w_{\text{vec}}}{r_0 + \text{rank}_{\text{vec}}(d)} + \frac{w_{\text{fts}}}{r_0 + \text{rank}_{\text{fts}}(d)}$$

Defaults (all overridable per query):
- `r0 = 60`
- `w_vec = 0.6`
- `w_fts = 0.4`

### 4. Parent Deduplication & Transparent Score Breakdown
- Multiple chunks matching the same `parent_id` collapse to the highest-scoring chunk by default (`dedupeByParent: true`), preventing one long document from consuming all `k` slots.
- Each hit returns:
  - `id` (`parent_id`), `chunkId`, `chunkIndex`
  - `content` (matching chunk text), optional `parentContent`
  - `score` (fused RRF score)
  - `vectorScore` (`{ rank, distance } | null`)
  - `ftsScore` (`{ rank, bm25 } | null`)
  - `tags`, `metadata`, `source`, `createdAt`

This exact score breakdown powers both agent prompt ranking and the **Local Studio Hybrid Search Playground**.

---

## Pluggable Embedder Contract

`locus-core` is embedder-agnostic; developers pass any embedder to `@locus/sdk`:

```ts
export interface Embedder {
  /** Stable identifier recorded per namespace, e.g. "ollama:nomic-embed-text" */
  readonly modelId: string;
  /** Expected vector length, e.g. 384, 768, 1536 */
  readonly dimensions: number;
  /** Batch embed texts; must return one vector per input in matching order */
  embed(texts: string[]): Promise<number[][]>;
}
```

### Namespace Model & Dimension Safety
- On the **first embedded write** to a namespace whose `embedding_dim IS NULL`, Locus records `(embedding_model, embedding_dim, quantization)` and creates `vec_ns_<hash>`.
- On subsequent writes or searches, if `embedder.dimensions !== namespace.embedding_dim`, Locus **rejects immediately** with `EMBEDDING_DIMENSION_MISMATCH` rather than corrupting search results.
- Before embedding a query or write, the SDK checks all known target namespaces. A different model with the same dimensions raises `SQL_ERROR`. Explicit keyword searches (`hybrid: false`) skip the embedder. The native write transaction rechecks compatibility before indexing.
- Return exactly one finite numeric array per input, in order. Invalid lengths raise `EMBEDDING_DIMENSION_MISMATCH`. Invalid batch counts, nonfinite values, transport errors and malformed provider responses raise `IO_ERROR`. The built-in adapters omit credentials, response bodies and transport error details from errors. An ordinary custom callback rejection becomes `IO_ERROR`. Custom callbacks that throw a `LocusError` are responsible for keeping its details safe.
- Switching models later is an explicit operation (planned helper: `namespace.reindex(newEmbedder)`).

### Built-In v0.1 TypeScript Adapters (`@locus/sdk`)
Zero extra dependencies (uses standard `fetch`):
- `createOllamaEmbedder({ model, baseUrl? })` — e.g. `nomic-embed-text` (768d)
- `createOpenAIEmbedder({ apiKey, model?, dimensions? })` — e.g. `text-embedding-3-small`
- `createGeminiEmbedder({ apiKey, model? })` — e.g. `text-embedding-004`
- Custom function wrapper: pass any `{ modelId, dimensions, embed }` object

For a request deadline, pass a custom `fetch` that forwards the request options and supplies an `AbortSignal.timeout(...)`. The offline adapter checks exercise this path on loopback. Live checks are optional and require explicit approval, a disposable vault, synthetic inputs and a request budget. Record live results separately and unload only test-owned local models.

*(Built-in offline auto-downloaded 384-dim `int8` local preset lands in **v0.2**.)*

---

## Pluggable Recursive Chunker

### Default Behavior (Structure-Aware)
- **Fast path:** If `content.length <= maxChars` (default `1500` chars ≈ 350–400 tokens), store **1 chunk** verbatim with zero splitting overhead.
- **Recursive split cascade:** When text exceeds `maxChars`, split cleanly using the first separator that divides the text:
  1. `"\n## "` (Markdown H2)
  2. `"\n### "` (Markdown H3)
  3. `"\n\n"` (Paragraphs)
  4. `"\n"` (Lines)
  5. `". "` (Sentences)
  6. `" "` (Words)
  7. Hard character cut (last resort for giant unbroken strings)
- **Overlap:** Carry `overlap` characters (default `200`, ~13%) across adjacent chunks so facts near boundaries stay intact.

### Atomic `parent_id` Lifecycle
- **`memory.put`:** Inserts 1 row in `memories` + `N` rows in `memory_chunks` + `N` rows in `memory_chunks_fts` + `N` rows in `vec_ns_<hash>` in **one SQLite transaction**.
- **`memory.update`:** Soft-deletes/removes old child chunks (plus FTS5 + `vec0` entries) and writes new chunks + embeddings under the same `parent_id` atomically.
- **`memory.delete`:** Sets `deleted_at` tombstone on `memories` and child `memory_chunks`, and removes FTS5 + `vec0` entries atomically (zero orphan vectors).

### Escape Hatches
- `chunking: false` — disable splitting (treat every record as 1 chunk).
- `chunking: { maxChars, overlap, separators? }` — tune defaults.
- `chunking: (text: string) => string[] | Promise<string[]>` — plug in any external splitter (LangChain, Chonkie, AST code splitter, etc.).
