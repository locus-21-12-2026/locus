# Blob Store

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

Content-addressed, deduplicated, streaming encrypted local file/artifact storage (**"Local S3"**). Binary payloads live outside `vault.db` so relational queries, FTS5, and backups stay fast.

---

## Content-Addressed Disk Layout

- **Content ID (`blob_id`):** Lowercase hex **`BLAKE3`** digest (64 hex chars, 32 bytes) of the **plaintext** bytes.
- **Directory sharding (avoids huge flat folders on desktop/mobile filesystems):**
  ```text
  <vault_dir>/blobs/<hash[0..2]>/<hash[2..4]>/<hash_hex>.lblob
  ```
  Example: hash `9f86d08188...` → `<vault_dir>/blobs/9f/86/9f86d08188....lblob`.
- **Metadata link:** Stored in the SQLite `blobs` table (`blob_id`, `namespace`, `mime`, `size_bytes`, `stored_bytes`, `metadata_json`, `hlc`, `device_id`, `deleted_at`). See [Database and Schema](database-and-schema.md).

---

## Streaming Chunked `.lblob` Binary Format (v1)

Files are encrypted and authenticated in fixed-size chunks so large PDFs, audio files, or screenshots can stream with low RAM.

### File Header (30 bytes)

| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | 4 B | `magic` | ASCII `"LCLB"` (`0x4C 0x43 0x4C 0x42`) |
| `4` | 1 B | `version` | `1` |
| `5` | 1 B | `flags` | `bit 0` = encrypted (`ChaCha20-Poly1305`), `bit 1` = `zstd` compressed |
| `6` | 4 B | `chunk_size` | `u32` LE plaintext chunk size (default **`65536`** bytes / 64 KiB) |
| `10` | 8 B | `plaintext_size` | `u64` LE total uncompressed plaintext byte length |
| `18` | 12 B | `base_nonce` | Cryptographically random 96-bit nonce (all zeros when `encrypted = 0`) |

### Chunk Sequence

Repeating until `plaintext_size` bytes have been written (0 chunks for a 0-byte blob):

```text
[u32_le payload_len][payload_bytes]
```

- When **`encrypted = 1`:** `payload_bytes = ciphertext || 16-byte Poly1305 tag`.
- When **`encrypted = 0` (`encryption: "none"` dev mode):** Same chunk framing with plaintext/compressed bytes—keeps streaming, dedup, and compression paths identical across dev and prod.

### Per-Chunk Nonce & AAD Binding (Anti-Tampering)

To prevent chunk reordering, truncation, extension, or swapping chunks between two blobs:

- **Per-chunk 96-bit nonce:**
  `chunk_nonce[0..8] = base_nonce[0..8] XOR chunk_index_u64_le`
  `chunk_nonce[8..12] = base_nonce[8..12]`
- **Additional Authenticated Data (AAD):**
  `blob_id_bytes (32 B) || chunk_index_u64_le (8 B) || is_final_chunk_u8 (1 B)`

Any single bit flip, reordered chunk, truncated file, or swapped file fails AEAD verification and returns `LocusError::BlobCorrupted`.

### Compression Policy

- Optional `zstd` compression (level 3) applies per chunk **before** encryption when beneficial (skip automatically if compressed output isn't smaller, e.g., already-compressed PNG/JPEG/MP4/PDF streams).
- Compression flag can be toggled per vault or per `blobs.put` call.

---

## Crash-Safe Atomic Writes

1. Hash plaintext with `BLAKE3` while streaming to a temporary file inside `<vault_dir>/blobs/.tmp/<random>.tmp`.
2. If final `<hash_hex>.lblob` **already exists** on disk (dedup hit), delete temp file and skip rewrite.
3. Otherwise: `flush` → `sync_all()` (`fsync`) → atomic `rename()` to `<vault_dir>/blobs/<aa>/<bb>/<hash_hex>.lblob`.
4. Insert/update metadata row in SQLite `blobs` table inside a transaction (plus `audit_log` entry).

If the app crashes mid-write, the target `.lblob` path never contains a half-written file; orphaned `.tmp/` files are cleaned up safely on vault open.

---

## Deletion & Garbage Collection

- **`blobs.delete(blobId)`** soft-deletes (sets `deleted_at` tombstone) in SQLite immediately (sync-safe for v0.3).
- **Physical file removal (`gc`):** Deletes `<hash_hex>.lblob` only when no live row (`deleted_at IS NULL`) references that `blob_id`.
- In v0.1, `blobs.delete` marks the tombstone and immediately unlinks the local file only if no other live row references it; once v0.3 sync is active, GC waits until outbound blob upload completes (or respects `maxDiskMB` LRU eviction).

---

## Key Separation

Blobs are encrypted with a **subkey derived from the Master Vault Key** using `BLAKE3` key derivation (`derive_key("locus-v1-blob-key", master_key)`), keeping database page encryption and blob encryption cryptographically isolated while still relying on a single Master Vault Key in v1.
