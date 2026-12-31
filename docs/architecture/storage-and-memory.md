# Storage and Memory

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

## Storage Stack *(LOCKED)*

Locus unifies structured data, full-text search, vector similarity search, and binary artifacts behind one embedded SQLite database file:

- **Relational + Full-Text:** Embedded **SQLite** with **FTS5** and **full-DB page encryption via `SQLCipher`** (`rusqlite` `bundled-sqlcipher-vendored-openssl` — AES-256 page encryption, zero host OpenSSL dependency, no custom C fork; pinned in Milestone 1 at `4.33 MB` total stripped native addon). Includes an optional `encryption: "none"` toggle for local development and debugging.
- **Vector Search:** **`sqlite-vec`** living inside the exact same encrypted SQLite file (single ACID transaction, zero crash-desync bugs, automatically encrypted at rest). Wrapped behind a swappable Rust `VectorIndex` trait so an optional HNSW accelerator can be added later without breaking the API. Avoid heavy Arrow/DataFusion dependencies (like full LanceDB, which adds ~25–50 MB) in the base SDK.
- **Hybrid Search:** Built-in **Reciprocal Rank Fusion (RRF)** combining FTS5 BM25 keyword scores + vector similarity scores + SQL metadata filters (`namespace`, `tags`, timestamps, provenance).
- **First-Class Agent Tables + Sync-Ready Columns:** Built-in schemas for `namespaces`, `memories`/`facts`, `episodes`, `sessions`, `checkpoints`, `jobs` *(v0.2)*, and `audit_log`—with sync-ready columns (`hlc`, `device_id`, `deleted_at` tombstones) baked in from v0.1 so v0.3 E2EE sync plugs in with zero schema rewrite. Arbitrary developer-defined SQL tables remain supported.

## Vector Quantization Strategy *(LOCKED)*

Naive `float32` vectors and oversized HNSW graphs quickly eat disk and RAM on user devices, while some workloads (or server deployments) want full precision. Each namespace tracks `(model_id, dimensions, quantization)` dynamically:

- **`int8` (Default):**
  - A 384-dim `int8` vector takes **~384 bytes** (4× smaller than `float32`'s 1,536 bytes).
  - **100,000 chunks ≈ ~38 MB** of vector data (vs. ~250–400 MB for naive `float32` + heavy HNSW overhead).
- **`float32` (Full Precision):** Supported per namespace when developers prioritize maximum recall (e.g., server/PocketBase-style or desktop workloads).
- **`binary`:** Supported for ultra-constrained mobile footprints or very large local corpora.

## Encrypted Blob Store ("Local S3")

- **Content-addressed & deduplicated** (hashed via e.g. `blake3`), encrypted with authenticated encryption (ChaCha20-Poly1305 / AES-GCM).
- Stores PDFs, screenshots, audio, tool dumps, and large artifacts **outside** SQLite so relational queries and backups stay fast.
- Chunked for incremental E2EE sync and selective eviction under disk budgets.

## Pluggable Embeddings & Chunking *(LOCKED)*

Both embeddings and chunking are **fully pluggable** so developers can balance offline privacy/size against maximum quality (including server/PocketBase-style deployments):

### Embeddings

- **v0.1 — Pluggable `embedder` interface:** Works with OpenAI, Gemini, Voyage, Cohere, Ollama, or any custom function. Each namespace records `(model_id, dimensions, quantization)` dynamically and warns/re-indexes cleanly if a developer switches models.
- **v0.2 — Optional built-in local preset:** Lazy-downloaded 384-dim `int8` quantized model (`bge-small-en-v1.5` or `snowflake-arctic-embed-xs`, ~22–33 MB, SHA-256 verified) so apps work 100% offline with zero API keys and no Ollama install.

Local embeddings have two separate footprint costs—inference runtime and model weights—and **neither should bloat the base SDK binary**:

1. **Inference Runtime:**
   - Apple platforms: **CoreML / Accelerate** (**0 MB** extra binary size).
   - Android: **LiteRT** (~2–4 MB).
   - Linux / Windows: Optional tiny Rust inference plugin (e.g., `candle` / `tract` ~4–7 MB) rather than full ONNX Runtime (~15–35 MB).
2. **Model Weights:**
   - **Never bundled inside the SDK binary / App Store build.**
   - Downloaded **lazily on first run** into the device's app-support cache, verified via SHA-256 hash.
   - Typical sizes: `all-MiniLM-L6-v2` / `snowflake-arctic-embed-xs` (`int8`) ≈ **~22–30 MB**; stronger models (`bge-small` / `nomic-embed` quantized) ≈ **~35–70 MB**.

### Chunking

- **Default:** Built-in recursive structure-aware chunker (headings/paragraphs → sentences → words, ~15% overlap) with `parent_id` linking and atomic updates/deletes inside one SQLite transaction. Short memories (≤ ~1,500 chars) are stored as a single record with zero overhead.
- **Fully pluggable:** Pass `{ chunking: false }` to disable, configure `{ maxChars, overlap }`, or supply a custom chunker function (e.g., LangChain, Chonkie, or AST splitter).

## Resource Budgets (Engineering Ceilings)

> **What is a resource budget?** Hard upper limits we design and test against for **binary size, disk usage, and RAM**—so adding new features never silently turns Locus into bloatware on a user's laptop or phone.

### 1. Core SDK Binary Budget (per architecture, stripped & compressed)

| Component | Lean Target | Budget Notes |
| :--- | :--- | :--- |
| SQL + FTS5 + Encryption | ~1.5 – 2.5 MB | SQLite + SQLCipher or AEAD encryption |
| Vector Search (`sqlite-vec` / `USearch`) | ~0.3 – 1.0 MB | SIMD + `int8`/binary quantization |
| Blob Store + Vault Crypto | ~0.3 – 0.6 MB | `chacha20poly1305` / `blake3` / OS Keychain bindings |
| E2EE Sync (Op-log + Relay) | ~1.0 – 2.0 MB | HTTPS/WS over OS TLS |
| **Total Core SDK (no ML weights)** | **~4 – 7 MB** | Ceiling target: **≤ 8 MB** |
| *Optional:* P2P / LAN Mesh (`iroh`/QUIC) | +3 – 5 MB | Feature-flagged plugin only (~8–12 MB total) |

### 2. Fresh Disk Baseline (Day 1, Empty Store)

| Item | Disk Space |
| :--- | :--- |
| Core SDK binary | ~5 – 8 MB |
| Empty encrypted DB + schema + WAL | < 1 MB |
| Local quantized embedding model *(optional, cached once)* | ~22 – 35 MB *(0 MB w/ CoreML or external embedder)* |
| **Total Fresh Footprint** | **~6 – 10 MB** *(or **~30 – 45 MB** w/ local weights)* |

### 3. Storage Growth Targets (384-dim `int8` + ~1.5–2 KB text/metadata/FTS per chunk)

| User Profile | Stored Data | DB + Vectors + FTS | Blobs | Total on Disk |
| :--- | :--- | :--- | :--- | :--- |
| **Light user** (1–3 mo) | ~5,000 chunks | ~12 – 15 MB | ~10 – 20 MB | **~55 – 75 MB** |
| **Daily active user** (1 yr) | ~50,000 chunks + sessions | ~100 – 120 MB | ~150 – 250 MB | **~300 – 400 MB** |
| **Heavy power user** (multi-yr) | ~250,000 chunks + history | ~450 – 550 MB | ~1 – 2 GB | **~1.5 – 2.5 GB** |

### 4. RAM Budgets

- **Idle / SQL + hybrid search:** **~15 – 30 MB RAM**
- **Local embedding bursts:** **~80 – 150 MB RAM**, with **idle auto-unload** (e.g., after 60s of inactivity) so mobile/background RAM drops back to ~20 MB.

### 5. Built-In Anti-Bloat Guardrails

1. **Default `int8` quantization** (4×–8× smaller than `float32`).
2. **Automatic op-log & checkpoint compaction** once paired devices acknowledge sync.
3. **Configurable `maxDiskMB` cache cap** (critical on iOS/Android): keep text/indexes local and LRU-evict old large blobs locally, fetching them on demand from the E2EE sync store.

## Related Engineering Specs

- [Database and Schema](../engineering/database-and-schema.md) — Exact SQLite DDL, `SQLCipher` & WAL pragmas, FTS5 sync, per-namespace `vec0` tables, and sync-ready columns.
- [Memory and Search](../engineering/memory-and-search.md) — Rust `VectorIndex` trait, quantization encoding, RRF hybrid search math, embedder contract, and recursive chunker.
- [Blob Store](../engineering/blob-store.md) — Content-addressed `BLAKE3` layout, chunked `.lblob` binary format, nonce/AAD binding, atomic writes, and GC.

## Open Decisions

- `[OPEN]` **Compaction policy (v0.3):** Exact triggers and retention windows for old checkpoints and compacted sync ops.
