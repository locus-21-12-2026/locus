# Working on Locus

Locus embeds encrypted storage and search in the application process. An application using `@locus/sdk` must work without a running CLI, Studio server or model provider.

Start with [Contributing](CONTRIBUTING.md) and the [engineering index](docs/INDEX.md). Follow the guide for each directory you change. For a change that crosses layers, trace the call and its errors through every affected layer.

| Guide | Responsibility |
| --- | --- |
| [Rust core](crates/locus-core/AGENTS.md) | Vaults, transactions, search, blobs and durable state |
| [Node bindings](crates/locus-napi/AGENTS.md) | Type conversion and asynchronous native tasks |
| [SDK](packages/sdk/AGENTS.md) | Public TypeScript API, callbacks and provider adapters |
| [CLI](packages/cli/AGENTS.md) | Commands, inspection server and access controls |
| [Studio](packages/studio/AGENTS.md) | Browser views and interactions |
| [Documentation](docs/AGENTS.md) | Specifications and contributor guides |

## Verification

Run commands from the repository root. Follow the [build guide](docs/engineering/repo-and-build.md) for prerequisites, then run `pnpm install --frozen-lockfile` and `cargo fetch --locked`. Preserve the workspace dependency and build policies.

- For documentation alone, run `pnpm check:docs`.
- For runtime changes, add a regression test and run the focused checks in the relevant guides. Run `pnpm build` before testing the SDK, CLI or Studio so tests load the changed code.
- `pnpm build && pnpm test` covers scripts, Rust and the SDK. Use `pnpm test:all` for the full host suite. See [Testing Locus](docs/engineering/testing.md) for prerequisites and platform coverage.
- Use synthetic inputs and disposable vaults. Keep credentials, vault contents and model weights out of commits, logs and test reports. Live provider tests require explicit opt-in.

## Review guidelines

Prioritize data loss, exposure of secrets, API regressions and broken storage or package boundaries. Describe the triggering input, the observable effect and the test that would catch it.

- Trace failed writes and retries. Check that reopening the vault gives consistent records, search results and audit events.
- Check that JavaScript callbacks finish before native writes acquire locks and that blocking work stays off the event loop.
- Keep developer tools and model weights out of the production SDK. Preserve the 8 MiB ceiling for the stripped native addon.
- For public behavior changes, check the implementation, tests and corresponding specification together. Report which checks ran and any that were skipped.
