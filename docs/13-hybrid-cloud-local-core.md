# Hybrid cloud-core + local-core

## Status

**Shell routing and files (target):** [ADR-035](10-decisions-log.md) addendum (2026-09-19). Cloud-core is the center. Desktop and iOS sync client SQLite to **cloud** PowerSync. Local Docker (Postgres + Mongo + PowerSync) is an optional replica, not required to open desktop. Shared files live in private R2; the Mac vault is the desktop working copy. That target is **not** what the code does today. Plan: [17-desktop-without-docker.md](17-desktop-without-docker.md).

**Rows (in progress):** Phase B live (full workspace table twin + vault markdown) — code is ahead of older “Phase A only” notes below. **Direction change (2026-08):** peer LWW twin is **not** the end state. Target is Linear-shaped sync with **cloud-core as leader** and shells as caches — see [`16-linear-shaped-sync.md`](16-linear-shaped-sync.md).

Sections below that say shells never use cloud-core, or that PDFs stay Mac-only, describe **current code**, not ADR-035.

Live routes: `/internal/core-replication/*` (not the retired outbox paths).
`REPLICATED_TABLES` is the Phase B full twin set.

Earlier narrative (Phase A meeting booking MVP) remains historically true for the first
ship, but do not use this doc alone for replication correctness.

## Goals (shipped behavior — not ADR-035)

| Goal | How |
| --- | --- |
| **Fast local Firm clients** | Shells keep using **local-core** + PowerSync + local vault |
| **Always-on portal** | **cloud-core** on a VPS serves external consumers when the laptop is off |
| **BacksterOS as portal foundation** | Full Tier A/B Postgres on cloud; portal filters what clients see |
| **Full API on cloud** | `sk_live_…` keys can access the full workspace API on cloud-core |
| **Markdown available when Mac is off** | Vault markdown replicated local → cloud disk (target: private R2, ADR-035) |
| **PDFs local-primary** | PDF bytes stay on local vault; cloud returns `503` (target: private R2, ADR-035) |

## Topology

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  External shells (always on)                                            │
│  · client portal (client.lemo-design.com) — separate repo, Kamal VPS     │
│  · future: more portal routes (projects, tasks, orgs, contacts)        │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTPS → Portal API routes
                                │ (proxy or direct to cloud-core)
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  cloud-core (VPS)                                                       │
│  · core/server (same codebase as local)                                 │
│  · PostgreSQL — full workspace Tier A/B replica                         │
│  · vault/markdown/ — replicated copy of markdown bodies                 │
│  · NO PDF bytes (letters) — metadata only                               │
│  · PowerSync optional (not used by portal)                              │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ bidirectional HTTP replication (Phase A)
                                │ meeting_scheduling_settings, meetings, busy tasks
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  local-core (local computer — primary for you)                          │
│  · LaunchAgent — Docker (Postgres + PowerSync) + API (:8788)            │
│  · full vault (markdown + PDFs)                                       │
│  · PTY sidecar is not in this repo (ADR-042); core brokers the URL    │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ localhost / Tailscale
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Product shells (Firm desktop, Firm iOS)                                │
│  · PowerSync → local-core only                                        │
│  · never depend on cloud-core for day-to-day work                       │
└─────────────────────────────────────────────────────────────────────────┘
```

## Roles

| Host | Primary consumers | When laptop is off |
| --- | --- | --- |
| **local-core** | Firm desktop, Firm iOS, you, agents (via Tailscale) | Shells use cached SQLite; new writes queue locally |
| **cloud-core** | Client portal, public API keys, automation | Portal keeps working |

cloud-core is **not** a “backup mode” for desktop — it is the **always-on bridge**
to the internet. Desktop does not switch to cloud-core when local is down.

## Data on cloud-core

### Postgres (full Tier A/B replica — planned)

Replicate the **entire workspace** relational model to cloud-core, including
(not exhaustive — see [03-data-model.md](03-data-model.md)):

- tasks, projects, organizations, contacts, areas
- meetings, documents/letters **metadata**
- habits, bank accounts, financial categories/goals/recurrings
- workspace settings, mentions (Tier A/B per existing rules)

**Portal visibility** is **not** enforced by omitting rows from cloud. Use:

- portal-specific API routes and auth (client session, tenant scoping)
- optional flags (e.g. `portalVisible`, client org linkage) for convenient queries
- full `sk_live_…` API for owner/agents — unfiltered

Tier C (e.g. financial **transactions**) may live on cloud for API pagination;
sync policy TBD — transactions are server-primary today.

### Vault blobs

| Blob type | cloud-core | local-core | When local offline |
| --- | --- | --- | --- |
| **Markdown** (`.md`) | Replicated copy | Source + editor | `GET …/content` served from cloud |
| **PDF** (letters) | **Not stored** | Source | `GET …/pdf` → `503` / `pdf_requires_local_core` |
| Avatars / small `.backsteros/` blobs | Optional replicate | Source | Degrade or cache on cloud |

Markdown sync: local **manifest-first** listing + `fs.watch` dirty paths →
push creates/updates/deletes to cloud filesystem (or object store on VPS).
A no-change tick reuses `.backsteros/replication/vault-manifest.json` (no full
`.md` walk); only dirty paths are re-stat'd. Conflict policy: **last-write-wins**
on `content_version` / `updated_at` unless local-core is online and wins ties.

### Never on cloud-core

- **PTY / Cursor ACP** agent processes ([12-v2-local-computer.md](12-v2-local-computer.md); sidecar is outside this repo)
- Raw PDF letter bytes (by policy — see ADR-031)

## Write ownership (planned)

| Data | Primary writer | Sync direction |
| --- | --- | --- |
| Availability / scheduling settings | local-core (desktop calendar) | local → cloud |
| Portal meeting bookings | cloud-core | cloud → local |
| Tasks, projects, orgs (you) | local-core | local → cloud |
| Portal client actions (future) | cloud-core | cloud → local |

Conflict resolution: `updated_at` + entity version; retry with human merge for
rare collisions. Booking uses existing slot validation — cloud must see recent
busy intervals (meetings + timed tasks) before accepting a booking.

## API surfaces

### 1. Full internal / agent API (`sk_live_…`)

Same routes as today on whichever core is reachable. On cloud-core: full
workspace access for owner keys.

**API agents always use cloud-core** as their base URL — never the Mac
`127.0.0.1:8788` / Tailscale IP — so writes keep working when the laptop sleeps
and so cloud→local nudge + replication keep Firm clients in sync.

| Audience | Base URL |
| --- | --- |
| Always-on / API agents (Eva, Jaap, Grok, …) | `https://agent.backsteros.com` (door → cloud-core) |
| Firm desktop / Firm iOS | `http://127.0.0.1:8788` (local-core) |
| Core↔core replication peers | Tailscale core URLs only — **not** `agent.backsteros.com` |

**Live path (bidirectional):** after a document write on either core, that core
calls `POST {peer}/internal/core-replication/nudge`. The peer pulls the vault
`.md` (and on local, ordered `sync_events`), heals metadata, and publishes
`workspace.updated`. Backup: `CORE_REPLICATION_INTERVAL_MS` tick (default 15000;
clamped 2s–120s).

**Verified ops (VPS):** `backsteros-agents` `.env` uses
`CORE_UPSTREAM_URL=http://127.0.0.1:8788` (switched off Mac Tailscale). A request
through the door appears in `docker logs cloud-backsteros-1`. Cursor/Grok agent
configs outside this repo should use the same public door — not Mac Tailscale.

Auth: `Authorization: Bearer sk_live_…` with the same keys on both cores (replicated).

### 2. Portal API (filtered)

Separate route namespace or middleware in the **portal repo** (or thin BFF on VPS):

- Client auth (e.g. Appwrite session) — **not** the owner `sk_live_…` key
- Row-level scoping (client sees only their org/projects/tasks)
- Never expose unfiltered internal API to portal end users

### 3. Public scheduling API (implemented today on local-core)

Already in `core/server` — moves to cloud-core when hybrid is built:

```http
GET  /api/v1/public/meeting-scheduling
GET  /api/v1/public/meeting-scheduling/slots
POST /api/v1/public/meeting-scheduling/bookings
```

Auth: `Authorization: Bearer sk_live_…` with `tasks:read` / `tasks:write`.
Portal proxies these via its own `/api/meeting/*` routes.

**Booking creates a `meetings` row** with title `Meeting with {name}`, summary
with booker email/note, schedule-derived status — syncs to local-core when
implemented.

## Current state (codebase today)

| Area | Status |
| --- | --- |
| local-core API, vault, PowerSync | **Implemented** — `core/server`, `deploy/`, `scripts/local-core/` |
| Meetings + calendar UI | **Implemented** — desktop `calendar-page`, `meetings` table |
| Meeting scheduling settings | **Implemented** — `meeting_scheduling_settings`, weekday hours |
| Public scheduling routes | **Implemented** — `public-scheduling-routes.ts` |
| Client portal `/meeting` | **Implemented** — separate repo; proxies to cloud-core (Phase A) |
| cloud-core host | **Implemented** — `deploy/cloud/` Docker Compose on portal VPS |
| local ↔ cloud sync worker | **Implemented** — `core/server/src/services/core-replication/` |
| Full Tier A/B Postgres sync | **Planned** (Phase B) |
| Markdown vault replication | **Implemented** (Phase C — local→cloud `.md` on replication tick) |
| PDF offline fallback response | **Planned** (Phase C) |

`meeting_scheduling_settings` is **server-only** (not in PowerSync client schema);
desktop loads/patches via `GET/PATCH /api/v1/meeting-scheduling/settings`.

## Implementation phases (recommended)

### Phase A — cloud-core MVP ✅

- Deploy `core/server` + Postgres on VPS (`deploy/cloud/`)
- Bidirectional HTTP sync for: `meeting_scheduling_settings`, `meetings`, `tasks` (busy intervals)
- Portal `BACKSTEROS_API_URL` → cloud-core (`http://172.17.0.1:8788` on portal VPS)
- Local replication worker when `CORE_REPLICATION_ROLE=local`
- Bootstrap: `pnpm replication:bootstrap` (`CLOUD_DATABASE_URL`)

Env vars: `CORE_REPLICATION_ROLE`, `CORE_REPLICATION_PEER_URL`, `CORE_REPLICATION_SECRET`,
`CORE_REPLICATION_WORKSPACE_IDS`, `CORE_REPLICATION_INTERVAL_MS` (default 15000).
Internal routes: `POST/GET /api/v1/internal/replication/push|pull`.

### Keeping local-core on the same commit as cloud (OS-61)

Local-core must not silently run a dirty or lagging developer checkout. The
LaunchAgent runs the API from `~/.backsteros/local-core-runtime/current` (a
non-git publish). `update-build.sh` builds in the
`~/.backsteros/local-core-build` worktree of `origin/production`, then rsyncs
into the runtime. `GET /health` and `GET /api/v1/health` report
`version: { commit, builtAt, dirty }`. Each replication tick compares that
commit with the peer’s `/health` and ops-alerts **once** per distinct mismatch;
the desktop supervisor logs the same warning once.

After a cloud-core deploy:

```bash
bash scripts/local-core/update-build.sh
bash scripts/local-core/install-launch-agent.sh
curl -fsS http://127.0.0.1:8788/health | jq .version
```

Details: [scripts/local-core/README.md](../scripts/local-core/README.md).

### Phase B — full Tier A/B Postgres sync

- Replicate all PowerSync-published tables
- Portal: projects, orgs, contacts, tasks (read + scoped writes)
- Conflict policy + monitoring

### Phase C — markdown vault replication

- Sync `**/*.md` on the same replication tick as Postgres (`syncVaultWithPeer`
  when `CORE_REPLICATION_ROLE=local`): **pull** from cloud (LWW by `mtimeMs`) then
  **push** local changes — local listing is manifest-first (`vault-manifest.json`
  + dirty paths from `fs.watch`; periodic full walk safety net) so idle ticks do
  not walk every `.md`
- Cloud serves vault apply/read routes only (does not push vault)
- Cloud serves `GET /documents/{id}/content` from the cloud vault copy
- `GET /letters/{id}/pdf` checks local reachability or returns structured error
- Internal routes: `PUT|DELETE|GET /internal/core-replication/vault/file`,
  `GET /internal/core-replication/vault/manifest`
- **Bootstrap / repair only:** [`deploy/cloud/sync-vault.sh`](../deploy/cloud/sync-vault.sh)
- Excludes PDFs and macOS AppleDouble (`._*`) junk

### Phase D — portal expansion

- Filtered portal routes per entity
- Optional `portalVisible` / tenant fields if query ergonomics need it

## Related repos

| Repo | Role |
| --- | --- |
| `~/BacksterOS/Projects/OS/Codebase/` | Core, agents, specs |
| `~/BacksterOS/Projects/FIR/Codebase/` | Firm desktop |
| `~/BacksterOS/Projects/BSH/Codebase/` | Firm iOS |
| `~/BacksterOS/Projects/PEN/Codebase/` | BacksterDESIGN (Penpot) |
| `~/code/client.lemo-design.com/` | Client portal (Next.js, Kamal) — external shell |

Portal env: `BACKSTEROS_API_URL`, `BACKSTEROS_API_KEY` (server-only).

## Non-goals

- Running PTY/agents on cloud-core, or starting agents inside desktop or iOS
- Putting BacksterOS files in the public WordPress R2 bucket (`ld-wp-media`)
- iOS depending on the Mac being awake (ADR-035 — opposite of the old “both shells stay on local-core” rule)
- Treating local-core as a second source of truth next to cloud-core

## Leader-first vs intentional twin-only

User-visible entity writes that invent or mutate shared IDs should go **cloud leader
first** (`commitRestEntityWrite*` / PowerSync upload → leader apply → ordered
`sync_events`). Local-core must not invent rows on GET/list/ensure paths.

**Background spawners** (e.g. recurring-task runner) run on **cloud leader only**
(`CORE_REPLICATION_ROLE !== local`).

**bunq transaction fetch schedule** (`BUNQ_TRANSACTION_SYNC_INTERVAL_MINUTES`,
default 30 on `CORE_REPLICATION_ROLE=cloud`, `0` = off) runs **only on
cloud-core**. It calls the same `syncBankAccountFromBunq` path as Finance Sync /
desktop open (read-only insert into `financial_transactions`). Local-core keeps
forwarding manual sync to cloud (`/internal/core-replication/bunq-sync`); the
Mac never dials bunq. Independent of the stuck-approved payment sweeper and all
`BUNQ_PAYMENT_*` flags. Last scheduled sync is logged in-process only (no
`bunq_last_synced_at` column — avoid a schema change for this).

**Google Calendar push + schedule** (`GOOGLE_CALENDAR_WEBHOOK_BASE_URL`,
`GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES`) is **cloud-owned**. Cloud-core
registers watches at `https://agent.backsteros.com/api/v1/webhooks/google-calendar`
(explicit base preferred; cloud falls back to that door). Push is the
instant path; the interval (default **60** minutes on cloud, `0` = off) is a
safety net that reuses the same window sync as
Settings Sync / webhook and renews watches. Local-core still runs manual /
calendar-open sync against Google (pull only) and never creates or renews
watch channels — simplest way to avoid two cores competing for Google push.
`external_calendar_events` twins via normal secrets/table replication. Unset
`GOOGLE_CALENDAR_WEBHOOK_BASE_URL` on the Mac.

### Intentional twin-only (do not “fix” to leader-first without a plan)

These rely on Phase B table twin (`REPLICATED_TABLES`). Accept twin lag; do not
add open-ended sweep items for them unless a dual-core race shows up in prod.

| Surface | Why twin-only for now |
| --- | --- |
| `device_push_tokens` | Device-local registration; cloud portal push waits on twin |
| `meeting_scheduling_settings` | Twin **local-wins**; portal reads cloud copy after lag |
| `task_attachments` metadata | Bytes stay local-core (503 on cloud); metadata twins |
| `task_images` metadata (OS-90) | Metadata twins; bytes via shared R2 or peer pull-on-miss (`/internal/core-replication/private-object`) |
| Letter/PDF **bytes** | Local vault only — metadata via letter `sync_events` |
| `financial_import_batches` | In `REPLICATED_TABLES` (insert-only, cursor on `created_at`, ordered before `financial_transactions` as the `import_batch_id` FK parent); CSV blob under `.backsteros/finance-imports/` reaches R2 via vault upload. Transaction **rows** from CSV/Moneybird use create-via-sync + leader-first (`commitFinancialTransactionCreates`); `import_batch_id` is linked after apply on the importing core and is not round-tripped on the client sync clock |
| `workspace_integration_secrets` | Twin for AgentMail/Moneybird credentials; not `sync_events` |
| `project_plausible` | Per-codebase Plausible Stats key, site id, and API URL. Twin so the portal (cloud) and Firm can read the same connection. REST-only, never PowerSync, key never returned |
| `project_google_analytics` | Per-codebase Google Analytics property. Twin so the portal and Firm can read the same selection. REST-only, never PowerSync. Workspace OAuth tokens stay on `workspace_integration_secrets` |
| `project_search_console` | Per-codebase Search Console property. Twin so the portal and Firm can read the same selection. REST-only, never PowerSync. Workspace OAuth tokens stay on `workspace_integration_secrets` |
| `project_pagespeed` | Page a codebase is checked on at Google PageSpeed; null = home page of its website address. REST-only, never PowerSync. The scores in `project_pagespeed_checks` stay core-local |
| `agents` | In `REPLICATED_TABLES` (after `api_keys` / `contacts`). Roster twins for agent personas. **`webhook_url` + `webhook_secret_ciphertext` stripped on the wire** — shell agent chat (`agent.chat.message` / `agent.webhook.test`) forwards via `/internal/core-replication/agent-chat-webhook`. `chat_threads` / messages stay local-first (project rooms use `project_id`). |
| `file_task_callbacks` | Cloud-only TTL mailbox for Development → Grok Bot receipts. Not in `REPLICATED_TABLES`. Agent POSTs via `https://agent.backsteros.com`. |
| `email_agent_callbacks` | Cloud-only TTL mailbox for desktop email → Judith. Local-core forwards wake/poll to cloud (OS-100). Callback URLs always on `agent.backsteros.com` (stale `AGENTS_PUBLIC_URL` / staging is ignored). |

Contract tests under `core/server/src/services/*-sync.test.ts` and
`hybrid-write-bar.test.ts` lock the leader-first bar for entities that must not
regress to local-first invent-on-list.
