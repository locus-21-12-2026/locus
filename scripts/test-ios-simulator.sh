#!/usr/bin/env bash
set -euo pipefail

# Use a supported iPhone model from the newest available iOS runtime.
runtime_info=$(xcrun simctl list runtimes --json | jq -er '
  [.runtimes[] | select(.isAvailable and (.identifier | contains(".iOS-")))
   | .device = first(.supportedDeviceTypes[] | select(.identifier | contains(".iPhone-")))]
  | max_by(.version | split(".") | map(tonumber))
  | if .device.identifier then [.identifier, .device.identifier] | @tsv
    else error("Install an iOS Simulator runtime in Xcode") end')
read -r runtime model <<< "$runtime_info"
echo "Testing on $runtime ($model)"

export IPHONEOS_DEPLOYMENT_TARGET=16.0
binary=$(cargo test --locked -p locus-core --lib --no-run \
  --target aarch64-apple-ios-sim --message-format=json-render-diagnostics |
  jq -er 'select(.reason == "compiler-artifact" and .executable != null) | .executable')
xcrun lipo "$binary" -verify_arch arm64
xcrun vtool -show-build "$binary" | grep -E '^[[:space:]]*platform IOSSIMULATOR$'

# Never boot, reset or delete a developer's existing device.
device=$(xcrun simctl create "Locus-$$" "$model" "$runtime")
cleanup() {
  xcrun simctl shutdown "$device" || true
  xcrun simctl delete "$device"
}
trap cleanup EXIT
xcrun simctl bootstatus "$device" -b

# A successful exit alone can also mean the filter matched zero tests.
status=0
result=$(xcrun simctl spawn "$device" "$binary" encrypted_ --test-threads=1) || status=$?
printf '%s\n' "$result"
if (( status != 0 )); then exit "$status"; fi
grep -Fxq 'test tests::test_encrypted_db_fts5_and_vec0_smoke ... ok' <<< "$result"
grep -Fxq 'test locus::tests::full_encrypted_vault_lifecycle ... ok' <<< "$result"
grep -Eq '^test result: ok\. [1-9][0-9]* passed; 0 failed;' <<< "$result"
