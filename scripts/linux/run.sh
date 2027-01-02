#!/usr/bin/env bash
set -euo pipefail

suite=all
if [[ $# == 1 && ( $1 == --linux || $1 == --msrv ) ]]; then
  suite=${1#--}
  shift
fi
if [[ $# != 0 && ( $# != 2 || ${1:-} != --pr || ! ${2:-} =~ ^[1-9][0-9]*$ ) ]]; then
  echo 'Usage: pnpm test:linux [--pr NUMBER | --linux | --msrv]' >&2
  exit 2
fi
sha=$(git rev-parse HEAD)
out="target/linux/$sha"
# Partial runs must not overwrite complete local evidence.
if [[ $suite != all ]]; then out="$out/$suite"; fi
mkdir -p "$out"
check_pr() {
  if [[ $(gh pr view "$1" --json headRefOid,state --jq '.state + " " + .headRefOid') != "OPEN $sha" ]]; then
    echo "Expected an open PR at $sha" >&2
    exit 1
  fi
}
if [[ $# == 2 ]]; then check_pr "$2"; fi
echo "Testing committed snapshot $sha. Uncommitted files are excluded."
docker_cmd=(docker --context orbstack)
image=locus-linux-tools
git show "$sha:scripts/linux/Dockerfile" | "${docker_cmd[@]}" build --platform linux/amd64 -t "$image" -
work=
active=
remove_active() {
  if [[ -n $active ]]; then
    # --rm may already have removed an exiting container.
    "${docker_cmd[@]}" rm -f "$active" >/dev/null || true
    active=
  fi
}
cleanup() {
  trap '' INT TERM HUP
  remove_active
  if [[ -n $work ]]; then
    "${docker_cmd[@]}" volume rm "$work" >/dev/null
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
label="locus.orb-job=${LOCUS_ORB_JOB:-local}"
work=$("${docker_cmd[@]}" volume create --label "$label")
create=("${docker_cmd[@]}" create --rm --init --platform linux/amd64 --shm-size=1g
  --label "$label" -e "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-4}"
  -v "$work:/work" -v locus-linux-cache-v1:/home/runner)

run_container() {
  local code=0
  active=$("${create[@]}" -i "$@") || return 1
  # Bash handles trapped signals promptly while waiting on a background job.
  "${docker_cmd[@]}" start -ai "$active" <&0 &
  wait "$!" || code=$?
  # A failed Docker client can leave a created or running container behind.
  if (( code != 0 )); then remove_active; fi
  active=
  return "$code"
}

# Transfer just one commit and its tree, without remote credentials or host mounts.
run_container "$image" bash -ec '
    git init -q
    git unpack-objects
    echo "$1" > .git/shallow
    git checkout -q --detach "$1"
    if [[ $2 != linux ]]; then
      minimum=$(bash scripts/check-msrv.sh --print-minimum)
      RUSTUP_HOME="$HOME/msrv-rustup" rustup toolchain install "$minimum" --profile minimal --no-self-update
    fi
    cargo fetch --locked --target x86_64-unknown-linux-gnu
    mkdir -p target
    if [[ $2 == msrv ]]; then exit 0; fi
    pnpm install --frozen-lockfile --ignore-scripts --store-dir "$HOME/store"
    node scripts/release/electron.mjs --install-only
    mkdir -p "$HOME/build/debug" "$HOME/build/release"
    ln -s "$HOME/build/debug" "$HOME/build/release" target/
  ' -- "$sha" "$suite" < <(git rev-list --objects --no-object-names --no-walk "$sha" | git pack-objects --stdout)

# The emulated CPU model alone cannot distinguish Apple Silicon generations.
host_cpu=$(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo unknown)
offline=(--network none -e CARGO_NET_OFFLINE=true -e "ORB_HOST_CPU=$host_cpu" "$image")
status=0
run_container "${offline[@]}" bash scripts/linux/test.sh "$suite" </dev/null > >(tee "$out/run.log") 2>&1 || status=1
run_container "${offline[@]}" node scripts/linux/results.mjs </dev/null > "$out/results.json"
node scripts/linux/summary.mjs "$sha" "$status" "$suite" < "$out/results.json" > "$out/summary.md" || status=1
cat "$out/summary.md"
if [[ $suite != all && -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  cat "$out/summary.md" >> "$GITHUB_STEP_SUMMARY"
fi
if [[ $# == 2 ]]; then
  check_pr "$2"
  gh pr comment "$2" --body-file "$out/summary.md"
fi
exit "$status"
