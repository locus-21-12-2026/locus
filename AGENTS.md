# Working on Locus

Locus is **local-first infrastructure for AI agents**. Think of it as a local Supabase for agents. It runs inside the application and gives agent frameworks encrypted memory, hybrid search, files, SQL, sessions, checkpoints and an audit log. The application chooses the model and orchestrates the work. Developers can inspect the vault with Local Studio.

An application using `@locus/sdk` must work without a running CLI, Studio server or model provider.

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

## Commits, pull requests and review

1. **Track the work.** Maintainers and their agents check Linear before implementation. Create a missing ticket with scope, acceptance checks, owner, project, priority, labels and any applicable cycle. Move Todo to In Progress and verify the change. Preserve later states. External contributors can use GitHub issues alone.
2. **Start from current main.** Fetch upstream before starting and again before final verification. Use one branch per task. Follow the [branch and commit examples](CONTRIBUTING.md). For tickets cleared for public linking, use `feat/loc-123-short-description`, prefix the commit subject with the ticket ID and include its URL in the body. Otherwise keep private identifiers and URLs out of GitHub and link the public PR from Linear.
3. **Open the PR.** After verifying the committed head, push and open a PR against main using the [template](.github/pull_request_template.md). Describe why the change matters and include local results and exceptions. Update the description before pushing revisions. Confirm the remote commit matches the tested commit.
4. **Respond to feedback.** Evaluate and reply directly to each human and automated review thread. For fixes, push the verified change and cite it in the reply before resolving. Explain decisions to retain existing behavior. Leave disputed items and open questions unresolved.
5. **Check readiness.** Read GitHub Checks on the latest commit. Confirm the Linux, macOS and Windows jobs and PR checks passed, report the advisory iOS result separately and address outstanding feedback before recommending merge. Keep Linear in sync with review and merge status.
