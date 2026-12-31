CREATE TABLE IF NOT EXISTS _locus_meta (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL
);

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

CREATE VIRTUAL TABLE IF NOT EXISTS memory_chunks_fts USING fts5(
  content,
  namespace UNINDEXED,
  content='memory_chunks',
  content_rowid='chunk_rowid',
  tokenize='unicode61 remove_diacritics 2'
);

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
