# Rust storage engine

Keep storage and search logic here. Keep language bindings and HTTP clients outside this crate. Use the existing [traits](src/traits.rs) for pluggable backends. Release builds abort on panic, so return typed `LocusError` values for fallible operations.

## Review guidelines

- Follow [Database and Schema](../../docs/engineering/database-and-schema.md) when opening a vault. Register sqlite-vec before opening connections, apply the SQLCipher key and verify it immediately. A wrong key or unsupported version must fail before bootstrap. Never replace a missing credential for an existing vault.
- Bind user values as SQL parameters. Add forward migrations and preserve `hlc`, `device_id` and `deleted_at` on mutable records.
- Update memories, chunks, FTS5 and vector entries in one transaction. Check [search behavior](../../docs/engineering/memory-and-search.md) after edits and deletes. A dimension mismatch must leave the previous index intact.
- Commit namespace deletion and its local audit event together. Deliver external audit events after commit.
- Preserve [blob framing](../../docs/engineering/blob-store.md), key separation and per-chunk authentication. Write to a temporary file, sync it and rename it atomically.

Run `pnpm test:rust`. For persistence changes, add a failure case to the [integration tests](tests) and reopen a disposable vault to verify what survived.
