#!/usr/bin/env bash
# Copy files from the OS Codebase checkout into the live local-core runtime
# and kickstart the LaunchAgent — for fast Firm-on-local iteration.
#
# This does NOT update cloud. When the change is on origin/production, run
# `pnpm ship:cores` so lemodesign matches.
#
# Usage (from OS Codebase root, or any cwd with paths relative to ROOT):
#   bash scripts/local-core/hot-patch.sh core/server/src/services/foo.ts
#   bash scripts/local-core/hot-patch.sh --contracts core/packages/contracts/src/schemas.ts
#   bash scripts/local-core/hot-patch.sh --no-kickstart path/to/file.ts
#
# Paths must be relative to the OS Codebase root and exist under that tree.
# Copies land at the same relative path under
# ~/.backsteros/local-core-runtime/current/.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
RUNTIME_CURRENT="${BACKSTEROS_LOCAL_CORE_RUNTIME:-${HOME}/.backsteros/local-core-runtime}/current"
LABEL="com.backsteros.local-core"
UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}/${LABEL}"

REBUILD_CONTRACTS=0
KICKSTART=1
FILES=()

for arg in "$@"; do
  case "${arg}" in
    --contracts) REBUILD_CONTRACTS=1 ;;
    --no-kickstart) KICKSTART=0 ;;
    -h|--help)
      sed -n '2,18p' "$0"
      exit 0
      ;;
    -*)
      echo "error: unknown flag: ${arg}" >&2
      exit 2
      ;;
    *)
      FILES+=("${arg}")
      ;;
  esac
done

log() {
  printf '%s [hot-patch] %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >&2
}

die() {
  echo "error: $*" >&2
  exit 1
}

if [[ "${#FILES[@]}" -eq 0 ]]; then
  die "pass at least one repo-relative file path (see --help)"
fi

if [[ ! -d "${RUNTIME_CURRENT}" ]]; then
  die "runtime missing: ${RUNTIME_CURRENT} (run scripts/local-core/update-build.sh first)"
fi

copied=0
for rel in "${FILES[@]}"; do
  rel="${rel#./}"
  src="${ROOT}/${rel}"
  dest="${RUNTIME_CURRENT}/${rel}"
  if [[ ! -f "${src}" ]]; then
    die "source not found: ${src}"
  fi
  # Stay inside the repo / runtime trees (no .. escape).
  case "${rel}" in
    *..*) die "refusing path with ..: ${rel}" ;;
  esac
  mkdir -p "$(dirname "${dest}")"
  cp -f "${src}" "${dest}"
  log "copied ${rel}"
  copied=$((copied + 1))
  case "${rel}" in
    core/packages/contracts/*) REBUILD_CONTRACTS=1 ;;
  esac
done

if [[ "${REBUILD_CONTRACTS}" -eq 1 ]]; then
  log "rebuilding @backsteros/contracts in runtime"
  (
    cd "${RUNTIME_CURRENT}/core/packages/contracts"
    pnpm exec tsc
  )
fi

if [[ "${KICKSTART}" -eq 1 ]]; then
  log "kickstart ${DOMAIN}"
  launchctl kickstart -k "${DOMAIN}"
  log "waiting for local /health"
  for _ in $(seq 1 30); do
    if curl -sf --max-time 2 "http://127.0.0.1:8788/health" >/dev/null 2>&1; then
      log "local /health ok (${copied} file(s))"
      break
    fi
    sleep 1
  done
else
  log "skipped kickstart (${copied} file(s) copied)"
fi

echo >&2
echo "hot-patch is LOCAL ONLY. When ready:" >&2
echo "  1. commit + push to origin/production" >&2
echo "  2. pnpm ship:cores" >&2
echo "     so cloud-core matches (Firm production / PowerSync)." >&2
