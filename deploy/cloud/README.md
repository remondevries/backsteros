# cloud-core — Phase A (meeting booking)

Runs `core/server` + Postgres on **Hetzner `lemodesign`** (`100.83.125.67` Tailscale,
`188.34.196.92` public) alongside the client portal and agents door (Caddy).
Portal containers should reach the API at `http://172.18.0.1:8788` (kamal network
gateway → host) or via Tailscale.

> **Migrated 2026-09-09** from DigitalOcean `161.35.86.25` / `100.117.142.79`.
> Older Kamal VPS `209.38.44.246` was retired earlier. See
> [../backsteros-server/README.md](../backsteros-server/README.md).

## Prerequisites

- Docker + Docker Compose on the VPS
- Repo cloned on the VPS (or build image locally and push to a registry)
- Local-core workspace already has scheduling settings and a portal `sk_live_…` key

## First-time setup

1. **Copy env file** on the VPS:

```bash
cp deploy/cloud/.env.example deploy/cloud/.env
# Edit DATABASE_URL (postgres service), CORE_REPLICATION_SECRET, etc.
```

2. **Build and start** (image is built on your Mac — git SSH deps do not install inside Alpine):

```bash
./deploy/cloud/build-image.sh
docker save backsteros-cloud:latest | ssh user@vps 'docker load'
cd deploy/cloud
docker compose up -d
```

The image stamps `BACKSTEROS_BUILD_*` / `core/server/build-info.json` so
`GET /health` reports `{ commit, builtAt, dirty }`. After the VPS is up, refresh
the Mac replica so it matches:

```bash
bash scripts/local-core/update-build.sh
bash scripts/local-core/install-launch-agent.sh
```

Or on the VPS after `docker load`:

```bash
cd deploy/cloud
docker compose up -d
```

3. **Run migrations** (inside the backsteros container):

```bash
docker compose exec backsteros pnpm db:migrate
```

4. **Bootstrap from your laptop** (local-core running, cloud Postgres reachable via SSH tunnel or Tailscale):

```bash
cd core/server
CLOUD_DATABASE_URL=postgresql://backsteros:...@209.38.44.246:5434/backsteros \
  pnpm replication:bootstrap
```

5. **Configure local-core** (`.env` on your Mac):

```env
CORE_REPLICATION_ROLE=local
CORE_REPLICATION_PEER_URL=http://209.38.44.246:8788   # or Tailscale URL
CORE_REPLICATION_SECRET=<same secret as cloud>
CORE_REPLICATION_WORKSPACE_IDS=<your workspace uuid>
```

6. **Point portal** at cloud-core — set Kamal secrets:

- `BACKSTEROS_API_URL=http://172.17.0.1:8788` (Docker bridge on Linux; `host.docker.internal` does not work by default)
- `BACKSTEROS_API_KEY=sk_live_…` (same key bootstrapped to cloud)

Redeploy portal: `kamal deploy` from `client.lemo-design.com`.

## Ops

```bash
# Logs
docker compose -f deploy/cloud/docker-compose.yml logs -f backsteros

# Restart API
docker compose -f deploy/cloud/docker-compose.yml restart backsteros

# Shell
docker compose -f deploy/cloud/docker-compose.yml exec backsteros sh
```

## Env (cloud backsteros service)

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | cloud Postgres |
| `CORE_REPLICATION_ROLE` | `cloud` |
| `CORE_REPLICATION_PEER_URL` | local-core URL (Tailscale or tunnel) |
| `CORE_REPLICATION_SECRET` | shared bearer for `/api/v1/internal/replication/*` |
| `CORE_KEY_ADMIN_SECRET` | Dedicated shared secret for local→cloud API key mint/rotate/revoke (OS-181). HMAC-bound to the acting shell user id. Min 32 bytes; must differ from `CORE_REPLICATION_SECRET`. **Not** an agent key. Same value on cloud and Mac local-core. Travels as HMAC only (`Bearer key-admin` marker). |
| `CORE_REPLICATION_WORKSPACE_IDS` | comma-separated workspace ids to sync |
| `BACKSTEROS_VAULT_PATH` | `/data/vault` (desktop-style cache; shared bytes are in R2 when configured) |
| `BACKSTEROS_R2_*` | Private file bucket. When set, cloud serves markdown and blobs from R2 instead of `503 pdf_requires_local_core` |
| `GITHUB_API_TOKEN` | Optional PAT for GitHub routes (local-shell desktop + portal API keys) |
| `LIVEKIT_URL` / `LIVEKIT_CLIENT_URL` | LiveKit SFU URL for `POST /api/v1/meetings/:id/room-token`. Prefer `LIVEKIT_CLIENT_URL` (portal WSS) so host + guests share one SFU. |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | LiveKit API credentials (must match the SFU). Set in VPS `deploy/cloud/.env` — `~/.config/secrets/livekit.env` is Mac-only. |
| `AGENTS_PUBLIC_URL` | Public agents door origin for AgentMail inbound webhook auto-registration (OS-188). Compose passthrough `${AGENTS_PUBLIC_URL:-}`. Prefer `https://agent.backsteros.com`. When unset on cloud, core falls back to that default; local-core must leave it unset and never registers. |
| `PORT` | `8788` |
| `POWERSYNC_JWT_SECRET` | Signs `GET /api/v1/powersync/token`. Same value is rendered into the PowerSync JWKS. Already required. |
| `POWERSYNC_URL` | Sync URL returned to non-loopback clients. Default `http://100.83.125.67:8080` (tailnet only). |
| `POWERSYNC_DB_PASSWORD` | `powersync_role` password. Not the API secret. Min 16 characters. Lives only in the VPS `.env`. |
| `UNLOCK_HELPER_API_KEY_IDS` | Comma-separated API key ids of the Mac 1Password unlock helper (OS-223). When set, only those keys may post unlock results or resolve-all.

## bunq secrets encryption + payment env

| Variable | Purpose |
| --- | --- |
| `BACKSTEROS_BUNQ_SECRET_ENCRYPTION_KEY` | Dedicated key for bunq/integration secrets at rest. **Cloud-only**: set it in the VPS `deploy/cloud/.env` only; never copy it to the Mac / local-core. |
| `BACKSTEROS_SECRET_ENCRYPTION_KEY` | Shared key (auto-review webhook secrets; legacy bunq key). |
| `BUNQ_PAYMENT_APPROVER_TOTP_SECRET`, `BUNQ_PAYMENT_APPROVER_API_KEY_IDS` | Payment approver identity. **Leave unset while payments are off.** |
| `BUNQ_PAYMENT_DAILY_CAP_EUR`, `BUNQ_PAYMENT_MAX_OPEN_PROPOSALS`, `BUNQ_PAYMENT_NEW_PAYEE_POLICY`, `BUNQ_PAYMENT_ALLOWED_IBANS` | Guardrails; empty falls back to the code defaults. |
| `BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES` | Cloud-only scheduled **read-only** bunq transaction fetch into `financial_transactions` (same path as Finance Sync). Default **30** when unset on `CORE_REPLICATION_ROLE=cloud`; **0 = off**. Never set on the Mac / local-core. Independent of payment flags — does not create, approve, or send payments. |
| `BUNQ_CALLBACK_TOKEN` | Opt-in instant bunq sync. When set (≥32 chars) cloud-core registers a bunq `MUTATION` URL callback at `https://agent.backsteros.com/api/v1/webhooks/bunq/<token>` on boot (keeps every existing bunq filter). A callback only triggers the read-only sync; the body is ignored. Unset = timer only. |
| `MONEYBIRD_TRANSACTION_SYNC_INTERVAL_MINUTES` | Cloud-only scheduled Moneybird financial-mutation fetch into `financial_transactions` (same path as Finance Moneybird Sync). Default **30** when unset on `CORE_REPLICATION_ROLE=cloud`; **0 = off**. Never set on the Mac / local-core. Ensures Business Moneybird / Adyen + ING Business stay linked and synced. Instant path: a second Moneybird webhook subscribed to `financial_statement_created` / `_updated` / `_destroyed` (a bank-feed import creates a statement), authenticated with `MONEYBIRD_FINANCE_WEBHOOK_TOKEN` / `_SECRET`; it can only trigger the read-only ledger sync. |
| `GOOGLE_CALENDAR_WEBHOOK_BASE_URL` | Public HTTPS origin Google Calendar push webhooks hit. Prefer `https://agent.backsteros.com` (agents door → cloud-core). When unset on `CORE_REPLICATION_ROLE=cloud`, core falls back to that door. **Never set on the Mac / local-core** (local never registers watches). |
| `GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES` | Cloud-only **safety-net** Google Calendar rolling-window sync (+ watch renew); push webhooks are the instant path. Default **60** when unset on `CORE_REPLICATION_ROLE=cloud`; **0 = off**. Never set on the Mac / local-core. Manual Sync / calendar-open still work on both cores (local pulls without touching watches). |

- **Encrypt:** bunq secrets are sealed with `BACKSTEROS_BUNQ_SECRET_ENCRYPTION_KEY` when set, else `BACKSTEROS_SECRET_ENCRYPTION_KEY`, else `CORE_REPLICATION_SECRET`.
- **Decrypt fallback:** bunq key → `BACKSTEROS_SECRET_ENCRYPTION_KEY` → `CORE_REPLICATION_SECRET`, so values written under the old key stay readable. Auto-review webhook secrets keep using `BACKSTEROS_SECRET_ENCRYPTION_KEY` (then `CORE_REPLICATION_SECRET`) and do not need the bunq key.
- **Re-encrypt pass (after setting the dedicated key):** `src/scripts/reencrypt-bunq-secrets-to-dedicated-key.ts` (dry-run by default, `--apply` to write, `CORE_REPLICATION_ROLE=cloud` required). Idempotent; prints counts only (including `plaintextColumns`); no-ops when the dedicated key is unset; never calls bunq. Encrypts **plaintext** bunq columns (exact raw DB bytes, including trailing PEM newlines) as well as re-sealing ciphertext still under `CORE_REPLICATION_SECRET`. Dry-run is safe while the core is up. Before `--apply`: `docker compose -f deploy/cloud/docker-compose.yml stop backsteros`, then **`docker compose ps` and confirm the core is stopped**. The script probes `http://backsteros:$PORT/health` (compose service DNS). **Stopped** means `ECONNREFUSED`, or `ENOTFOUND` only when `CORE_HEALTH_HOST` is set explicitly (outside compose the default hostname often ENOTFOUND and must not look like “stopped”). Timeouts and other errors refuse `--apply`. Override only with `--i-confirmed-core-stopped` after checking `ps` (the script prints that the probe was skipped). Each column write is compare-and-set against the exact raw value (`casSkipped` or `failed` → exit 2).
- **Rollback:** `src/scripts/decrypt-bunq-secrets-for-rollback.ts` (dry-run by default, `--apply` to write, cloud only) turns `v1:` bunq columns back into plaintext for older builds (c0475b9). Keep the dedicated key **and** the old shared keys set while running it — decrypt-back still restores **byte-identical** plaintext after the re-encrypt pass (including values that were plaintext before sealing).
- Payment flags (`BUNQ_PAYMENT_PROPOSALS_ENABLED`, `BUNQ_ALLOW_LIVE_PAYMENT_WRITES`) still default to `false`; this section changes none of them.

## PowerSync (product clients)

**Enabled 2026-09-19.** The `powersync` profile is up beside cloud Postgres. A normal `docker compose up` still does not start it; use `--profile powersync`.

Health proof from a tailnet Mac:

- `GET http://100.83.125.67:8080/probes/liveness` → `200`, `ready: true`
- `GET http://100.83.125.67:8080/probes/startup` → `200`, `started: true`
- Replication lag `0s` after initial sync
- `GET http://100.83.125.67:8788/health` → `ok: true`
- `http://188.34.196.92:8080` does not answer (not published on the public interface)

**Ready for desktop slice 1 wiring.** Do not point the apps yet. Still blocked on the client, not on this service: desktop still calls `ensure_docker`, cloud-core still rejects `Bearer local`, and `preferLocalPowerSyncEndpoint` still rewrites Tauri/localhost token requests to `http://127.0.0.1:8080`. iOS is not cut over.

**Client-facing (tailnet, not the public door):**

| Use | URL / env |
| --- | --- |
| Cloud API (uploads, `GET /api/v1/powersync/token`) | Ops bind `http://100.83.125.67:8788`. Product desktop uses `https://api.local.backsteros.com` (`VITE_API_URL`). |
| Same API via the agents door (REST only — not the sync socket) | `https://agent.backsteros.com` |
| PowerSync sync stream | `http://100.83.125.67:8080` — cloud `POWERSYNC_URL` |

Product desktop sets `VITE_API_URL` to `https://api.local.backsteros.com`. The token still returns the ops sync bind; the client rewrites cleartext `100.*` and loopback endpoints to `https://sync.local.backsteros.com`. Tokens are signed with the cloud `POWERSYNC_JWT_SECRET`. Do not reuse the Mac's local PowerSync JWT. Audience is `backsteros-powersync`, kid `backsteros-powersync-1`.

`:8080` is published on `127.0.0.1` and `100.83.125.67` only.

The running `backsteros-cloud:latest` image's drizzle folder stops at `0122`. Migrations `0123`–`0125` (`task_labels`, including `tasks.label_ids`) were applied on the database and recorded in `drizzle.__drizzle_migrations`. Do not re-run `powersync-setup` from that image; its table list would drop `task_labels` from the publication. The next image deploy already contains those migrations (hashes match) and the current table list. Re-run setup after that deploy.

### Enable or repair

The VPS checkout is `/root/backsteros` (not a git clone). `deploy` cannot `cd` there; use `sudo` and `--project-directory`.

1. Postgres must run with `wal_level=logical` (set in this compose file). Recreating the postgres container keeps the `cloud_core_pg` volume.
2. Put `POWERSYNC_DB_PASSWORD` in `deploy/cloud/.env` if it is missing (`openssl rand -hex 24`). Do not print it. `POWERSYNC_URL=http://100.83.125.67:8080` if you do not want the compose default.
3. Apply the role, grants, and `powersync` publication. Pass the password with `-e`. Use `pnpm exec tsx` so you are not depending on `--env-file=.env` inside the image:

```bash
sudo docker exec -e POWERSYNC_DB_PASSWORD="$(sudo awk -F= '/^POWERSYNC_DB_PASSWORD=/{print substr($0,index($0,"=")+1)}' /root/backsteros/deploy/cloud/.env)" \
  -w /app/core/server cloud-backsteros-1 \
  pnpm exec tsx src/db/powersync-setup.ts
```

4. Render the service config (writes `powersync.generated.yaml`, mode `0644`, gitignored). The file lives under `/root` (mode `0700`), so other host users cannot traverse to it. `0600` makes the non-root PowerSync process fail with `EACCES`.

```bash
sudo bash -c 'set -a; source /root/backsteros/deploy/cloud/.env; set +a; node /root/backsteros/deploy/cloud/render-powersync-config.mjs'
```

5. Start the profile (pulls Mongo 7 and `journeyapps/powersync-service` the first time):

```bash
sudo docker compose -f /root/backsteros/deploy/cloud/docker-compose.yml \
  --project-directory /root/backsteros/deploy/cloud \
  --profile powersync up -d
```

6. Health, from the VPS or from a tailnet machine:

```bash
curl -sf http://127.0.0.1:8080/probes/liveness
curl -sf http://100.83.125.67:8080/probes/liveness
curl -sf http://100.83.125.67:8080/probes/startup
```

`sync-config.yaml` is mounted from `deploy/powersync/sync-config.yaml` (same rules as local). After sync-table changes, re-run setup from a source that lists those tables, re-render only if the JWT or DB password changed, and restart `cloud-powersync-1`.

PowerSync on the VPS is the product sync target (profile `powersync`, tailnet `:8080`). It is **not** required for portal meeting booking (API key auth only). Clerk is not required for that either. See the PowerSync section above.

### Tailscale (instant cloud → local push)

cloud-core runs on **Hetzner `lemodesign`**, already on your tailnet
(`100.83.125.67`). Set:

```env
# cloud .env
CORE_REPLICATION_PEER_URL=http://100.94.74.107:8788   # macbook tailnet IP

# local-core .env
CORE_REPLICATION_PEER_URL=http://100.83.125.67:8788
```

Local-core stays bound to `127.0.0.1`. **Hub** enables Tailscale Serve on API start:

```bash
tailscale serve --bg --tcp=8788 tcp://127.0.0.1:8788
```

That publishes `:8788` on the Mac’s tailnet address only (not LAN/public). Prefer
`--tcp` over `--http` so peers can use the raw Tailscale IP. Manual equivalent if
Hub is not running: the same command; disable with `tailscale serve --tcp=8788 off`.

Cloud can **push** new meetings to local-core right after booking; PowerSync streams
the row to desktop over the existing WebSocket (~1s, no REST polling).

Local dev portal (`localhost:3000` → `127.0.0.1:8788`) writes directly to local-core — no
cloud replication involved.

## Vault markdown twin

Postgres twinning is handled by the replication worker. **Markdown vault** sync
runs on the same tick when local-core has `CORE_REPLICATION_ROLE=local`:

1. **Pull** from cloud (peer newer / missing locally — LWW by `mtimeMs`)
2. **Push** local changes to cloud

So docs created by agents on cloud while the laptop is offline appear on the Mac
after Hub/local-core is back online. PDFs are never synced.

For first fill or repair after drift:

```bash
./deploy/cloud/sync-vault.sh
# optional: DRY_RUN=1 ./deploy/cloud/sync-vault.sh
```

## Phase A replication scope

Bidirectional HTTP sync every ~15s (Phase A started meetings-only; current image syncs
full Tier A/B tables — see docs):

- workspace Tier A/B rows (projects, tasks, documents metadata, api_keys, …)
- meetings + scheduling settings
- **Rebuilding an empty cloud from the Mac:** the cloud role guard turns owner/admin rows from local into `member`, so the owner arrives demoted. Re-promote the owner on the cloud (`users.role` and `workspace_members.role`) right after the restore.

See [docs/13-hybrid-cloud-local-core.md](../../docs/13-hybrid-cloud-local-core.md).
