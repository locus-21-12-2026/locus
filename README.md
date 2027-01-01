<h1 align="center"><img src="docs/assets/locus.svg" alt="Locus" width="100%"></h1>

<p align="center"><strong>Local-first infrastructure for AI agents</strong></p>

<p align="center">
  <a href="#run-the-example">Quickstart</a> ·
  <a href="docs/engineering/sdk-api-contract.md">SDK reference</a> ·
  <a href="https://github.com/locus-21-12-2026/locus-playground">Playground</a> ·
  <a href="docs/roadmap.md">Roadmap</a>
</p>

<p align="center">
  <a href="https://github.com/locus-21-12-2026/locus/actions/workflows/checks.yml"><img alt="Source checks" src="https://github.com/locus-21-12-2026/locus/actions/workflows/checks.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache_2.0-14695c"></a>
</p>

**Give your agent a memory it can reopen.** Locus lets a Node.js app save what an agent learned, store the files it produced and resume work from a checkpoint after a restart.

Think of it as a local Supabase for AI agents. The TypeScript SDK runs a Rust engine inside your app. Your users don’t need a separate server, and you choose the model and agent framework.

## Run the example

This **development preview** builds from source. You’ll need Node.js 24, pnpm 10.28.1, Rust 1.88+, a C compiler, make and Perl. On Windows, follow the [MSVC setup](docs/engineering/repo-and-build.md#local-toolchain-prerequisites).

```sh
git clone https://github.com/locus-21-12-2026/locus.git
cd locus
pnpm install --frozen-lockfile
pnpm build
node examples/quickstart-node/index.mjs
```

The [travel example](examples/quickstart-node/index.mjs) searches for a train, saves the ticket and closes the vault. It then opens a new read-only connection and loads the trip from disk. Look for this final line.

```text
Resumed trip: Train to Paris leaves at 09:30. Coach B, seat 12
```

The demo uses a tiny offline embedder and deletes its temporary vault on exit. No API key or model download is required.

## How a trip survives a restart

With the vault open, the agent finds the booking and saves a checkpoint that points to both the memory and the ticket.

```ts
const [hit] = await db.memory.search("Paris rail", { k: 2 })
const ticket = new TextEncoder().encode("Coach B, seat 12")
const { blobId } = await db.blobs.put(ticket, { mime: "text/plain" })

const session = await db.sessions.create({ title: "Paris trip" })
await db.checkpoints.save(session.id, {
  step: 1,
  state: { memoryId: hit.id, blobId },
})
```

On the next launch, the app can look up the saved session ID in SQL and recover the exact ticket without repeating the search.

```ts
const { state } = await reader.checkpoints.load(trip.session_id)
const seat = new TextDecoder().decode(await reader.blobs.get(state.blobId))
```

## Inside the vault

| What your app needs | What Locus provides |
| --- | --- |
| Recall relevant context | [Hybrid search](docs/engineering/memory-and-search.md) combines full-text matches and vectors from your embedder. |
| Keep structured records | [SQLCipher](docs/engineering/database-and-schema.md) stores encrypted relational data and supports transactions. |
| Save files and tool outputs | [Encrypted blobs](docs/engineering/blob-store.md) give each file a content-based ID. |
| Resume or explore another path | [Sessions and checkpoints](docs/engineering/sdk-api-contract.md) let you load saved state or fork it into a new session. |
| Inspect what happened | [Local Studio](docs/engineering/local-studio-and-cli.md) lets developers browse records, inspect search results and follow audit events. |

Storage and retrieval can run offline. If you choose a hosted embedder, the text you send for embedding leaves the device. See the [design goals](docs/product/vision-and-positioning.md) and [roadmap](docs/roadmap.md).

## Contribute

Start with the [contribution guide](CONTRIBUTING.md), [engineering docs](docs/INDEX.md) and [test commands](docs/engineering/testing.md). Please use [private security reporting](SECURITY.md) for vulnerabilities.

## License

Copyright 2026 Shubham Kumar.

The original Locus source and documentation are licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution. Third-party dependencies retain their own licenses.
