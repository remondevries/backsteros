# Decisions log (ADR)

Architecture decisions from planning sessions. Status: **Accepted** unless noted.

---

## ADR-001: Thin clients + central API

**Status:** Accepted  
**Context:** Circle monolith causes AI agent confusion and platform branching.  
**Decision:** All business logic in `backsteros-api`; UI repos are clients only.  
**Consequences:** Multiple repos; clear OpenAPI contract required.

---

## ADR-002: PostgreSQL over server SQLite

**Status:** Accepted  
**Context:** Future money, workouts, portals, concurrency.  
**Decision:** Postgres 17 for all metadata and sync events.  
**Alternatives rejected:** SQLite on server (Circle today), Convex document DB.

---

## ADR-003: PowerSync for offline sync

**Status:** Accepted  
**Context:** Need offline iOS, desktop, web with partial sync.  
**Decision:** PowerSync with Postgres backend and sync rules.  
**Alternatives rejected:**
- Convex (no native offline mobile)
- Zero alone (no offline writes)
- ElectricSQL alone (incomplete write path)
- Custom sync only (higher cost; Circle already proved concept)

---

## ADR-004: Expo for mobile (not Tauri iOS)

**Status:** Accepted  
**Context:** Native app, AI agent tooling, avoid Next.js shims.  
**Decision:** Expo + Expo Router + PowerSync RN.  
**Alternatives rejected:** Tauri iOS, Capacitor + web app.

---

## ADR-005: Tauri for desktop (no Node sidecar)

**Status:** Superseded by ADR-019.  
**Context:** User wants native window; M1 memory constraints.  
**Decision:** Tauri 2 loads Vite static build; remote API only.  
**Alternatives rejected:** Electron; Tauri + embedded Next server (Circle pattern).

---

## ADR-006: Vite + React over Next.js for app UI

**Status:** Superseded by ADR-018.
**Context:** Client-only app; no SSR required for main shell.  
**Decision:** Vite + React for `backsteros-app` (product at `/app`).  
**Note:** Ops UI is separate `backsteros-admin` at `/admin` — see ADR-015.
**Note:** Next.js acceptable for separate marketing/SEO site only.

---

## ADR-007: Object storage B2 or R2 (not Postgres blobs)

**Status:** Superseded for v2 local core by ADR-021 (local vault). Remains valid if/when a remote blob backend is needed.  
**Context:** 100+ GB PDFs.  
**Decision:** S3-compatible object storage; Postgres stores keys only.  
**Default pick:** Backblaze B2 for cost; R2 if egress-heavy.

---

## ADR-008: Meilisearch for corpus search

**Status:** Accepted  
**Context:** 1500+ markdown files, agent search, typo tolerance.  
**Decision:** Meilisearch behind API proxy.  
**Alternatives rejected:** Postgres FTS only (weaker UX), client-side scan (too heavy).  
**Superseded:** live search is Postgres FTS.

---

## ADR-009: Hono + ts-rest + OpenAPI for external API

**Status:** Accepted  
**Context:** Portals and AI agents need stable REST + generated clients.  
**Decision:** Custom OpenAPI service alongside PowerSync.  
**Alternatives rejected:** tRPC primary (poor external interop), Convex HTTP only.

---

## ADR-010: Sync tiers A/B/C/D

**Status:** Accepted  
**Context:** Large PDF library must not sync to phones.  
**Decision:** Enforce tiers in PowerSync rules and API design.  
**See:** [03-data-model.md](03-data-model.md)

---

## ADR-011: Reject Convex as primary backend

**Status:** Accepted  
**Context:** User considered Convex for reduced backend burden.  
**Decision:** Not primary — weak offline mobile, document DB, portal friction.  
**Note:** Convex fine for unrelated greenfield web-realtime apps.

---

## ADR-012: Reject Supabase-as-everything (for now)

**Status:** Deferred  
**Context:** Supabase + PowerSync is viable fewer-vendor stack.  
**Decision:** Prefer custom Hono API for OpenAPI control; Supabase Postgres as host option OK.  
**Revisit:** If ops burden too high in Phase 1.

---

## ADR-013: Live document sync Level 2 (not CRDT v1)

**Status:** Accepted  
**Context:** Human + agent on same markdown file.  
**Decision:** Version + SSE subscribe + PATCH; not Yjs/CRDT in v1.

---

## ADR-014: Markdown docs for agent planning

**Status:** Accepted  
**Context:** User asked if markdown is best for agent-readable specs.  
**Decision:** Markdown + `AGENTS.md` + `docs/llms.txt` index (Expo/llms.txt pattern).  
**Alternatives:** Notion export (worse for git), single JSON (harder to edit), specialized tools — unnecessary for git-based agent workflow.

---

## ADR-015: Separate product app and ops admin

**Status:** Accepted  
**Context:** User wants `backsteros.com/app` for tasks/content and `backsteros.com/admin` for logs/sync/API observability — not mixed in one SPA.  
**Decision:** `backsteros-app/` (product) and `backsteros-admin/` (ops); cross-link in nav; shared auth and `api-client`.  
**Consequences:** Separate app and admin deployments; admin Phase 3b after API exposes metrics. The product app deployment and hostname are governed by ADR-018.

---

## ADR-016: Clerk auth + local Docker Postgres

**Status:** Superseded (Neon / cloud Postgres retired — local-only v2)  
**Context:** Phase 1 needed human auth and a Postgres host. Neon was briefly used for early cloud experiments.  
**Decision (current):**
- **Auth:** Clerk for human sessions on desktop / mobile
- **Postgres:** Docker Compose locally (`localhost:5433`) only — no Neon or other cloud Postgres for active work
- **Agent API keys:** Custom `sk_live_…` in Postgres — not Clerk

**Historical:** Neon Free + droplet Kamal were evaluated and later removed from the deploy surface.

**Do not read the Postgres line as the product path (2026-09-19).** Cloud Postgres is the leader. Local Docker Compose is an optional replica, not what desktop needs in order to open. See the ADR-035 addendum and [17-desktop-without-docker.md](17-desktop-without-docker.md). Homebrew Postgres is not the replacement.

---

## ADR-017: API host (local core)

**Status:** Superseded (`service.backsteros.com` cloud API retired)  
**Context:** Early hosting used `service.backsteros.com` because `api.backsteros.com` was unavailable.  
**Decision (current):** API, sync upload, and OpenAPI live on the **local computer** (`http://127.0.0.1:8788`, or Tailscale MagicDNS to that host).  
**Consequences:** Clients and agents target local core; no public cloud API is required for v2.

---

## ADR-018: Standalone Next.js product web app

**Status:** Accepted (hostname amended)
**Context:** The product shell needs first-class web routing, Clerk middleware,
responsive behavior, and deployment independent from marketing and admin. Circle
already provides a proven Next.js shell and interaction model. An earlier draft
used a separate `app.backsteros.com` host without a base path; product URLs are
aligned with ADR-015 (`backsteros.com/app`).

**Decision:**
- Build `backsteros-app` with Next.js 16, React 19, and Tailwind CSS 4.
- Deploy it as a standalone web service at **`https://backsteros.com/app`**.
- Set Next.js `basePath` to `/app` in production (`NEXT_PUBLIC_BASE_PATH=/app`).
  In-app routes stay root-relative (`/projects`, `/tasks`, `/knowledge`); Next
  prefixes them under `/app`. Local `next dev` may omit the base path.
- Canonical URL: `NEXT_PUBLIC_APP_URL=https://backsteros.com/app`.
- Use Clerk's Next.js middleware and sign-in route for human authentication
  (Clerk origins use apex `https://backsteros.com`).
- Keep it responsive web only. Desktop and mobile native clients are separate
  decisions and do not load this Next.js build.
- Keep backend logic, storage, sync services, SQLite, and API routes out of the
  product app, except deployment-facing web endpoints such as `/api/health`
  (publicly `GET /app/api/health`).

**Supersedes:** ADR-006, and the product-host/path portions of ADR-015 and
ADR-017. Supersedes the earlier `app.backsteros.com` host choice in a prior
revision of this ADR. Desktop packaging is governed by ADR-019 (not this ADR).

---

## ADR-019: Desktop = Tauri 2 + Vite/React (near-identical product UI)

**Status:** Accepted  
**Context:** Web product (`backsteros-app`) is Next.js at `backsteros.com/app`
(ADR-018). Desktop must feel native, lightweight on M1, and offline-capable
without Circle’s Tauri + Next Node sidecar. The product UX on desktop should be
**very close or identical** to the web app users already use. Mobile remains a
separate Expo client (ADR-004) — not the same framework as desktop.

**Decision:**
- Build **`backsteros-desktop/`** as **Tauri 2** loading a **Vite + React** SPA
  (static frontend only).
- **Do not** embed, package, or run the Next.js server / standalone build inside
  Tauri. Talk to **local core** (`http://127.0.0.1:8788` or Tailscale) for API,
  sync upload, and content fetch.
- **Do not** use Expo or React Native for desktop; do not use Tauri for iOS.
- Product UI and interaction model should match **`backsteros-app`** as closely
  as practical (same screens, patterns, keyboard flows). Prefer extracting shared
  React UI / helpers into `backsteros-packages/` (or deliberate ports from the
  Next app) so web and desktop stay aligned — without coupling desktop to Next
  middleware, RSC, or App Router Route Handlers.
- **Desktop-first shared UI:** Stabilize `@backsteros/ui` detail/layout views in
  `backsteros-desktop` first. Do not migrate Next onto those shared views until
  desktop polish is solid — web keeps local screen trees in the meantime.
- Auth: Clerk in SPA / Tauri mode (not Next middleware). Same Clerk application
  as web where possible; configure allowed origins for the Tauri / Vite dev hosts.
- Offline: PowerSync **web** SDK + partial sync rules (metadata first; Tier D
  bodies/PDFs on demand). Same performance rules as [07-performance.md](07-performance.md).
- Optional: menu items open `https://backsteros.com/app` or `/admin` in the
  system browser — ops admin is not embedded in the desktop shell v1.

**Alternatives rejected:**
- Second Next.js app or Next sidecar in Tauri (heavy; repeats Circle)
- WebView that only loads `https://backsteros.com/app` as the long-term product
  (weak offline; fights thin-client + PowerSync desktop goals)
- One framework for desktop + mobile (Expo everywhere or Tauri on iOS)

**Consequences:** Three product clients — Next web, Tauri+Vite desktop, Expo
mobile — sharing `contracts` / `api-client` / `powersync-schema`. Shared UI
(`@backsteros/ui`) is **desktop-first** until polish lands; Next keeps local
screens until then. Phase 5 desktop work scaffolds `backsteros-desktop`, not a
fork of the Next deployment pipeline.

**Supersedes:** ADR-005.

---

| ID | Question | Owner |
| --- | --- | --- |
| Q-001 | Domains: product + API host | **Resolved (v2):** local core `127.0.0.1:8788` (+ Tailscale); no cloud API |
| Q-002 | B2 vs R2 after measuring PDF egress | Deferred — v2 uses local vault (ADR-021) |
| Q-003 | Clerk vs Supabase Auth | **Resolved:** Clerk |
| Q-004 | Monorepo vs multi-repo | **Resolved:** single workspace `~/BacksterOS/Projects/OS/Codebase/` with subfolders |
| Q-005 | Self-host PowerSync vs PowerSync Cloud | **Resolved (v2):** self-host Docker PowerSync locally |
| Q-006 | Postgres host | **Resolved (v2):** Docker only — Neon / cloud Postgres retired |
| Q-007 | Desktop client stack | **Resolved:** Tauri 2 + Vite/React (ADR-019); UI near-identical to web |

---

## ADR-020: v2 local-computer core + Expo/Tauri shells

**Status:** Accepted  
**Context:** v1 spread product UI across Next web, Expo, Tauri, admin, and a development console. Day-to-day BacksterOS should run on a **local computer** with Apple shells only (for now), without a shared visual UI between phone and desktop.  
**Decision:**

- **Core** on a **local computer**: `core/server` + Postgres + files + PowerSync
- **Shells:** `mobile/` (Expo, iPhone + iPad adaptive) and `backsteros/` (Tauri + React)
- **Shared packages** under `core/packages/` (contracts, api-client, powersync-schema only)
- **No shared UI** between mobile and desktop; desktop-owned UI may live under `backsteros/packages/ui/`
- **Archive** v1 apps out of the active tree (Next app/admin/development, sync-demo) — reference only  
  *(moved to `~/code/archive/backsteros-legacy/`, 2026-09-09)*
- **Naming:** use “local computer” in docs — not a specific hardware model

**Consequences:** Cleaner root (`core`, `mobile`, `desktop`, `agents`). Client hosting portals / Next product web are out of active v2 scope. Package `@backsteros/api` renamed to `@backsteros/server`.

---

## ADR-021: Local Obsidian-style vault (not DigitalOcean Spaces)

**Status:** Accepted  
**Context:** v2 core runs on a local computer; Spaces credentials and cloud bucket layout no longer fit day-to-day ops.  
**Decision:**

- Store markdown and letter PDFs under a **local vault root** (`BACKSTEROS_VAULT_PATH` or Settings → Storage)
- Auto-create `Journal/`, `Projects/{KEY}/{Codebase,Documents,Updates}/`, `Letters/YYYY/MM/`, `Spaces/` (migrates legacy `Knowledge Base/`)
- Keep Postgres metadata + `storage_key`; clients use API/PowerSync (no bulk Tier C/D sync)
- Avatars and other system blobs under `.backsteros/`

**Supersedes for v2:** ADR-007 cloud-first default. Remote B2/R2 remains an optional future backend.

**File authority:** superseded by ADR-035. The local vault stays the desktop working copy. It is no longer the only copy of markdown or blobs.

---

## ADR-022: Tailscale-trusted agent TUI on iPad

**Status:** Accepted  
**Context:** Desktop codebase tasks show stacked detail + a local Cursor agent PTY. iPad should mirror that layout; the agent binary and working directory live on the local computer.  
**Decision:**

- Keep PTY ownership on the laptop sidecar (`pnpm pty`); do **not** store PTY process ids in core
- Core brokers `GET /api/v1/agent-pty/connection` (`AGENT_PTY_PUBLIC_URL` + `AGENT_PTY_AUTH_TOKEN`)
- Sidecar may bind beyond loopback with `PTY_HOST` + required `PTY_AUTH_TOKEN` for Tailscale shells
- iPad codebase task layout: stacked detail | **native WebSocket** + **Ghostty Metal** (`expo-libghostty`) over Tailscale (create / attach / resume)
- Standard iPad tasks keep content + properties rail; **iPhone agent TUI deferred**
- No shared visual UI with desktop — mobile owns its terminal surface

**Consequences:** Laptop must run core + `pnpm pty` on the tailnet. Public internet PTY exposure remains a non-goal.

---

## ADR-023: Herdr for shared agent TTY (desktop + iPad)

**Status:** Superseded by ADR-025 (agent path)  
**Context:** Custom multi-viewer fan-out on raw `node-pty` could not keep desktop and iPad on one live Cursor Agent conversation. tmux would share a TTY but not agent state.  
**Decision:**

- Keep BacksterOS xterm / Ghostty UIs + Tailscale `pnpm pty` sidecar
- Durable session = **one Herdr agent pane per task** (`herdr agent start backsteros-<taskId> …`)
- Placement: Herdr **workspace** labeled with the project name; **tab** labeled with the task display id (e.g. `LD-2`) — not splits in General
- Viewers attach with **one shared** `herdr agent attach` in the PTY sidecar (fan-out to desktop + iPad WebSockets). Herdr attach is exclusive — a second CLI attach kicks the first off
- Start uses `POST /agent/ensure`
- Bridge Herdr `agent_status` (working / blocked / idle / done) into BacksterOS activity indicators
- Core still syncs only `agentChatId` — not Herdr pane ids
- Invoke Herdr as an **unmodified external binary** (AGPL-3.0); do not vendor/fork into the repo. Revisit commercial licensing if BacksterOS ever wraps Herdr as a hosted multi-tenant product.

**Alternatives rejected:** tmux-only multiplexer; custom byte fan-out; embedding the full Herdr TUI in-app.

**Consequences:** Laptop needs Herdr + `herdr integration install cursor`. Agent sessions require Herdr; shell PTYs remain plain `node-pty`. **Superseded by ADR-025** for agent Chat.

---

## ADR-024: Chat via Cursor ACP; Terminal via Herdr

**Status:** Superseded by ADR-025  
**Context:** Driving the Cursor Agent TUI with PTY/Herdr keystrokes (`agent send` + Enter) is brittle — Cursor CLI has known paste/Enter chunk bugs, and Chat history was not a first-class protocol. T3 Code’s reliable pattern is a structured agent protocol (ACP) under a React chat UI — not hybrid Chat→Herdr typing.  
**Decision:**

- **Chat tab = ACP only** (T3-style): text prompts, streaming, mode, and cancel go through Cursor ACP (`session/prompt`, `session/update`, `session/set_mode` / config mode, `session/cancel`) via `POST /agent/prompt`, `/agent/acp/mode`, `/agent/acp/cancel`
- Chat **never** injects prompts or mode slashes into the Herdr TUI (`herdrSubmitAgentPrompt` / `herdrSwitchAgentMode` are not on the Chat path)
- Mode chip maps UI `build` → ACP `agent`; Ask / Plan / Debug use ACP `set_mode`. Failures surface in Chat (chip rolls back) — no Herdr `/debug` fake
- Live Chat turn chrome is driven by `acp-event` `session-update` / `prompt-complete`; Cursor hooks remain **optional enrichment** for Terminal-originated activity
- Sidecar-started Herdr agents still get `BACKSTEROS_AGENT_*` hook env for Terminal/status; agents missing that env are replaced once so hooks work after `pnpm pty` restart
- Herdr `blocked` → Chat/status **attention** (“needs input in Terminal”); ACP still owns in-Chat permission / ask-question UI when the turn is ACP-driven
- The sidecar **symlinks** `~/.cursor/chats/<md5(cwd)>/<id>` → the ACP store so Terminal `agent --resume <id>` can **view** the same conversation
- **Terminal tab** attaches to Herdr running `agent --resume <id>` as a **viewer** of the shared session; typing in Terminal is optional and not required for Chat
- Tool `session/request_permission` is auto-approved (`allow-once` / `allow-always`) for personal-ops reliability; richer permission UI can come later

**Alternatives rejected:** Hybrid Chat text via Herdr + ACP fallback (previous ADR-024); polish PTY chat injection only; adopt T3/Codex stack wholesale; drop Terminal/Herdr entirely; dual-run ACP + Herdr prompts on every Chat send.

**Consequences:** Prefer Chat for sends — ACP is the agent. **Superseded by ADR-025** (Herdr removed from agent path).

---

## ADR-025: Agent Chat = Cursor ACP + server projection (no Herdr)

**Status:** Superseded for **desktop** (2026-09, BOD-49) — still describes **mobile** ACP Chat + PTY sidecar  
**Supersedes:** ADR-023 (agent path), ADR-024 Terminal/Herdr half  
**Context:** Herdr shared-TTY made Chat leave/return unreliable. Streaming timelines were UI-owned and filtered to the selected task, so background conversations did not project like T3 Code. T3’s solid model is: durable threads + live provider sessions + server-side runtime ingestion; the UI is a disposable viewer.

**Decision (historical / mobile):**

- **Agent Chat is ACP-only** (Cursor `agent acp`): ensure / prompt / mode / cancel / permissions
- **Server projects** ACP `session/update` into `~/.backsteros/agent-chat-transcripts/<chatId>.json` while the turn runs — independent of which task is focused
- **Chat event bus** fans `acp-event` frames to WebSocket subscribers by `taskId`; closing the socket does not stop ACP
- **No Herdr** for agent sessions: remove Herdr ensure/attach/poll from the agent path
- **Reference checkout:** `tmp/t3-code` (gitignored) — prefer matching ProviderService / RuntimeIngestion patterns when fixing agent Chat
- Shell `node-pty` remains for non-agent terminals if needed later

**Desktop product change (BOD-49):** In-app Agent Chat / ACP client was **removed** from `@backsteros/desktop`. Desktop coding agents live in **Grok** (`agents/` → cloud-core) and **BacksterOS (development)** / T3 Code. The PTY sidecar + Hub PTY toggle remain for **mobile** Chat. `agentChatId` stays on tasks for mobile bindings.

**Alternatives rejected:** Keep Herdr as Terminal viewer alongside ACP; hybrid Chat→Herdr typing; full Effect/orchestration port of T3.

**Consequences:** Restart `pnpm pty` after sidecar changes. External `agent --resume <chatId>` may still work via ACP↔CLI session link, but is not required for Chat. iPad shared live TUI via Herdr is retired; iPad should use ACP Chat + transcript sync.

---

## ADR-026: Finance — bank-first CSV import, Tier A/C split

**Status:** Accepted (2026-08)  
**Context:** Large bank CSV histories (ING / AMEX) need a first-class Finance surface without PowerSync-bootstrapping tens of thousands of ledger rows.  
**Decision:**

- Create **bank accounts** first; upload CSV into a specific account
- **Bank accounts + categories = Tier A** (PowerSync); **transactions = Tier C** (paginated REST only)
- Ledger fields append-only / no client delete; classification (`organizationId`, `projectId`, `categoryId`, `notes`) is mutable + batchable
- Built-in dialects only for v1: **ING NL** (`;`, `YYYYMMDD`, Debit/Credit) and **AMEX NL** (`,`, `MM/DD/YYYY`, signed `Bedrag`, unique `Referentie`)
- Dedup: AMEX `externalId`; ING fingerprint hash; idempotent re-import
- Desktop-first: month → week grouping, search/filters, org suggestions, bulk classification

**Consequences:** Charts/budgets/rules deferred. Mobile Finance deferred. No generic column mapper in v1.

---

## ADR-027: Moneybird — personal API token for Finance invoices + bank sync

**Status:** Accepted (2026-08); amended (2026-09) for bank mutations  
**Context:** Finance needs access to Moneybird sales invoices and (later) bank mutations. Community SDKs are incomplete; Apideck adds a third-party proxy. Moneybird documents personal API tokens and OAuth; BacksterOS is a personal local-computer host.  
**Decision:**

- Use a **thin first-party Moneybird REST client** in `core/server` (Bearer token, API v2)
- Store **API token + administration id** in `workspace_integration_secrets` (same pattern as Cursor; not PowerSync)
- Settings → Integrations → **Moneybird**: save token, pick administration, test connection
- Finance → **Invoices** lists sales invoices live via `GET /api/v1/finance/moneybird/invoices` (no local invoice table yet)
- Finance → bank accounts may link a Moneybird **financial account**; `POST /api/v1/bank-accounts/:id/moneybird-sync` ingests mutations into Tier C `financial_transactions` (insert-only by Moneybird mutation id / `external_id`) on view load + manual Sync
- Prefer personal API token with `sales_invoices`, `bank`, and `settings` scopes; OAuth deferred
- Moneybird HTTP calls are serialized via an in-process rate gate (150 req / 5 min)

**Alternatives rejected:** Apideck accounting SDK; `@print-one/moneybird-js` as hard dependency; OAuth-only flow for v1; live-proxy bank ledger without local storage (classification needs local rows).

**Consequences:** Invoice sync/cache into Postgres can come later. Classification (merchant/category) stays local and is not written back to Moneybird bookings in v1.

---

## ADR-028: Finance — transfer/excluded categories omit from cashflow

**Status:** Accepted (2026-08)  
**Context:** Credit-card payoffs appear as a bank debit plus a card payment credit. Treating both as normal income/expense double-counts spend (and inflates income) even though account balances and assets/debt stay correct.  
**Decision:**

- A transaction is **non-cashflow** when its live category has `kind === "transfer"` **or** `listing === "excluded"`
- Income / expense / net / spend-panel / category cashflow breakdowns **omit** those rows
- Account **balances** and **assets/debt** still sum every ledger row
- Uncategorized rows still count as cashflow
- Matched transfer pairs (auto-link bank ↔ card) are **deferred**; users classify payoff legs into a Transfer/Excluded category (e.g. “Creditcard payments”)

**Consequences:** Dashboard and Cash flow become trustworthy after payoff classification. Creating an excluded category alone is not enough without this aggregate rule (and vice versa: the rule needs tagged rows).

---

## ADR-029: Finance — credit-card cashflow polarity on import

**Status:** Accepted (2026-08)  
**Context:** AMEX NL (and similar issuer CSVs) use liability polarity: purchases are positive, payments/refunds are negative. Bank CSVs use cashflow polarity. Mixing them made card spend look like income and card balances look like assets.  
**Decision:**

- When importing into an account with `type === "credit_card"`, negate `amountCents` (and `balanceAfterCents` when present) before insert
- Parser fingerprints stay on **source** polarity so re-imports still dedupe
- One-time SQL migration flips existing credit-card rows (idempotent guards on thank-you payment sign / aggregate balance)
- Transfer/excluded categorization of bank↔card payoffs (ADR-028) remains required for the checking-account leg

**Consequences:** Credit-card purchases count as expenses; payments count as credits that reduce debt; assets/debt charts treat negative card balances as debt.

---

## ADR-030: Finance — category totals net credits against debits

**Status:** Accepted (2026-08)  
**Context:** Shared expenses (e.g. restaurant bill) often have a matching credit when someone pays you back. Showing only gross debits per category made “true spend” (what you actually paid) impossible to read; all-white totals also hid debit vs credit.  
**Decision:**

- Per-category totals use **net-spend polarity**: `sum(-amountCents)` — positive = net outflow, negative = net inflow
- Credits tagged to the same category **reduce** that category’s spend (dinner −€100 + repayment +€40 → €60 Restaurant spend)
- Dashboard Top categories, Categories Spent column / detail hero, spend-panel category list, and cashflow category month stacks follow this rule
- Overall income / expense / net cashflow stay **sign-separated** (not netted into a single bucket); transfer/excluded categories still omit from cashflow (ADR-028)
- UI shows the absolute amount with **debit (red) / credit (green)** coloring (dashboard Top categories, Categories page, spend panel) so net spend vs net income is readable at a glance.

**Consequences:** Category analysis reflects true cost when reimbursements share a category. Users should tag shared-expense repayments on the same category as the original spend. Gross monthly spend headlines (total money out) remain debit-only where that metric is intentional.

---

## ADR-031: CRM Phase 1 — contacts/orgs foundation

**Status:** Accepted (2026-08)  
**Context:** BacksterOS needs Clay/Dex-style personal CRM basics (birthdays, relationships, groups, activity feed) without social OAuth, enrichment, or reach-out automation.  
**Decision:**

- **Birthday:** nullable `contacts.birthday` as full `YYYY-MM-DD` (year required). Yearless birthdays deferred. Calendar shows **virtual** yearly all-day markers derived from the field — not meetings.
- **Relationships:** directed `contact_relationships` edges; UI lists both directions with inverse labels (no duplicate edges). Separate from `GET /contacts/:id/relations` (org/tasks/letters).
- **Groups:** `crm_groups` + polymorphic `crm_group_members` (`contact` | `organization`). Desktop manage/chips on detail; group merged feed deferred (TODO).
- **Activity:** `crm_activities` with `note` (body capped ≤8KB, Tier A) and `meeting` (materialized pointers synced on meeting write/delete). Feed APIs paginate reverse-chronologically; desktop Activity tabs use REST.
- **Scopes:** reuse `contacts:*` / `organizations:*`. Desktop-first; mobile parity TODO.
- **Out of scope:** social connectors, Clay enrichment, auto reach-out tasks.

**Consequences:** Re-run `db:migrate` + `db:powersync-setup` after deploy. Meeting feed rows stay in sync via meeting domain writes.

---

## ADR-032: Contact first + last name

**Status:** Accepted (2026-08)  
**Context:** A single `contacts.name` field blocks last-name-only search and a proper given/family identity header.  
**Decision:**

- Add `first_name` (required) and `last_name` (required, default `''`).
- Migrate existing `name` → `first_name`; keep `name` as the derived display string `trim(first + ' ' + last)` updated on write.
- API create/update accept `firstName` / `lastName` (legacy `name` alone still maps to firstName).
- Search matches `name`, `first_name`, `last_name`, and `email`.

**Consequences:** Clients should edit first/last separately; list labels continue to use display `name`. Re-run migrate + PowerSync setup so Tier A sync includes the new columns.

---

## ADR-033: Contact additional email addresses

**Status:** Accepted (2026-08)  
**Context:** Matching inbound/outbound mail to a contact fails when people use aliases or secondary addresses beyond a single primary `contacts.email`.  
**Decision:**

- Keep `contacts.email` as the primary address.
- Store additional addresses in `contacts.emails` (`jsonb` array of `{ label, address }`, labels `personal` | `work` | `other`, max 20). Column already migrated in `0071_contact_emails.sql` (legacy string entries coerced on read/write).
- Normalize on write (trim, dedupe case-insensitively, drop aliases that match primary). Shared helpers live in `@backsteros/contracts` (`getContactEmailAddresses`, `contactMatchesEmailAddress`, …).
- Desktop contact overview edits primary + additional rows with a label dropdown; email UI search/match uses the full address set.
- The primary address also stores its Personal/Work/Other label inside `emails` (same address as `email`); clients render one unified list with index 0 as primary.

**Consequences:** Re-deploy PowerSync sync-config so clients receive `emails`. Email linking should prefer any matching address, not only primary.

---

## ADR-034: Mapbox — access token for geocode + contact maps

**Status:** Accepted (2026-08)  
**Context:** Contact (and future meeting) locations are free-text address fields with no validation or map. We want autocomplete-quality geocoding later and a map pin now, without putting third-party secrets in PowerSync.  
**Decision:**

- Store the Mapbox access token in `workspace_integration_secrets.mapbox_access_token` (same pattern as Moneybird / Cursor — ADR-027). Settings responses expose only `accessTokenConfigured` + masked preview.
- Thin server client (`mapbox-client.ts`) proxies Geocoding and Static Images; desktop never embeds the token for these calls.
- Persist `contacts.latitude` / `contacts.longitude` (Tier A / PowerSync) when Location details are saved and geocode succeeds; clear when address fields are emptied. Static map PNG is fetched on demand via `GET /api/v1/mapbox/static-map`.
- Settings → Integrations → Mapbox for token save/test. Address autocomplete and meeting locations are deferred; reuse the geocode/place contracts when added.

**Consequences:** Re-run migrate + PowerSync setup so clients receive lat/lng. Prefer a URL-restricted `pk.` token or a server `sk.` token; both work server-side.

---

## ADR-035: Cloud-core center, desktop-owned local-core, R2 files

**Status:** Accepted (2026-09-18). **Addendum 2026-09-19:** product shells sync to cloud PowerSync; local Docker is optional, not required to open desktop. R2 file store is in place. Cloud PowerSync is running on the VPS tailnet (`http://100.75.45.22:8080`). Desktop slice 1 points at it and does not start Docker on launch (`BACKSTEROS_START_LOCAL_REPLICA=1` opts in). iOS cutover is not done. Proof: [17-desktop-without-docker.md](17-desktop-without-docker.md). Ops: [deploy/cloud/README.md](../deploy/cloud/README.md).

**Context:** iOS should work while the MacBook is off. Agents stay outside both product shells (task updates still arrive through the API). Local-core should not need a separate menu-bar app just so the phone can reach the Mac.

**Decision:**

- **Cloud-core is the center.** Workspace rows live in cloud Postgres. API agents and the portal already use this host.
- **Local-core is the Mac workstation replica**, not a second source of truth. It applies cloud ordered deltas (see [16-linear-shaped-sync.md](16-linear-shaped-sync.md)). Its lifecycle belongs to the **desktop app**. The Hub is current ops, not the target. iOS must not depend on it.
- **iOS is a client of cloud-core**, not a core. It syncs through PowerSync against **cloud** Postgres. It does not run a server and does not talk to the Mac for day-to-day work.
- **PowerSync runs beside each Postgres a shell syncs with.** Cloud PowerSync for iOS (new). Local PowerSync for desktop (already in Docker). The two services do not sync with each other. Cloud ↔ local Postgres replication is the bridge.
- **R2 is the shared file store** for markdown and for bytes that are Mac-only today: letter PDFs, task attachments, avatars, space covers, and other `.backsteros` blobs. Postgres keeps metadata + `storage_key` only. Use a **private** BacksterOS bucket. Do not reuse the public WordPress bucket `ld-wp-media`.
- **Desktop keeps a local working copy** of those files (the existing vault layout) and syncs changes. Opening an area must not re-download every markdown from R2. The phone may fetch a file when it opens it.
- **Auth:** cloud-core rejects the `local` shell token. iOS needs a real cloud owner credential.
- **Agents** are not started from desktop or iOS. Seeing an agent work is a task/presence update, not an in-app agent process. PTY stays off the iOS critical path.

**Consequences:** Lift cloud `pdf_requires_local_core` once bytes are on R2. Deploy PowerSync next to cloud Postgres. Point the iOS app at cloud-core only. Desktop may start Docker + local API + local PowerSync itself. Markdown sync moves from the VPS vault twin to R2; the Mac folder remains the fast copy.

The sentence “Desktop may start Docker + local API + local PowerSync itself” is superseded by the addendum below. The fourth decision bullet (“PowerSync runs beside each Postgres a shell syncs with”) is amended the same way. “Lifecycle belongs to the desktop app” means the optional replica is not a second product core — it does **not** mean opening desktop starts Docker.

### Addendum (2026-09-19): Docker is not the default

Product shells (desktop first, iOS at cutover) already keep a PowerSync **client** SQLite. That client syncs to **one** cloud PowerSync beside cloud Postgres. Desktop does not need its own PowerSync service, Postgres, or Mongo on the Mac in order to open.

`docker-compose.yml` (Postgres 17 + Mongo replica set + local PowerSync) stays as an **optional replica** for development and power users. Hub, or an explicit flag, starts it. Opening the desktop app must not. While the product shell is a cloud client, that replica must not be a second writer.

The desktop working-copy path is machine-local (`localStorage` or `VITE_BACKSTEROS_VAULT_PATH`). It is not read from cloud-core settings and not replicated (`vaultPath` stays denylisted). iOS cutover is deferred.

This does not replace the rest of this ADR. Cloud-core remains the center. R2 remains the shared file store. The Mac vault remains the desktop working copy. Agents stay on the door. PTY stays on the Mac. Tier C/D stays out of client SQLite. Running Postgres via Homebrew is not a substitute: PowerSync’s service (and its bucket store) is the hard part, and that service belongs next to **cloud** Postgres for product shells.

Boot graph, gaps, risks, and the first implementation slice: [17-desktop-without-docker.md](17-desktop-without-docker.md).

**Does not change:** Tier rules (no bulk PDF or full bodies in client SQLite). WordPress media stays on `ld-wp-media`.

---

## ADR-036: Social adapter layer + Zernio owned-account provider

**Status:** Accepted (2026-10-07)  
**Context:** We need publishing, comments, DMs, and analytics for owned social accounts. Zernio is the chosen backend (DOC-1683), but it is a small, fast-changing vendor. The rest of BacksterOS must not couple to its payloads or routes.  
**Decision:**

- Put a vendor-agnostic adapter layer in `core/server/src/social/`:
  - `OwnedAccountAdapter` — act as yourself (publish / schedule / edit / delete, comments, optional messaging, analytics, webhook verify/translate).
  - `PublicFeedAdapter` — watch others (later; e.g. official X API).
  - Normalized types: `SocialAccount`, `SocialPost`, `SocialComment`, `SocialConversation`, `SocialMessage`, plus per-account `SocialCapabilities` flags. UI reads flags; it never hard-codes platform rules.
- First implementation: `ZernioOwnedAccountAdapter` under `core/server/src/social/providers/zernio/`. Vendor HTTP, OpenAPI shapes, HMAC webhooks (`X-Zernio-Signature` / `X-Zernio-Event-Id`), and rate limits stay inside that module. Callers use only the adapter interface.
- **Template integrations mirrored:** Mapbox (settings + `workspace_integration_secrets`) and AgentMail (webhook verify, dedupe, public ingest path).
- Secrets: `zernio_api_key`, `zernio_profile_id`, webhook id/secret/url, analytics cursor on `workspace_integration_secrets` (never PowerSync to clients).
- Storage: `social_*` tables are **Tier C** (server-primary, paginated REST later); media URLs are Tier D pointers. Webhook event ids live in `social_webhook_events` for idempotency. Ack webhooks fast; process in a background job.
- One Zernio profile per workspace. Headless connect/disconnect from Settings → Integrations → Social. Platforms per DOC-1683 (Pinterest out; YouTube publish manual).
- Isolation: unit test fails if `ZernioClient` / `zernio.com` / provider imports leak outside `providers/zernio` (except `app/social-routes.ts` wiring).

**Consequences:** Composer/calendar/inbox/Support tickets stay later build-plan steps. Poll fallback required for X DMs (`dmWebhooks=false`). Dashboards read `social_analytics_snapshots`, not live Zernio.

---

## ADR-037: Google Calendar → read-only agenda ingest

**Status:** Accepted (2026-10-08) — OS-104  
**Context:** Desktop agenda/calendar already shows BacksterOS `meetings`, timed tasks, and virtual birthday markers. Meetings that live only in Google Calendar never appear. The original ask mentioned WebDAV; calendar sync is CalDAV, but the first product need is **Google Calendar** (what we use today). ICS feeds and generic CalDAV stay later.

**Product tension:** A BacksterOS `meeting` is a rich CRM entity (status, attendees, portal invite/reminder, transcription, project/org links). Dumping every Google event into `meetings` would pollute CRM activity and portal email actions. Birthdays already set the pattern for **display-only calendar markers**.

**Decision:**

1. **v1 = Google Calendar API, read-only**, into the agenda — not bidirectional sync and not “promote every remote event to a meeting.”
2. Store synced events in `external_calendar_events` keyed by `(workspace_id, provider, calendar_id, external_id)` — **not** as `meetings`. Render on the grid like birthdays (`editable: false`), visually distinct.
3. OAuth client id/secret + refresh/access tokens live in `workspace_integration_secrets` (Moneybird / Mapbox pattern). Settings → Integrations → **Google Calendar**. Scopes: `calendar.readonly` + `calendar.events` (event write for Convert to Event title/time sync).
4. Thin Google Calendar HTTP client in `core/server` (no `googleapis` dependency). Sync on demand (Settings + calendar page open) over a rolling window; tokens never go to PowerSync / client SQLite.
5. Desktop loads events via REST (`GET /api/v1/external-calendar-events`) and merges into the FullCalendar feed. PowerSync publication deferred.
6. **Push notifications (cloud-owned):** Only **cloud-core** (`CORE_REPLICATION_ROLE=cloud`) registers/renews `events.watch` channels. Webhook base is `GOOGLE_CALENDAR_WEBHOOK_BASE_URL` (prefer `https://agent.backsteros.com`); on cloud, code falls back to that door when unset. Local-core (`CORE_REPLICATION_ROLE=local`) still pulls the rolling window on manual Sync / calendar-open but **never** creates watches (avoids competing Mac Tailscale channels Google cannot reach). On `exists`, cloud re-syncs the window. Channels renew when under 24h remain, or when stored `address` mismatches the current webhook URL (clean takeover of Mac-era channels). Cloud also runs a periodic window sync (`GOOGLE_CALENDAR_SYNC_INTERVAL_MINUTES`, default **60** as a safety net behind push webhooks, `0` = off) so renewals do not depend on opening the desktop calendar. Manual Sync / calendar-open remain.
7. **Google is schedule SoR (overlay model):** optional 1:1 link `meetings.external_calendar_event_id`. Title/start/end/location always come from the Google event (denormalized onto the meeting on sync/ensure). Meeting patches do **not** push schedule back to Google. Backster owns enrichment only: notes, project, attendees, status, transcription, etc.
8. **Lazy ensure (no Convert button):** `POST /api/v1/external-calendar-events/:id/ensure-meeting` gets or creates the meeting shell on first enrich. Clients should call this when the user sets a Backster-owned field — not for every Google event by default.
9. **Backster-first → Google (optional):** `POST /api/v1/meetings/:id/sync-google-calendar` still creates a Google event for an *unlinked* Backster meeting and sets the link. Already-linked meetings are a no-op (no schedule re-push).
10. **Editing from a shell (Jan 2027):** `POST /api/v1/external-calendar-events` creates an event in Google and stores it. `PATCH …/:id` also takes `selfResponseStatus` (the organizer is mailed), `recurrence` (null stops repeating) and `recurrenceUpdateScope` (`this` / `following` / `series`). A repeating event is stored as its occurrences, never as its master. Google gives moved occurrences new ids, so the linked meetings (notes, project, hours) move along to the matching occurrence.
11. **Out of scope:** CalDAV/ICS providers, auto-create a meeting for every remote event, portal free/busy, bidirectional schedule dual-write.

**Later:** ICS/CalDAV; portal free/busy; attendee-email suggestions.

**Alternatives rejected:** ICS-first; CalDAV-first; treating every remote event as a `meeting`; client-side Google OAuth only in Tauri without core token storage; bidirectional title/schedule dual-write (removed after overlay model).

---

## ADR-038: CardDAV address book on cloud-core (iOS Contacts)

**Status:** Accepted (2026-10-21)  
**Context:** Move away from Google Contacts. iOS Contacts speaks CardDAV. BacksterOS already owns contacts in Postgres (cloud-core + local replica). A separate Baïkal/Radicale store would create a second system of record.

**Decision:**

1. **CardDAV protocol adapter in cloud-core** (`core/server` routes under `/dav/` + `/.well-known/carddav`) — not a separate DAV product.
2. **Public host:** `https://contacts.backsteros.com` → Caddy on lemodesign → cloud-core `:8788`.
3. **Auth:** dedicated `sk_live_…` API key with scope **`carddav`** only. iOS uses HTTP Basic (username `backsteros`; password = the secret). No anonymous PROPFIND.
4. **Contents:** two address books under `/dav/` — **Contacts** (`/dav/contacts/`, people) and **Organizations** (`/dav/organizations/`, Apple company cards with `X-ABShowAs:COMPANY`). All non-deleted workspace rows.
5. **Sync:** bidirectional; **last-write-wins** (`updated_at` / existing write + sync pipeline). Stable vCard `UID` = `contacts.id` or `organizations.id`.
6. **Avatar:** contact personal photo (`entityType=contact`); org cards use the same organization avatar as the REST API (`entityType=organization`). Never portal avatar.
7. **v1 out of scope:** CalDAV/calendar, group-filtered books, Google Contacts import tooling, serving CardDAV from local-core.

**Consequences:** Create a CardDAV key in Settings → API keys with only `carddav`. Desktop/mobile keep using REST/PowerSync; iPhone edits replicate via core replication like any other contact write.

**Alternatives rejected:** Radicale/Baïkal as the address book; syncing portal avatars; CalDAV in the same cut.

---

## ADR-039: Brandfetch — workspace integration for org logos

**Status:** Accepted (2026-10-22)  
**Context:** Org company cards on CardDAV need stored logos. Brandfetch Logo CDN is display-only (hotlink); Brand API downloads need a secret. Wiring that secret only via cloud-core compose env diverged from Moneybird / Mapbox / GitHub.  
**Decision:**

- Store the Brand API key in `workspace_integration_secrets.brandfetch_api_key` (never PowerSync). Settings → Integrations → **Brandfetch** for save / clear / test.
- Runtime hydrate (`ensureOrganizationLogoFromBrandfetch`, CardDAV single-card GET, hydrate script) resolves the key via workspace secrets, then optional `BRANDFETCH_API_KEY` env bootstrap (same pattern as `GITHUB_API_TOKEN`).
- Persist downloaded bytes with `putAvatar` → `organizations.avatar_storage_key`. Clearing the integration key does not delete already-stored avatars.
- Desktop CDN client id (`VITE_BRANDFETCH_CLIENT_ID`) stays a public display hotlink — not a server secret.

**Consequences:** Prefer saving the key in Settings so twin replication carries it to local-core. Compose env remains a temporary bootstrap only.

---

## ADR-040: Chatwoot → Communication Chat (native agent inbox)

**Status:** Accepted (2026-10-22)  
**Context:** client.lemo-design.com uses Chatwoot (`support-api.lemo-design.com`) for the website widget. Agents should list threads, reply, and get notified inside BacksterOS Communication → Chat without logging into Chatwoot. WhatsApp stays out of scope for v1.

**Decision:**

1. Keep the visitor widget on Chatwoot. BacksterOS is the agent inbox only.
2. Store User Access Token + base URL + account id + webhook HMAC secret in `workspace_integration_secrets` (never PowerSync). Settings → Integrations → **Chatwoot**.
3. Mirror conversations/messages into Tier C tables `chat_conversations` / `chat_messages` (+ `chat_webhook_events` for delivery dedupe). Desktop loads via REST; no bulk PowerSync of chat bodies.
4. Ingest via signed account webhooks (`POST /api/v1/webhooks/chatwoot`, `X-Chatwoot-Signature` = HMAC-SHA256 of `{timestamp}.{raw_body}`). Bootstrap/open sync via Platform API pull. Replies and resolve proxy through Chatwoot Platform API.
5. Live updates: in-process `chat.updated` fan-out → `GET /api/v1/chat/events` SSE (AgentMail pattern). Desktop may show native notifications on incoming messages.
6. v1 channel filter: website / web widget inboxes only when channel type is known; WhatsApp and API inboxes skipped on bootstrap.

**Out of scope for v1:** WhatsApp; Chatwoot admin embed; mobile chat UI; auto CRM contact create from chat contacts.

**Alternatives rejected:** Embedding Chatwoot admin in desktop; syncing chat via PowerSync; using AgentMail-style for website chat.

---

## ADR-041: bunq — sandbox-only read-only bank connection (OS-166)

**Status:** Accepted (2026-11-06)  
**Context:** Remon has a personal bunq Pro account and wants a BacksterOS bank connection. Official bunq docs state a personal API key grants full account access (not a read-only OAuth scope). Live credentials, payments, account/card mutations, and public callback exposure are out of scope for the first pass.

**Decision:**

1. Add a thin first-party bunq HTTP client in `core/server` (`lib/bunq-client.ts`) that talks **only** to `https://public-api.sandbox.bunq.com/v1/`. Construction and every request hard-refuse `api.bunq.com`.
2. Accept **sandbox API keys only** (`sandbox_` prefix). Never read or use `BUNQ_PERSONAL_API_KEY` or any production key. Prefer generating a sandbox person user via official `POST /sandbox-user-person` when agents need a key.
3. Auth follows the official installation → device-server → session-server sequence with RSA request signing. Session tokens are refreshed; installation tokens persist. `permitted_ips` must be explicit egress IPs — wildcards (`*`) are rejected.
4. Store secrets + durable non-secret connection state on `workspace_integration_secrets` (Moneybird / Mapbox pattern; never PowerSync): API key, signing private key PEM, installation/session tokens, server public key, device/user ids, permitted IPs, last connected at. Settings responses expose configured/masked previews only.
5. Expose Settings routes (`GET/PATCH /api/v1/settings/bunq`, test, connect, sandbox-user) and read-only Finance live-proxy routes (`GET /api/v1/finance/bunq/accounts`, `…/payments`). No payment creation, draft payments, card/account mutations, or ingest into Moneybird / local ledger in this pass.
6. Ralph owns later finance consumption (e.g. reconciliation). Remon decides host egress IPs, whether to enable a later reviewed production/read path, and whether callbacks are wanted.

**Live-credential handoff (not in this pass):**

- Remon must explicitly approve production use, provide a secret via a secure channel (never chat / task comments / git), and review permitted egress IPs for the host that will call bunq (inbound IP ≠ outbound IP for `agent.backsteros.com`).
- Document that a personal key is **not** a safe read-only credential even if BacksterOS only calls read endpoints.
- Production signing, token storage, and any callback URL require a separate reviewed change; do not flip the sandbox hard-gate without that review.

**Alternatives rejected:** Archived bunq SDKs as hard deps; OAuth-as-read-only; Ponto / Moneybird as the bunq pipe; storing secrets in env-only when workspace_integration_secrets already exists; `permitted_ips: ["*"]`; live API testing in OS-166.

---

## ADR-041 addendum: Ralph payment proposals with Remon approval (OS-167)

**Status:** Accepted (2026-11-06)  
**Context:** After OS-166 read-only live bunq, Remon wants Ralph to propose normal personal transfers using the existing workspace bunq key (no Ralph-specific key), with mandatory in-chat Remon approval before any outgoing payment.

**Decision:**

1. Add server-only `bunq_payment_proposals` (migration `0200`, never PowerSync). Ralph creates proposals via `POST /api/v1/finance/bunq/payment-proposals` after agent API-key → `agents.api_key_id` mapping, then stable `BUNQ_PAYMENT_PROPOSAL_AGENT_ID` match (not renameable display name).
2. Canonical SHA-256 proposal hash covers recipient, IBAN, amount, currency, memo, and source monetary account. Remon **Approve & Pay** (chat `kind=payment` card and/or `…/approve`) must present the exact server hash; mismatch/tampering is refused. Confirmation card shows the **full canonical IBAN**. Approvals are one-time (`consumed_at`) with TTL, `FOR UPDATE` locks, and idempotent create. Approved amount may not exceed proposed. Approved+consumed does not allow free retry; modified payment data requires a new proposal/hash.
3. Only authenticated workspace owner Remon may approve/reject; agent persona keys always 403. No auto/background approval. Execute is a narrowly validated single `POST …/payment` on the bunq client (`allowPaymentWrites`); drafts/schedule/bulk/card/mandate/webhook/account mutations stay refused.
4. **Idempotency (bunq docs):** use official `X-Bunq-Client-Idempotency-Key` (server UUID persisted as `bunq_idempotency_key`, tied to the proposal hash). `X-Bunq-Client-Request-Id` is unique per attempt and is **not** idempotent. Same key may be reused only for the identical payment payload/hash. Timeout / 5xx / lost response / DB-update-after-accept → `needs_reconciliation` (never assume no payment; no auto-retry; no new key until Remon acknowledges and gives a fresh one-use Approve & Pay).
5. Feature default OFF (`BUNQ_PAYMENT_PROPOSALS_ENABLED`). Live production payment HTTP additionally requires `BUNQ_ALLOW_LIVE_PAYMENT_WRITES` and is hard-refused when `NODE_ENV=test`. Tests use unit/mocks (+ integration with mocked bunq) — never call live payment endpoints from the suite. OS-166 read-only sync/list paths stay on the read-only client.
6. Ralph transaction visibility remains BacksterOS finance bunq views / personal bank sync — not Moneybird.

**Out of scope for this pass:** Desktop UI polish beyond API + chat approval payload; push/deploy; IP allowlist or key rotation.

---

## ADR-041 addendum: explicit Remon reconciliation ack (OS-169)

**Status:** Accepted (2026-11-06)  
**Context:** Chat Approve & Pay auto-set `acknowledgeUnknownOutcome=true` whenever status was `needs_reconciliation`, bypassing the finance-API gate that requires an explicit unknown-outcome acknowledgment.

**Decision:**

1. Persist Remon’s reconciliation ack on `bunq_payment_proposals.unknown_outcome_acknowledged_at` (migration `0201`). Cleared whenever the proposal re-enters `needs_reconciliation`.
2. Dedicated Remon-only endpoint `POST …/acknowledge-unknown-outcome` records the ack (optional `confirmPaymentAlreadyExists` marks `executed` when a bunq payment id is already known — never resubmits). Personas/agent keys stay 403.
3. Retry / Approve & Pay for `needs_reconciliation` requires **both** the persisted ack **and** finance REST `acknowledgeUnknownOutcome=true`. Chat never invents the flag from Approve alone — it only forwards true after a prior dedicated ack.
4. Chat UX shows UNKNOWN copy + checkbox (“I checked / reconciled this payment in Bunq”, SIMULATION suffix when simulating); “Retry payment” stays disabled until ack. Linked chat cards stay unanswered after unknown outcome so Remon can ack + retry on the same card.

---



## ADR-042: BacksterOS is core only; client apps move to Firm

**Status:** Accepted (2026-12-27)  
**Context:** Firm desktop (`remondevries/firm`, `~/BacksterOS/Projects/FIR/Codebase`) and Firm iOS (`remondevries/firm-ios`, `~/BacksterOS/Projects/BSH/Codebase`) now cover what the BacksterOS shells did, and Firm iOS replaces the BacksterOS Expo app on the iPhone.

**Decision:**

1. Remove the BacksterOS Expo app (`mobile/`, `@backsteros/mobile`) and the Tauri desktop app (`backsteros/`, `@backsteros/desktop`) from this repo, with the desktop CI job and `desktop-release.yml`.
2. Keep `@backsteros/ui`, which BacksterDESIGN uses: it moves from `backsteros/packages/ui` to `core/packages/ui`.
3. BacksterOS is the core: `core/server`, `core/packages/*`, local-core LaunchAgent, cloud-core, `agents/`. Firm reaches it over the API (Tailscale).
4. `scripts/dev-server.sh` runs the core API only (it no longer starts the desktop web UI).
5. Remove BacksterDEV (`backsterdev/`, the nested T3 Code agent console); it is no longer used. API keys named BacksterDEV in core data and tests are unaffected.

**Consequences:** Docs that describe the Expo or Tauri shells (05, 07, 12, 13, 14, 15, 17) are history for those parts. The PTY sidecar that lived in the desktop app is gone with it; core's `/api/v1/agent-pty/connection` stays and reports unavailable until a sidecar is configured.

---

## ADR-043: BacksterDESIGN moves to project PEN

**Status:** Accepted (2026-12-27)  
**Context:** After ADR-042 this repo is core only. The Penpot fork (`backsterdesign/`), its Tauri shell, React bridge, `@backsteros/ui`, and the `@backsteros/design` shim were the remaining non-core product tree. Project **PEN** (“Design (Penpot)”) already pointed at `~/BacksterOS/Projects/PEN/Codebase/`, which was empty.

**Decision:**

1. Move `backsterdesign/`, `core/packages/ui`, `tooling/design/`, and the `@pierre/diffs` patch to `~/BacksterOS/Projects/PEN/Codebase/`.
2. Keep core integration here: `penpotProjectId` / file / page / object fields, CORS for the Design devenv, and this spec (`docs/19-penpot-integration.md`).
3. PEN consumes `@backsteros/contracts` from the sibling OS checkout (`file:` dependency). Override with `BACKSTEROS_CORE_ROOT` if needed.

**Consequences:** This workspace no longer builds `@backsteros/ui` or starts the Penpot devenv. Design work happens in PEN.

---
