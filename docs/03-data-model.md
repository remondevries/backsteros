# Data model

## Storage split

| Store | Holds | Does not hold |
| --- | --- | --- |
| **PostgreSQL** | Tasks, projects, contacts, letter/document **metadata**, users, API keys, sync events, search snippets, **`document_search_index`** (FTS / GIN) | PDF bytes, full markdown bodies (at scale) |
| **Object storage (B2/R2)** | Markdown file bodies, PDF binaries, large attachments | Queryable relational data |
| **Client SQLite (PowerSync)** | Cached metadata per sync rules + outbox queue | Full vault, all PDFs |

## Sync tiers

Every entity type has a tier. **Enforce in PowerSync sync rules and API design.**

| Tier | Description | Sync to client? | Example |
| --- | --- | --- | --- |
| **A** | Small structured records | Yes, full record | tasks, projects (incl. optional `penpotProjectId` link to BacksterDESIGN), contacts |

Codebase projects expose **GitHub** (`githubRepository`), **Development**, **Production**, and **Channel** on the agent project API. Canonical path columns: `localPath` (this machine), `developmentPath` (remote/dev checkout when distinct), `productionPath` (production host path). Structured objects keep agent metadata: Development is `{ kind: "local" \| "server", path, host? }` (`.path` mirrors `localPath` or `developmentPath` by kind); Production is `{ server?, url?, deployMethod?, branch?, path? }` (`.path` mirrors `productionPath`). Channel is `{ uri, name? }` (e.g. uri `grokbot://app/v1/agent?id=<uuid>`, optional display name; `slack:<id>` reserved; other schemes allowed) — any project type may set it. UI never shows the raw URI. Compat mirrors (dual-written): `localWorkingDirectory`, `developmentLocation`, `productionLocation`. Defaults: codebase `localPath` → `{vault}/Codebase`. Every project vault includes a `Codebase/` folder. Tasks may override with `executionLocation` (`development` \| `production` \| `local`), frozen once the coding thread starts (`executionLocationLockedAt`). Deprecated `localLocation` folds into `localPath`.
| **B** | Content **index** only | Yes, summary fields | doc title, path, snippet, letter metadata |
| **C** | Large / server-primary | **No** bulk sync; paginated API | transaction history, workout sets |
| **D** | Blobs | **Never** sync; fetch on demand | PDF bytes, full markdown body |

### Critical rule

> **No client may sync Tier C or Tier D by default.**

This protects iPhone 16 / M1 memory and disk. See [07-performance.md](07-performance.md).

## Core entities (from Circle scope)

| Entity | Tier (metadata) | Tier (content) | Notes |
| --- | --- | --- | --- |
| Task | A | B metadata / D blob (file attachments) | Bulk update target. Link attachments (`links` jsonb URL metadata) sync with the task. File attachments live in `task_attachments` (REST list; bytes on demand, local-core; PDF, images, email files, office docs, etc.). Description and comment images use `task_images` (optional `comment_id`; REST list + Bearer download; metadata twins cloud↔local). `agentChatId` (Cursor chat id) is Tier A metadata for backsteros/mobile; the PTY process stays on the local computer (desktop + Tailscale-trusted iPad viewers). `agentWorkingContactId` / `agentWorkingStartedAt` / `agentWorkingLabel` / `agentWorkingKind` (`working` \| `reviewing`, OS-96) is a durable agents-API marker (orthogonal to `agentChatId` and to ephemeral `task_agent_presence`). |
| Project | A | — | Includes optional `hourly_rate_cents` and `budgets` jsonb (`{ period, amountCents }[]`, periods monthly/weekly/quarterly) for Timetracking spend vs budget. |
| Contact / Organization | A | — | Contact has `first_name` + `last_name` (display `name` derived); optional `birthday` (YYYY-MM-DD, year required); primary `email` plus optional `emails` jsonb (`{ label, address }[]`, labels personal/work/other); address fields include optional `region` (state/province) and geocoded `latitude` / `longitude` via Mapbox. Country is stored as ISO 3166-1 alpha-2 when picked from the dropdown. |
| Contact relationship | A | — | Directed person↔person edges (`contact_relationships`); inverse labels in UI. |
| CRM group / member | A | — | Custom groups; polymorphic members (contact or organization). Group merged feed deferred. |
| CRM activity | A | — | Notes (body capped ≤8KB) + meeting pointers; feed via REST. Not a second meetings store. |
| Task activity | A | — | Unified stream on `task_activities`: system events (status, assignee, timers, agent_worked, …) **and** comments (`type=comment`). Filter via `GET /api/v1/activities?taskId=` / `?projectId=` / `types=`. Legacy `/tasks/:id/activities` (events) and `/comments` remain as aliases; `task_comments` dual-written during cutover. |
| Document (project/knowledge) | B | D (body in object storage) | |
| Journal entry | B | D | One file per day |
| Letter | B | D (PDF) | |
| User / settings | A | — | |
| API key | — (server only) | — | |

## Finance entities (Phase 9)

| Entity | Tier | Notes |
| --- | --- | --- |
| Bank account | A | Small list; create account first, then import CSV into it |
| Financial category | A | Lightweight taxonomy for triage/filter/bulk edit (not charts) |
| Financial goal | A | Savings goals (active / ready to spend / archive) with target amount + contribution plan |
| Financial import batch | — (server audit) | Raw CSV in vault (`.backsteros/finance-imports/…`) |
| Financial transaction | C | Append-only **ledger** fields; classification (`organizationId`, `projectId`, `categoryId`, `goalId`, `notes`) is patchable; paginated REST; **no** PowerSync |

## Social entities (OS-98 foundation)

Owned-account social data sits behind `OwnedAccountAdapter` in `core/server/src/social/` (ADR-036). Contact/org handle bookmarks stay on Tier A `social_accounts` jsonb; connected accounts and bodies do **not** go on contact rows.

| Entity | Tier | Notes |
| --- | --- | --- |
| Social account (connected) | C | `social_accounts` — provider, platform, capabilities, disconnect flags; paginated REST; **no** PowerSync bootstrap |
| Social post / comment / conversation / message | C | Bodies in Postgres; media URLs are Tier D pointers |
| Social analytics snapshot | C | Synced from provider (`analytics.synced` + delta); dashboards read our DB |
| Social webhook event id | — (server audit) | Idempotency for provider retries |
| Integration secrets (Zernio API key, webhook secret, profile id, analytics cursor; bunq sandbox API key / signing key / session tokens — ADR-041) | — (server only) | `workspace_integration_secrets`; same pattern as Moneybird / Mapbox / Cursor |

## Future entities

| Entity | Tier | Notes |
| --- | --- | --- |
| Workout session | B header, C sets | Sync session list; sets via API pages |
| Attachment | B metadata, D blob | Polymorphic future; letters stay PDF-oriented; tasks accept general file attachments |

## Document version fields (required)

Every document-like row in Postgres:

```text
id, path, title, project_id, storage_key,
content_version, content_etag,
snippet (first ~500 chars for search),
updated_at, deleted_at
```

`content_version` increments on every body write (human or agent). Clients use it to detect stale editor state.

## Sync events table (conceptual)

```text
sync_events (
  cursor BIGSERIAL PRIMARY KEY,
  mutation_id UUID,
  device_id TEXT,
  entity TEXT,
  entity_id TEXT,
  operation TEXT,  -- upsert | delete
  payload JSONB,
  created_at TIMESTAMPTZ
)
```

PowerSync may mirror Postgres via replication; sync events remain the audit trail for agent/live channels.

## Conflict resolution (default)

- **Metadata fields:** last-write-wins per field with `updated_at`
- **Document body:** version bump; if editor is dirty, prompt or merge (see live documents)
- **Money / transactions:** ledger fields server-append only; no client delete of money rows; classification fields last-write-wins

## Circle schema reference

Legacy SQLite schema: `~/code/circle.remondevries.com/lib/db/schema.ts`  
Migrate entity names and relationships; do not copy platform-branching patterns.
