# Node bindings

Keep this crate focused on translating inputs, scheduling work and converting results. Put storage, search and encryption decisions in the [Rust engine](../locus-core/AGENTS.md).

## Review guidelines

- Run blocking database, filesystem and cryptographic work in a native task using `napi::Task` and `AsyncTask`. Perform JavaScript conversions on the JS thread.
- Finish embedder and chunker callbacks in the [SDK](../../packages/sdk/AGENTS.md) before starting a write. Never hold a SQLite write lock while waiting for JavaScript.
- Convert core failures with `to_napi_err` so the SDK receives the stable `[UPPER_SNAKE_CODE]` prefix. Avoid panics, `unwrap()` and `expect()` across the binding boundary.

Run `pnpm build && pnpm test:sdk` and `pnpm check:size`. For a new error path, assert the public error code in the [SDK tests](../../packages/sdk/test). Check the stripped release addon against the 8 MiB limit.
