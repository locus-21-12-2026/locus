# Local Studio and CLI

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

Implementation spec for the dev-only **`locus` CLI (`packages/cli`)** and **Local Studio Web UI (`packages/studio`)**. Neither package ships to production end users (**0 KB** inside `@locus/sdk`).

---

## CLI Commands (`locus`)

### v0.1 Commands

| Command | Flags | Behavior |
| :--- | :--- | :--- |
| `locus init` | `--path <dir>`, `--no-encryption` | Scaffolds `locus.config.ts` and creates/initializes an empty vault directory. |
| `locus dev` | `--path <dir>`, `--port <4321>`, `--no-encryption`, `--allow-write`, `--open` | Starts the localhost HTTP + SSE inspector server and serves the compiled Vite + React + Tailwind Studio UI. |
| `locus inspect` | `--path <dir>`, `--json` | Prints quick terminal summary: DB/WAL size, blob count & disk usage, namespaces, vector dims/quantization, memory/checkpoint counts. |
| `locus export` | `--path <dir>`, `--out <file>`, `--namespace <ns>`, `--format json\|archive` | Exports portable JSON/files or a self-contained backup archive. |

*(Planned for **v0.2**: `locus mcp` Auto-MCP bridge.)*

### Export safety

Both formats contain **plaintext**. Choose a private destination directory on a filesystem that supports hard links. The CLI writes a private sibling file, flushes it, checks for concurrent database changes and closes it before linking it to the requested name. An existing destination fails with `EEXIST` and remains unchanged. If the vault changes during the snapshot, pause writers and retry. Ordinary failures remove the temporary file. A forced termination can leave a plaintext `.locus-export-<uuid>.tmp` file. Remove it after confirming the exporter has stopped.

JSON contains live namespaces, memories, chunks, sessions, checkpoints and blob metadata. Archives add stored vectors and blob bytes. Only unfiltered archives include audit history and application SQL objects. Full archives reject virtual tables without supported stored FTS content.

### Vault Key Resolution (for `locus dev` / `inspect` / `export`)

Checked in order:
1. `--no-encryption` flag (dev-mode unencrypted vaults only).
2. `LOCUS_KEY` environment variable (64-char hex 32-byte key).
3. OS Keychain entry matching the vault path / app identifier.
4. Interactive hidden terminal prompt if running in a TTY.

---

## Security Boundary (Localhost Server)

Even during local development, a malicious website in the user's browser must not be able to query `http://127.0.0.1:4321/api/sql`:

- **Bind strictly to `127.0.0.1`** (never `0.0.0.0`).
- **Ephemeral session token:** `locus dev` generates a random 128-bit token on startup, exchanges the launch URL query token for an `HttpOnly; SameSite=Strict` cookie and redirects to `/`. Each instance reads only `locus_session_<port>` and validates its token on every `/api/*` request. Cookies share a host across ports. Distinct names prevent simultaneous Studio instances from overwriting each other. After a restart, reopen the new CLI link in each browser profile.
- **Strict `Host` & `Origin` check:** Reject requests whose `Host` isn't `127.0.0.1:<port>` or `localhost:<port>`, or whose `Origin` doesn't match (blocks CSRF and DNS-rebinding attacks).
- **Read-only default for inspection:** `locus dev` opens `vault.db` in WAL read-only mode by default. Optional destructive edits / SQL writes require an explicit `--allow-write` flag.

---

## Local HTTP + SSE API Surface

| Method & Path | Purpose |
| :--- | :--- |
| `GET /api/overview` | Disk size (`vault.db`, `-wal`, `blobs/`), namespace summary, row counts, encryption status, `allowWrite` flag, resource-budget gauges. |
| `GET /api/tables` | Lists all SQLite tables (built-in + custom developer tables) and column schemas. |
| `POST /api/sql` | Executes parameterized SQL query (`SELECT` only unless `--allow-write` is enabled). |
| `GET /api/memories` | Paginated memories filtered by `namespace`, `tag`, `source`, or tombstone visibility. |
| `GET /api/memories/:id` | Full parent memory + all child chunks + metadata. |
| `POST /api/search` | Live hybrid search query returning `score`, `vectorScore`, `ftsScore`, and chunk breakdown (uses FTS-only if no embedder is configured in `locus.config.ts`). |
| `GET /api/blobs` | Paginated blob list with `mime`, plaintext `sizeBytes`, stored `storedBytes`, and dedup ratio. |
| `GET /api/blobs/:id` | Streams decrypted blob bytes with proper `Content-Type` for in-browser preview. |
| `GET /api/sessions` | Lists sessions with checkpoint counts and latest timestamp. |
| `GET /api/sessions/:id/checkpoints` | Full ordered checkpoint list + JSON state diff viewer payload. |
| `GET /api/audit/stream` | **Server-Sent Events (SSE)** tailing new `audit_log` rows as the developer's app writes to WAL in real time. |

---

## Local Studio UI (`packages/studio`)

- **Tech stack:** **Vite + React + TypeScript + Tailwind CSS**, compiled to static assets copied into `packages/cli/dist/studio/` and served directly by Node with zero runtime bundler.
- **5 Core v0.1 Views:**
  1. **Overview & Resource Budgets:** Live cards for `vault.db` size, `blobs/` size, memory/chunk/session counts, registered `(model_id, dim, quantization)` per namespace, and encryption status.
  2. **Table & SQL Explorer:** Browse built-in + custom SQL tables, inspect raw columns (including `hlc`, `device_id`, `deleted_at`), run parameterized SQL queries, inspect results as table/JSON.
  3. **Hybrid Search Playground:** Type a query, tune `k` / `w_vec` / `w_fts` / `r0`, filter by namespace/tags, and inspect **FTS5 rank**, **Vector distance/rank**, and **Final RRF score** side by side.
  4. **Blob Explorer:** Browse content-addressed artifacts, preview images/PDFs/text/JSON securely, view plaintext vs. compressed `.lblob` sizes.
  5. **Sessions / Checkpoints & Live Audit Stream:** Inspect agent session timelines, step-by-step checkpoint state JSON, fork lineage, and tail real-time operations over SSE.

---

## Local component tests

Run `pnpm install --frozen-lockfile` at the repository root. Use these commands from the same directory. Host browser tests need Chrome. The pixel check needs Bash and Docker with Linux AMD64 support.

| Command | Purpose |
| --- | --- |
| `pnpm --filter @locus/studio storybook` | Open the printed loopback address on port 6006 to explore the [stories](../../packages/studio/stories/Studio.stories.tsx). |
| `pnpm --filter @locus/studio test:stories` | Build to `target/storybook` and run Vitest, Playwright and axe against the isolated story frames. |
| `pnpm --filter @locus/studio test:visual` | Build Storybook and compare all 16 screenshots in the same container as the required Linux CI job. |
| `pnpm build && pnpm --filter @locus/studio test:browser` | Run the separate end-to-end tests against the production Studio build and a disposable vault. |

The [fixture module](../../packages/studio/stories/fixtures.ts) replaces the API in Storybook. The browser checks reject API and external requests. No session cookie, vault key or running CLI is needed. The tests exercise resource meters at 89%, 90% and 125%, empty and unavailable vaults, loading, scrollable SQL results, keyword-only search, text and JSON previews, fork navigation and a disconnected audit stream. Axe checks the rendered main region against WCAG 2.0 and 2.1 A/AA rules. These automated checks complement manual keyboard and screen reader review.

**Reviewing screenshots.** The [renderer](../../packages/studio/stories/Dockerfile) pins Playwright 1.57.0, Chromium headless shell 143.0.7499.4 and Ubuntu Noble fonts by image digest. Docker downloads dependencies on the first build and renders offline. The [baselines](../../packages/studio/stories/baselines) use widths of 390 and 1440 CSS pixels, en-US and UTC. Only the SQL stopwatch is normalized. A size mismatch or any pixel difference reported by pixelmatch at threshold 0.1 fails the check. Compare the actual PNG in `target/studio-diffs` with the baseline. Same-size images also produce a highlighted diff.

The suite changes one background to white and requires a pixel mismatch in `target/studio-control`. To verify the failure manually, temporarily change the main background in [Studio.stories.tsx](../../packages/studio/stories/Studio.stories.tsx), run `pnpm --filter @locus/studio test:visual` and restore the color before rerunning. Host checks (`test:stories` and `test:all`) cover interactions, accessibility, layout, screenshot widths and the background control. Run `test:visual` for baseline pixel comparisons.

After reviewing an intentional design or renderer change, run `pnpm --filter @locus/studio test:visual --update`. Only this mode mounts baselines writable. Inspect the changed PNGs at both widths and rerun without `--update`. Production builds use the Vite entry point in `src` and never copy the Storybook output.

## Implementation Notes

- Audit SSE event IDs use `generation:rowId`. Preserve the complete ID in `afterId` for manual resume. Browser reconnects use `Last-Event-ID`, which takes precedence. A vault replacement emits a named `reset` event before new rows. Clients clear their old entries and cursor on reset. Legacy numeric cursors remain supported but cannot identify an earlier vault.
- SSE tailing polls `SELECT * FROM audit_log WHERE id > ? ORDER BY id ASC LIMIT 100` on a lightweight interval (e.g., `250ms`–`500ms`) against the read-only WAL connection—simple, reliable across separate processes, and zero IPC setup required between the app SDK and `locus dev`.
- If `vault.db` is created or replaced while `locus dev` is running, the server detects inode change and reopens gracefully.
