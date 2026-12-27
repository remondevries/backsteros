#!/usr/bin/env bash
# BacksterOS development server (OS-148) — core API on Tailscale.
# Binds 127.0.0.1 / Tailscale 100.126.31.97 only. Never live cores or 0.0.0.0.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

TAILSCALE_IP="${DEV_SERVER_TAILSCALE_IP:-100.126.31.97}"
PUBLIC_HOST="${DEV_SERVER_PUBLIC_HOST:-dev-os.lemo-design.com}"
PUBLIC_ORIGIN="https://${PUBLIC_HOST}"
TMUX_SESSION="${DEV_SERVER_TMUX_SESSION:-backsteros-dev}"
COMPOSE_PROJECT="${BACKSTEROS_COMPOSE_PROJECT:-backsteros-devserver}"
COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.dev-server.yml)
ENV_ROOT="${ROOT}/.env.development"
ENV_SERVER="${ROOT}/core/server/.env"
VAULT_PATH="${BACKSTEROS_VAULT_PATH:-/home/deploy/.backsteros/dev-server-vault}"
LOG_DIR="${ROOT}/.dev-server-logs"
EXAMPLE="${ROOT}/deploy/dev-server.env.example"

export BACKSTEROS_COMPOSE_PROJECT="${COMPOSE_PROJECT}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT}"

die() { echo "dev-server: $*" >&2; exit 1; }

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

assert_bind_safety() {
  # Refuse accidental public / all-interfaces binds in generated env files.
  local file="$1"
  [[ -f "$file" ]] || return 0
  if grep -Eiq '^(HOST|TAURI_DEV_HOST)=0\.0\.0\.0$' "$file"; then
    die "$file sets HOST/TAURI_DEV_HOST to 0.0.0.0 (forbidden)"
  fi
  if grep -Eiq '^(HOST|TAURI_DEV_HOST)=2\.31\.59\.251$' "$file"; then
    die "$file sets HOST to the public IP (forbidden)"
  fi
  if grep -Eiq 'agent\.backsteros\.com|188\.34\.196\.92|100\.83\.125\.67|46\.225\.171\.3' "$file"; then
    die "$file references a live core / production host (forbidden)"
  fi
}

# Upsert KEY=VALUE in an env file (creates the file if missing).
upsert_env() {
  local file="$1"
  local key="$2"
  local value="$3"
  local tmp
  mkdir -p "$(dirname "$file")"
  touch "$file"
  tmp="$(mktemp)"
  if grep -qE "^${key}=" "$file"; then
    # Avoid sed -i portability issues; rewrite without matching line.
    grep -vE "^${key}=" "$file" >"$tmp" || true
    mv "$tmp" "$file"
  else
    rm -f "$tmp"
  fi
  printf '%s=%s\n' "$key" "$value" >>"$file"
}

write_env_files() {
  [[ -f "$EXAMPLE" ]] || die "missing $EXAMPLE"
  mkdir -p "$(dirname "$VAULT_PATH")" "$LOG_DIR"

  upsert_env "$ENV_ROOT" "BACKSTEROS_COMPOSE_PROJECT" "$COMPOSE_PROJECT"
  upsert_env "$ENV_ROOT" "COMPOSE_PROJECT_NAME" "$COMPOSE_PROJECT"
  upsert_env "$ENV_ROOT" "POSTGRES_USER" "backsteros"
  upsert_env "$ENV_ROOT" "POSTGRES_PASSWORD" "backsteros_dev_only"
  upsert_env "$ENV_ROOT" "POSTGRES_DB" "backsteros"
  upsert_env "$ENV_ROOT" "DEV_SERVER_PUBLIC_HOST" "$PUBLIC_HOST"

  upsert_env "$ENV_SERVER" "DATABASE_URL" "postgresql://backsteros:backsteros_dev_only@127.0.0.1:5433/backsteros"
  upsert_env "$ENV_SERVER" "PORT" "8788"
  upsert_env "$ENV_SERVER" "HOST" "${TAILSCALE_IP}"
  upsert_env "$ENV_SERVER" "NODE_ENV" "development"
  upsert_env "$ENV_SERVER" "LOG_LEVEL" "info"
  upsert_env "$ENV_SERVER" "PUBLIC_API_URL" "${PUBLIC_ORIGIN}"
  upsert_env "$ENV_SERVER" "CORS_ORIGINS" "${PUBLIC_ORIGIN},http://${TAILSCALE_IP}:1420,http://development:1420,http://127.0.0.1:1420,http://localhost:1420,tauri://localhost,https://tauri.localhost"
  upsert_env "$ENV_SERVER" "LOCAL_SHELL_AUTH" "1"
  upsert_env "$ENV_SERVER" "LOCAL_SHELL_TOKEN" "local"
  upsert_env "$ENV_SERVER" "POWERSYNC_JWT_SECRET" "PhusPC__XjONaDuOHFIEcJF8bKH-PnyblObbfJO7yz8"
  upsert_env "$ENV_SERVER" "POWERSYNC_AUDIENCE" "backsteros-powersync"
  upsert_env "$ENV_SERVER" "POWERSYNC_URL" "${PUBLIC_ORIGIN}/powersync"
  upsert_env "$ENV_SERVER" "POWERSYNC_LOCAL_URL" "http://127.0.0.1:8080"
  upsert_env "$ENV_SERVER" "BACKSTEROS_VAULT_PATH" "${VAULT_PATH}"

  assert_bind_safety "$ENV_ROOT"
  assert_bind_safety "$ENV_SERVER"
  mkdir -p "$VAULT_PATH"
  echo "Ensured env files for ${PUBLIC_ORIGIN} (and Tailscale ${TAILSCALE_IP})."
}

compose() {
  # Load POSTGRES_* for compose interpolation.
  set -a
  # shellcheck disable=SC1090
  [[ -f "$ENV_ROOT" ]] && source "$ENV_ROOT"
  set +a
  docker compose --env-file "$ENV_ROOT" "${COMPOSE_FILES[@]}" "$@"
}

wait_postgres() {
  local i
  for i in $(seq 1 60); do
    if compose exec -T postgres pg_isready -U backsteros -d backsteros >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "postgres did not become ready"
}

wait_http() {
  local url="$1"
  local i
  for i in $(seq 1 90); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  die "timed out waiting for $url"
}

ensure_deps() {
  # Prefer filtered install to avoid nested apps on a 3.7 GB box.
  # Re-run when the server package cannot resolve its own entry (partial installs).
  local need_install=0
  if [[ ! -f "$ROOT/core/server/package.json" ]]; then
    die "missing core/server/package.json"
  fi
  if [[ ! -d "$ROOT/node_modules/.pnpm" ]]; then
    need_install=1
  elif ! pnpm --filter @backsteros/server exec node -e "require('postgres')" >/dev/null 2>&1; then
    need_install=1
  fi
  if [[ "$need_install" -eq 1 ]]; then
    echo "Installing workspace deps for core only (this can take a few minutes)…"
    pnpm install \
      --filter @backsteros/server... \
      --filter @backsteros/cli...
  else
    echo "Workspace deps for core already present."
  fi
}

build_core_deps() {
  pnpm --filter @backsteros/contracts build
  pnpm --filter @backsteros/api-client build
  pnpm --filter @backsteros/powersync-schema build
}

migrate_and_seed() {
  build_core_deps
  pnpm --filter @backsteros/server db:migrate
  # Role password comes from init-local.sql (`powersync`); leave POWERSYNC_DB_PASSWORD unset.
  pnpm --filter @backsteros/server db:powersync-setup
  pnpm --filter @backsteros/server db:seed
  pnpm --filter @backsteros/server db:seed-demo
}

tmux_running() {
  tmux has-session -t "$TMUX_SESSION" 2>/dev/null
}

start_tmux_apps() {
  need_cmd tmux
  stop_tmux_apps
  mkdir -p "$LOG_DIR"
  : >"$LOG_DIR/core.log"
  tmux new-session -d -s "$TMUX_SESSION" -n core \
    "cd '$ROOT' && pnpm --filter @backsteros/server dev 2>&1 | tee -a '$LOG_DIR/core.log'"
  echo "Started tmux session '$TMUX_SESSION' (window: core)"
}

stop_tmux_apps() {
  if tmux_running; then
    tmux kill-session -t "$TMUX_SESSION"
    echo "Stopped tmux session '$TMUX_SESSION'"
  else
    echo "No tmux session '$TMUX_SESSION'"
  fi
}

cmd_up() {
  need_cmd docker
  need_cmd pnpm
  need_cmd curl
  need_cmd tmux
  write_env_files
  ensure_deps
  echo "Starting Docker (project ${COMPOSE_PROJECT})…"
  compose up -d
  wait_postgres
  migrate_and_seed
  start_tmux_apps
  echo "Waiting for API health…"
  wait_http "http://${TAILSCALE_IP}:8788/health"
  cat <<EOF

BacksterOS dev-server is up.

  HTTPS API:  ${PUBLIC_ORIGIN}/health
  PowerSync:  ${PUBLIC_ORIGIN}/powersync/
  OpenAPI:    ${PUBLIC_ORIGIN}/api/v1/openapi.json

  Direct (also kept): http://${TAILSCALE_IP}:8788/health

  Login: no password — local-shell bearer \`local\`.
  Logs:  tmux attach -t ${TMUX_SESSION}   or   ${LOG_DIR}/
  Stop:  scripts/dev-server.sh down
  Reset: scripts/dev-server.sh reset

EOF
}

cmd_down() {
  stop_tmux_apps
  if [[ -f "$ENV_ROOT" ]]; then
    compose down
  else
    BACKSTEROS_COMPOSE_PROJECT="$COMPOSE_PROJECT" COMPOSE_PROJECT_NAME="$COMPOSE_PROJECT" \
      docker compose "${COMPOSE_FILES[@]}" down || true
  fi
  echo "Dev-server stopped (Docker volumes kept)."
}

cmd_reset() {
  stop_tmux_apps
  write_env_files
  echo "Destroying Docker volumes for ${COMPOSE_PROJECT}…"
  compose down -v
  echo "Recreating fresh DB + seed…"
  compose up -d
  wait_postgres
  ensure_deps
  migrate_and_seed
  start_tmux_apps
  wait_http "http://${TAILSCALE_IP}:8788/health"
  echo "Reset complete."
}

cmd_status() {
  echo "Compose project: ${COMPOSE_PROJECT}"
  compose ps || true
  echo
  if tmux_running; then
    echo "tmux: session '${TMUX_SESSION}' is running"
    tmux list-windows -t "$TMUX_SESSION" || true
  else
    echo "tmux: session '${TMUX_SESSION}' is not running"
  fi
  echo
  curl -fsS "http://${TAILSCALE_IP}:8788/health" && echo || echo "API: down"
  curl -fsS -o /dev/null -w "HTTPS health: HTTP %{http_code}\n" "${PUBLIC_ORIGIN}/health" || echo "HTTPS health: down"
}

cmd_logs() {
  if tmux_running; then
    tmux attach -t "$TMUX_SESSION"
  else
    die "no tmux session '$TMUX_SESSION' — start with: scripts/dev-server.sh up"
  fi
}

usage() {
  cat <<EOF
Usage: scripts/dev-server.sh <up|down|reset|status|logs>

  up      Start Postgres/PowerSync, migrate, seed, run the API in tmux
  down    Stop the API tmux session and Docker containers (keep volumes)
  reset   down -v, then up with a fresh DB + demo seed
  status  Show compose/tmux/health
  logs    Attach to the tmux session

See docs/dev-server.md.
EOF
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    up) cmd_up ;;
    down) cmd_down ;;
    reset) cmd_reset ;;
    status) cmd_status ;;
    logs) cmd_logs ;;
    -h|--help|help|"") usage; [[ -n "$cmd" ]] || exit 1 ;;
    *) usage; die "unknown command: $cmd" ;;
  esac
}

main "${1:-}"
