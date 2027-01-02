# API and sync

## Overview

Three surfaces on one backend:

1. **PowerSync** — apps (offline, local SQLite, partial sync)
2. **REST / OpenAPI** — agents, portals, automation
3. **Live documents** — SSE/WebSocket for open-file collaboration

## Sync API (apps) — **DEAD (quarantined)**

> **Do not build new clients against these.** Active upload path is
> PowerSync → `POST /api/v1/powersync/write`. The endpoints below remain
> registered for legacy storage-health probes only (`sync-routes.ts`).

### Bootstrap (scoped) — DEAD

```http
POST /api/v1/sync/bootstrap
```

Returns: `schema_version`, `cursor`, snapshot of Tier A + B entities per sync rules, `spaces_configured` flag.

Does **not** include Tier D bodies.

### Pull deltas — DEAD

```http
GET /api/v1/sync/pull?cursor={n}
```

Returns: `events[]`, `has_more`, new `cursor`.

### Push mutations (batch) — DEAD

```http
POST /api/v1/sync/push
```

```json
{
  "schema_version": 1,
  "device_id": "uuid",
  "mutations": [{
    "id": "mutation-uuid",
    "changes": [
      { "entity": "task", "entity_id": "t1", "operation": "upsert", "payload": { "status": "done" }, "updated_at": 1710000000000 }
    ]
  }]
}
```

Supports **bulk edit**: many changes in one mutation, one DB transaction server-side.

Response: `accepted_mutation_ids`, new `cursor`.

### Realtime hint (optional) — not wired for apps

```http
GET /sync/stream
```

SSE: `{ "cursor": 4821 }` — client calls `pull` when cursor advances.

## REST API v1 (agents + portals)

Base: `http://127.0.0.1:8788/api/v1` (or Tailscale MagicDNS to the local computer)

Auth: `Authorization: Bearer sk_live_…`

**Per-API-key rate limits:** core and the agents door apply a fixed-window RPM
cap to `kind=api_key` traffic (default **300**/minute). Exceeded requests return
**429** with `Retry-After` and `{ "error": "Rate limit exceeded", "code": "rate_limited" }`.
Env: `API_KEY_RATE_LIMIT_ENABLED` / `API_KEY_RATE_LIMIT_RPM` (core + door);
`AGENTS_RATE_LIMIT_ENABLED` / `AGENTS_RATE_LIMIT_RPM` override on the door only.
**Exempt:** `local_shell` (desktop owner UI), PowerSync JWT uploads, core-replication
internal routes, `/health`, `/api/v1/health`, OpenAPI. In-process workers never hit
HTTP limits.

### Read / search (agents)

```http
GET  /api/v1/search?q=architecture&type=knowledge
GET  /api/v1/search?q=architecture&include=task
GET  /api/v1/search?q=FiboSearch&type=task&status=all
GET  /api/v1/search?q=QM-38&type=task
POST /api/v1/search/batch
GET  /api/v1/projects
GET  /api/v1/projects/OS
GET  /api/v1/tasks?paginated=true&projectId=OS&status=in_progress
GET  /api/v1/tasks/OS-51
GET  /api/v1/meetings?projectId=OS&paginated=true&limit=20
GET  /api/v1/contacts?paginated=true&limit=50
GET  /api/v1/organizations?paginated=true&limit=50
GET  /api/v1/letters?status=triage&paginated=true
GET  /api/v1/documents?limit=100
GET  /api/v1/tasks/due?paginated=true&limit=50
GET  /api/v1/global-search?q=backster&mode=tasks
GET  /api/v1/organizations/IN
GET  /api/v1/documents/{id}
GET  /api/v1/documents/{id}/content
GET  /api/v1/documents/{id}/activities?types=&from=&to=&limit=&cursor=
POST /api/v1/documents/{id}/activities   → client-reported `pdf_creation` only
GET  /api/v1/documents/{id}/pdfs         → PDF history with letterId / pdfPath
POST /api/v1/documents/{id}/pdf          → store PDF bytes as linked letter + activity (local-core)
GET  /api/v1/documents/{id}/versions/{contentVersion}?withPrevious=1
GET  /api/v1/document-activities?projectId=&documentId=&types=&from=&to=&limit=&cursor=
GET  /api/v1/projects/{id}/pdf-export-brand
PUT  /api/v1/projects/{id}/pdf-export-brand
GET  /api/v1/spaces/{id}/pdf-export-brand
PUT  /api/v1/spaces/{id}/pdf-export-brand
GET  /api/v1/documents/{id}/pdf-export-settings
PUT  /api/v1/documents/{id}/pdf-export-settings
GET  /api/v1/letters/{id}
GET  /api/v1/letters/{id}/pdf          → redirect or presigned URL
```

Document activity types: `rename`, `front_matter_change`, `text_content_change`,
`pdf_creation`. Core writes rename / front matter / text on document mutations;
Firm (or agents) POST `pdf_creation` for client-side download metadata, or use
`POST /documents/{id}/pdf` to **store** rendered PDF bytes as a letter linked via
`sourceDocumentId` (requires `documents:write` + `letters:write`, **local-core**
blob storage — same as letter PDFs). `GET /documents/{id}/pdfs` lists history;
rows with `pdfPath` are fetched via `GET /letters/{id}/pdf`. Branded Takumi layout
rendering still happens in Firm (or an agent that uploads bytes); core persists
and serves the artifact. Letters created with `sourceDocumentId` also record
`pdf_creation`. PDF brand is per project/space; all other export settings are per
document (CAS via `ifMatchVersion`).

#### Agent document PDF flow

```http
# 1) Store an export (body = application/pdf, or multipart field `file`)
POST /api/v1/documents/{id}/pdf
Content-Type: application/pdf
X-Filename: brief-rdv.pdf
X-Brand: rdv

%PDF-1.4...

# → 201 { letter, activity, pdfPath }

# 2) List prior exports
GET /api/v1/documents/{id}/pdfs?limit=20

# 3) Download bytes (local-core)
GET /api/v1/letters/{letterId}/pdf
```

**Document versions (OS-204):** every content write that bumps `content_version`
also upserts a full-text row in `document_versions` (unique on
`(document_id, content_version)`; coalesced/retried writes refresh the text and
`updated_at`). Diffs are never stored — clients compute them on read.  
`GET /api/v1/documents/{id}/versions/{contentVersion}?withPrevious=1` returns
`{ version, previous }` where `previous` is the latest stored version with a
lower `content_version`, or `null` when none exists (e.g. older events from
before this table). Table twins via core-replication (`updated_at` cursor) and
PowerSync like `document_activities`.


Path params and filter ids accept the **internal id or the human key**
(`OS-51` for a task, `OS` for a project, org/contact keys likewise).
Unknown filter ids return **400** (not an empty 200). Bad enum values
(`status=bogus`, `mode=bogus`, `type=bogus` on search/documents) likewise return **400**
with a `field` in the body.

#### Project soft-delete / restore

`DELETE /api/v1/projects/:id` soft-deletes (`deletedAt`). Ordinary `GET` /
`PATCH` / list / key resolution keep excluding soft-deleted rows.

`POST /api/v1/projects/:id/restore` (scope `projects:write`) clears `deletedAt`
on the **existing** row (same id/key). Soft-deleted id/key resolve for this
route only. Already-active is idempotent **200**. Missing → **404**. Ambiguous
soft-deleted key → **409** `project_restore_key_ambiguous`. Live key collision
→ **409** `project_key_exists`. Does **not** revive independently soft-deleted
children. Public agents door proxies the route; core still enforces the key
scope.

#### Codebase project locations (agents)

`GET` / `PATCH /api/v1/projects/:id` expose GitHub + Development + Production.
GitHub / Development / Production apply to `type=codebase`. Project agent
assignment is not stored on the project: Firm webhooks are the source of
truth. The BacksterDEV-era project fields `team`, `leadAgentContactId`, and
`channel` (plus Channel Connect status fields and routes) are removed.

| Field | Shape |
| --- | --- |
| `githubRepository` | `owner/repo` or `null` |
| `development` | `{ kind: "local" \| "server", path, host? }` or `null` — Local is folded into `kind: "local"` |
| `production` | `{ server?, url?, deployMethod?, branch?, path? }` or `null` (at least one field when set) |

`agents` twins via core-replication (roster: id, name, `contact_id`, enabled,
role, sort order, …). **Webhook URL + `webhook_secret_ciphertext` are
stripped on the wire** — omitted columns are not upserted, so each core keeps
its own ciphertext. Secrets are never PowerSynced, never logged, and never
copied to local-core. Owner configures webhooks via Settings → Agents /
`PATCH /api/v1/agents/:id` (`webhookSecret` write-only; responses only expose
`webhookSecretConfigured`).

Canonical path columns: `localPath`, `developmentPath`, `productionPath`.
Structured `development` / `production` keep host/server/url/branch/deploy
metadata; their `.path` fields mirror the path columns. Compat mirrors (still
dual-written): `localWorkingDirectory`, `developmentLocation`,
`productionLocation`. Prefer the canonical path fields on write; legacy names
remain accepted as aliases. See [03-data-model.md](03-data-model.md).

#### `GET /search` (agents)

| Param | Behaviour |
| --- | --- |
| `q` | Required. Documents: ILIKE on title/path/snippet. Tasks: ILIKE on title/description; display key (`QM-38`) or exact task id is preferred on the first page |
| `type` | `project` \| `knowledge` \| `journal` \| `task` (alias `tasks`). Omit for documents only. Unknown → **400** `field: type` |
| `include` | `task` \| `tasks` — when searching documents, also run task search for the same `q` and merge hits ranked by `updatedAt` (capped at `limit`). Document hits appear **only on the first page**; a `cursor` paginates tasks only (OS-76). Invalid with `type=task` |
| `projectId` | Optional filter (id or project key) |
| `status` | Tasks only: comma-separated statuses (OR), or `all`. Omit to hide `completed` / `canceled` / `duplicated` (same default as paginated `GET /tasks`) |
| `limit` | Default 20, max 50 |
| `cursor` | Tasks only: opaque keyset on `(updatedAt desc, id)`. With `include=task`, cursor continues the task side after page 1 |

#### `GET /search?type=task` defaults (OS-81)

Task **text** search without `status` excludes `completed`, `canceled`, and `duplicated`:

- Header `X-BacksterOS-Hint: completed, canceled, duplicated excluded by default; pass status=... to include them`
- Body `appliedDefaults: { excludedStatuses: ["completed","canceled","duplicated"] }`

Pass `status=all` for every known status, or an explicit list (`status=completed`). Exact display-key or task-id lookup on the first page still returns that row even when it is closed (same as `GET /tasks/:id`). `include=task` uses the same default on the task side.

`GET /global-search?mode=tasks` (command palette) does **not** apply this default; it still searches all statuses.

Task results: `{ id, type: "task", key, projectId, status, title, snippet, updatedAt }` plus response `nextCursor` (and `appliedDefaults` when the default exclusion applied).
Document results keep `{ id, type, projectId, path, title, snippet, updatedAt }`.
Prefer **`type=task`** for task text search; `GET /global-search?mode=tasks` remains for mixed command-palette hits.

Identical agent search / document-retrieve lookups within ~15s share an in-memory
result (OS-76). The cache is invalidated on every task or document write in that
workspace (API and replication apply). For several different lookups in one turn prefer:

```http
POST /api/v1/search/batch
{ "queries": [
  { "id": "r1", "kind": "retrieve", "q": "architecture", "budget": 4000, "limit": 5 },
  { "id": "s1", "kind": "search", "q": "OS-76", "type": "task", "limit": 5 },
  { "id": "s2", "kind": "search", "q": "vault", "include": "task", "limit": 5 }
]}
```

Queries run with concurrency 4 (max 10 items). `kind=retrieve` needs `documents:read` as well as
`search:query`. Per-item failures return `{ id, kind, error, field? }` without failing
the whole batch. Malformed JSON → **400**.

### List pagination (agents)

Most collection GETs keep a legacy array shape (`{ projects }`, `{ meetings }`, …)
for existing clients. Opt in to `{ items, nextCursor }` with **`paginated=true`**
(or a `cursor`):

| Param | Behaviour |
| --- | --- |
| `paginated=true` | Response `{ items, nextCursor }`; default `limit=50`, max 200 |
| `limit` | Page size (ignored in legacy mode — see `X-BacksterOS-Hint`) |
| `cursor` | Opaque keyset on `(updatedAt desc, id)`; TTL 10 minutes |
| `updatedSince` | Incremental change feed (ISO instant) |

#### Legacy hard-cap (projects / contacts / organizations / letters / tasks)

Without `paginated=true`, these list routes still return the legacy array key
(`projects`, `contacts`, `organizations`, `letters`, `tasks`) but are **hard-capped
at 200** (same as `LIST_MAX_LIMIT`). When more rows exist the body also includes
`has_more: true` and `limit: 200`, and `X-BacksterOS-Hint` points callers at
`paginated=true` for cursor pages. Prefer **`paginated=true`** (and walk
`nextCursor`) whenever you need a complete set — first-party desktop, mobile,
CLI, and BacksterDEV helpers already do.

`GET /letters/inbox` uses the same hard-cap + `has_more` shape.

`GET /documents` always applies **`limit=100`** when omitted (hint header).
`GET /global-search` rejects unknown `mode` and sets a hint when `limit` is clamped to 100.

Meetings accept `projectId`, `organizationId`, `contactId` (attendee), `status`,
`from`/`to` (on `startAt`), and `q`. List rows omit `transcription` (fetch via
`GET /meetings/:id`).

Unknown filter ids on paginated `GET /tasks` return **400** (not an empty 200).

#### Paginated `GET /tasks` defaults (OS-57)

`GET /api/v1/tasks?paginated=true` (or with a `cursor`) without `status` and
without `updatedSince` **excludes** `completed`, `canceled`, and `duplicated`.
That is intentional for agents listing open work, but the response must not
look complete:

- Header `X-BacksterOS-Hint: completed, canceled, duplicated excluded by default; pass status=... to include them`
- Body `appliedDefaults: { excludedStatuses: ["completed","canceled","duplicated"] }`
- With `includeTotalCount=true`, also `excludedCount` (how many matching rows
  were hidden by that default)

Pass `status=all` for every known status, or an explicit comma list
(e.g. `status=completed,canceled`). Giving `status` or `updatedSince`
suppresses the default, the hint, and `appliedDefaults`.

`waiting` is an **open** status (blocked on someone outside our control — a
client, supplier, or other external person). It is separate from `in_review`
(internal check) and `on_hold` (we are stuck and need help). Paginated lists
keep `waiting` visible by default. Tasks in `waiting` should set
`followUpDate` (same ISO datetime shape as `dueDate`) and preferably a comment
naming who/what we wait on. Create with `status=waiting` requires
`followUpDate`. Chase due rows with:

```http
GET /api/v1/tasks?paginated=true&status=waiting&followUpDate=before:2026-10-23
```

```http
GET  /api/v1/tasks?paginated=true&projectId=OS&includeTotalCount=true
GET  /api/v1/tasks?paginated=true&projectId=OS&status=all
GET  /api/v1/tasks?paginated=true&projectId=OS&status=in_progress
GET  /api/v1/tasks?paginated=true&status=waiting
GET  /api/v1/tasks?paginated=true&support=true   # support tickets (same as /tickets)
```

### Website chat assignee (public)

The website chat widget asks who handles the visitor's chat. No API key: the visitor
proves ownership with their Chatwoot contact key, which core checks with Chatwoot.

| Route | Returns |
| --- | --- |
| `POST /api/v1/public/chat/assignee` | `{ assignee: { name, avatarPath } \| null, people: [{ name, avatarPath }], replies: { [messageId]: index in people } }` |
| `GET /api/v1/public/chat/assignee-photo/:token` | Portal photo, else the personal contact photo (allowed in chat only); encrypted link valid for at most 1 hour |

- Body (JSON, sent as `text/plain` to avoid a CORS preflight): `{ inbox, contactKey, conversationId }`.
- `replies` names the assignee at the moment each reply was sent (`chat_messages.sender_contact_id`). Replies without one keep the Chatwoot sender. Replication never replaces a known sender with an empty one, because the other core stores the same reply from the webhook without it.
- A wrong key and an unknown chat both return the same 404. Never add ids, email or phone to the response.
- Limits: 30 requests/min per chat, 120 ownership checks/min to Chatwoot, and a separate `public-chat` bucket on the agents door.
- `avatarPath` is relative to the host the caller used. Photos need `AVATAR_URL_SIGNING_SECRET`; without it the widget shows initials.

### Support tickets (OS-187)

Tickets are **tasks with `support: true`**, exposed as a first-class agents
resource under `/api/v1/tickets`. Status `waiting` means **waiting on the
client** (`waiting_on_client` is accepted on write as an alias).

```http
GET    /api/v1/tickets
GET    /api/v1/tickets/{id|KEY-number}?include=comments
POST   /api/v1/tickets
       { "title": "…", "status": "waiting_on_client", "followUpDate": "…", "activityActor": "agent" }
PATCH  /api/v1/tickets/{id}
POST   /api/v1/tickets/from-email
       { "inboxId": "…", "threadId": "…", "backfill": true, "activityActor": "agent" }
POST   /api/v1/tickets/{id}/sync-emails
       { "backfill": true }   # import historical mail; idempotent on message id
GET    /api/v1/tickets/{id}/comments?visibility=client_visible|internal|all
POST   /api/v1/tickets/{id}/comments
       { "body": "…", "visibility": "internal", "authorSide": "team", "activityActor": "agent" }
```

**Email timeline:** linked threads (`linkedEmailIds` → `email_threads.id`)
auto-append inbound/outbound AgentMail messages as comments with
`emailMessageId`, `emailDirection`, `emailSender`, real `occurredAt`, and
`authorSide` (`client` | `team`). Sync is **idempotent on (task, message id)**
(including soft-deleted rows) with a deterministic entry id from
workspace + task + message id. Authorship is the mail sender / matched CRM
contact — never the importing agent. Ticket status moves to `triage` only
when a **genuinely new** inbound timeline entry is created (`created: true`)
— never on placeholder/preview-body upgrade or re-poll of the same message id.
Own outbound mail (exact workspace inbox / owner / agent addresses, owned
custom domains — never shared domains like `agentmail.to` / `gmail.com` — or
AgentMail `sent` label) never moves status; direction is always classified by
sender (poll/webhook must not hard-code inbound). Auto-replies and bounces are
skipped for status moves when headers (`Auto-Submitted`, `X-Autoreply`,
`X-Autorespond`, `Precedence`, `Return-Path`) are present on the AgentMail
message. List/poll ingest (OS-188) syncs linked tickets only when the inbound
is newer than `last_processed_inbound_at` (same cursor as email-thread
retriage) and passes the list snapshot so it does not re-fetch whole AgentMail
threads. Backfill sets `importedAt` / `importedByActor` / `importedByContactId`
and uses the original email timestamp.

**Visibility:** Staff/agent keys (CLI, BacksterDEV, Access, agent personas)
default to `all` on `GET /tasks/:id/comments` and `GET /tickets/:id/comments`
when `visibility` is omitted, so internal notes stay visible. They may also
request `?visibility=all|internal|client_visible` explicitly. Ticket/comment/
sync/backfill writes **never send mail** and **never notify the client**
(`sentMail: false` on sync responses). There is no send flag on these
routes — use `/api/v1/email/…` with `email:send` only when you intend to
mail.

**Client portal:** request `?visibility=client_visible` (portal already does).
Mark the portal API key with the `portal` scope so the server refuses
`visibility=all|internal` with 403 even if a caller forgets the query
(also applies to `GET /api/v1/activities?taskId=`). PATCH cannot change
scopes (`updateApiKeySchema` has no `scopes` field) — append `portal` with a
DB update on `api_keys.scopes` or mint a new key; **do not rotate** the live
secret. Rebuild desktop first: **0.2.271 rejects unknown scopes**. Internal
notes never appear. Email timeline rows are `client_visible` (the client
already saw the mail). Portal ticket list remains `GET /tasks?support=true`
filtered by org.

### Write (agents)

```http
PATCH /api/v1/documents/{id}/content
POST  /api/v1/tasks
      Idempotency-Key: <optional unique key>   # 24h Postgres cache; retries return same task
POST  /api/v1/tasks/batch
      { "ids": ["OS-51", "OS-52"], "patch": { "status": "in_review" } }
      → { tasks, results[] }  # unknown refs → results[].ok=false (no upsert)
PATCH /api/v1/tasks/OS-51
POST  /api/v1/tasks/OS-51/comments
      Idempotency-Key: <optional>
      # optional images: [{ data: "<base64>", contentType?, filename?, alt? }] (max 5)
POST  /api/v1/tasks/{id}/images
      Content-Type: image/png   # or image/jpeg|webp|gif — raw bytes, max 10 MB
      X-Filename: screenshot.png
      <raw image bytes>
POST  /api/v1/tasks/{id}/images
      Content-Type: application/json
      { "data": "<base64 or data-URL>", "contentType": "image/png", "filename": "shot.png", "alt": "bug", "commentId": null }
GET   /api/v1/tasks/{id}/images
GET   /api/v1/tasks/{id}/images/{imageId}
POST  /api/v1/tasks/{id}/attachments
      Content-Type: application/pdf   # or image/*, message/rfc822, etc.
      X-Filename: brief.pdf
      <raw file bytes, max 25 MB>
GET   /api/v1/tasks/{id}/attachments
GET   /api/v1/tasks/{id}/attachments/{attachmentId}
GET   /api/v1/tasks/OS-51?include=comments   # last 20 comments + images[] inline
```

**Task description/comment images (OS-90):** JPEG/PNG/WebP/GIF only (byte sniff; SVG rejected). Same `task_images` row + vault/R2 key as desktop paste. Markdown embed: `![alt](/api/v1/tasks/{taskId}/images/{imageId})` — Bearer-auth download, no public URL. `POST`/`PATCH` `/tasks` and `POST`/`PATCH` comments accept `images: [{ data, contentType?, filename?, alt? }]` (max 5) and append markdown. `GET` task returns description-scoped `images[]`; comments include their `images[]`. Metadata twins via core-replication (`task_images`); bytes via shared R2 or peer pull-on-miss.

Task file attachments (any common type: PDF, image, email `.eml`, office docs, …) require `tasks:write` / `tasks:read` and **local-core** for blob put/get (cloud-core returns `503 pdf_requires_local_core`). Metadata lists work from either role.

Every write runs the **unified write pipeline** (storage → Postgres → sync event → Postgres search index / FTS when content changed → realtime).

#### One-call task recipes (OS-64)

Agents should prefer these over separate status + comment / commit-link round trips:

```http
# Status + comment in one call (required for on_hold / canceled / duplicated)
PATCH /api/v1/tasks/OS-51
{ "status": "canceled", "comment": { "body": "Duplicate of OS-40" }, "activityActor": "agent" }
→ task row includes `comment`

# Append commit SHAs without racing replace
PATCH /api/v1/tasks/OS-51
{ "addLinkedCommitShas": ["abc1234"] }
# still supported: linkedCommitShas replaces the full list

# Create on a project by key (+ optional assignee/related contact keys + comment)
POST /api/v1/tasks
Idempotency-Key: create-os-brief-1
{ "title": "…", "projectKey": "OS", "assigneeId": "NC4", "comment": { "body": "…" }, "activityActor": "agent" }

# List / get without a follow-up /projects or /contacts fetch
GET /api/v1/tasks?paginated=true&projectId=OS
→ items include projectKey + assigneeName
GET /api/v1/tasks/OS-51?include=comments
→ task includes projectKey, assigneeName, comments[], images[]

# Attach a screenshot when creating / commenting (agents)
POST /api/v1/tasks
{ "title": "Layout break", "projectKey": "OS", "images": [{ "data": "<base64 png>", "alt": "screenshot" }], "activityActor": "agent" }
POST /api/v1/tasks/OS-51/comments
{ "body": "See screenshot", "images": [{ "data": "<base64 png>" }], "activityActor": "agent" }
```

`linkedCommitShas` on create/update still **replaces** the full list when set. Prefer
`addLinkedCommitShas` / `removeLinkedCommitShas` for agent linking so concurrent
adds both persist (server-side dedupe).

Remon: update the shared agent skill / CLI finish flow to use status+comment and
`addLinkedCommitShas` instead of GET-then-replace.

### Tracked time (agents)

Tracked time is stored only in `time_entries`. The `timer_started` and
`timer_stopped` events in the activity feed are derived from it, so an entry
shows up there by itself and follows later edits and deletes.

```
GET    /api/v1/time-entries       → list time entries
GET    /api/v1/time-entries/summary → summarize time entries
POST   /api/v1/time-entries       → add time afterwards, or start a timer
PATCH  /api/v1/time-entries/{id}
POST   /api/v1/time-entries/{id}/stop
DELETE /api/v1/time-entries/{id}
```

List and summary filters: taskId, entityType, entityId, projectId,
actorContactId, from and to (startedAt, inclusive ISO datetimes).
taskId, projectId and actorContactId accept internal ids or human keys;
entityId also accepts task keys. Filters combine with AND. Lists also accept
openOnly=true (alias open=true), limit (1–200) and cursor; summaries accept groupBy.

To record work that is already done, send one entry with its real times:

```json
{
  "entityType": "task",
  "entityId": "<task id>",
  "startedAt": "2026-12-30T14:33:00.000Z",
  "endedAt": "2026-12-30T15:16:00.000Z",
  "note": "What was done"
}
```

Do not also post timer events for the same work. `POST
/api/v1/tasks/{id}/activities` still accepts `timer_started` / `timer_stopped`
for older clients; it starts or stops the task's one running entry. A stop with
nothing running adds no time.

### Calendar events as tracked time

A Google Calendar event whose meeting has a project gets one time entry
(`entityType: meeting`) once it is over. Cloud-core compares events and entries
every minute: a new time or project on the event updates that same entry, and
deleting the event, declining it or clearing its project removes it. An entry
adjusted or deleted by hand stays that way until the event itself changes.
All-day events, and events with time already tracked on them, are skipped.
Events that ended before 1 January 2027 have `source: import` and are never sent
to an outside tracker.

### Habits as tracked time

Checking off a habit day logs time on that day's task: one entry with
`source: habit`, 15 minutes long, ending at the check-off. It shows in the
journal log and timeline like any other entry. This happens however the day is
checked off: the call below, `PATCH /api/v1/tasks/{id}` with
`status: completed` (what Firm does), or sync.

```
POST /api/v1/habits/{id}/days
```

"I did it at 10:00 and it took 27 minutes":

```json
{
  "dueYmd": "2027-01-02",
  "status": "completed",
  "startedAt": "2027-01-02T10:00:00+01:00",
  "durationSeconds": 1620
}
```

| Field | Meaning |
| --- | --- |
| `dueYmd` | The habit day, today or earlier |
| `status` | `completed` (done) or `canceled` (not done / skipped) |
| `startedAt` | Optional. When it was started |
| `completedAt` | Optional. When it was finished; also becomes the task's `completedAt` |
| `durationSeconds` | Optional. 1 to 86400 |

- Times are ISO 8601 with `Z` or an offset. Any one or two of the three will do;
  what is missing comes from the existing entry, else from the check-off time
  and 15 minutes. All three are fine if they agree.
- `400` when the time ends more than 2 minutes in the future, the start is not
  before the end, it takes more than 24 hours, the three disagree, or times are
  sent with `canceled`. With only `startedAt`, the default 15 minutes count too:
  add `durationSeconds` if it was shorter.
- The entry lands on the day of its times, not on `dueYmd`. When checking off an
  earlier day, send `completedAt` or `startedAt`; otherwise it shows today.

The response is the day's task. Its `habitTimeEntryId` is the entry (null when
there is none); `GET /api/v1/tasks` and `GET /api/v1/tasks/{id}` return it too.

Change the time later by posting the same day again. That updates the same
entry; posting without times leaves it as it is, or makes it again if it was
deleted. Or edit the entry itself, always sending all three so they agree (this
does not change the task's `completedAt`):

```
PATCH /api/v1/time-entries/{habitTimeEntryId}
```

```json
{
  "startedAt": "2027-01-02T09:00:00.000Z",
  "endedAt": "2027-01-02T09:27:00.000Z",
  "durationSeconds": 1620
}
```

Uncheck with `{"dueYmd": "2027-01-02", "status": "canceled"}`, by giving the task
any other status, or by deleting the task. **That removes the entry, also when it
was edited by hand.** Other time on the task stays. Checking off again starts
over with a new 15 minutes.

Habit entries are not sent to an outside time tracker, and `source: habit` cannot
be set through `POST /api/v1/time-entries`. Days checked off before 2 January
2027 have no entry; posting such a day again creates one ending at its
`completedAt`.

### Time sync (BinaryCocoa / Kimai)

A project with `timeSyncProvider` and `timeSyncProjectId` set sends its finished
time entries of a minute or longer to that tracker. The activity comes from the
label: the first label of the task (or meeting) that has `timeSyncActivityId`
itself or on a parent label. Calendar events without one use the
label of their calendar (`agendaPrefs.dockLabels`), then the general one
(`eventLabelId`), both set with `PATCH /api/v1/settings/google-calendar`; last
come the project's labels. Without one the entry waits.
Set it with `PATCH /api/v1/task-labels/{id}`.
Choices come from `GET /api/v1/settings/binarycocoa/time-sync-options`; progress
from `GET /api/v1/projects/{id}/time-sync`. Cloud-core sends once a minute;
edits and deletes follow, and an entry moved to a project without time sync is
removed there. Entries from before the project was linked and
total corrections (`source: adjustment`) are never sent.

### Task agent factory (removed)

The Brief → Build → Verify → Record factory (`task_agent_runs`,
`task_agent_run_checks`, `chat_threads.task_id`, `/tasks/{id}/agent-runs`, and
the `taskAgentRun` webhook field) was removed from the code. The table drop is
deferred: `task_agent_runs`, `task_agent_run_checks` and `chat_threads.task_id`
stay in the database (unused) until a later deploy ships the drop migration, so
a rollback to pre-removal builds keeps working. Existing shell DMs and messages
are kept — the drop migration never deletes `chat_threads` / messages via
`brief_thread_id`. `tasks.agent_chat_id` remains for CA-29 “Start working”
Cursor bindings. Desktop still shows the Select agent panel; starting a run
from a task is unwired (“coming soon”).

Project-room webhooks still include the structured `project` block
(`id`, `key`, `name`). Agent DMs stay on `POST /api/v1/chat/threads` with
`agentId`. A `projectId` open returns an existing project room only.

### Agent-working marker (OS-96)

Business agents (finance, comms, admin) that work tasks through the agents API —
not Development-app coding sessions — can mark themselves as working or
reviewing so desktop and BacksterDEV show the same badge as coding runs, plus
the agent’s name (e.g. “Ralph is working”, “Sander is reviewing”).

This is **orthogonal** to `agentChatId` (Cursor / Development session binding)
and to ephemeral `PUT/DELETE /tasks/:id/agent-presence` heartbeats (TTL-based
coding-run presence). Development coding sessions (control API / Start working)
also set this durable marker with label `Coding agent running` so desktop shows
the same badge when the UI is closed (BDV-53); core still auto-clears it on
`in_review`.

**Fields** (on the task row; also on paginated list items):

| Field | Meaning |
| --- | --- |
| `agentWorkingContactId` | Contact id of the agent persona (e.g. Ralph) |
| `agentWorkingStartedAt` | When the marker was set (server-stamped) |
| `agentWorkingLabel` | Optional chat link / label |
| `agentWorkingKind` | `working` (default) or `reviewing` |
| `agentWorkingContactName` | Display name (response enrichment) |

```http
# Claim as working (agents may only set their own contact unless owner)
PATCH /api/v1/tasks/BF-37
{
  "agentWorkingContactId": "CotMY5Bd6gv7mWOzioLbe",
  "agentWorkingKind": "working",
  "agentWorkingLabel": "Ralph · BF-37"
}

# Reviewer claims while the task is in_review
PATCH /api/v1/tasks/OS-96
{
  "agentWorkingContactId": "<Sander contact id>",
  "agentWorkingKind": "reviewing"
}

# Clear
PATCH /api/v1/tasks/BF-37
{ "agentWorkingContactId": null }
```

When claiming without `agentWorkingKind`, the server defaults to `reviewing` if
status is `in_review`, otherwise `working`.

**Auto-claim:** an agent persona API key (contact-bound, not the workspace
owner) that moves a task to `in_progress` without an explicit marker sets
`agentWorkingContactId` to that key’s contact with kind `working`.

**Auto-clear**

| Transition / event | Effect |
| --- | --- |
| Status → `completed`, `canceled`, `duplicated`, `on_hold` | Clear any marker |
| Status → `in_review` | Clear a `working` marker (hand-off). A `reviewing` marker is kept |
| Status leaves `in_review` (e.g. back to `in_progress`, or complete) | Clear a `reviewing` marker |
| Explicit `agentWorkingContactId: null` | Clear |

**Permission:** agent API keys may only set/clear their own contact. Local shell
and owner-bound API keys may set any contact.

### Auto-review webhook (OS-92)

When a task has `automateCompletion: true` and its status **transitions** to
`in_review` (the agent-done moment), cloud-core POSTs JSON to Sander’s webhook.
No new BacksterOS task is created. Completing the task (`completed`) does **not**
fire the webhook (no loops). Failed agent sessions never reach `in_review`, so
they never fire.

**Per-task field** (default `false`; PATCH `/api/v1/tasks/:id`):

```http
PATCH /api/v1/tasks/OS-92
{ "automateCompletion": true }
```

Tasks also expose `autoReviewDeliveryStatus`: `pending` | `delivered` | `failed`
(outbox may briefly be `sending` while a lease is held; that maps to `pending`
in the API).

**Settings** (secrets encrypted at rest; never logged or returned raw). PATCH and
Send test are owner-only (`local_shell` or a non–contact-bound API key with
`settings:write` — same gate as API key admin). URL must be absolute `https://`
(empty string clears; `http://` only for localhost in development).

```http
GET   /api/v1/settings/auto-review-webhook
PATCH /api/v1/settings/auto-review-webhook
      {
        "url": "https://…",
        "secret": "…",
        "authorizationHeader": "Bearer …",
        "enabled": true
      }
POST  /api/v1/settings/auto-review-webhook/test
```

GET returns masked `secretPreview` / `authorizationHeaderPreview` (last four)
plus `secretConfigured` / `authorizationHeaderConfigured` booleans and recent
failures. Empty string clears a secret field; omit leaves it unchanged. Never
return the full HMAC secret or Authorization header value.

`enabled` must be on and both URL and HMAC secret set, or nothing is enqueued.
The optional Authorization header is the **receiver’s own sender key** (Grok Bot
routine). It is distinct from the HMAC signing secret — never derive one from
the other, and never send the HMAC secret as Authorization.

**Encryption key.** Both cores that store or read secrets must share the same
key material: prefer `BACKSTEROS_SECRET_ENCRYPTION_KEY`, else
`CORE_REPLICATION_SECRET`. In production / cloud role, PATCH refuses to save a
secret or Authorization header if neither is set (no public fallback). Local/dev
may use a built-in fallback only when neither env var is set. HMAC + Authorization
are packed into the existing encrypted ciphertext column (no extra migration).

**Send test.** Allowed on local-role cores (desktop Settings) as a one-shot POST:
the core POSTs first, then inserts a single terminal outbox row (`delivered` or
`failed`). No `pending`/`sending` row is written, so cloud never claims or
re-sends the test. Background delivery workers remain cloud/standalone only.

**Request the receiver should verify**

```http
POST <configured URL>
Content-Type: application/json
Authorization: <optional configured sender key, e.g. Bearer …>
X-BacksterOS-Timestamp: <unix-ms>
X-BacksterOS-Signature: sha256=<hex>
X-BacksterOS-Delivery-Id: <deliveryId>
```

The Grok Bot webhook routine authenticates the sender with its own key via
`Authorization`. HMAC over `` `${timestamp}.${rawBody}` `` (using the separate
signing secret) is the additional integrity and replay check. When the
Authorization header setting is empty, BacksterOS omits the header entirely.
The HMAC signing secret is **never** placed in Authorization.

Receiver checklist:

1. Require the expected Authorization sender key (Grok Bot).
2. Reject if `|nowMs - Number(X-BacksterOS-Timestamp)| > 5 * 60_000` (replay window).
3. Verify HMAC-SHA256 over the UTF-8 string `` `${timestamp}.${rawBody}` `` using
   the **raw request body bytes** (not a re-serialized JSON object).
4. Compare the hex digest to the value after `sha256=` with a timing-safe equals.
5. Dedupe on `deliveryId` (stable across retry attempts of the same outbox row).

Node verification sketch (HMAC only; check Authorization separately):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(req, rawBody, hmacSecret) {
  const ts = req.headers["x-backsteros-timestamp"];
  const sig = String(req.headers["x-backsteros-signature"] ?? "")
    .replace(/^sha256=/i, "")
    .trim();
  if (!ts || Math.abs(Date.now() - Number(ts)) > 5 * 60_000) return false;
  const expected = createHmac("sha256", hmacSecret)
    .update(`${ts}.${rawBody}`)
    .digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sig, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

**JSON body** (`event` is always `task.ready_for_review`):

```json
{
  "event": "task.ready_for_review",
  "taskId": "…",
  "taskKey": "OS-92",
  "title": "…",
  "projectId": "…",
  "projectKey": "OS",
  "projectName": "BacksterOS",
  "assigneeId": "…",
  "assigneeName": "Sander",
  "timestamp": "2026-10-06T12:00:00.000Z",
  "threadId": "<bound agentChatId / Development session>",
  "sessionId": "<live presence session id when known>",
  "commitHashes": ["abc1234"],
  "deliveryId": "…",
  "attempt": 1
}
```

Send-test adds `"test": true` and uses `taskId: "test"`. Ignore those for review.

**Delivery:** written to `auto_review_webhook_deliveries` in the same transaction
as the status change. Only cloud-core (`CORE_REPLICATION_ROLE=cloud`) or a
standalone core (no peer URL/secret) runs the background worker. A local core
with peer configured but an unset role does **not** run the worker (matches
`getCoreReplicationConfig`). Timeout 10 s. 2xx = success. Retry 5xx, timeouts,
and network errors with backoff 1m, 5m, 15m, 1h, 6h (max 6 attempts). Do not
retry other 4xx; 408/429 retry and honour `Retry-After`. Workers claim at most
5 rows with a lease of `limit × 10s + 60s`; finalize/fail only when
`status='sending' AND next_attempt_at` still equals that claim’s lease (stale
finalizers after a re-claim are no-ops). Success activity and the failure
comment are written only by the path that wins the lease. If the webhook is
disabled or the secret cannot be decrypted, the row is marked `failed`. After
the last attempt the delivery is dead: the task shows
`autoReviewDeliveryStatus: failed` and a comment `Auto-review trigger failed`.
A successful delivery records activity `auto_review_requested`
(“Auto-review requested from Sander”).

### OpenAPI

- Generated from ts-rest / Zod contracts in `packages/contracts`
- Published at `/api/v1/openapi.json`
- `packages/api-client` generated for all UI repos

## API key scopes

| Scope | Allows |
| --- | --- |
| `projects:read` / `projects:write` | Project CRUD |
| `tasks:read` / `tasks:write` | Task CRUD + batch + file attachments |
| `documents:read` / `documents:write` | Markdown metadata + content |
| `letters:read` / `letters:write` | Letter metadata + PDF access |
| `organizations:*` / `contacts:*` | CRM orgs/contacts (incl. `GET /contacts/lookup`) |
| `finance:read` / `finance:write` | Bank accounts, categories, transaction list/import/classification |
| `settings:read` / `settings:write` | Integration settings (Access/desktop only — never on agent keys) |
| `chat:read` / `chat:write` | Chatwoot inboxes, conversations, messages, templates |
| `email:read` / `email:send` | AgentMail list/read + compose/send + `POST /email/start` |
| `search:query` | Postgres FTS / ILIKE search (`GET /api/v1/search`) |
| `avatars:*` | Avatar upload/download |
| `carddav` / `tv.today_counts` | Exclusive single-scope doors |
| `applications` | Applications-key marker — mixes with data scopes (not settings); no payment approval |
| `portal` | Client-portal marker — mixes with Access scopes |

Agent persona keys may hold any non-door scope **except** `settings:read` and
`settings:write`. See `agents/README.md` for per-channel start-conversation
examples (email, WhatsApp+template, Instagram, Messenger, Telegram, X, Support).

**Settings are blocked for agents two ways (OS-146):** core returns 403 for
contact-bound (persona) API keys on all `/api/v1/settings/*`, and the public
agents door allowlist also refuses `/api/v1/settings/*`. Older skill text that
only said the proxy “403s settings” was incomplete — update the shared
`backsteros-tasks` / agent skill copy accordingly.

### Shell agent chat webhooks (OS-150 / OS-151)

Settings → API → Agent stores a per-agent HTTPS webhook + write-only secret.
Outbound POSTs use `x-backsteros-webhook-secret` (and `Authorization: Bearer …`)
plus `x-backsteros-delivery-id`. Agents reply with their own API key:

```http
POST /api/v1/chat/threads/{threadId}/messages
```

**Agent reply with choice buttons** (assistant only — optional `choices`):

```json
{
  "body": "Which path should we take?",
  "choices": {
    "prompt": "Continue?",
    "multiSelect": false,
    "options": [
      { "label": "Ship", "value": "ship", "style": "primary" },
      { "label": "Hold", "style": "default" }
    ]
  }
}
```

- `choices.prompt` optional, ≤200 chars.
- `choices.multiSelect` defaults to `false`.
- `choices.options` 2–6 items; `label` 1–60 chars; `value` defaults to `label` (≤500); `style` is `default` | `primary` | `danger`.
- Desktop keeps `body` as the bubble copy and renders buttons below.
- Thread/SSE/webhook message objects may include `choices` and `choicesAnswer` (`null` until answered).

**Agent reply with an approval card** (assistant only — optional `approval`, may sit alongside `choices`):

```json
{
  "body": "Ready when you are.",
  "approval": {
    "title": "Deploy production",
    "kind": "deploy",
    "summary": "Ship commit `abc123` to production.",
    "fields": [
      { "label": "Commit", "value": "abc123" },
      { "label": "Target", "value": "production" }
    ],
    "details": "```diff\n+ health check\n```",
    "approveLabel": "Deploy",
    "rejectLabel": "Hold",
    "destructive": false
  }
}
```

- `approval.title` required, ≤120 chars.
- `approval.kind`: `deploy` | `invoice` | `email` | `payment` | `delete` | `generic` (default `generic`).
- `approval.summary` required, ≤500 chars (markdown-lite; mentions allowed).
- `approval.fields` optional, ≤12; each `label` ≤40, `value` ≤200 (mentions allowed; shown as a key/value grid).
- `approval.details` optional longer markdown / code block, ≤8KB; collapsible on desktop.
- `approval.approveLabel` / `approval.rejectLabel` optional (defaults Approve / Reject), ≤40 chars.
- `approval.destructive` defaults to `false` — when true, Approve uses the danger button style.
- Desktop renders kind icon, title, summary, field grid, collapsible details, Approve / Reject / Reject with note.
- Thread / SSE / webhook message objects may include `approval` and `approvalAnswer` (`null` until answered).
- Locked (answered) state shows decision + time (green approved / red rejected). Typing a later user message greys the unanswered card out like choices.

**Agent reply with a small form** (assistant only — optional `form`):

```json
{
  "body": "A few details please.",
  "form": {
    "title": "Invoice details",
    "description": "Fill these in so I can draft the invoice.",
    "submitLabel": "Send",
    "fields": [
      {
        "name": "amount",
        "label": "Amount",
        "type": "number",
        "required": true,
        "min": 0
      },
      {
        "name": "due_date",
        "label": "Due date",
        "type": "date",
        "required": true
      },
      {
        "name": "currency",
        "label": "Currency",
        "type": "select",
        "required": true,
        "options": [
          { "label": "EUR", "value": "EUR" },
          { "label": "USD", "value": "USD" }
        ]
      },
      {
        "name": "notes",
        "label": "Notes",
        "type": "textarea",
        "placeholder": "Optional notes"
      },
      {
        "name": "rush",
        "label": "Rush",
        "type": "checkbox"
      }
    ]
  }
}
```

- `form.title` required, ≤120 chars.
- `form.description` optional, ≤500 chars (markdown-lite; mentions allowed).
- `form.submitLabel` optional (default Submit), ≤40 chars.
- `form.fields` 1–8; each `name` unique `[a-z0-9_]`, `label` ≤40.
- Field `type`: `text` | `textarea` | `number` | `date` | `select` | `checkbox`.
- `required` defaults to `false`; `placeholder` ≤80; `defaultValue` optional.
- `select` requires 2–12 `{ label, value }` options.
- `number` / `date` may set `min` / `max`.
- Desktop validates client-side; server re-validates (unknown fields, missing required, type/bounds/select) with HTTP **400**.
- Thread / SSE / webhook message objects may include `form` and `formAnswer` (`null` until answered).
- Locked state shows submitted values read-only. Typing a later user message greys unanswered forms out like choices/approval.

**Agent reply with an email draft card** (assistant only — optional `emailDraft`):

Creates a **native BacksterOS Messages draft** (AgentMail) for the From inbox.
The chat card stores a reference (`draftId`) plus body-only content; greeting /
sign-off templates live in codebase/config per sending address and are composed
on preview and send. Later signature changes therefore apply to pending drafts.

```json
{
  "body": "Shall I send this?",
  "emailDraft": {
    "to": ["[@contact:C-12]", "ops@example.com"],
    "cc": ["finance@example.com"],
    "subject": "Invoice INV-9",
    "body": "Please find the invoice attached.",
    "from": "inbox_abc",
    "attachmentIds": ["att_1"],
    "note": "Draft for your review — not sent yet."
  }
}
```

**Agent payload rules (body-only):**

- Agents send **body-only** — do **not** include greeting, salutation, or
  sign-off. The server wraps `header + body + footer` from the From-inbox
  templates and returns a composed `preview` on the stored card so agents can
  verify the letter before Remon sends.
- Example good body: `"Please find the invoice attached."`
- Example bad body: `"Hi Ada,\n\nPlease find…\n\nThanks,\nRemon"` (double
  greeting / sign-off after compose).

**Fields:**

- `emailDraft.to` 1–10 recipients: email, contact UUID / `C-N`, `[@contact:C-N]`, or `{ contactId|email|mention }`. Prefer contacts.
- `cc` / `bcc` optional (≤10 each). Server resolves to `{ email, name?, contactId? }` on post (**400** if unknown / no email).
- `subject` ≤200; `body` ≤20KB (markdown or plain) — **body-only** (no greeting/sign-off).
- `from` optional inbox id (must be an allowed sending inbox); omit → workspace default (**400** if missing/unknown).
- `replyToConversationId` optional — reply in an existing Messages email conversation.
- `attachmentIds` optional — reuse chat thread attachments (validated on the thread).
- `note` optional (≤500) — shown above the card, never sent.

**Response / stored card** (thread, SSE, webhook) includes resolved `emailDraft`:

- `draftId` — Messages draft id (card references this native draft).
- `from` — `{ inboxId, email, displayName? }`.
- `body` — body-only as stored.
- `preview` — `{ greeting, signOff, text }` where `text` is the full composed
  letter (header + body + footer) exactly as it will go out. Agents should
  check `preview.text` after posting.
- `emailDraftResult` — `null` until Remon sends or discards.

Desktop card shows the composed preview (editable body only). Switching From
re-renders header/footer from that inbox’s templates. Edit / Send / Discard;
Send is owner-only (agents get **403** on `/answer`). Locked: Sent (with time +
Messages link) or Discarded. Typing later greys unanswered drafts out.

**Agent reply with a live progress card** (assistant only — optional `progress`):

```json
{
  "body": "Working on the LinkedIn draft…",
  "progress": {
    "title": "Publishing post",
    "state": "running",
    "current": 1,
    "total": 3,
    "detail": "Uploading media",
    "steps": [
      { "label": "Validate", "state": "done" },
      { "label": "Upload", "state": "running" },
      { "label": "Post", "state": "pending" }
    ]
  }
}
```

- `progress.title` required, ≤120 chars.
- `progress.state`: `running` | `succeeded` | `failed` | `canceled`.
- `progress.steps` optional, ≤20; each `label` 1–80 chars; step `state`: `pending` | `running` | `done` | `failed`.
- `progress.current` / `progress.total` optional (bar when both set; `current` ≤ `total`).
- `progress.detail` optional short text ≤200 chars.
- Desktop renders a compact below-bubble card (title, optional bar, steps, elapsed time). Terminal states lock the card.
- Thread / SSE / webhook message objects may include `progress`.

**Agent updates progress in place** (agent API key for that thread only — own assistant messages):

```http
PATCH /api/v1/chat/threads/{threadId}/messages/{messageId}
Content-Type: application/json

{
  "progress": {
    "title": "Publishing post",
    "state": "succeeded",
    "current": 3,
    "total": 3,
    "steps": [
      { "label": "Validate", "state": "done" },
      { "label": "Upload", "state": "done" },
      { "label": "Post", "state": "done" }
    ]
  }
}
```

- Body may also include optional `body` to rewrite the bubble copy.
- At least one of `progress` or `body` is required.
- HTTP **409** when existing progress is already terminal (`succeeded` / `failed` / `canceled`).
- Pushes the updated message over shell SSE (`agent.chat.message`) so desktop replaces the card in place — **does not** fire the outbound `agent.chat.message` webhook (avoids update loops).

**File attachments** (Remon or agent):

```http
POST /api/v1/chat/threads/{threadId}/attachments
X-Filename: notes.pdf
Content-Type: application/pdf

<raw bytes, max 25 MB>
```

```json
{
  "id": "att_…",
  "filename": "notes.pdf",
  "mime": "application/pdf",
  "size": 12345,
  "url": "/api/v1/chat/threads/{threadId}/attachments/att_…",
  "thumbnailUrl": null,
  "kind": "pdf"
}
```

Then reference ids on the message POST (`body` may be empty when attachments are present):

```json
{
  "body": "Here are the files",
  "attachmentIds": ["att_…"],
  "skipLinkPreviews": false
}
```

- Upload stores workspace-scoped blobs (Spaces/R2 under `.backsteros/attachments/chat-…`).
- MIME is sniffed (JPEG/PNG/GIF/WebP → `kind: image`; `%PDF` → `pdf`; else `file`). SVG/HTML/scripts never render inline.
- `GET …/attachments/:id` requires auth; `Content-Disposition` is `inline` for image/pdf, `attachment` otherwise.
- Thread / SSE / webhook message objects may include `attachments[]`.

**Link previews** (server-side only):

- Core extracts up to 5 `http(s)` URLs from `body`, fetches HTML with SSRF guards (block private/loopback/Tailscale/link-local, 5s timeout, 512 KB cap, cached ~1h), and stores `linkPreviews[]` (`url`, `siteName`, `faviconUrl`, `title`, `description`, `imageUrl`).
- Agents may set `skipLinkPreviews: true` on the message POST to opt out.
- Desktop shows preview cards below the bubble; the URL stays clickable in the text.

**Owner answers once** (Access / owner keys only — not agent keys):

```http
POST /api/v1/chat/threads/{threadId}/messages/{messageId}/answer
Content-Type: application/json

{ "values": ["ship"] }
```

Records `choicesAnswer` on the assistant message (HTTP **409** if already answered) **and** creates a normal user message whose `body` is the joined value(s). That user message fires the usual `agent.chat.message` webhook — agents need no new answer logic.

Same endpoint for approval cards:

```http
POST /api/v1/chat/threads/{threadId}/messages/{messageId}/answer
Content-Type: application/json

{ "decision": "approved" }
```

```json
{ "decision": "rejected", "note": "Wrong amount" }
```

Records `approvalAnswer` (`decision`, optional `note`, `answeredAt`; HTTP **409** if already answered) **and** creates a normal user message:

- Approved → `Approved: <title>`
- Rejected → `Rejected: <title>` or `Rejected: <title> — <note>`

That user message fires the usual `agent.chat.message` webhook — agents need no new answer logic.

Same endpoint for form cards:

```http
POST /api/v1/chat/threads/{threadId}/messages/{messageId}/answer
Content-Type: application/json

{
  "values": {
    "amount": 1200,
    "due_date": "2026-11-15",
    "currency": "EUR",
    "notes": "Net 14",
    "rush": false
  }
}
```

Records `formAnswer` (`values`, `answeredAt`; HTTP **409** if already answered) **and** creates a normal user message:

```text
Submitted: Invoice details
Amount: 1200
Due date: 2026-11-15
Currency: EUR
Notes: Net 14
Rush: No
```

That user message fires the usual `agent.chat.message` webhook — agents need no new answer logic. Structured `form` / `formAnswer` also appear on thread, SSE, and webhook context messages.

Same endpoint for email draft cards (owner / Access keys only — agents get **403** and can never send):

```http
POST /api/v1/chat/threads/{threadId}/messages/{messageId}/answer
Content-Type: application/json

{
  "emailAction": "send",
  "edits": {
    "to": ["ada@example.com"],
    "subject": "Invoice INV-9 (revised)",
    "body": "Updated body only — no greeting or sign-off.",
    "from": "inbox_abc"
  }
}
```

Or discard:

```json
{ "emailAction": "discard" }
```

- On **send**, the server applies optional `edits` (body-only) to the native
  Messages draft, composes header + body + footer from the From-inbox templates,
  sends via that draft, records `emailDraftResult` (`action: "sent"`, `sentAt`,
  `conversationId`, `messageId`, `finalTo` / `finalSubject` / `finalBody` =
  composed letter), and posts a user message like `Sent: Invoice INV-9 to Ada`.
- On **discard**, deletes the Messages draft when possible, records
  `action: "discarded"`, and posts `Discarded: <subject>`.
- Already handled → **409**. Send failure leaves the card open (no result
  recorded) so Remon can fix and retry.
- Agents calling this endpoint always get **403** (Send remains owner-only).
- The summary user message fires the usual `agent.chat.message` webhook.
  Structured `emailDraft` / `emailDraftResult` also appear on thread, SSE, and
  webhook context.

**Open a thread** — DM or project room (exactly one):

```http
POST /api/v1/chat/threads
{ "agentId": "…" }
```

```http
POST /api/v1/chat/threads
{ "projectId": "…" }
```

Project rooms are one thread per project (`chat_threads.project_id`). Human
messages route to the agent already bound on that thread. Replies and
`POST …/status` are allowed only for that agent's API key. Opening a project
room with `projectId` returns the existing thread; Core no longer creates a
room when none exists. Missing webhook → a clear **system** notice in
the thread (not a silent drop).

**Human message** (`event` must be matched exactly):

```json
{
  "event": "agent.chat.message",
  "workspaceId": "…",
  "agentId": "…",
  "agentName": "Sander",
  "threadId": "…",
  "replyUrl": "https://agent.backsteros.com/api/v1/chat/threads/{threadId}/messages",
  "message": { "id": "…", "role": "user", "text": "…", "createdAt": "…" },
  "context": [ /* last ~10 messages, oldest → newest; may include choices/choicesAnswer, approval/approvalAnswer, form/formAnswer, emailDraft/emailDraftResult */ ],
  "deliveryId": "…",
  "timestamp": "…",
  "project": {
    "id": "…",
    "key": "OS",
    "name": "BacksterOS"
  }
}
```

`project` is present only for project-room threads. Always reply to the same
`threadId` / `replyUrl` — do **not** mirror into the agent's DM / Grok Bot room.
On hybrid local-core, webhook secrets are not replicated; local forwards
`agent.chat.message` to cloud via
`POST /internal/core-replication/agent-chat-webhook`.

**Reactions (OS-224).** When Remon adds an emoji reaction to a message a bot wrote (`speakerKind` agent, or source `grok_handoff` / `proactive_routine`), Core sends that bot the same `agent.chat.message` envelope with `type: "reaction"`, `emoji`, `action: "added"`, `projectId` and `actor: { key, kind, name }`. `message` is the reacted-to message plus `body` (original text), `source` and `metadata` (`references`, `emailIds`, `emailThreadIds`, `cards`, `mentions`); `message.text` describes the reaction and quotes the body so existing handlers pick it up. Removals and reactions by agents are not forwarded. On shared Firm threads `context` holds only messages between Remon and that bot. Agent replies posted via `replyUrl` to a shared Firm thread (`scope` global or project) are stored like proactive messages (`speakerKind` agent, `source` proactive_routine, `recipientKind` user, unread), wake live clients, and send the Firm chat push.

**Chat environments and handoffs (FIR-6).** `chat_threads.environment` is `production` (default) or `dev`. Callers pick one with the `X-Chat-Environment` header or an `environment` query or body field. Listing, search, unread counts, live events and `POST /api/v1/chat/proactive` are scoped to it, and dev threads send no phone push. Outbound chat webhooks carry `environment`; dev ones also carry `instructions` saying it is a test chat. Firm stores bot handoffs with `POST /api/v1/chat/firm/handoffs`. The bot answers `POST /api/v1/chat/firm/handoffs/{id}/reply` with the one-time `replyToken` and `reply`, without an API key. Firm collects it with `/wait`; when nobody is waiting, Core stores the reply in the thread as `grok_handoff`.

**Settings Test connection** — never treat this as a normal chat turn. Match on
`event == "agent.webhook.test"` only (ignore message text). Payload uses a real
direct (no-project) thread so a welcome reply via `replyUrl` appears in chat:

```json
{
  "event": "agent.webhook.test",
  "testId": "…",
  "workspaceId": "…",
  "agentId": "…",
  "agentName": "Sander",
  "threadId": "…",
  "replyUrl": "https://agent.backsteros.com/api/v1/chat/threads/{threadId}/messages",
  "message": { "id": "…", "role": "user", "text": "…", "createdAt": "…" },
  "context": [ /* prior thread messages + synthetic test message */ ],
  "deliveryId": "…",
  "timestamp": "…",
  "identity": {
    "reportUrl": "https://agent.backsteros.com/api/v1/agents/me",
    "method": "PATCH",
    "body": { "grokbotAgentId": "<your Grok Bot agent id>" }
  }
}
```

```http
POST /api/v1/agents/{agentId}/webhook/test
```

Returns `{ ok, error, deliveryId, threadId, testId }`. Settings marks Connected
on HTTP 2xx from the agent webhook; it may also show Reply received after an
assistant message lands on that thread.

**Agent identity.** On a test, the agent reports its own Grok Bot agent id:

```http
GET   /api/v1/agents/me
PATCH /api/v1/agents/me   { "grokbotAgentId": "…" }
```

Authenticated with the agent's own API key (no settings scope); the key picks
the agent row (`agents.api_key_id`), so an agent can only set its own id.
`grokbot_agent_id` is unique per workspace (409 with `existingAgentId` on a
clash), replicates with the roster, and lets project room members be joined
to agent personas. The owner can also set or clear it via
`PATCH /api/v1/agents/{agentId}`.

### Agent message webhooks (OS-146)

Register push endpoints without settings access:

```http
POST   /api/v1/agent/message-webhooks
GET    /api/v1/agent/message-webhooks
DELETE /api/v1/agent/message-webhooks/{id}
```

Create returns `{ secret }` **once** (HMAC signing key). Deliveries for
`chat.message` / `email.message` (inbound and outbound) use the same
`x-backsteros-signature` / `x-backsteros-timestamp` / `x-backsteros-delivery-id`
headers as auto-review. Prefer webhooks for agents that cannot hold SSE;
otherwise poll `GET /api/v1/chat/conversations?updatedSince=…`.

### Finance (Tier C ledger)

```http
GET    /api/v1/bank-accounts
POST   /api/v1/bank-accounts
GET    /api/v1/bank-accounts/{id}/transactions?q=&month=&cursor=
POST   /api/v1/bank-accounts/{id}/imports   # CSV body + X-Filename
PATCH  /api/v1/transactions/{id}           # classification only
POST   /api/v1/transactions/batch
GET    /api/v1/financial-categories
```

Transactions are **not** PowerSynced. Bank accounts and categories are Tier A.

## Live documents (human + agent)

Open desktop shells subscribe to **local-core** workspace SSE. API agents write to
**cloud-core** (`https://agent.backsteros.com`); cloud nudges the local replica so
open editors refresh without waiting for the periodic tick.

```http
GET /api/v1/workspace/events
```

Authenticated SSE (local-shell or API key) on local-core. Events:

```text
event: workspace.updated
data: { "kind":"document", "entityId":"…", "projectId":null, "reason":"patch", "contentVersion":3, "operation":"upsert" }
```

Flow:

1. Desktop starts `GET /api/v1/workspace/events` on **local-core**
2. Agent writes via API key on **cloud-core** (`https://agent.backsteros.com`):
   - `PATCH /api/v1/documents/{id}/content` (body), or
   - create / update / move / reorder / delete (metadata)
3. Writing core appends `sync_events` + vault twin, then `POST` peer
   `/internal/core-replication/nudge` (Tailscale; ignored if peer offline)
4. Peer pulls vault `.md` when `storage_key` is set (local also pulls
   `sync_events`), heals metadata, and publishes `workspace.updated`
5. Open editor force-GETs `/api/v1/documents/{id}/content` when `contentVersion`
   advances (dirty edit drafts are preserved)
6. Document lists overlay the SSE-fetched metadata row until PowerSync catches up
7. Periodic replication tick (`CORE_REPLICATION_INTERVAL_MS`, default 15s) remains
   the backup if a nudge was missed; post-apply publish covers tick catch-up

Direction: **cloud ↔ local** (agent on cloud wakes the desktop; a vault edit on
local wakes cloud). Local vault `.md` edits (`fs.watch` → metadata heal) also
nudge the peer.

## File-task callback mailbox (Cloud Core)

Development’s **File as BacksterOS task** flow cannot receive Grok Bot POSTs on
localhost. Cloud-core holds a TTL mailbox (30 minutes, not replicated):

```http
POST /api/v1/file-task-callbacks
GET  /api/v1/file-task-callbacks/{requestId}
POST /api/v1/public/file-task-callbacks/{requestId}?token=…
```

BDV (API key, `tasks:write` / `tasks:read`) mints a tokenized `callbackUrl` on
`https://agent.backsteros.com`. The agent POSTs the fixed result JSON to that
URL. Unknown tokens 401; expired rows are pruned.

## Email agent command (Grok Bot / Judith)

Desktop email-thread bottom box wakes one webhook (`email_grok_webhook_*`) with
`kind: "email.agent_command"`. The open email is **context**; the agent classifies
intent from `userPrompt`.

`email_agent_callbacks` is **cloud-only** (not replicated). Callback URLs always
use `https://agent.backsteros.com`. On hybrid local-core, wake + poll forward to
cloud-core over `/internal/core-replication/email-agent-draft*` so Judith can POST
back through the agents door. Simple core-executed intents (OS-94) stay local.

```http
POST /api/v1/email/inboxes/:inboxId/messages/:messageId/agent-draft
GET  /api/v1/email/agent-draft-callbacks/:requestId
POST /api/v1/public/email-agent-callbacks/:requestId?token=…
PATCH /api/v1/email/inboxes/:inboxId/drafts/:draftId
```

**Draft PATCH body (OS-117):** accepts only `body`, `to`, `cc`, and `subject`.
Do not send `text` or `html` — core rebuilds those from `body` plus the
greeting/sign-off shell.

**Wake (core → Judith):** `requestId`, `callbackUrl`, `userPrompt`, inbox/message/thread
ids, `email { from, to, subject, text }`, `language`, optional `currentDraftBody`,
`contactId` (thread contact id or `null`), `linkedTaskKeys` (display keys of tasks
that link to this email thread, e.g. `["OS-45"]` — always an array, empty when none),
`allowedIntents: ["reply_draft","task","calendar","note"]`.

Agents can use `contactId` with
`GET /api/v1/tasks?paginated=true&relatedContactId=<id>`, or open a key from
`linkedTaskKeys` directly.

**Callback (Judith → core)** — echo `requestId` exactly:

| Intent | Body shape | Core side effect |
| --- | --- | --- |
| `reply_draft` | `{ ok, requestId, intent, body }` | Concept reply draft (composer opens) |
| `task` | `{ ok, requestId, intent, task: { title, description?, projectKey?, dueDate? } }` | Creates BacksterOS task |
| `calendar` | `{ ok, requestId, intent, event: { title, start, end, notes? } }` | Creates meeting/agenda event |
| `note` | `{ ok, requestId, intent, message }` | Agent thread comment only |
| failure | `{ ok:false, requestId, error }` | Stored for poll; no side effects |

Legacy `{ ok, requestId, body }` (no `intent`) is treated as `reply_draft`.
External send is never done on this path — human review before send remains.

Repo files outside the vault (e.g. git `docs/*.md`) are not BacksterOS documents and will not appear in the desktop app.

### Conflict policy (v1)

| Situation | Behavior |
| --- | --- |
| User idle / preview, agent writes | Auto-refresh editor content via SSE |
| User typing (dirty draft), agent writes | Keep local draft; do not clobber |
| Both offline | Sync pull / PowerSync catch-up on reconnect |

### Levels of collaboration

| Level | Description | Target |
| --- | --- | --- |
| 1 | Whole-file replace on save | Phase 1 |
| 2 | Live session + version + workspace SSE | Phase 2 (agent + human goal) |
| 3 | CRDT / Yjs character-level | Not v1 |

## PowerSync upload path

Client writes locally → PowerSync queue → `uploadData` → `POST /api/v1/powersync/write` → same domain functions as REST → Postgres → replication back to clients.

**One implementation** of business logic; REST is a thin wrapper for external callers (agents) and for the **sole dual-write exception** below.

### Client write gate

When PowerSync is `ready && connected`, Firm client `*ViaPowerSyncOrApi` helpers skip REST (`shouldSkipRestEntityWrite`).

**Sole REST dual-write exception:** `taskPatchRequiresRestWrite` — `agentInboxApproved: true` only. Stamps Postgres immediately so a racing pull cannot clear the local inbox sign-off before the PowerSync upload ack. Do not add further exceptions; fix upload/replication races instead. See `@backsteros/contracts` `inbox-updated.ts`.

## Circle API reference

Legacy endpoints documented in `~/code/circle.remondevries.com/AGENTS.md` (`/api/v1`, `/api/mobile/v1/sync/*`). BacksterOS unifies mobile and web sync into one protocol.

## Desktop / mobile dual-hydrate (REST + PowerSync) — **deprecated**

> **Revoked as product strategy.** Target is Linear-shaped sync: local SQLite reads, optimistic mutations, server total order — see [`16-linear-shaped-sync.md`](16-linear-shaped-sync.md). Dual-hydrate (`mergeLocalAndApiByUpdatedAt`) is being removed from desktop; do not extend it.

Historical context (why it existed): packaged desktop could report PowerSync `ready` with empty SQLite when the download stream never connected (WKWebView + Tailscale). REST list hydrate filled Projects/Tasks/Inbox from Postgres as a rescue. That rescue is **not** the long-term design.

### Legacy wave table (being retired)

| Wave | Entities | When |
| --- | --- | --- |
| 1 | Tasks, inbox tasks, projects | Immediately on auth — flips `restHydrateSettled` |
| 2 | Documents, areas, orgs, contacts, letters, habits, meetings | `requestIdleCallback` (or timeout fallback) after wave 1 |

Former implementation lived in the removed BacksterOS desktop and Expo apps (ADR-042). Mobile list hydrate is cold-start / offline-only — no REST refetch or field-merge over local rows while PowerSync is connected and SQLite has rows.

### Merge rules (retiring)

- Once SQLite has rows, **local membership and fields win** — no newer-API overlay on Tier A/B lists (`resolveLocalOrApiRows`).
- `preservePendingApiRows` / `mergeLocalWithPendingApiCreates` keep optimistic creates until SQLite-first creates land.
- Column fillers (`fillMissingLinksFromApi`, long text, due dates, …) run on **cold-start rescue only** (`apiFillSourceForColdStart`). Do not add live REST field merges.
- Documents still use a temporary live merge (`mergeLocalDocumentsWithLiveApi` + soft-revalidate) until SSE→local (see [`16-linear-shaped-sync.md`](16-linear-shaped-sync.md)).

### Failure modes

| Local SQLite | REST | UX |
| --- | --- | --- |
| Empty | OK | Lists fill from REST cold-start rescue; `source` may still flip to `powersync` once any watch returns |
| OK | Fail | PowerSync-only |
| Both stale | — | User sees SQLite snapshot; next PowerSync download refreshes |

### Debugging

- `workspace.source` — `"powersync"` once a local tasks watch has rows, else `"empty"`
- `workspace.ready` — PowerSync readiness + local/api entity load + a **5s** `queriesGracePeriodExpired`. `restHydrateSettled` no longer unblocks UI by itself (avoids REST-first flashes).
- Prefer React Profiler on a single task status patch when changing merge or watch code

### Client logic sharing

Mirrored pure helpers (due filters, inbox attention, …) are inventoried in [`docs/14-client-logic-inventory.md`](14-client-logic-inventory.md). Extract to `@backsteros/contracts` — never share visual UI between mobile and desktop.
