#!/usr/bin/env bash
set -euo pipefail

# Keep Rust and the vendored C objects on the same deployment target.
export IPHONEOS_DEPLOYMENT_TARGET=16.0

# A library build alone can leave native symbols unresolved. Link the existing
# test harness (including encrypted FTS5 and vec0) without launching it.
binary=$(cargo test --locked -p locus-core --lib --no-run \
  --target aarch64-apple-ios --message-format=json-render-diagnostics |
  jq -er 'select(.reason == "compiler-artifact" and .executable != null) | .executable')

xcrun lipo "$binary" -verify_arch arm64
build=$(xcrun vtool -show-build "$binary")
echo "$build"
grep -Eq '^[[:space:]]*platform IOS$' <<< "$build"
