# Testing Locus

Run commands from the repository root. The required suites use synthetic data, real storage and scripted responses. They work without model weights, provider credentials, inference servers or a playground checkout.

## Pick a command

Install the [local toolchain](repo-and-build.md#local-toolchain-prerequisites) and Chrome, then run `pnpm install --frozen-lockfile` and `cargo fetch --locked`. For a fresh checkout, start with `pnpm test:all`. It builds the native addon and TypeScript packages before exercising them.

| Goal | Command | What to expect |
| --- | --- | --- |
| Check documentation | `pnpm check:docs` | Relative links and document filenames |
| Check script logic | `pnpm test:scripts` | Node tests for build checks, fixtures and release safeguards |
| Check feature mappings | `pnpm check:coverage` | Public surfaces mapped to specs and test files. This does not measure executed code. |
| Run the short suite | `pnpm build && pnpm test` | Script, Rust and SDK tests. Rebuild after source changes. |
| Check a packaged agent | `pnpm test:agents`, `pnpm test:langchain` or `pnpm test:openai-agents` | Freshly packed SDK, deterministic tools and checkpoint recovery |
| Run host qualification | `pnpm test:all` | [Required stages](../../scripts/release/required.mjs), including Chrome, acceptance, stress and packaged consumers |
| Verify Linux locally on Apple Silicon | `pnpm test:linux` | [OrbStack](repo-and-build.md#local-linux-checks-with-orbstack) tests the committed SHA on emulated x64. Run one at a time and verify container cleanup. |
| Check Studio layout and accessibility | `pnpm --filter @locus/studio test:stories` | Required [Storybook checks](local-studio-and-cli.md#local-component-tests). |
| Compare Studio pixels | `pnpm --filter @locus/studio test:visual` | Required on Linux CI. Use Bash and Docker with Linux AMD64 support and review differences before updating baselines. |

### Parallel host checks

`pnpm test:all` runs documentation, coverage and script checks together. After building and checking the addon size, it runs SDK, CLI and Studio unit tests together. Each group finishes and records all outcomes before the next stage starts. The report retains the [required command order](../../scripts/release/required.mjs). Concurrent durations overlap, so use job wall time for comparisons. Stress tests and the primary Keychain check run alone.

After the Node 24 consumer passes, CI runs Node 20, 22 and 26 consumers concurrently on that same host. Each uses its own executable, temporary registry, install directories and report. All three verify the primary commit, target and package hashes. To reproduce after `pnpm test:all` on Node 24, set `LOCUS_NODE_20`, `LOCUS_NODE_22` and `LOCUS_NODE_26` to absolute Node executable paths with the corresponding npm alongside each, then run `node scripts/release/parallel.mjs`. Inspect `target/consumer-node<major>-report.json` for each result.

## Where to add a regression

| Behavior | Test location | Focused command |
| --- | --- | --- |
| Engine internals or public Rust APIs | Inline Rust tests or [core integration tests](../../crates/locus-core/tests) | `pnpm test:rust` |
| SDK and native binding behavior | [SDK tests](../../packages/sdk/test) | `pnpm test:sdk` |
| CLI commands, HTTP and access controls | [CLI tests](../../packages/cli/test) | `pnpm --filter @locus/cli test` |
| Studio state and interactions | [Unit tests](../../packages/studio/test) and [browser tests](../../packages/studio/browser) | `pnpm test:studio` and `pnpm --filter @locus/studio test:browser` |
| SDK, CLI and Studio acceptance | [Acceptance tests](../../tests/acceptance) | `pnpm test:acceptance` |
| Packaged Electron main process | [Electron fixture](../../tests/electron/main.mjs) | `pnpm pack:release && pnpm test:electron` |
| Installed package compatibility | [Consumer probes](../../tests/consumer) | `pnpm pack:release && pnpm test:consumer` |
| Tool authorization and durable agent state | [Shared scenarios](../../tests/agents) and [adapter examples](../../examples) | [Scripted agent replay](repo-and-build.md#scripted-agent-replay) |
| Crash recovery or resource limits | [Stress workloads](../../scripts/stress) | `pnpm test:stress pr` |

Build first for focused SDK, CLI, Studio, browser, acceptance and stress runs. The original `node scripts/verify-v0.1.mjs` entry point still runs the v0.1 acceptance scenarios.

The [release runner](../../scripts/release/consumer.mjs) installs the packed SDK in temporary projects. Register new standalone probes and imported fixtures in [the staging helper](../../scripts/release/stage.mjs) and invoke each probe from the runner. Keep TypeScript tooling and the declaration baseline in the checkout. The optional live OpenAI worker is staged only on explicit request.

Use `*.test.mjs` directly in the directory selected by the relevant Node command. A single-level glob misses nested files. Keep helper modules and synthetic fixtures beside their suite. Share a scenario when several adapters must satisfy the same contract.

Use disposable vaults and verify durable IDs and effects after reopening. Include a failure case that would catch the original defect. When a public surface changes, update its [coverage mapping](../../scripts/release/coverage.json) with the owner, spec and executable checks.

Run `pnpm pack:release && pnpm test:consumer` to exercise the [required SDK behaviors](../../scripts/release/behaviors.mjs). Each npm and pnpm result in `target/consumer-report.json` names the API and the assertion that passed. For example, the checkpoint probe verifies that an interrupted save preserves the previous checkpoint.

## Interpreting results

[PR checks](repo-and-build.md#continuous-integration) run the host suite on GitHub-hosted macOS, Linux and Windows.

On GitHub-hosted Macs, the Node 24 suite temporarily selects a disposable Keychain for packaged consumers. The vault probe verifies the selection and reopens encrypted data in read-only and writable modes. The runner restores its search list and default Keychain on exit. Local host tests and the additional Node compatibility runs skip this probe.

Inspect `target/qualification.json` for host stages and `target/consumer-report.json` for packaged checks. Match the commit and runtime before reporting results. Record skipped or blocked checks separately. Live model experiments require explicit opt-in and stay outside the release gate.

## CI diagnostics

Download the desktop job’s `diagnostics-<sha>-<runner>-<attempt>` artifact from Source checks within seven days. Match the tested SHA (the merge commit for a pull request), target and run attempt in `summary.json`. Reproduce the first failed host command with pnpm on the recorded Node version. For packaged consumers, compare archive integrity values across runtimes. An Electron phase other than `complete` shows where that version stopped.

Collection runs after a failed platform step too. Missing, malformed or mismatched inputs appear under `unavailable`. A setup failure can leave only job metadata. Check the job log for the original error. These summaries omit free-form errors, local paths, environment data and raw traces. Only failed jobs include masked synthetic browser captures and known story differences. Never upload the whole target directory. Diagnostic summaries cannot replace the full reports required for release qualification.

## Packaged Electron app

Use Node 24 for the test runner. On Linux install Xvfb, xauth and the desktop libraries needed by Chromium. Run `pnpm pack:release && pnpm test:electron`. The first run downloads Electron 43, 44 and 45 at the versions pinned in [package.json](../../package.json). Run `node scripts/release/electron.mjs --install-only` ahead of time for offline testing.

The [runner](../../scripts/release/electron.mjs) builds an unsigned app from the SDK and host addon tarballs. It launches the app twice per Electron version with a separate disposable profile for each version. The first process writes a memory to a SQLCipher vault. The second rejects a wrong key and reads the same record with the original key. Linux uses Xvfb and disables the Chromium sandbox only for this windowless fixture. The host suite requires both launches on PRs and the release producer requires the same check before promotion.

For your app, keep `@locus/sdk` and its platform-specific optional dependency in the packaged dependencies. Import the SDK from the main process. With electron-builder, set `"asarUnpack": ["**/*.node"]` so the binary ships under `app.asar.unpacked`. Store the vault in a writable location such as `app.getPath("userData")`. The fixture's temporary key file is for testing only.

## PR feedback timing

Use an authenticated GitHub CLI from the repository root. List Source checks runs and review each PR's changed files and workflow revision. Group consecutive runs with the same required hosts, suites and runtimes. Prefix documentation-only IDs with `docs:`. Pass all IDs from each window, including unsuccessful runs, to a separate invocation.

```sh
gh run list --workflow checks.yml --event pull_request --limit 100 --json databaseId,headSha,conclusion,url
node scripts/pr-timing.mjs 53279720384 53279941689 53287124286 53287130306 53287133333 53287919948
```

Compare at least 20 successful first attempts on code PRs per window. Keep docs, failures, cancellations, pending runs and retry attempts separate in the published rows. The script checks host names against the current checkout. Use the matching revision for each matrix and restart sampling after adding a platform, including each ARM64 target.

Measure seconds from run creation to **PR checks** completion, including queues. Use the median and nearest-rank p90. Parallel queues start at creation and the gate queue starts when its last prerequisite finishes. The last prerequisite is the slowest for feedback purposes. Runner minutes sum job wall times including advisory jobs, without billing multipliers. Inspect step durations and the [sanitized reports](#ci-diagnostics) for the slowest host within seven days.

Review the latest 20 successes against 30 minutes median, 45 minutes p90 and five minutes to Early diagnostics. These goals never terminate a run. When times rise, compare queue delays, runner images, cache restore and save times, Rust compilation and packaged consumer stages. Compare a cold run with a subsequent PR after a successful main cache save on the same toolchain and lockfile. Check the action log for a cache hit, fresh workspace compilation and successful package integrity checks on every runtime. Bump the cache prefix to invalidate incompatible entries.

### Initial sample

The [first successful run with desktop diagnostics](https://github.com/locus-21-12-2026/locus/actions/runs/53279941689) took 30m21s including a 3s Windows queue and 2s gate queue. Total runner time was 87.63 minutes. With one success, median and p90 both equal 30m21s. The sample cannot establish a trend. The preceding matrix lacked the same diagnostic stages. Two attempts [failed during rollout](https://github.com/locus-21-12-2026/locus/actions/runs/53279720384) or [on a dependency PR](https://github.com/locus-21-12-2026/locus/actions/runs/53287124286). Three runs were pending at collection. There were no cancellations, retries or docs-only runs in that window.

| Node 24 host with packaged Node 20, 22 and 26 and Electron 43–45 | Queue | Platform action | Whole job |
| --- | ---: | ---: | ---: |
| Windows x64 | 3s | 29m56s | 30m14s |
| Intel macOS | 3s | 27m27s | 27m47s |
| ARM64 macOS | 142s | 12m03s | 12m16s |
| Linux x64 | 3s | 12m30s | 12m39s |

The [Windows job](https://github.com/locus-21-12-2026/locus/actions/runs/53279941689/job/165000093353) spent 10m11s on the Rust test build and 10m09s on release compilation. The final three packaged runtimes took about five more minutes. Hosted warm-cache results and the second window remain outstanding.
