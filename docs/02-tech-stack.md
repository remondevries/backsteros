# Tech stack

Greenfield choices — not constrained by Circle’s current stack. See [10-decisions-log.md](10-decisions-log.md) for rejected alternatives.

## Summary table

| Layer | Choice | Runner-up |
| --- | --- | --- |
| Mobile | **Firm iOS** (`~/BacksterOS/Projects/BSH/Codebase`) | Flutter + PowerSync |
| Desktop client | **Firm desktop** (`~/BacksterOS/Projects/FIR/Codebase`) | Electron; Next sidecar |
| Product UI (active) | **Firm desktop + Firm iOS** (ADR-042) | Next.js web (retired → `~/code/archive/backsteros-legacy/`) |
| Markdown editor | **CodeMirror 6** | — |
| Server metadata DB | **PostgreSQL 17** | — |
| Blob storage | **Backblaze B2** or **Cloudflare R2** | DO Spaces |
| Search | **Postgres FTS / ILIKE** (`document_search_index`, `GET /api/v1/search`) | Meilisearch (ADR-008; not live) |
| Offline sync | **PowerSync** | Custom sync on Postgres |
| API service | **Hono + ts-rest + OpenAPI** | Supabase PostgREST + Edge Functions |
| Realtime (open docs) | **SSE/WebSocket in API** | Supabase Realtime |
| Auth | **Clerk** (Hobby) | Supabase Auth |

## Product clients (outside this repo)

This workspace is core only (ADR-042). Client stacks live in Firm:

- **Firm iOS** — `~/BacksterOS/Projects/BSH/Codebase`
- **Firm desktop** — `~/BacksterOS/Projects/FIR/Codebase`

Share non-UI packages from this repo (`contracts`, `api-client`, `powersync-schema`). No shared visual UI between the two clients.

## Product web — Next.js (retired)

v1 shipped Next.js at `backsteros.com/app` / `/admin`. Those hosts return **410 Gone**.
Frozen code: `~/code/archive/backsteros-legacy/` (`backsteros-app/`, `backsteros-admin/`). Do not extend.

## Desktop — Firm

- Folder: `~/BacksterOS/Projects/FIR/Codebase` (ADR-019, ADR-042)
- Talks to core over the API (`127.0.0.1:8788` today) and PowerSync
- **Does not** package or run a Next.js build / Node sidecar
- Share non-UI packages with iOS; no shared visual UI
- **Separate from Firm iOS** — different framework, shared API

## Backend — PostgreSQL

- SQL for tasks, money, workouts, audit trails
- PowerSync replication from Postgres
- **Postgres host:** Docker Compose locally (`localhost:5433`). Cloud Postgres (e.g. Neon) is not used for active v2 work.
- Logical replication is enabled in the local compose Postgres image for PowerSync.

## Blobs — B2 or R2

| Provider | When |
| --- | --- |
| **Backblaze B2** | Cheapest storage at rest (~$0.70/mo for 100 GB) |
| **Cloudflare R2** | Heavy PDF download / egress (zero egress fees) |

Postgres stores `storage_key`, `size`, `checksum`, `snippet` — never PDF bytes.

## Search — Postgres FTS / ILIKE

- Live search runs in PostgreSQL behind **`GET /api/v1/search`** (and related list/search routes)
- Documents: `document_search_index` with GIN `search_tsv` (FTS); tasks and other entities use SQL / ILIKE as implemented
- No Meilisearch (or other search sidecar) in the live stack — see ADR-008 note in [10-decisions-log.md](10-decisions-log.md)

## Sync — PowerSync

- Offline writes on mobile, web, desktop
- **Sync rules** = partial sync (metadata only, not 100 GB)
- Upload queue validates against `backsteros-api`

**Not chosen:** Convex (weak offline mobile), Zero alone (no offline writes), ElectricSQL alone (incomplete offline writes path), Replicache (maintenance / web-only).

## API — Hono + ts-rest

- OpenAPI for agents and portals
- Versioned `/api/v1`
- PowerSync `uploadData` handler calls same domain logic as REST

## Alternative “fewer vendors” stack

**Supabase** (Postgres + Auth + Storage + Realtime) + **PowerSync** (search stays in Postgres FTS / ILIKE, same as the live stack).

Use if you want less custom infra; tradeoff is less bespoke OpenAPI and more Supabase-shaped agent contracts.

## AI agent tooling

| Tool | Role |
| --- | --- |
| This repo `AGENTS.md` + `docs/` | Architecture source of truth |
| `docs/llms.txt` | Doc discovery index |
| OpenAPI spec (future) | Generated client + agent contracts |
| Expo Skills / MCP | When building mobile |

Markdown is the doc format — universal for Cursor, Claude, Codex. Structured index (`llms.txt`) beats a single giant file for token efficiency.
