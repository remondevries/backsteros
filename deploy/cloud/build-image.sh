#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

export DOCKER_BUILDKIT=1

COMMIT="$(git rev-parse HEAD)"
BUILT_AT="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
DIRTY=false
if [[ -n "$(git status --porcelain 2>/dev/null || true)" ]]; then
  DIRTY=true
fi

mkdir -p core/server
cat >core/server/build-info.json <<JSON
{
  "commit": "${COMMIT}",
  "builtAt": "${BUILT_AT}",
  "dirty": ${DIRTY}
}
JSON

# Sha tag (12 chars, `-dirty` for uncommitted trees) so a deploy can roll back:
#   ./deploy/cloud/deploy-cloud-core.sh --rollback=<tag>
IMAGE_TAG="${COMMIT:0:12}"
if [[ "${DIRTY}" == true ]]; then
  IMAGE_TAG="${IMAGE_TAG}-dirty"
fi

# Build natively on the amd64 build VPS (`ssh production`, 8 cores) instead of
# under qemu on the Mac, which takes 30+ minutes. The layer cache stays on that
# box between deploys. CORE_BUILDER=local builds on this machine as before.
CORE_BUILDER="${CORE_BUILDER:-backsteros-core-remote}"
CORE_BUILDER_HOST="${CORE_BUILDER_HOST:-ssh://deploy@100.75.45.22}"
BUILDER_ARGS=()
if [[ "${CORE_BUILDER}" != "local" ]]; then
  if ! docker buildx inspect "${CORE_BUILDER}" >/dev/null 2>&1; then
    echo "==> Creating remote builder ${CORE_BUILDER} on ${CORE_BUILDER_HOST}…"
    docker buildx create --name "${CORE_BUILDER}" --driver docker-container "${CORE_BUILDER_HOST}" >/dev/null
  fi
  BUILDER_ARGS=(--builder "${CORE_BUILDER}")
  echo "==> Building on ${CORE_BUILDER} (${CORE_BUILDER_HOST})"
fi

docker buildx build \
  "${BUILDER_ARGS[@]}" \
  --platform linux/amd64 \
  -f deploy/cloud/Dockerfile \
  -t backsteros-cloud:latest \
  -t "backsteros-cloud:${IMAGE_TAG}" \
  --build-arg BACKSTEROS_BUILD_COMMIT="${COMMIT}" \
  --build-arg BACKSTEROS_BUILD_BUILT_AT="${BUILT_AT}" \
  --build-arg BACKSTEROS_BUILD_DIRTY="$([[ "${DIRTY}" == true ]] && echo 1 || echo 0)" \
  --load \
  .

echo "Built backsteros-cloud:latest + backsteros-cloud:${IMAGE_TAG} (linux/amd64) commit=${COMMIT}"
echo "After deploy, refresh the Mac replica: bash scripts/local-core/update-build.sh && bash scripts/local-core/install-launch-agent.sh"
