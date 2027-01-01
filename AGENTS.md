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
2. **Branch from current main.** Fetch upstream before starting and again before final verification. Use one branch per task. For public-safe tickets use `type/loc-123-short-description`. Keep ticket IDs out of commit subjects and PR titles. Follow [Contributing](CONTRIBUTING.md) for examples. If the identifier or subject is sensitive, use a neutral branch and attach the PR privately in Linear.
3. **Open the PR.** Verify the committed head, push it and open a PR against main with the [template](.github/pull_request_template.md). Use a conventional title suitable for the squash commit. Keep blocked changes in draft. Update the description before pushing revisions and confirm the remote SHA matches the tested commit.
4. **Track review.** Verify the linked PR in Linear. If linking fails, attach its URL manually. Confirm In Review when ready for review, In Progress when changes are requested and In Review again after resubmission. Correct missing transitions manually. Keep private ticket text and URLs out of GitHub.
5. **Respond to feedback.** Evaluate and reply directly to every human and automated review thread. Push verified fixes and cite them before resolving. Explain decisions to retain existing behavior. Leave disputed items and questions needing input open.
6. **Check readiness.** Confirm the latest commit passed Linux, macOS, Windows and the aggregate PR checks. Report advisory iOS separately. Verify conversations are resolved before recommending merge. After an authorized squash merge, confirm Done in Linear if the work is complete.
