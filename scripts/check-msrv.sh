#!/usr/bin/env bash
set -euo pipefail

# Both crates inherit workspace.package.rust-version. Fail if they diverge.
minimum=$(cargo metadata --format-version 1 --no-deps --locked | jq -er '
  [.packages[].rust_version] | unique |
  if length == 1 and .[0] != null then .[0] else error("Expected one workspace Rust minimum") end')
if [[ "$minimum" =~ ^[0-9]+\.[0-9]+$ ]]; then minimum="$minimum.0"; fi
if [[ ${1:-} == --print-minimum ]]; then echo "$minimum"; exit 0; fi
if [[ "$(rustc --version | cut -d ' ' -f 2)" != "$minimum" ]]; then
  rustup toolchain install "$minimum" --profile minimal --no-self-update
  export RUSTUP_TOOLCHAIN="$minimum"
fi
rustc --version
test "$(rustc --version | cut -d ' ' -f 2)" = "$minimum"
test "$(cargo --version | cut -d ' ' -f 2)" = "$minimum"
cargo check --workspace --all-targets --locked

# Negative control: Cargo must reject a dependency above the supported floor.
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
cd "$fixture"
mkdir -p src newer/src
touch src/lib.rs newer/src/lib.rs
cat > Cargo.toml <<'TOML'
[package]
name = "probe"
version = "0.0.0"
[dependencies]
newer = { path = "newer" }
TOML
cat > newer/Cargo.toml <<'TOML'
[package]
name = "newer"
version = "0.0.0"
rust-version = "1.999"
TOML
cargo generate-lockfile --offline
if cargo check --workspace --all-targets --locked --offline > check.log 2>&1; then
  echo "Expected Rust $minimum to reject the newer dependency" >&2
  exit 1
fi
grep -F 'newer@0.0.0 requires rustc 1.999' check.log || { cat check.log >&2; exit 1; }
