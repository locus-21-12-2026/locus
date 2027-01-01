# TypeScript SDK

Keep the [SDK API contract](../../docs/engineering/sdk-api-contract.md), exported types and runtime behavior aligned. The SDK ships inside applications. Keep the CLI, Studio, model weights and development dependencies out of its runtime dependency tree.

## Review guidelines

- Validate input shapes and 32-byte raw keys before entering native code. Map native failures through [wrapNativeError](src/errors.ts) and preserve the stable `LocusError.code`.
- Complete custom chunking and embedding before calling the [native write](../../crates/locus-napi/AGENTS.md). Test that a rejected callback leaves no partial records.
- Use standard `fetch` for built-in HTTP adapters. Keep credentials, raw response bodies and sensitive transport details out of errors. Exercise failures with scripted responses.
- Preserve [native loading](src/native.ts) for workspace builds and installed platform packages. Keep exact optional dependency versions aligned with the SDK and platform manifests.

Run `pnpm build && pnpm test:sdk`. For provider, loader or packaging changes, also run `pnpm pack:release && pnpm test:consumer` to exercise the installed package.
