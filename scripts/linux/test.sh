#!/usr/bin/env bash
set -euo pipefail

node -e 'if (process.platform !== "linux" || process.arch !== "x64" || !process.report.getReport().header.glibcVersionRuntime) process.exit(1)'
rustc -V
chromium --version
status=0
suite=${1:-all}
if [[ $suite != linux ]]; then
  minimum=$(bash scripts/check-msrv.sh --print-minimum)
  msrv=passed
  if ! RUSTUP_HOME="$HOME/msrv-rustup" RUSTUP_TOOLCHAIN="$minimum" CARGO_TARGET_DIR="$HOME/build/msrv-$minimum" \
      bash scripts/check-msrv.sh; then
    msrv=failed
    status=1
  fi
  jq -n --arg commit "$(git rev-parse HEAD)" --arg version "$minimum" --arg status "$msrv" \
    '{commit: $commit, version: $version, status: $status}' > target/msrv.json
  if [[ $suite == msrv ]]; then exit "$status"; fi
fi
pnpm test:all || status=1
if [[ -f target/consumer-report.json ]]; then
  mv target/consumer-report.json target/node24.json
fi
# Exercise the same packed archives, even if a later producer step failed.
if compgen -G 'target/npm/locus-sdk-*.tgz' >/dev/null; then
  for major in 20 22 26; do
    PATH="/opt/node$major/bin:$PATH" node scripts/release/consumer.mjs --host-only || status=1
    if [[ -f target/consumer-report.json ]]; then
      mv target/consumer-report.json "target/node$major.json"
    fi
  done
fi
exit "$status"
