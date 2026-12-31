# Locus

Locus gives Node.js apps encrypted local storage for agent memory, files and sessions. The Rust engine runs inside your app. Search combines SQLite full-text matches with vectors supplied by your embedder.

## Run the example

This is a development preview. Use Node.js 24, pnpm 10.28.1, Rust 1.88 or newer, a C compiler, make and Perl. On Windows use the MSVC toolchain and the [native build prerequisites](docs/engineering/repo-and-build.md#local-toolchain-prerequisites).

```sh
pnpm install --frozen-lockfile
pnpm build
node examples/quickstart-node/index.mjs
```

Read the [quickstart source](examples/quickstart-node/index.mjs), [SDK contract](docs/engineering/sdk-api-contract.md) and [engineering guides](docs/INDEX.md). For agent examples, see [Locus Playground](https://github.com/locus-21-12-2026/locus-playground).

## Development

The [Rust engine](crates/locus-core) owns storage. The [Node binding](crates/locus-napi) connects it to the [TypeScript SDK](packages/sdk). The [CLI](packages/cli) and [Studio](packages/studio) are development tools.

See [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).

## License

Copyright 2026 Shubham Kumar.

The original Locus source and documentation are licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution. Third-party dependencies retain their own licenses.
