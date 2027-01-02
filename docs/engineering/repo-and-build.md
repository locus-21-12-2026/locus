# Repo and Build

> **Status:** Draft | **Working Name:** Locus | **Last Updated:** 2026-12-21

The workspace contains the Rust engine, bindings and developer tools. See [Storage and Memory](../architecture/storage-and-memory.md) for resource budgets.

---

## Monorepo Layout (Cargo + `pnpm`)

```text
locus/
├── Cargo.toml                   # Rust workspace root
├── Cargo.lock
├── package.json                 # pnpm workspace root scripts
├── pnpm-workspace.yaml
├── docs/                        # Product, architecture, engineering & ADR docs
├── crates/
│   ├── locus-core/              # Pure Rust engine (zero Node/JS dependencies)
│   │   ├── Cargo.toml
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── config.rs        # VaultConfig, EncryptionMode, Quantization
│   │       ├── error.rs         # LocusError enum + stable string error codes
│   │       ├── hlc.rs           # Monotonic Hybrid Logical Clock generator
│   │       ├── db/              # SQLCipher connection, WAL pragmas, migrations
│   │       ├── vector/          # VectorIndex trait, SqliteVecIndex, quantization
│   │       ├── memory/          # Memories, chunks, FTS5, RRF hybrid search, chunker
│   │       ├── blobs/           # BLAKE3 content-addressed .lblob store
│   │       ├── state/           # Sessions, checkpoints, namespaces
│   │       └── audit/           # Local audit_log writer & query helpers
│   └── locus-napi/              # Thin async N-API bridge (napi-rs)
│       ├── Cargo.toml
│       ├── build.rs
│       └── src/lib.rs
├── packages/
│   ├── sdk/                     # @locus/sdk (TS wrapper, embedder adapters, types)
│   │   ├── package.json
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── embedders/       # ollama.ts, openai.ts, gemini.ts, types.ts
│   │   │   ├── chunker.ts       # JS custom chunker bridge & options
│   │   │   └── errors.ts
│   │   └── npm/                 # Optional platform binary package manifests
│   ├── cli/                     # @locus/cli (`locus` bin — dev-only, 0 KB in prod)
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── commands/        # init.ts, dev.ts, inspect.ts, export.ts
│   │       └── server/          # Localhost 127.0.0.1 HTTP + SSE server
│   └── studio/                  # Vite + React + Tailwind SPA (built into cli/dist/studio)
│       ├── package.json
│       └── src/
├── tests/
│   ├── acceptance/              # Built SDK, CLI and Studio together
│   ├── agents/                  # Deterministic tool scenarios and worker processes
│   └── consumer/                # Installed SDK probes, fixtures and API baseline
├── scripts/release/             # Pack, stage, orchestrate, verify and publish
└── examples/
    ├── langchain/               # Private framework adapter
    ├── openai-agents/           # Private framework adapter
    └── quickstart-node/         # Minimal runnable v0.1 example app
```

---

## Strict Boundary Rules

1. **`locus-core` stays 100% pure Rust:** Zero references to `napi`, Node, JS, Python, or Swift. Every future binding (`napi-rs` in v0.1, `PyO3` in v0.2, `UniFFI` in v1.0, `wasm32` later) wraps the exact same crate.
2. **`locus-napi` is thin glue only:** Converts JS objects/buffers ↔ Rust structs, runs blocking SQLite/crypto/filesystem work on libuv worker threads via `napi::Task`, and maps `LocusError` to stable error codes. No business logic lives here.
3. **`packages/sdk` owns developer ergonomics:** Clean async TypeScript API, strict types, HTTP-based embedder adapters (Ollama, OpenAI, Gemini) so `locus-core` doesn't need to pull in an HTTP client in v0.1.
4. **`packages/cli` + `packages/studio` are strictly dev-only:** Compiled `packages/studio` static assets are bundled into `packages/cli` only (**0 KB** ever shipped inside `@locus/sdk`).

---

## Engine extension points

See [traits.rs](../../crates/locus-core/src/traits.rs) for the interfaces that isolate storage and policy extensions from the runtime.
## Statically Compiled C Dependencies

To avoid runtime dynamic-loading failures (`.dylib` / `.so` / `.dll` path issues across Electron, Tauri, and Node):

- **`SQLCipher` (`rusqlite` `bundled-sqlcipher-vendored-openssl`):** Pinned in Milestone 1 (`rusqlite 0.32.1`, SQLite `3.45.3`, SQLCipher `4.5.7 community`). One Cargo feature statically compiles both SQLCipher and vendored OpenSSL (AES-256 page encryption + FTS5) with **zero host OpenSSL dependency** and no custom C amalgamation fork to maintain (unlike `SQLite3MultipleCiphers`).
- **`sqlite-vec`:** Compiled statically from C source and registered once per process via `sqlite3_auto_extension` before opening connections—so every SQLite connection automatically has `vec0` available without `load_extension()`.
- **Pure Rust crypto & hashing:**
  - `chacha20poly1305` for `.lblob` encryption (and v0.3 sync envelopes)
  - `blake3` for content-addressed blob IDs (and v0.3 anonymous `vault_id` derivation)
  - `zstd` (optional/feature-gated) for blob & v0.3 vector compression
  - `rand` (`OsRng`) for nonces, device IDs, and random keys

---

## Release Size Optimization & Native Packaging

Target ceiling for a single stripped platform native addon: **≤ 8 MiB** (goal **~4–7 MiB**).

> **Measured v0.1 acceptance build (`darwin-arm64`, stripped release):** **4.95 MiB** (5,194,624 bytes) against the 8 MiB limit. The Milestone 1 baseline was 4,541,952 bytes.

On macOS, the release script defers stripping the addon until after linking and runs `xcrun strip -x` to preserve Mach-O alignment.

Run `pnpm build` followed by `pnpm test:acceptance` to check the [eight exit criteria](v0.1-overview.md#v01-acceptance--exit-criteria). This uses temporary encrypted vaults, launches Studio on an ephemeral loopback port, inspects the SDK package contents, and runs the Node quickstart offline. The size check reports the exact bytes for the local target.

```toml
[profile.release]
opt-level = "z"       # optimize for binary size
lto = true            # link-time optimization across crates
codegen-units = 1
panic = "abort"       # avoids unwinding table bloat in FFI binary
strip = true          # strip debug symbols
```

> **Note:** In `locus-napi`, wrap top-level handlers cleanly and avoid relying on Rust unwind panics across FFI boundaries (`Result<T, LocusError>` everywhere).

### Installing the SDK

For a published version, run `npm install @locus/sdk --include=optional` or `pnpm add @locus/sdk` in a Node 20+ ESM app. The SDK pins all four optional packages to its own version. The package manager selects the matching binary without install scripts, Rust or a separate download step.

- `@locus/core-darwin-arm64` (Apple Silicon)
- `@locus/core-darwin-x64` (Intel Mac)
- `@locus/core-linux-x64-gnu` (Linux x64, glibc)
- `@locus/core-win32-x64-msvc` (Windows x64)

If the first call throws `NATIVE_LOAD_ERROR`, check the package named in the message and inspect `error.cause`. For a missing package, remove optional dependency exclusions, check registry access for the `@locus` scope and reinstall with optional packages enabled. If the lockfile lacks the target, regenerate it with optional packages enabled and review the diff. For a failed binary load, reinstall on the destination OS and Node architecture instead of copying `node_modules`. Windows ARM64, Linux ARM64 and Linux with musl are unsupported.

### Local Linux checks with OrbStack

On Apple Silicon, start OrbStack and run `pnpm test:linux` from a trusted checkout. Docker uses the `orbstack` context. The first run downloads a Debian x64 build image, Rust, Node, Chromium and locked dependencies. The container receives the committed HEAD tree only. Commit changes before testing. No host directories or GitHub credentials are mounted. The `locus-linux-tools` image and `locus-linux-cache-v1` volume persist between runs. Run one check at a time and use only trusted branches with the shared cache.

Setup caches the minimum Rust toolchain in the shared volume. Tests run without external networking. The minimum Rust check uses a separate build directory. Node 24 runs `pnpm test:all` with Debian Chromium at Playwright's Chrome path. Node 20, 22 and 26 repeat standalone consumer checks on the same packages. Review `target/linux/<sha>/run.log`, `results.json` and `summary.md`. These local results use emulation and cannot qualify a native release. Timing and memory measurements can differ from native Linux.

Run one suite per Mac. Before starting, check for an active run and wait if needed. If runs overlap, rerun them serially on the current head. After success, failure, timeout or cancellation, verify cleanup with `docker --context orbstack ps -a` and `docker --context orbstack volume ls`. Remove only containers and temporary volumes owned by this run. Preserve the image, shared cache and unrelated workloads. Never use global prune.

If a separate local report is requested, run `pnpm test:linux --pr 123` with the GitHub CLI authenticated on the Mac. The command verifies the open PR head before testing and again before posting. Only the summary is posted. This command runs the suite again. For an existing run, reuse its summary instead. The command exits unsuccessfully if a required check fails or is missing. A setup failure stops before posting.

### Continuous integration

[Source checks](../../.github/workflows/checks.yml) use the [reviewed hosts, runtimes and suites](../../scripts/release/required.mjs). Update that list and the workflow together. Run `node --test scripts/check-matrix.test.mjs` after installing dependencies to compare the workflow and composite actions with the list.

| When | Responsibility |
| --- | --- |
| Pull request to main | Require **PR checks** on the proposed merge. Early diagnostics, the dependency scan, each desktop runner and the host matrix must succeed. Missing, skipped, cancelled and failed results block the gate. |
| Push to main | Repeat the same checks on the integrated commit. Investigate failures against that commit before release. |
| Scheduled | Scan main daily at 05:23 UTC for newly disclosed dependency advisories. Scheduled runs cannot satisfy PR or release requirements. |
| Release | [Qualification](../../scripts/release/qualify.mjs) independently checks the Linux producer and native consumer reports for the exact commit and archives across every target and packaged Node version. Source checks do not publish packages. |

Linux x64, Windows x64 and both macOS architectures (ARM64 and Intel x64) run the full suite on Node 24, including the [packaged Electron app](testing.md#packaged-electron-app) on Electron 43, 44 and 45. Each host reuses its archives on Node 20, 22 and 26. Linux also checks minimum Rust and Studio pixels. Both Macs require an isolated Keychain during the Node 24 consumer test. The two advisory iOS jobs report their own outcomes in the run summary and do not delay the desktop gate.

Early diagnostics runs documentation and test discovery checks alongside the hosts without installing dependencies. Each host still runs both checks. A new PR revision cancels superseded work for that PR. Main runs have distinct concurrency groups.

The pnpm store cache still requires a frozen install. Only successful main builds seed Rust dependencies. The cache separates runner labels, architecture, lockfile and compiler environment. Cargo uses `target/ci-cargo` so reports and packaged archives stay outside the cache. The cache action prunes workspace crates. Every host builds its own addon and packages, then reuses them within the job. Splitting packaged consumers into separate jobs would add archive transfer and another queue. See [PR feedback timing](testing.md#pr-feedback-timing) for measurements and cache verification.


To verify branch protection, run `gh api repos/{owner}/{repo}/rules/branches/main --jq '.[] | select(.type == "required_status_checks") | .parameters.required_status_checks'` from the repository. Confirm that GitHub Actions supplies the required `PR checks` context before renaming the gate or changing the ruleset.

On Intel macOS CI, the Studio browser suite runs with the Chromium headless shell pinned by Playwright. The system Chrome download stalled on that runner. To reproduce, run `pnpm --filter @locus/studio exec playwright-core install --only-shell chromium` after installing dependencies, then `pnpm build` and `STUDIO_HEADLESS_SHELL=true pnpm --filter @locus/studio test:browser`. Storybook continues to use system Chrome.

#### Dependency advisories

The [dependency scan](../../.github/workflows/advisories.yml) sends the names, ecosystems and versions of all registry entries in both lockfiles to the [OSV batch API](https://google.github.io/osv.dev/post-v1-querybatch/). This includes transitive, optional, development and platform-specific packages. Run `node scripts/check-advisories.mjs` from the installed workspace with Node 24 and Python 3.11+ on PATH as `python3`. Run `node --test scripts/check-advisories.test.mjs` for offline fixtures.

**Every matching advisory blocks, including low and unrated findings.** Each batch includes known affected versions of the npm package `lodash` and the Rust crate `time` as positive controls. A failed request, missing control, incomplete page or invalid response also blocks. Retry the job after service recovery. Exceptions cannot waive service failures.

The PR author owns new findings. The release maintainer checks scheduled failures, assigns Rust findings to core maintainers and npm findings to the affected workspace maintainer, and verifies the fix with another scan. Follow [security reporting](../../SECURITY.md) for sensitive details.

Prefer updating the dependency. If an update must wait, a maintainer reviews a scoped entry in the `exceptions` array of [the policy](../../scripts/advisory-policy.json). Record the exact OSV ID, ecosystem, package, locked version, responsible owner, reason and removal deadline. For example, a synthetic entry looks like this.

```json
{"id":"GHSA-example","ecosystem":"npm","name":"example","version":"1.0.0","owner":"studio maintainer","reason":"Test fixture only, remove on upgrade","expires":"2027-02-01"}
```

The owner removes the entry with the fix. Expiry starts at 00:00 UTC on the stated date and blocks even when the package disappears. Each additional ID or version needs separate review.

**Bundled native code needs manual review.** Registry advisories can miss upstream C libraries. Core maintainers check upstream security notices weekly, before release and whenever a wrapper changes. Compare the actual bundled source versions with upstream advisories and record the versions, sources checked and disposition in the release or PR review. Check SQLCipher and its SQLite base in `libsqlite3-sys`, OpenSSL in `openssl-src`, sqlite-vec, Zstandard in `zstd-sys` and BLAKE3 native code. Inspect new native build dependencies for bundled sources and add their crates to `native` in the policy. A changed, missing or additional version of a listed crate blocks CI until the inventory is reviewed and updated.

#### iOS device link check

The advisory hosted macOS job links the iOS ARM64 test executable and checks its architecture and platform. It does not execute device or simulator tests. A failure here does not block the PR checks gate.

The probe sets `IPHONEOS_DEPLOYMENT_TARGET=16.0` so Rust and the native dependencies link against the same baseline. This setting applies only to CI and local reproduction. On a Mac with full Xcode selected, the iPhoneOS SDK, jq and stable Rust managed by rustup, run:

```sh
rustup target add aarch64-apple-ios
bash scripts/check-ios.sh
```

#### iOS Simulator tests

A separate advisory job runs the Rust core library tests and the `database`, `extension_hooks` and `vault_lifecycle` integration suites on an Apple Silicon iPhone simulator. Each suite must report at least one passing test and zero failures. The library must also pass the encrypted search and vault lifecycle smoke tests.

Two crash-recovery tests launch child processes and remain on desktop CI. These are the library test `interrupted_publication_recovery` and the sole test in `checkpoint_recovery`. The device link check above still targets physical hardware.

On Apple Silicon, install an iOS Simulator runtime in Xcode and use the same prerequisites as the device check. From the repository root run

```sh
rustup target add aarch64-apple-ios-sim
bash scripts/test-ios-simulator.sh
```

The [runner](../../scripts/test-ios-simulator.sh) creates a temporary iPhone, waits for boot, runs each test executable with `simctl spawn` and deletes the temporary device on exit. These tests cover the Rust engine only. They do not validate app sandbox permissions or physical device performance.

### Release qualification and evidence

Run `pnpm test:all` with Chrome installed to execute the [host suite](../../scripts/release/required.mjs). Hosted checks do not publish packages.

Run `pnpm test:scripts` to check [test discovery](../../scripts/test-discovery.test.mjs). The check compares tracked JavaScript and TypeScript test and spec filenames with the required Node suite commands and the required Storybook suite. Put new `*.test.mjs` files directly in a registered test directory. Nested directories need an explicit runner. Stage new files before checking locally. Cargo discovers Rust tests separately. The discovery check verifies file selection only. The release reports record execution results.

Run `pnpm check:coverage` when extending a public surface. The [versioned inventory](../../scripts/release/coverage.json) maps exports, client methods, native bindings, CLI commands, HTTP/SSE routes and Studio views to owners, specs and tests. Update the matching tests and mapping together. The checker rejects missing and stale entries. For [required behaviors](../../scripts/release/behaviors.mjs), the checker also verifies the mapping to the specific consumer probe. Each probe records its scenario ID after the assertion succeeds. The runner requires a matching ID and successful exit for each installer. Review the remaining mappings manually. The [gate tests](../../scripts/release.test.mjs) exercise a successful synthetic matrix and deliberate failures without publishing. The installed consumer also saves a misdirected checkpoint in a disposable session and verifies that the original read assertion catches it.

### Scripted agent replay

Run `pnpm test:agents` to build and pack the host release, install it from a disposable loopback registry and run four processes against one encrypted vault. For a repeat with existing archives, run `node scripts/release/consumer.mjs --agents-only`. Inspect `agents` in `target/agent-report.json` or the full `target/consumer-report.json`. The trace uses synthetic users and symbolic ID labels. It records expected and attempted tools, argument names and equality, authorization decisions, checked effects and answer correctness. Raw keys, prompts, document bytes and generated IDs stay out of the trace.

The [shared plans](../../tests/agents/contract.mjs) cover learning, resuming, forgetting and checking the reopened vault. [runPhase](../../tests/agents/scenario.mjs) accepts a decision function and an optional framework runner. The decision function returns a call with `id`, `tool` and `args`. The application binds the namespace and checks permission before executing the call. One writer exits during an uncommitted expense transaction. Its successor verifies rollback, retries each booking and compares the original itinerary with a fork. The reference callers switch from direct to JSON arguments while keeping the same synthetic 512-dimensional vectors. These tests require no model runtime, credentials or Apple hardware and do not measure live model accuracy.

#### LangChain JS

Run `pnpm test:langchain` or reuse host archives with `node scripts/release/consumer.mjs --langchain-only`. The [private example](../../examples/langchain/package.json) pins the framework separately. The npm consumer loads the installed SDK and passes its public handle to the [adapter](../../examples/langchain/adapter.mjs). The full consumer job runs the replays in separate vaults. Release qualification requires the LangChain trace and pinned versions on every target. See `langchain` and `framework` in `target/langchain-report.json` or `target/consumer-report.json`.

The scripted chat model proposes one tool per turn. The application validates the original arguments and supplies the namespace. The retriever maps hits to Documents and checks the round trip against direct search, including chunk citations, scores and metadata. The application saves per-user message histories and a separate fixture ID map at phase boundaries. Fresh processes reload these from Locus. This example supports completed turns, without a LangGraph checkpointer for intermediate graph nodes. Booking retries rely on an application uniqueness constraint. The fixture does not promise exactly-once external effects or erase old messages when a memory is forgotten.

For a separate optional generation smoke test, run `node examples/langchain/live.mjs --live model:tag weightsMiB kvMiB overheadMiB` with a locally installed model and its memory estimates. It uses the same supervised cleanup as `pnpm test:local-model`. It tests LangChain chat generation only. Live output never authorizes tools or contributes to the release gate.

#### OpenAI Agents SDK

Run `pnpm test:openai-agents` or reuse the archives with `node scripts/release/consumer.mjs --openai-agents-only`. The [pinned consumer](../../examples/openai-agents/adapter.mjs) uses the real runner and Responses client with a fake HTTP transport, disabled tracing and no credentials. The standalone consumer job and release matrix require the offline trace, dependency versions and mode. Inspect `openaiAgents` in `target/openai-agents-report.json` or `target/consumer-report.json`.

The fixture selects from strict tools, executes at most one shared action per turn and keeps tool outputs in Locus. The application checkpoints thread outcomes and pending work at phase boundaries. After cancellation and process death, the next worker retries the pending prompt from its beginning and hands off local context for two parallel reads. It does not resume a partial token stream. Model requests contain only the fixed fictional prompt and static tool schemas. The client makes zero automatic retries, including on 401, 429, timeout and 503. The handoff permits two turns. All other runs permit one.

**Optional live lookup.** With host archives built and `OPENAI_API_KEY` supplied through the environment, explicitly run `node scripts/release/consumer.mjs --openai-live`. Only the live worker receives the key. It permits one 15-second request to the Responses API with no redirects or retries, one read-only tool and one disposable synthetic checkpoint. The [request guard](../../examples/openai-agents/lookup.mjs) checks the exact body, limits it to 2,048 bytes and reserves 4,096 input tokens including framing and 512 output tokens. The estimated ceiling is USD 0.001 per invocation at [GPT-6 Luna rates](https://developers.openai.com/api/docs/models/gpt-6-luna). Recheck rates before use. This estimate cannot enforce provider billing changes. The separate `target/openai-live-report.json` records the returned model, usage, estimated spend, lookup outcome and checkpoint comparison on success. Live results never qualify a release.

### Stress and recovery profiles

After `pnpm build`, run `pnpm test:stress pr` or `pnpm test:stress release` on macOS, Windows or Linux. Run `pnpm test:rust` for SQLite page exhaustion and the pre-commit checkpoint interruption. All full host suites run the large profile. The short profile is available for focused local work.

| Profile | Initial records | Rounds | Timed samples | Reopens | Deadline |
| --- | ---: | ---: | ---: | ---: | ---: |
| pr | 128 | 16 | 128 | 12 | 60 s |
| release | 5,000 | 128 | 1,024 | 60 | 300 s |

Seed 66001 drives synthetic text and 384-dimensional vectors with a 5 ms callback delay. Four libuv workers process an initial burst of eight reads. Each round times two puts, two seeded hybrid lookups, one blob lifecycle, one checkpoint and two Studio reads. Throughput includes the additional SQL transaction and its isolation check. A separate writer exits immediately before and after commit. Reopening must recover the expected snapshot and the final close must release the WAL. Two 50 ms busy waits must reject a conflicting writer before one retry after unlock.

The [storage budgets](../architecture/storage-and-memory.md) inform these gates. The stripped addon must fit 8 MiB, the empty vault 1 MiB and the light-user fixture 75 MiB including a WAL capped at 32 MiB. The 30 MiB idle allowance measures post-warmup growth. The 256 MiB peak includes Node, Studio and test data. Across three equal reopen intervals, strictly increasing RSS or open descriptors may grow by at most 8 MiB or two descriptors respectively. Unix samples allow up to 128 open descriptors. Windows samples PowerShell process handle counts, including non-file handles. It limits growth over the initial count to 128 and sustained growth over reopen intervals to two handles. Initial smoke ceilings are 5 s from process launch to first open, 500/1500/3000 ms for nearest-rank p50/p95/p99, 500 ms for p99 event-loop delay and 2 s for contention. Require at least five operations per second. These are test limits, not user-facing performance guarantees.

Each run saves `target/stress-<profile>.json` with commit, command, hardware, metrics and simulated residency snapshots (free memory in MiB). Three fake-runtime cycles cover success, timeout, interruption, pressure and low capacity. No live model service is contacted. Hosted jobs retain the JSON in `qualification-<os>-<attempt>` or the release `producer-<attempt>` artifact.

The release profile looks for a [reviewed reference](../../scripts/stress/baselines) named `<platform>-<arch>-release.json`. Automatic comparison requires the same CPU model, cores, RAM, OS family, architecture, exact Node version, worker count, seed, workload revision and profile settings. OrbStack also passes the physical Mac CPU model because different Macs can expose the same virtual CPU. Native Linux cannot reuse the emulated reference. A missing or unmatched reference leaves `baseline` null and keeps all absolute limits and leak checks active. For an explicit comparison use `pnpm test:stress release path/to/prior.json`. A failed or incompatible supplied report stops the run.

For matching machines each metric may grow to 1.5 times its median, with 25 ms extra for cold open, latency and event-loop delay, and 8 MiB extra for peak RSS and idle growth. Throughput must stay at or above 60% of its median. The absolute limits still apply.

**Promoting and refreshing a reference**

1. Use a clean, passing commit, a release build and an idle runner on power. Load the SDK once after building, as CI does before stress testing (for example, run `pnpm test:sdk`). Each measured process still starts fresh and opens a new vault. Run `pnpm test:stress release` five consecutive times, one at a time. Save each `target/stress-release.json` before the next run overwrites it. For OrbStack use the same x64 container, host CPU setting, Node runtime and resource allocation as CI.
2. Run `node scripts/stress/baseline.mjs run1.json run2.json run3.json run4.json run5.json`. The tool checks all five reports against absolute limits and their per-metric medians. Review the ranges, failures and any changes from the last reference. Investigate outliers and repeat the full set after fixing the cause. Never drop a slow run to obtain a pass.
3. Propose only the printed summary in a PR. Include the source SHA, runner class, observed ranges and reason for the change. Check the matching host in CI and run `node --test scripts/stress.test.mjs` to verify that a deliberate slowdown fails. Keep raw reports and paths out of Git.
4. Refresh after a runner or runtime change, a versioned workload change or a reviewed performance improvement. Keep the prior reference until the replacement passes review. Never refresh merely to clear a regression.

### Optional local model lifecycle

Required checks use disposable fakes. Run `node --test scripts/local-model.test.mjs` to exercise the supervisor, loopback protocol and simulated failures. The stress profiles share the cleanup path. Neither command contacts a model service.

Only run live inference when explicitly requested. Use an installed local [Ollama](https://docs.ollama.com/faq) model with its exact tag. The following commands illustrate the argument order. Replace the example model and estimates with the installed model and conservative memory budgets for weights, context/KV cache and additional runtime or embedding overhead, in MiB.

```sh
pnpm test:local-model --live generate example:latest 4096 1024 1024
pnpm test:local-model --live embed example-embed:latest 512 256 512
```

Use `runModel(job, { signal })` from `scripts/local-model/client.mjs` for opt-in agent, adapter and benchmark calls. Each invocation runs a non-streaming request (two for a cold/warm probe) with a 2,048-token context on its own temporary loopback server. It requires locally installed weights, sets a 30-second idle timeout for the test load and caps the request at two minutes by default. It checks aggregate OS headroom and defers below the budget or a safety floor of 1 GiB or 10% of physical memory, whichever is larger. Pressure is estimated from available memory, without querying unrelated processes. Reports give the minimum sampled headroom during work, starting and settled headroom, inventory counts and cleanup time. Exit 0 means verified cleanup, 2 means deferred and 1 means failure. No downloads or global configuration changes are part of this command.

The supervisor checks the [running model inventory](https://docs.ollama.com/api/ps) and refuses occupied servers. It targets only the requested model on the server it launched, polls for disappearance and waits for the server to exit. A failed stop fails the run even if teardown recovers. Apple-managed test helpers use `withAppleSession` to close the session and exit the helper. OS-managed residency is reported separately.

A per-user lease in `~/.cache/locus-model-tests/` serializes jobs. If the caller dies, the supervisor observes IPC closure and records cleanup for the next run. If the supervisor itself is killed, idle expiry limits model residency but the server may survive. The next run defers on an unresolved `active.json`. Verify the original job and its dedicated server have exited before removing a stale lease. A recorded PID alone never authorizes stopping a process.

### Optional Ollama agent replay

After `pnpm pack:release`, run `pnpm test:ollama --fixture` from the repository root. This installs the host archives offline in a disposable project. It uses a synthetic loopback server, canned tool selections and 768-dimensional one-hot vectors with real encrypted storage. No Ollama installation, personal vault, weights or provider keys are needed. The fixture checks rejected batches, interruption, cleanup and restart. Its scores measure harness behavior only.

**Live opt-in.** Only on a separately provisioned runner, install [Ollama](https://ollama.com/download) with its CLI on PATH. Provision [Qwen3 8B](https://ollama.com/library/qwen3:8b), [Qwen3 4B](https://ollama.com/library/qwen3:4b) and [Nomic Embed Text](https://ollama.com/library/nomic-embed-text) using `ollama pull` with each exact tag below. Keep the files in the default Ollama model directory outside the repository. Allow roughly 8 GB of disk for weights. Run `pnpm test:ollama --live` only after provisioning. Neither mode is scheduled, required for publication, or a substitute for the offline SDK adapter checks.

| Local tag | Manifest SHA-256 | Weight / KV / overhead budgets (MiB) |
| --- | --- | --- |
| `qwen3:8b` | `500a1f067a9f782620b40bee6f7b0c89e17ae61f686b92c24933e4ca4b2b8b41` | 5500 / 1024 / 1536 |
| `qwen3:4b` | `359d7dd4bcdab3d86b87d73ac27966f4dbb9f5efdfcc75d34a8764a09474fae7` | 2800 / 768 / 1024 |
| `nomic-embed-text:latest` | `0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f` | 384 / 256 / 512 |

[Model pins](../../scripts/ollama/models.mjs) are checked against the dedicated server's local inventory before inference. A changed digest fails the trial. Missing weights or insufficient headroom defer it. The budgets are estimates, not measurements. Each trial uses a fresh vault. Qwen and the embedder run sequentially with cloud access disabled and a dedicated loopback endpoint. The supervisor stops the owned model, checks residency and exits the server before returning. A failed teardown fails the trial. Model files stay installed.

Run each model twice through four independent Node processes. The first process exits during an uncommitted booking. Its successor loads the identifiers from a Locus checkpoint. Compare `target/ollama-fixture.json` and `target/ollama-live.json` separately. Each includes the build SHA, archive hashes, symbolic IDs, rank, first-call latency and cleanup samples. The first chat and embedding jobs in each phase repeat the request before unloading to capture warm latency, context length and loaded bytes when reported. Cold times include model loading but exclude server startup. OS headroom is sampled separately from model residency.

Require at least 90% exact first-choice tool and argument matches and 95% Recall@5 on positive fact questions per trial. The application checks the requested field against retrieved records and verifies the returned ID. A mismatched call gets one retry and never executes. The five deliberate rejection cases use scripted inputs and do not contribute to selection accuracy. Every storage, namespace, rollback and cleanup assertion must pass. Never use simulated timings or scores as live model evidence.

### Building and releasing the SDK

1. Keep the Cargo workspace version, SDK version, four exact optional pins and `packages/sdk/npm/*` versions aligned. Update the pnpm lockfile. Workspace links resolve the manifests locally and the source checkout loads the built addon from `crates/locus-napi`.
2. Run `pnpm pack:release` and `pnpm test:consumer` from the root. The local test stages the host release and SDK from `target/npm` in a disposable loopback registry. It installs only the SDK in fresh npm and pnpm projects outside the checkout.
3. Keep generated packages local. Distribution requires a separate review of the build, licenses and third-party notices.

### SDK compatibility matrix

Run `pnpm install --frozen-lockfile`, `pnpm pack:release`, `pnpm test:scripts` and `pnpm test:consumer` from the checkout. Only the TypeScript compiler and Node type definitions come from the SDK development toolchain. The consumer imports the installed package, uses temporary encrypted vaults and fixed vectors, and needs no model or provider credentials.

| Feature | Executable coverage | Expected result | Owner |
| --- | --- | --- | --- |
| Standalone installation | `consumer.mjs`, `probe.mjs` | Clean and frozen npm and pnpm installs resolve only the matching addon. Removing the optional pins reproduces the first-open error. | SDK |
| TypeScript surface | `consumer.mts`, `compatibility.mjs` | Strict compilation accepts valid calls and rejects invalid ones. Reachable declarations match the reviewed baseline. | SDK |
| Memory CRUD and chunking | `memory.mjs` | Parent and chunk tombstones, FTS5 postings and vector rows match committed writes after rollback and reopen. Other writers can proceed during callbacks. | SDK / Core |
| Encrypted blobs | `blobs.mjs`, Rust `blobs::store::tests::lifecycle` | Bytes and metadata survive reopen. Invalid files fail, interrupted writes stay invisible and GC preserves live files. | SDK / Core |
| Search ranking | `retrieval.mjs`, `retrieval-fixture.mjs`, `retrieval-labels.mjs` | All 13 configurations match exact ordered IDs and independent branch scores. Missing measurements block promotion. | SDK / Core |
| Embedding adapters | `adapters.mjs` | The clean npm install passes separate offline checks for default, custom, Ollama, OpenAI and Gemini. Rejected batches leave indexes unchanged. Live status is reported separately. | SDK |
| CLI commands and exports | `pnpm build && pnpm --filter @locus/cli test` (commands.test.mjs) | Compare full and filtered manifests with live SDK rows, reconcile vectors, blobs and history, and verify interruption and concurrent changes leave no partial destination. | CLI |
| Optional local inference | `node --test scripts/local-model.test.mjs` and `pnpm test:stress pr` | Fake generation and embedding loads release only owned instances. Overlaps and low headroom defer. Cancellation and process exits preserve existing workloads. | Test infrastructure |
| Encrypted concurrency and recovery | `pnpm test:stress pr`, Rust `full_database_rolls_back_and_reopens` | Committed IDs, vector and FTS rows, blob files, ledger and checkpoint parents reconcile at both crash boundaries. No partial SQL reads, leaked fake models or sustained handle growth. | Core / SDK / CLI |
| Studio browser | `pnpm build && pnpm --filter @locus/studio test:browser` | All five views match SDK fixtures. Concurrent ports keep independent sessions, restarts expire old credentials, and live audit entries appear without reload. | Studio / CLI |
| Studio HTTP and SSE | `pnpm build && pnpm --filter @locus/cli test`, `pnpm test:acceptance` | Every registered route has authorized, unauthenticated and wrong-method cases. Read-only requests preserve vault state, credentials expire on restart, and audit streams resume and release subscribers. | CLI / Studio |
| Namespaces, audit and hooks | `audit.mjs`, `pnpm test:acceptance`, Rust `extension_hooks` | Namespace counts reconcile across two applications. SDK polling and Studio resume from durable event IDs. Hook errors respect commit boundaries. | Core / SDK / CLI |
| Raw SQL and read-only inspection | `sql.mjs` | Bound values round-trip, readers see committed data, denied writes leave snapshots unchanged and interrupted transactions roll back. | SDK / Core |
| Scripted agent replay | `pnpm test:agents` | Four independent processes verify 40 tool decisions, user isolation, invoice citations, rollback, checkpoint forks and audit history. The promotion gate checks the redacted trace. | SDK / Test infrastructure |
| LangChain JS | `pnpm test:langchain` | All 40 decisions match SDK expectations. Restored threads stay isolated, interrupted writes roll back, and malformed calls, cancellation and execution limits leave bookings intact. | SDK / Test infrastructure |
| OpenAI Agents SDK | `pnpm test:openai-agents` | All 40 decisions match the contract. Restored context survives handoff, rejected inputs and failed requests cause no duplicate commits, and the transport rejects added context. | SDK / Test infrastructure |
| Agent session recovery | `sessions.mjs`, Rust `checkpoint_recovery` | Nested forks preserve lineage. An interrupted save rolls back and independent processes agree on every committed checkpoint after concurrent writes. | SDK / Core |
| Native parity and lifecycle | `playground.mjs`, Node quickstart | Engine info matches the addon. Smoke tests, SQL conversions, callback writes, rollback on callback failure, error translation, close and encrypted recovery succeed. | SDK |
| Optional Ollama agent | `pnpm test:ollama --fixture` and separate opt-in `--live` | Both model configurations restore state across restarts, preserve IDs and release owned models. Fixture and live reports are separate. | SDK / Test infrastructure |
| Studio component states | [Local Storybook checks](local-studio-and-cli.md#local-component-tests) · `pnpm --filter @locus/studio test:stories` | All hosts check keyboard interactions, axe scans and layout. Linux CI also runs `pnpm --filter @locus/studio test:visual` for narrow and desktop pixel comparisons. | Studio |
| Feature coverage and offline qualification | `pnpm check:coverage`, `pnpm test:all`, `scripts/release.test.mjs` | Missing mappings, failed producer steps, skipped offline adapters and stale artifacts block promotion. | Release / Test infrastructure |
| Candidate integrity | `qualify.mjs`, `scripts/release.test.mjs` | All eight jobs pass on the same commit and SHA-512 archive hashes. Missing, incompatible or changed artifacts block promotion. | Release |

The `travel-v1` benchmark runs once per consumer job from the clean npm install. Run `pnpm pack:release && pnpm test:consumer` locally. Inspect `retrieval.results` in `target/consumer-report.json` or the corresponding release artifact. Each encrypted vault holds 10,000 synthetic memories. The six labeled queries include a paraphrase of the Friday Singapore departure, multilingual text and a parcel ID. Seed 58 produces equal-norm sign vectors at 16 and 32 dimensions. These exercise deterministic ties and distances across int8, float32 and binary. They do not predict real embedding quality.

Each row reports macro Recall@5, binary-relevance nDCG@5, individual search timings and the checkpointed database size in bytes. Vector and hybrid modes share a vault. Timing covers one SDK search per query, excluding reference ranking. Size and latency are observations, with no machine-specific thresholds. Ordered parent and chunk IDs and ranks must match exactly. Absolute tolerances are `1e-10` for RRF, `1e-8` for BM25 and `1e-4` for distance. Review changes to labels and expected rankings together.

The initial `tests/consumer/sdk-baseline.json` records SDK 0.1.0 from `22fbdee`. Each SHA-256 covers a declaration file reachable from the entry point, printed by the pinned TypeScript compiler without comments. This conservative check also flags additive changes. Review the declaration diff and update the fixture, matrix and baseline together for approved changes.

Each release consumer uploads `target/consumer-report.json` with the commit, target, runtime, tool versions, archive hashes and sizes, and per-check results and timings. The local host report cannot qualify a release. Tags and manual rehearsals validate the complete set without publishing. A manual publish run repeats the check before promotion. Release runs are independent of PR cancellation.

---

## Local Toolchain Prerequisites

- **Rust:** Stable toolchain (`rustup`, `rustc >= 1.88`, `cargo`)
- **Node.js:** `>= 20` LTS
- **pnpm:** `>= 9`
- **Native C compiler:** Xcode Command Line Tools on macOS (`cc`), `build-essential` on Linux, MSVC Build Tools on Windows
- **Optional for live testing:** Ollama running locally (e.g., `nomic-embed-text`) or an OpenAI/Gemini API key

---

## Implementation Notes & Open Details

- **Pinned cipher & vector link (Milestone 1):** `rusqlite = { version = "0.32", features = ["bundled-sqlcipher-vendored-openssl"] }` + `sqlite-vec = "0.1"` verified statically on macOS arm64 (`4.33 MB` stripped `.node` addon). Cross-platform CI verification for Linux/Windows remains.
- **Electron:** See [packaged app testing](testing.md#packaged-electron-app) for the native addon layout and runtime prerequisites.
