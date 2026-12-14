#!/usr/bin/env bash
# Publish origin/production to both cloud-core (lemodesign) and Mac local-core
# so Firm prod and Firm-on-local stay on the same commit.
#
# Prerequisites: changes already pushed to origin/production; clean checkout
# at that tip (use --allow-dirty only in emergencies).
#
# Usage (from OS Codebase root):
#   pnpm ship:cores
#   pnpm ship:cores -- --powersync
#   bash scripts/ship-cores.sh [--powersync] [--allow-dirty] [--skip-migrate]
#
# Steps: cloud deploy → local update-build → local migrate → LaunchAgent reload
# → pnpm deploy:check --fetch --only=local,cloud
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

POWERSYNC=0
ALLOW_DIRTY=0
SKIP_MIGRATE=0
for arg in "$@"; do
  case "${arg}" in
    --powersync) POWERSYNC=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    --skip-migrate) SKIP_MIGRATE=1 ;;
    -h|--help)
      sed -n '2,16p' "$0"
      exit 0
      ;;
    *)
      echo "error: unknown argument: ${arg}" >&2
      exit 2
      ;;
  esac
done

log() {
  printf '%s [ship-cores] %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >&2
}

die() {
  echo "error: $*" >&2
  exit 1
}

git fetch origin production >/dev/null 2>&1 || true

HEAD="$(git rev-parse HEAD)"
ORIGIN="$(git rev-parse origin/production)"
if [[ "${HEAD}" != "${ORIGIN}" ]]; then
  die "HEAD ($(git rev-parse --short HEAD)) != origin/production ($(git rev-parse --short origin/production)). Push or pull first."
fi

if [[ "${ALLOW_DIRTY}" -eq 0 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    die "working tree is dirty. Commit/stash, or pass --allow-dirty."
  fi
fi

log "origin/production = $(git rev-parse --short origin/production)"

CLOUD_ARGS=()
if [[ "${POWERSYNC}" -eq 1 ]]; then
  CLOUD_ARGS+=(--powersync)
fi

log "==> cloud-core (lemodesign)"
CLOUD_SSH_HOST="${CLOUD_SSH_HOST:-lemodesign}" \
  ./deploy/cloud/deploy-cloud-core.sh "${CLOUD_ARGS[@]+"${CLOUD_ARGS[@]}"}"

log "==> local-core update-build"
bash scripts/local-core/update-build.sh

RUNTIME_CURRENT="${BACKSTEROS_LOCAL_CORE_RUNTIME:-${HOME}/.backsteros/local-core-runtime}/current"
ENV_FILE="${LOCAL_CORE_ENV_FILE:-${HOME}/.config/backsteros/local-core.env}"

if [[ "${SKIP_MIGRATE}" -eq 0 ]]; then
  if [[ ! -f "${ENV_FILE}" ]]; then
    die "local-core env missing: ${ENV_FILE}"
  fi
  if [[ ! -d "${RUNTIME_CURRENT}/core/server" ]]; then
    die "local-core runtime missing: ${RUNTIME_CURRENT}/core/server (update-build failed?)"
  fi
  log "==> local-core migrate"
  (
    cd "${RUNTIME_CURRENT}/core/server"
    pnpm exec tsx --env-file="${ENV_FILE}" src/db/migrate.ts
  )
else
  log "skipping local migrate (--skip-migrate)"
fi

log "==> LaunchAgent reload"
bash scripts/local-core/install-launch-agent.sh

log "==> waiting for local /health"
for _ in $(seq 1 30); do
  if curl -sf --max-time 2 "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

log "==> deploy:check"
pnpm deploy:check --fetch --only=local,cloud

log "done — local and cloud on $(git rev-parse --short origin/production)"
