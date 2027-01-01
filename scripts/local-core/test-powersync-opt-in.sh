#!/usr/bin/env bash
# Local PowerSync + Mongo must only start with BACKSTEROS_LOCAL_POWERSYNC=1.
# Uses a fake `docker`; never touches real containers.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "${TMP}"' EXIT
mkdir -p "${TMP}/home/.local/bin" "${TMP}/home/.config/backsteros"

# lib.sh prepends Homebrew to PATH, so the fake is a function, not a PATH entry.
# $1=env-file line, $2=live (container exists) or fresh, $3=exported value
docker_calls() {
  local calls="${TMP}/calls"
  : >"${calls}"
  printf 'POSTGRES_PASSWORD=test-only\n%s\n' "$1" >"${TMP}/local-core.env"
  (
    unset BACKSTEROS_LOCAL_POWERSYNC BACKSTEROS_COMPOSE_PROJECT COMPOSE_PROJECT_NAME POSTGRES_PASSWORD
    [[ -z "${3:-}" ]] || export BACKSTEROS_LOCAL_POWERSYNC="$3"
    export HOME="${TMP}/home" ENV_FILE="${TMP}/local-core.env" REPO_ROOT="${ROOT}"
    export LOG_DIR="${TMP}/logs" LOG_FILE="${TMP}/logs/test.log"
    # shellcheck source=lib.sh
    source "${ROOT}/scripts/local-core/lib.sh"
    docker() {
      printf '%s\n' "$*" >>"${calls}"
      [[ "$1" != "inspect" || "${mode}" == "live" ]]
    }
    log() { :; }
    mode="$2"
    # The functions run.sh uses at startup, without running the supervisor.
    eval "$(sed -n '/^ensure_compose() {/,/^}/p; /^powersync_mounts_ok() {/,/^}/p; /^repair_powersync_if_needed() {/,/^}/p' "${ROOT}/scripts/local-core/run.sh")"
    ensure_compose
  ) >/dev/null 2>&1
  cat "${calls}"
}

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

for mode in live fresh; do
  for line in "" "BACKSTEROS_LOCAL_POWERSYNC=0" "# BACKSTEROS_LOCAL_POWERSYNC=1"; do
    out="$(docker_calls "${line}" "${mode}")"
    grep -q 'postgres' <<<"${out}" || fail "${mode} '${line}': postgres not started"
    if grep -qE 'mongo|powersync' <<<"${out}"; then
      fail "${mode} '${line}': touched PowerSync/Mongo: ${out}"
    fi
  done
  for args in "BACKSTEROS_LOCAL_POWERSYNC=1|" "|1"; do
    out="$(docker_calls "${args%%|*}" "${mode}" "${args##*|}")"
    grep -qE '^(start|compose up).*mongo.*powersync' <<<"${out}" \
      || fail "${mode} '${args}': opt-in did not start PowerSync + Mongo"
  done
done

echo "ok: local PowerSync + Mongo start only when opted in"
