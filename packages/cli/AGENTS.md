# CLI and local inspection server

The CLI serves compiled [Studio](../studio/AGENTS.md) assets for development. Follow the [CLI and HTTP contract](../../docs/engineering/local-studio-and-cli.md) for vault access and request handling.

## Review guidelines

- Bind `locus dev` to `127.0.0.1`. Validate Host and Origin, exchange the ephemeral launch token for a port-specific HttpOnly cookie and check the session on every API request, including event streams.
- Keep inspection read-only by default. Enforce `--allow-write` on the server for mutations. Test direct HTTP requests with missing credentials and disallowed origins as well as valid requests.
- Preserve complete audit event IDs across reconnects. Honor `Last-Event-ID` before `afterId` and emit `reset` on vault replacement so stale cursors cannot hide new events.
- Keep keys and passphrases out of output. Publish completed exports with private permissions without overwriting existing files. Namespace exports must exclude global history and application SQL objects.

Run `pnpm build && pnpm --filter @locus/cli test`. For changes spanning the server and UI, also run `pnpm test:acceptance`.
