# Studio browser UI

Studio is a development tool served by the [CLI](../cli/AGENTS.md). Keep the production build static and use the [local HTTP and event stream contract](../../docs/engineering/local-studio-and-cli.md).

## Review guidelines

- Use same-origin requests and the session cookie for API calls and event streams. Keep launch tokens out of browser storage and logs. Handle 401 and 403 responses without revealing vault contents.
- Show read-only and encryption status clearly. Disable write controls during read-only inspection and preserve server-side enforcement.
- Resume audit streams with the entire `generation:rowId` cursor. On `reset`, clear both the cursor and displayed rows before accepting events from the new vault.
- In search results, keep FTS5 rank, vector distance or rank and the final fused score distinguishable. Check keyboard navigation and accessible labels when changing controls.

Run `pnpm build`, then `pnpm test:studio` and `pnpm --filter @locus/studio test:browser`. For component changes, run `pnpm --filter @locus/studio test:stories` and `pnpm --filter @locus/studio test:visual` (Bash and Linux AMD64 Docker). Inspect visual differences before updating baselines.
