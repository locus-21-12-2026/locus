#!/usr/bin/env bash
set -euo pipefail

# Only the primary packaged consumer stage on disposable GitHub Macs.
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted &&
   ${RUNNER_OS:-} == macOS && ${RUNNER_TEMP:-} == /* ]] || exit 1

original=$(security default-keychain -d user | cut -d '"' -f 2)
[[ $original == /* ]]
search=()
while IFS= read -r path; do
  [[ $path == /* ]] || exit 1
  search+=("$path")
done <<< "$(security list-keychains -d user | cut -d '"' -f 2)"

export LOCUS_TEST_KEYCHAIN="$RUNNER_TEMP/locus-$(openssl rand -hex 12).keychain-db"
password=$(openssl rand -hex 32)
cleanup() {
  local status=$?
  security list-keychains -d user -s "${search[@]}" || status=1
  security default-keychain -d user -s "$original" || status=1
  security delete-keychain "$LOCUS_TEST_KEYCHAIN" || status=1
  exit "$status"
}
security create-keychain -p "$password" "$LOCUS_TEST_KEYCHAIN"
trap cleanup EXIT
security unlock-keychain -p "$password" "$LOCUS_TEST_KEYCHAIN"
security default-keychain -d user -s "$LOCUS_TEST_KEYCHAIN"
security list-keychains -d user -s "$LOCUS_TEST_KEYCHAIN"
pnpm test:consumer --require-keychain
