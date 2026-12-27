# BacksterOS — folder structure

Single workspace: **`~/BacksterOS/Projects/OS/Codebase/`** (branch `production`)

```text
~/BacksterOS/Projects/OS/Codebase/
├── AGENTS.md
├── README.md
├── STRUCTURE.md
├── docs/
├── deploy/
├── docker-compose.yml
│
├── core/
│   ├── server/                 ← Hono API (local computer)
│   └── packages/
│       ├── contracts/          ← Zod / OpenAPI shapes
│       ├── api-client/         ← typed HTTP client (shells only)
│       ├── cli/                ← `backsteros` CLI (tasks & projects)
│       └── powersync-schema/   ← client SQLite schema
│
└── agents/                     ← public HTTPS door (agent.backsteros.com)
```

v1 Next apps (app/admin/development/sync-demo) were moved out to
**`~/code/archive/backsteros-legacy/`** (2026-09-09) — not part of this workspace.

BacksterDESIGN (Penpot fork + `@backsteros/ui`) lives in
**`~/BacksterOS/Projects/PEN/Codebase/`** (project **PEN**).

## Roles

| Path | Role |
| --- | --- |
| `core/server` | Business logic, Postgres, sync upload, OpenAPI |
| `core/packages/*` | Shared **non-UI** contracts between core and shells; `cli` is the agent/shell `backsteros` binary |
| `agents/` | VPS agents door → cloud-core |

See [docs/20-repo-structure.md](docs/20-repo-structure.md) for the reorganization history.

## Runtime model

**Today:** local-core on this computer (Postgres, vault files, API, PowerSync). The LaunchAgent (`scripts/local-core/`) runs it. Firm desktop and Firm iOS talk to it over localhost / Tailscale.

**Target (ADR-035):** cloud-core is the center. iOS talks only to cloud-core. Local-core is the Mac replica for the desktop app. Shared files live in private R2; this computer keeps a working copy. See [docs/10-decisions-log.md](docs/10-decisions-log.md).

**Clients:** the BacksterOS Expo app (`mobile/`) and Tauri app (`backsteros/`) were removed on 27 Dec 2026 (ADR-042), and BacksterDEV (`backsterdev/`, the T3 Code agent console) with them, as it is no longer used. Firm desktop (`~/BacksterOS/Projects/FIR/Codebase`) and Firm iOS (`~/BacksterOS/Projects/BSH/Codebase`) are the apps; this repo is the core. BacksterDESIGN moved to PEN on the same day (ADR-043).
