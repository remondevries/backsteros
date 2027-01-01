# Local-core LaunchAgent

Keeps the optional local replica (Docker compose + API on `127.0.0.1:8788`) up
after reboot and restarts it if the API process dies. Product desktop defaults to
this local-core URL (OS-73); set `VITE_API_URL=https://api.local.backsteros.com`
to talk to cloud via Caddy instead.

The API is **localhost only** — the LaunchAgent does not enable Tailscale serve.

Start logic lives only under `scripts/local-core/`: shared `lib.sh`, LaunchAgent `run.sh` (KeepAlive),
and one-shot `ensure-once.sh` (desktop `BACKSTEROS_START_LOCAL_REPLICA=1`). `ensure-once.sh` only
kickstarts the LaunchAgent — it never nohup's an unsupervised API. Do not duplicate spawn/env
resolution in Rust beyond calling `ensure-once.sh`. Compose defaults to project
`backsteros-worktree`; live scripts export `BACKSTEROS_COMPOSE_PROJECT=backsteros`.

Only Postgres is started by default. Local PowerSync + Mongo are opt-in with
`BACKSTEROS_LOCAL_POWERSYNC=1` in `local-core.env`; see
[`deploy/powersync/README.md`](../../deploy/powersync/README.md) first.

## Build vs runtime

| Path | Role |
| --- | --- |
| `~/.backsteros/local-core-build` | **Build only** — git worktree of `origin/production` |
| `~/.backsteros/local-core-runtime` | **LaunchAgent root** — non-git; contains `DO_NOT_DELETE`, `staging/`, `current/`, `previous/` |
| `~/.backsteros/local-core-runtime/current` | Live tree the plist runs (`WorkingDirectory` / `BACKSTEROS_REPO_ROOT`) |

`update-build.sh` builds in the worktree, rsyncs (excluding `.git`) into `runtime/staging`,
verifies required files, then atomically swaps `staging` → `current` (previous kept briefly).
Never point the LaunchAgent at the worktree.

Runtime secrets come from `~/.config/backsteros/local-core.env` (copy
`deploy/local-core.env.example`) or `LOCAL_CORE_ENV_FILE` / checkout
`core/server/.env` as fallback. Editing files under
`~/BacksterOS/Projects/OS/Codebase` does **not** change local-core behaviour
until that commit is on `origin/production` and you refresh the build.

Do **not** `rm -rf` `~/.backsteros/local-core-runtime` (sentinel `DO_NOT_DELETE`).
Scripts refuse that delete unless `--force-replace-runtime` is passed and staging
is complete. The build worktree may be removed and recreated; the runtime must stay.

### Ship both cores (preferred)

After pushing to `origin/production`, publish **cloud and local together** so
Firm production and Firm-on-local (`:8788`) stay on the same commit:

```bash
pnpm ship:cores
# PowerSync sync-config / publication changes:
pnpm ship:cores -- --powersync
```

`scripts/ship-cores.sh` runs cloud deploy → `update-build.sh` → local migrate →
LaunchAgent reload → `pnpm deploy:check --fetch --only=local,cloud`.

### After a cloud-core deploy (manual)

```bash
# 1. Refresh the dedicated worktree, publish to runtime
bash scripts/local-core/update-build.sh

# 2. Reload the LaunchAgent so it restarts from runtime/current
bash scripts/local-core/install-launch-agent.sh

# 3. Confirm commits match origin/production
pnpm deploy:check --only=local,cloud
```

### Hot-patch local only (Firm iteration)

For a quick Firm-on-local loop **before** the change is on production / cloud:

```bash
bash scripts/local-core/hot-patch.sh core/server/src/services/foo.ts
# Contracts schema change also rebuilds @backsteros/contracts in runtime:
bash scripts/local-core/hot-patch.sh --contracts core/packages/contracts/src/schemas.ts
```

Hot-patch copies into `local-core-runtime/current` and kickstarts the
LaunchAgent. It does **not** update lemodesign — when ready, push and
`pnpm ship:cores`.

## Release checklist

After pushing to `production`:

1. **Both cores (preferred):** `pnpm ship:cores` (add `-- --powersync` when
   `deploy/powersync/sync-config.yaml` or the PowerSync publication tables changed).
2. **Agents door** (when `agents/` changed): `./deploy/agents/deploy-agents.sh`.
3. **Manual split** (if not using ship:cores): cloud
   `./deploy/cloud/deploy-cloud-core.sh`, then
   `bash scripts/local-core/update-build.sh`, local migrate, and
   `bash scripts/local-core/install-launch-agent.sh`.
4. **Verify:** `pnpm deploy:check --fetch` — every target must report the
   `origin/production` commit (`--json` for scripts). A dirty build fails unless
   `--allow-dirty`.

Rollback: `./deploy/cloud/deploy-cloud-core.sh --rollback=<12-char sha tag>` or
`./deploy/agents/deploy-agents.sh --rollback`. Migrations are never reverted.

Overrides:
- `BACKSTEROS_LOCAL_CORE_BUILD` — build worktree (scratch dirs for tests)
- `BACKSTEROS_LOCAL_CORE_RUNTIME` — runtime parent (scratch dirs for tests)

Do not point a half-built scratch tree at the live `:8788` agent.

## Install (once per Mac)

```bash
bash scripts/local-core/update-build.sh
bash scripts/local-core/install-launch-agent.sh
```

Creates `~/Library/LaunchAgents/com.backsteros.local-core.plist` with `RunAtLoad`,
`KeepAlive`, and `ExitTimeOut=30`, pointing at `scripts/local-core/run.sh` inside
`local-core-runtime/current`. Refuses to install if that runtime is missing (no
fallback to the developer checkout).

The supervisor runs `tsx` **without** `watch`, polls `/health` every ~10s, and
exits non-zero after 3 consecutive failures so KeepAlive restarts a dead API
(even if a parent wrapper lingered). SIGTERM uses interruptible sleeps and kills
the child process group so launchd stop/unload leaves no orphans.

`/health` and `/api/v1/health` report `version: { commit, builtAt, dirty }`.
On each replication tick the local core compares that commit with the peer’s
`/health` and ops-alerts **once** per distinct mismatch.

## Logs

- `~/.config/backsteros/desktop/local-core.log` — API + supervisor (copy-truncate
  rotates to `.log.1`…`.log.5` at ~32 MiB while the server keeps writing; override with
  `LOCAL_CORE_LOG_ROTATE_BYTES`).
- `~/.config/backsteros/desktop/local-core.launchd.log` — launchd stdout/stderr
  only (separate so launchd does not hold a handle on the rotated API log).

## Sync-event pull

Default is on (`isSyncEventPullEnabled` treats an unset env as 1). Set
`CORE_REPLICATION_SYNC_EVENTS_PULL=0` in `~/.config/backsteros/local-core.env`
only as an emergency off-switch. Desktop start turns pull on again unless
local core still has unpushed table rows, open dead letters, or reconcile
local-only rows — then desktop prompts. **Keep paused** leaves the gate up;
pull resumes automatically once those pending conditions clear. **Pull anyway**
acknowledges only the counts shown at confirm time (a new dead letter re-pauses).

Control routes use a local-only control token
(`~/.config/backsteros/local-core-control.token`, minted at local-core startup) —
not `CORE_REPLICATION_SECRET` — because Tailscale serve makes peer traffic look
like loopback. Role must be `local`; loopback is defence in depth only.
`run.sh` must not interpolate the unset pull env under `set -u` (LaunchAgent
crash-loop). The start log uses `${CORE_REPLICATION_SYNC_EVENTS_PULL:-unset}`.

## Stop / start

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.backsteros.local-core.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.backsteros.local-core.plist
```

Hub can still start/stop the same stack; if the LaunchAgent is loaded, KeepAlive
will bring the API back after a Hub stop unless you boot out the agent first.
