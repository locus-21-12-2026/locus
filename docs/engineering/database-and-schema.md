# Database and Schema

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

Exact disk layout, SQLite connection & encryption pragmas, multi-process WAL concurrency rules, sync-ready columns, and complete v0.1 DDL. For higher-level architecture and resource budgets, see [Storage and Memory](../architecture/storage-and-memory.md).

---

## Vault Disk Layout

Each Locus vault lives in one self-contained directory (enabling both on-device desktop/mobile apps and PocketBase-style vault-per-user server deployments):

```text
<vault_dir>/
├── vault.db            # Single encrypted SQLite DB (relational + FTS5 + sqlite-vec)
├── vault.db-wal        # Write-ahead log (active in WAL mode)
├── vault.db-shm        # Shared memory index for WAL readers/writers
└── blobs/              # Content-addressed encrypted blob store (see blob-store.md)
    └── <aa>/
        └── <bb>/
            └── <blake3_hex>.lblob
```

---

## Connection & Encryption Pragma Sequence

Every connection opened by `locus-core` runs these pragmas in strict order before any query:

### 1. Encryption Setup (must execute before any DB read/write)

- **Encrypted mode (`{ key }` — 32-byte key, or `"keychain"` resolved to 32 bytes):**
  ```sql
  PRAGMA key = "x'<64_hex_chars>'";
  SELECT count(*) FROM sqlite_master; -- fails immediately if key is wrong
  ```
  SQLCipher `4.5.7` (`bundled-sqlcipher-vendored-openssl`) applies AES-256 page encryption transparently. Verify active cipher with `PRAGMA cipher_version;` (returns e.g. `4.5.7 community`). If `SELECT count(*) FROM sqlite_master;` fails, return `LocusError::EncryptionKeyInvalid` without creating or corrupting the file.
- **Dev mode (`encryption: "none"`):**
  Skip cipher pragmas and log a clear warning to stderr so developers can inspect with raw SQLite tools if desired.

The default SDK setting is `"keychain"`. macOS stores a new credential only for a new database. A missing credential for an existing database or read-only open returns `ENCRYPTION_KEY_INVALID`. Restore the original key to recover the vault. A locked or denied Keychain operation returns `IO_ERROR`. Linux and Windows currently report `ENCRYPTION_KEY_INVALID` for the unavailable backend and require an explicit key for encrypted storage.

### 2. Shared Runtime Pragmas

```sql
PRAGMA journal_mode = WAL;      -- concurrent readers alongside single writer
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;     -- wait up to 5s on transient writer contention
PRAGMA synchronous = NORMAL;    -- safe & fast in WAL mode
PRAGMA temp_store = MEMORY;
```

### Multi-Process Concurrency (App SDK + `locus dev`)

- **App SDK (`@locus/sdk`):** Opens a primary writer connection (plus optional reader pool if needed) using WAL mode.
- **Dev CLI (`locus dev`):** Opens `vault.db` with `SQLITE_OPEN_READONLY` where possible (or read-only inspection transactions) and `busy_timeout = 5000`. Readers never block the app's writes and never see partial transactions.
- **Single-writer safety:** All mutations inside `locus-core` serialize through one writer handle protected by a mutex/channel, preventing `SQLITE_BUSY` inside a process.

---

## Sync-Ready Column Convention (Baked In From v0.1)

Every mutable table carries three columns from Day 1 so **v0.3 per-field HLC LWW E2EE sync** attaches with zero schema rewrite:

| Column | Type | Meaning |
| :--- | :--- | :--- |
| `hlc` | `TEXT NOT NULL` | Lexicographically sortable Hybrid Logical Clock: `<13-digit-ms>-<4-digit-counter>-<device_id>` (e.g., `1766313600000-0001-a9f3c2`). |
| `device_id` | `TEXT NOT NULL` | Random stable UUID/short ID generated once per vault instance and saved in `_locus_meta`. |
| `deleted_at` | `INTEGER` | Soft-delete tombstone (epoch ms UTC). `NULL` means live; non-`NULL` means deleted (preserved for sync propagation until compaction). |

> **Why `TEXT` for `hlc`?** Zero-padded millisecond timestamps + zero-padded counter + `device_id` sort identically across SQLite, Rust, JS, and future relay backends without 64-bit JS integer precision bugs.

---

## Complete v0.1 SQLite DDL

### Core Metadata & Migrations

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS _locus_meta (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL
);
-- Seeded keys:
--   'format_version' = '1'
--   'device_id'      = '<random-id>'
--   'vault_id'       = ''           -- reserved for v0.3 sync routing
--   'created_at'     = '<epoch-ms>'
```

### Namespaces

Each namespace tracks its own embedding configuration dynamically:

```sql
CREATE TABLE IF NOT EXISTS namespaces (
  name             TEXT PRIMARY KEY,
  embedding_model  TEXT,             -- NULL until first embedded write
  embedding_dim    INTEGER,          -- NULL until first embedded write
  quantization     TEXT NOT NULL DEFAULT 'int8'
                   CHECK (quantization IN ('int8', 'float32', 'binary')),
  vec_table_name   TEXT,             -- e.g. 'vec_ns_8f3a1c2b90e4'
  created_at       INTEGER NOT NULL,
  hlc              TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  deleted_at       INTEGER
);
```

### Memories & Chunks (`parent_id` Lifecycle)

```sql
CREATE TABLE IF NOT EXISTS memories (
  id             TEXT PRIMARY KEY,   -- UUIDv7 / ULID
  namespace      TEXT NOT NULL REFERENCES namespaces(name),
  content        TEXT NOT NULL,      -- full original text
  tags_json      TEXT NOT NULL DEFAULT '[]',
  metadata_json  TEXT NOT NULL DEFAULT '{}',
  source         TEXT,               -- provenance, e.g. 'chat:session-42'
  expires_at     INTEGER,            -- optional TTL epoch ms
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  hlc            TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  deleted_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_memories_ns_live
  ON memories (namespace, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_memories_expires
  ON memories (expires_at)
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS memory_chunks (
  chunk_rowid    INTEGER PRIMARY KEY AUTOINCREMENT, -- integer key required by FTS5 & vec0
  chunk_id       TEXT NOT NULL UNIQUE,
  parent_id      TEXT NOT NULL REFERENCES memories(id),
  namespace      TEXT NOT NULL,
  chunk_index    INTEGER NOT NULL,
  content        TEXT NOT NULL,
  hlc            TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  deleted_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chunks_parent
  ON memory_chunks (parent_id);

CREATE INDEX IF NOT EXISTS idx_chunks_ns_live
  ON memory_chunks (namespace, parent_id)
  WHERE deleted_at IS NULL;
```

### FTS5 Full-Text Index (External Content)

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
  content,
  namespace UNINDEXED,
  content='memory_chunks',
  content_rowid='chunk_rowid',
  tokenize='unicode61 remove_diacritics 2'
);
```

Because soft-deletes set `deleted_at` rather than deleting the row immediately, `locus-core` keeps `memory_chunks_fts` synchronized **explicitly inside every write/update/soft-delete transaction**:
- On **insert**: insert into `memory_chunks`, insert `(chunk_rowid, content, namespace)` into `memory_chunks_fts`.
- On **soft-delete / tombstone**: delete the row from `memory_chunks_fts` using the FTS5 `'delete'` command so deleted memories never appear in keyword search.

### Dynamic Per-Namespace `sqlite-vec` Tables

`sqlite-vec` requires fixed vector dimension and element type per `vec0` virtual table. Therefore, Locus creates one `vec0` table per namespace lazily on the first embedded write:

```sql
-- Table name: 'vec_ns_' || first 12 hex chars of BLAKE3(namespace)
-- Element type chosen from namespaces.quantization:
--   'int8'    -> int8[<dim>]
--   'float32' -> float[<dim>]
--   'binary'  -> bit[<dim>]
CREATE VIRTUAL TABLE IF NOT EXISTS vec_ns_<hash> USING vec0(
  chunk_rowid INTEGER PRIMARY KEY,
  embedding   int8[384]
);
```

Why this design:
- Namespace A can use **Ollama `nomic-embed-text` (768d `int8`)** while Namespace B uses **OpenAI `text-embedding-3-small` (1536d `float32`)** inside the exact same `vault.db`.
- Changing a namespace's model later is explicit (create/populate new `vec_ns_` table, swap metadata atomically, drop old table).
- On soft-delete, rows are deleted from `vec_ns_<hash>` immediately inside the same SQLite transaction (zero orphan vectors).

### Blobs Metadata

```sql
CREATE TABLE IF NOT EXISTS blobs (
  blob_id        TEXT PRIMARY KEY,   -- BLAKE3 hex of plaintext (content-addressed)
  namespace      TEXT NOT NULL REFERENCES namespaces(name),
  mime           TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes     INTEGER NOT NULL,   -- plaintext length
  stored_bytes   INTEGER NOT NULL,   -- on-disk .lblob length
  metadata_json  TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL,
  hlc            TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  deleted_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_blobs_ns_live
  ON blobs (namespace, created_at DESC)
  WHERE deleted_at IS NULL;
```

> **Dedup note:** Because `blob_id` is the plaintext `BLAKE3` hash, identical bytes across namespaces map to the same physical `.lblob` file on disk. A physical file is eligible for garbage collection only when zero live rows reference that `blob_id` (see [Blob Store](blob-store.md)). *(If multi-namespace tracking of identical content is needed later, add a `blob_refs` join table.)*

### Sessions & Checkpoints

```sql
CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  namespace      TEXT NOT NULL REFERENCES namespaces(name),
  title          TEXT,
  metadata_json  TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  hlc            TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  deleted_at     INTEGER
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions(id),
  parent_cp_id   TEXT,               -- enables fork/replay lineage
  namespace      TEXT NOT NULL,
  step           INTEGER NOT NULL,
  state_json     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  hlc            TEXT NOT NULL,
  device_id      TEXT NOT NULL,
  deleted_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_checkpoints_session
  ON checkpoints (session_id, step ASC)
  WHERE deleted_at IS NULL;
```

### Local Audit Log

Local-only operational log (not synced in v0.3 by default):

```sql
CREATE TABLE IF NOT EXISTS audit_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  namespace      TEXT,
  operation      TEXT NOT NULL,      -- e.g. 'memory.put', 'memory.search', 'blob.get', 'sql.exec'
  target_id      TEXT,
  detail_json    TEXT NOT NULL DEFAULT '{}',
  duration_ms    REAL,
  created_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_created
  ON audit_log (created_at DESC);
```

---

## Forward-Only Migration Runner

- Migrations are compiled directly into `locus-core` as an ordered slice `[(version, name, sql), ...]`.
- On open, `locus-core` reads `MAX(version)` from `schema_migrations`, executes pending migrations sequentially inside individual transactions, and records each version.
- After key verification, the writer checks the recorded schema and format before changing journal mode. Both writer and reader reject unknown nonzero schema versions and unsupported format markers with `SQL_ERROR`. Only the writer upgrades unversioned data.
- Never modify a shipped migration in place—always append a new versioned migration.

## Vault lifecycle verification

Run `pnpm test:rust`, then `pnpm pack:release && pnpm test:consumer`. Local macOS tests use synthetic credentials and skip the system Keychain. The macOS CI matrix uses a disposable default Keychain on hosted runners and deletes it on exit. Linux and Windows check the unavailable-backend error. Locked stores and denied access use a fake backend.

| Feature | Test | Expected result | Owner |
| --- | --- | --- | --- |
| SQLCipher and credential recovery | Rust `db::conn`, `keychain` and packaged `vault.mjs` | Wrong credentials leave database and live WAL bytes intact. Correct credentials recover data. The plaintext control trips the scanner. | Storage |
| Schema recovery | Rust `tests/vault_lifecycle.rs` | Unversioned data survives v1. An interrupted test-only upgrade rolls back and replays once, preserving user indexes, identity, logical clocks and tombstones. | Storage |
| Default SDK encryption | Packaged `vault.mjs` and `scripts/release.test.mjs` | Every Node 20, 22 and 26 report must pass both npm and pnpm vault checks. Both Mac architectures require `isolated macOS Keychain` and verified read-only and writable reopen. Linux and Windows require `unavailable backend` and confirmation that both open modes reject default credentials without creating a database. | SDK |

## Open Decisions

- [OPEN] Which credential stores should back default encryption on Linux and Windows?
