#!/usr/bin/env bash
# Shared helpers for local-core run.sh (LaunchAgent) and ensure-once.sh (one-shot).
# Source from those scripts; do not exec this file directly.
# shellcheck shell=bash

: "${API_PORT:=${LOCAL_CORE_API_PORT:-8788}}"
: "${LOG_DIR:=${HOME}/.config/backsteros/desktop}"
: "${LOG_FILE:=${LOG_DIR}/local-core.log}"
: "${LOCAL_CORE_BUILD:=${BACKSTEROS_LOCAL_CORE_BUILD:-${HOME}/.backsteros/local-core-build}}"
: "${LOCAL_CORE_RUNTIME:=${BACKSTEROS_LOCAL_CORE_RUNTIME:-${HOME}/.backsteros/local-core-runtime}}"
: "${LOCAL_CORE_RUNTIME_CURRENT:=${LOCAL_CORE_RUNTIME}/current}"
: "${REPO_ROOT:=${BACKSTEROS_REPO_ROOT:-}}"
: "${ENV_FILE:=${LOCAL_CORE_ENV_FILE:-}}"

LOCAL_CORE_DO_NOT_DELETE_TEXT='LaunchAgent root; deleting breaks :8788; only replace via update-build publish.'

# Live stack project name. Plain `docker compose` without this env uses the
# worktree-safe default in docker-compose.yml and cannot touch live containers.
export BACKSTEROS_COMPOSE_PROJECT="${BACKSTEROS_COMPOSE_PROJECT:-backsteros}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-${BACKSTEROS_COMPOSE_PROJECT}}"

PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:${PATH}"
export PATH

mkdir -p "${LOG_DIR}"

local_core_log() {
  local label="${LOCAL_CORE_LOG_LABEL:-com.backsteros.local-core}"
  local line
  line="$(date '+%Y-%m-%dT%H:%M:%S') [${label}] $*"
  printf '%s\n' "${line}" >>"${LOG_FILE}" 2>/dev/null || true
  printf '%s\n' "${line}" >&2
}

local_core_api_healthy() {
  curl -fsS --max-time 2 "http://127.0.0.1:${API_PORT}/health" >/dev/null 2>&1
}

local_core_port_listening() {
  lsof -nP -iTCP:"${API_PORT}" -sTCP:LISTEN >/dev/null 2>&1
}

# True when DIR itself contains the DO_NOT_DELETE sentinel file.
local_core_has_do_not_delete() {
  local dir="${1:-}"
  [[ -n "${dir}" && -f "${dir}/DO_NOT_DELETE" ]]
}

# rm -rf that refuses directories containing DO_NOT_DELETE unless
# --force-replace-runtime is in LOCAL_CORE_FORCE_REPLACE_RUNTIME=1 and
# staging is complete (LOCAL_CORE_STAGING_COMPLETE=1).
local_core_safe_rm_rf() {
  local target="${1:-}"
  if [[ -z "${target}" ]]; then
    return 0
  fi
  if [[ ! -e "${target}" ]]; then
    return 0
  fi
  if local_core_has_do_not_delete "${target}"; then
    if [[ "${LOCAL_CORE_FORCE_REPLACE_RUNTIME:-0}" == "1" \
      && "${LOCAL_CORE_STAGING_COMPLETE:-0}" == "1" ]]; then
      local_core_log "force-replace-runtime: removing sentinel dir ${target}"
      rm -rf "${target}"
      return 0
    fi
    local_core_log "refusing to rm -rf ${target} (contains DO_NOT_DELETE; need --force-replace-runtime and complete staging)"
    return 1
  fi
  rm -rf "${target}"
}

local_core_looks_like_repo() {
  local root="${1:-}"
  [[ -n "${root}" \
    && -f "${root}/pnpm-workspace.yaml" \
    && -f "${root}/docker-compose.yml" \
    && -d "${root}/core/server" \
    && -f "${root}/scripts/local-core/run.sh" ]]
}

local_core_resolve_repo_root() {
  # Prefer the published runtime (non-git) over the build worktree.
  if local_core_looks_like_repo "${LOCAL_CORE_RUNTIME_CURRENT}"; then
    REPO_ROOT="${LOCAL_CORE_RUNTIME_CURRENT}"
    return 0
  fi
  if [[ -n "${REPO_ROOT}" ]] && local_core_looks_like_repo "${REPO_ROOT}"; then
    return 0
  fi
  if local_core_looks_like_repo "${LOCAL_CORE_BUILD}"; then
    REPO_ROOT="${LOCAL_CORE_BUILD}"
    return 0
  fi
  if [[ -f "${HOME}/.config/backsteros/hub.json" ]]; then
    REPO_ROOT="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("repo_root") or "")' "${HOME}/.config/backsteros/hub.json" 2>/dev/null || true)"
    if local_core_looks_like_repo "${REPO_ROOT}"; then
      return 0
    fi
  fi
  REPO_ROOT="${HOME}/BacksterOS/Projects/OS/Codebase"
  if local_core_looks_like_repo "${REPO_ROOT}"; then
    return 0
  fi
  return 1
}

local_core_resolve_env_file() {
  if [[ -n "${ENV_FILE}" && -f "${ENV_FILE}" ]]; then
    return 0
  fi
  local dedicated="${HOME}/.config/backsteros/local-core.env"
  if [[ -f "${dedicated}" ]]; then
    ENV_FILE="${dedicated}"
    return 0
  fi
  if [[ -n "${REPO_ROOT}" && -f "${REPO_ROOT}/core/server/.env" ]]; then
    ENV_FILE="${REPO_ROOT}/core/server/.env"
    return 0
  fi
  local fallback="${HOME}/BacksterOS/Projects/OS/Codebase/core/server/.env"
  if [[ -f "${fallback}" ]]; then
    ENV_FILE="${fallback}"
    return 0
  fi
  return 1
}

local_core_wait_for_docker() {
  local started
  started="$(date +%s)"
  if docker info >/dev/null 2>&1; then
    return 0
  fi
  local_core_log "docker daemon down; opening Docker.app"
  open -a Docker >/dev/null 2>&1 || true
  while ! docker info >/dev/null 2>&1; do
    if (( $(date +%s) - started > 120 )); then
      local_core_log "Docker daemon did not become ready within 120s"
      return 1
    fi
    sleep 2
  done
}

local_core_compose_root() {
  # Prefer the live runtime (LaunchAgent root); fall back to build worktree.
  if [[ -f "${REPO_ROOT}/docker-compose.yml" ]]; then
    printf '%s\n' "${REPO_ROOT}"
  elif [[ -f "${LOCAL_CORE_RUNTIME_CURRENT}/docker-compose.yml" ]]; then
    printf '%s\n' "${LOCAL_CORE_RUNTIME_CURRENT}"
  elif [[ -f "${LOCAL_CORE_BUILD}/docker-compose.yml" ]]; then
    printf '%s\n' "${LOCAL_CORE_BUILD}"
  else
    printf '%s\n' "${REPO_ROOT}"
  fi
}

local_core_load_postgres_password() {
  if [[ -n "${POSTGRES_PASSWORD:-}" ]]; then
    export POSTGRES_PASSWORD
    return 0
  fi
  local file value=""
  for file in \
    "${ENV_FILE:-}" \
    "${HOME}/.config/backsteros/local-core.env" \
    "${HOME}/.config/secrets/local.env"
  do
    [[ -n "${file}" && -f "${file}" ]] || continue
    value="$(awk -F= '
      $1=="POSTGRES_PASSWORD" { v=substr($0, index($0,"=")+1) }
      END { gsub(/^[[:space:]"]+|[[:space:]"]+$/, "", v); printf "%s", v }
    ' "${file}")"
    if [[ -n "${value}" ]]; then
      export POSTGRES_PASSWORD="${value}"
      return 0
    fi
  done
  return 1
}

# Local PowerSync + Mongo are opt-in: BACKSTEROS_LOCAL_POWERSYNC=1 in the
# environment or local-core.env. Firm and the product shells sync against cloud
# PowerSync, so by default only Postgres is started.
local_core_powersync_enabled() {
  local value="${BACKSTEROS_LOCAL_POWERSYNC:-}"
  if [[ -z "${value}" && -n "${ENV_FILE:-}" && -f "${ENV_FILE}" ]]; then
    value="$(awk -F= '
      $1=="BACKSTEROS_LOCAL_POWERSYNC" { v=substr($0, index($0,"=")+1) }
      END { gsub(/^[[:space:]"]+|[[:space:]"]+$/, "", v); printf "%s", v }
    ' "${ENV_FILE}")"
  fi
  [[ "${value}" == "1" || "${value}" == "true" ]]
}

local_core_start_existing_containers() {
  docker start backsteros-postgres >/dev/null 2>&1 || true
  if local_core_powersync_enabled; then
    docker start backsteros-powersync-mongo backsteros-powersync >/dev/null 2>&1 || true
  fi
}

local_core_ensure_compose() {
  local_core_wait_for_docker
  local compose_root
  compose_root="$(local_core_compose_root)"
  local_core_load_postgres_password || true
  if [[ "${COMPOSE_PROJECT_NAME}" == "backsteros" ]] \
    && docker inspect backsteros-postgres >/dev/null 2>&1; then
    # Do not `compose up` the live stack from this path: a compose spec change
    # (bind address / password) would recreate Postgres. Start existing
    # containers only. Remon applies OS-80 recreate steps from the task comment.
    local_core_start_existing_containers
    local_core_ensure_compose_dns_aliases
    return 0
  fi
  if [[ "${COMPOSE_PROJECT_NAME}" == "backsteros" ]] && {
    [[ -z "${POSTGRES_PASSWORD:-}" ]] || [[ "${POSTGRES_PASSWORD}" == "backsteros" ]]
  }; then
    local_core_log "refusing to create live Postgres with the default password. Set POSTGRES_PASSWORD in local-core.env from Infisical."
    return 1
  fi
  local services=(postgres)
  if local_core_powersync_enabled; then
    services+=(mongo powersync)
  fi
  local_core_log "docker compose up -d ${services[*]} (cwd=${compose_root} project=${COMPOSE_PROJECT_NAME})"
  if ! (
    cd "${compose_root}"
    docker compose up -d "${services[@]}"
  ); then
    local_core_log "compose up reported an error; starting existing live containers"
    local_core_start_existing_containers
  fi
  local_core_ensure_compose_dns_aliases
}

local_core_ensure_compose_dns_aliases() {
  docker network connect --alias postgres backsteros_default backsteros-postgres >/dev/null 2>&1 || true
  docker network connect --alias postgres codebase_default backsteros-postgres >/dev/null 2>&1 || true
  if local_core_powersync_enabled; then
    docker network connect --alias mongo backsteros_default backsteros-powersync-mongo >/dev/null 2>&1 || true
    docker network connect --alias mongo codebase_default backsteros-powersync-mongo >/dev/null 2>&1 || true
  fi
}

local_core_kickstart_launch_agent() {
  local uid plist
  uid="$(id -u)"
  plist="${HOME}/Library/LaunchAgents/com.backsteros.local-core.plist"
  if [[ ! -f "${plist}" ]]; then
    return 1
  fi
  local_core_log "kickstarting LaunchAgent com.backsteros.local-core"
  launchctl kickstart -k "gui/${uid}/com.backsteros.local-core" 2>/dev/null \
    || launchctl bootstrap "gui/${uid}" "${plist}" 2>/dev/null \
    || return 1
  return 0
}
