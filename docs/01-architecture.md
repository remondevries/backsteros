# Architecture

## System diagram

```
┌─────────────────────────────────────────────────────────────────┐
│                    CLIENTS (outside this repo)                   │
├──────────────────┬──────────────────┬─────────────────────────────┤
│ Firm desktop     │ Firm iOS          │ Agents / portals           │
│ FIR              │ BSH               │ HTTPS + API keys           │
│ API + sync       │ PowerSync         │ REST                       │
└────────┬─────────┴────────┬─────────┴───────────┬─────────────┘
         │                  │                     │
         └──────────────────┼─────────────────────┘
                            │
         ┌──────────────────▼──────────────────┐
         │  backsteros-api                        │
         │  Hono + ts-rest + OpenAPI              │
         │  • REST for portals & AI agents        │
         │  • Sync upload validation              │
         │  • Live document SSE/WebSocket         │
         │  • Search → Postgres FTS / ILIKE       │
         └──────────┬─────────────────────────────┘
                    │
    ┌───────────────▼───┐   ┌────────────────────┐
    │ PowerSync Service │   │ PostgreSQL 17       │
    │ partial sync rules│   │ metadata, sync, FTS │
    └─────────┬─────────┘   └────────┬───────────┘
              │                      │
              └──────────┬───────────┘
                         │
              ┌──────────▼──────────┐
              │ Backblaze B2 or R2  │
              │ PDFs + markdown body│
              └─────────────────────┘
```

## Design principle

> The product is the **data model + sync protocol**. Apps are views on top.

This repo is the core only. Firm desktop (`~/BacksterOS/Projects/FIR/Codebase`) and Firm iOS (`~/BacksterOS/Projects/BSH/Codebase`) are the apps (ADR-042). BacksterDESIGN lives in PEN (ADR-043).

## Two access patterns, one backend

| Pattern | Consumers | Purpose |
| --- | --- | --- |
| **Sync** (PowerSync) | Firm desktop, Firm iOS | Offline, bulk metadata, fast lists |
| **Content API** (OpenAPI REST) | AI agents, portals, scripts | Search, read/write bodies, batch ops |
| **Live channel** (SSE/WS in API) | Open document editors | Human + agent co-editing |

All paths write to the same Postgres rows and object storage keys.

## Repository layout

Single workspace: **`~/BacksterOS/Projects/OS/Codebase/`** (see [STRUCTURE.md](../STRUCTURE.md))

```text
OS/Codebase/
├── docs/                 ← specs
├── core/
│   ├── server/           ← Hono API (local-core + same image as cloud-core)
│   └── packages/         ← contracts, api-client, powersync-schema, cli
└── agents/               ← public HTTPS door (agent.backsteros.com)
```

There is **no** public product web at `backsteros.com/app` anymore (410 Gone).
Day-to-day UI is Firm desktop and Firm iOS. v1 Next code is archived at
`~/code/archive/backsteros-legacy/`.

## What does NOT live in clients

- Business rules (validation, permissions, conflict policy)
- Postgres connections
- Search indexing (`document_search_index` / FTS)
- Object storage credentials
- Sync event ordering

Clients hold: UI state, local SQLite cache (via PowerSync), optional small content cache for open files.

## Hosting (v2 — local computer)

| Component | Host |
| --- | --- |
| `core/server` + PowerSync | Local computer (Docker Compose + `pnpm` processes) |
| PostgreSQL | Docker Postgres (`localhost:5433`) — metadata, sync, and search (FTS / ILIKE) |
| Object / file storage | Local vault path (`BACKSTEROS_VAULT_PATH` / Settings → Storage) |

Cloud-core on the VPS is the always-on twin for agents and the portal. See [13-hybrid-cloud-local-core.md](13-hybrid-cloud-local-core.md).

## Auth model

| Audience | Mechanism |
| --- | --- |
| Human apps | **Clerk** session + device identity for sync |
| AI agents / portals | API keys `sk_live_…` with scopes (`documents:read`, `tasks:write`, …) |

## Write pipeline (all sources)

Every mutation — human sync push, agent REST PATCH, portal batch — must:

1. Update object storage (if body changed)
2. Update Postgres metadata + `version`
3. Append sync event (cursor +1)
4. Upsert Postgres search index (`document_search_index` / FTS) when content changed
5. Emit realtime event for subscribers

See [04-api-and-sync.md](04-api-and-sync.md).
