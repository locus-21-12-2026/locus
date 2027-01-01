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
# Both crash-recovery probes launch child processes. Leave those on desktop CI.
artifacts=$(cargo test --locked -p locus-core --lib --test database \
  --test extension_hooks --test vault_lifecycle --no-run \
  --target aarch64-apple-ios-sim --message-format=json-render-diagnostics |
  jq -sc 'map(select(.reason == "compiler-artifact" and .profile.test and .executable != null))')

# Never boot, reset or delete a developer's existing device.
device=$(xcrun simctl create "Locus-$$" "$model" "$runtime")
cleanup() {
  xcrun simctl shutdown "$device" || true
  xcrun simctl delete "$device"
}
trap cleanup EXIT
xcrun simctl bootstatus "$device" -b

run_suite() {
  local suite=$1 binary result status=0
  shift
  echo "Running $suite"
  binary=$(jq -er --arg suite "$suite" '
    map(select(.target.name == $suite)) |
    if length == 1 then .[0].executable else error("Expected one executable for " + $suite) end
  ' <<< "$artifacts")
  xcrun lipo "$binary" -verify_arch arm64
  xcrun vtool -show-build "$binary" | grep -E '^[[:space:]]*platform IOSSIMULATOR$'

  result=$(xcrun simctl spawn "$device" "$binary" --test-threads=1 "$@") || status=$?
  printf '%s\n' "$result"
  if (( status != 0 )); then return "$status"; fi
  # Rust also exits successfully for an empty selection.
  grep -Eq '^test result: ok\. [1-9][0-9]* passed; 0 failed;' <<< "$result"
  if [[ $suite == locus_core ]]; then
    grep -Fxq 'test tests::test_encrypted_db_fts5_and_vec0_smoke ... ok' <<< "$result"
    grep -Fxq 'test locus::tests::full_encrypted_vault_lifecycle ... ok' <<< "$result"
  fi
}

run_suite locus_core --skip interrupted_publication_recovery
run_suite database
run_suite extension_hooks
run_suite vault_lifecycle
