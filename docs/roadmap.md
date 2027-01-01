# Locus roadmap

## Available in the development preview

The [Node.js example](../examples/quickstart-node/index.mjs) exercises hybrid search, encrypted files, SQL transactions, namespaces, audit events and checkpoint recovery. The [SDK reference](engineering/sdk-api-contract.md) describes the current API.

## Direction

The [design goals](product/vision-and-positioning.md) suggest three questions for future work.

- **Recovery** — Can an app demonstrate that a task resumes correctly after an interruption at each checkpoint?
- **Portability** — Can developers use the same vault operations across more application runtimes while preserving the Rust engine’s behavior?
- **Developer tools** — Can Studio make it easier to trace a search result back to the records and actions that produced it?

These are areas to explore. Release dates and additional platform support are still open. To propose a use case, describe the app, the operation and what should survive a restart in a [GitHub issue](https://github.com/locus-21-12-2026/locus/issues).
