#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../../.."
studio=packages/studio
case "${1:-}" in
  "") mode=compare; access=ro ;;
  --update) mode=update; access=rw ;;
  *) echo "Usage: test:visual [--update]" >&2; exit 2 ;;
esac

# Send only dependency manifests to Docker. Use the immutable local image ID
# so concurrent checkouts cannot replace each other's renderer.
image=$(tar -cf - package.json pnpm-lock.yaml pnpm-workspace.yaml \
  "$studio/package.json" "$studio/stories/Dockerfile" |
  docker build --platform linux/amd64 -q -f "$studio/stories/Dockerfile" -)
mkdir -p target/studio-diffs target/studio-control
docker run --rm --init --platform linux/amd64 --network none --shm-size=1g \
  --tmpfs /work/packages/studio/node_modules/.vite-temp:mode=1777 --tmpfs /work/packages/studio/node_modules/.vite:mode=1777 \
  --user "$(id -u):$(id -g)" -e HOME=/tmp -e STUDIO_PIXELS="$mode" \
  -v "$PWD/target/storybook:/work/target/storybook:ro" \
  -v "$PWD/target/studio-diffs:/work/target/studio-diffs" \
  -v "$PWD/target/studio-control:/work/target/studio-control" \
  -v "$PWD/$studio/tsconfig.json:/work/$studio/tsconfig.json:ro" \
  -v "$PWD/$studio/stories:/work/$studio/stories:ro" \
  -v "$PWD/$studio/stories/baselines:/work/$studio/stories/baselines:$access" \
  "$image"
