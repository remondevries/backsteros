# Development server (OS-148)

Run the **core API** on the Ubuntu development box
(Tailscale `100.126.31.97` / MagicDNS `development`) against a **fresh local**
Postgres. This stack must never talk to live cores
(`agent.backsteros.com`, lemodesign, production).

The BacksterOS web UI that used to run on `:1420` left this repo (ADR-042). This
stack now starts core, Postgres, and PowerSync only.

## Preferred URL (HTTPS, same-origin)

Ops nginx (tailnet-only, **do not edit** `/etc/nginx/sites-available/dev-os`)
terminates TLS and routes:

| Path | Upstream |
| --- | --- |
| `/api/`, `/health` | core `100.126.31.97:8788` |
| `/powersync/` | PowerSync `127.0.0.1:8080/` (prefix stripped) |

Open: **https://dev-os.lemo-design.com/health**

## Hard bind rules

App processes listen on `127.0.0.1` and/or Tailscale `100.126.31.97` only.
Never `0.0.0.0` or the public IP `2.31.59.251`. Do not change ufw, SSH,
Tailscale, or the nginx site from this workflow.

| Service | Bind |
| --- | --- |
| Postgres | `127.0.0.1:5433` |
| PowerSync | `127.0.0.1:8080` and `100.126.31.97:8080` |
| Core API | `100.126.31.97:8788` |

## Quick start

```bash
cd ~/BacksterOS/Projects/OS/Codebase
bash scripts/dev-server.sh up      # env upsert, compose, migrate, seed, tmux
bash scripts/dev-server.sh status
bash scripts/dev-server.sh down    # stop API + containers (keep DB volume)
bash scripts/dev-server.sh reset   # wipe DB volumes, reseed, restart
bash scripts/dev-server.sh logs    # attach tmux session `backsteros-dev`
```

Compose project name: `backsteros-devserver` (never the live `backsteros` project).
Files: `docker-compose.yml` + `docker-compose.dev-server.yml`.

## URLs

| What | URL |
| --- | --- |
| API health | https://dev-os.lemo-design.com/health |
| OpenAPI | https://dev-os.lemo-design.com/api/v1/openapi.json |
| PowerSync | https://dev-os.lemo-design.com/powersync/ |
| Direct API | http://100.126.31.97:8788/health |

## Login / seed user

There is **no password sign-in** on local-core. `db:seed` prints a one-time
`sk_access_…` / `sk_live_…` bootstrap API key (for curl/CLI). On this box the
last seed wrote it to `.dev-server-logs/bootstrap-api-key.txt` (gitignored, mode 600).
`db:seed-demo` creates project **DEMO** with a few sample tasks (idempotent).

## Env files (gitignored)

`scripts/dev-server.sh up` upserts keys from `deploy/dev-server.env.example`:

| Path | Purpose |
| --- | --- |
| `.env.development` | Compose `POSTGRES_*` + project name |
| `core/server/.env` | API, DB, PowerSync JWT, `POWERSYNC_URL=https://…/powersync`, CORS |

Vault files live under `~/.backsteros/dev-server-vault/` (not the live vault).
Logs: `.dev-server-logs/` and the tmux session `backsteros-dev`.

## Survival across logout

The API runs in **tmux** session `backsteros-dev` (user linger is enabled on
this host). Docker services use `restart: unless-stopped`. After reboot:

```bash
bash scripts/dev-server.sh up
```

## What this stack deliberately skips

- Firm desktop / Firm iOS
- BacksterDESIGN
- Core replication to cloud-core
- R2 / production secrets / Infisical live keys
- Live LaunchAgent project name `backsteros`
- Editing nginx / ufw / Tailscale / SSH

## Known gaps

- **No Clerk / portal login** — API keys only.
- **Letter PDFs / vault-heavy features** need files under the local vault path;
  demo seed skips vault side effects.
- **Integrations** (AgentMail, Whoop, Brandfetch, GitHub, …) are unset.
- **OS-148 status on live BacksterOS** cannot be flipped from this box without
  talking to cloud-core (forbidden by the task rules).

## Manual pieces (if not using the script)

```bash
export BACKSTEROS_COMPOSE_PROJECT=backsteros-devserver COMPOSE_PROJECT_NAME=backsteros-devserver
docker compose -f docker-compose.yml -f docker-compose.dev-server.yml --env-file .env.development up -d
pnpm --filter @backsteros/server db:migrate
pnpm --filter @backsteros/server db:powersync-setup
pnpm --filter @backsteros/server db:seed
pnpm --filter @backsteros/server db:seed-demo
pnpm --filter @backsteros/server dev
```
