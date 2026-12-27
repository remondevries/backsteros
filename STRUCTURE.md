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
│       ├── powersync-schema/   ← client SQLite schema
│       └── ui/                 ← @backsteros/ui (used by BacksterDESIGN)
│
├── agents/                     ← public HTTPS door (agent.backsteros.com)
├── backsterdesign/             ← BacksterDESIGN — nested Penpot fork (+ branding/, local devenv)
│   └── desktop/                ← Tauri 2 shell (@backsteros/design-desktop)
└── tooling/design/             ← @backsteros/design shim → proxies into backsterdesign/
```

v1 Next apps (app/admin/development/sync-demo) were moved out to
**`~/code/archive/backsteros-legacy/`** (2026-09-09) — not part of this workspace.

## Roles

| Path | Role |
| --- | --- |
| `core/server` | Business logic, Postgres, sync upload, OpenAPI |
| `core/packages/*` | Shared **non-UI** contracts between core and shells; `cli` is the agent/shell `backsteros` binary |
| `core/packages/ui` | `@backsteros/ui` React kit — moved from the removed desktop app; used by `backsterdesign/desktop` and `backsterdesign/bridge` |
| `agents/` | VPS agents door → cloud-core |
| `backsterdesign/` | BacksterDESIGN — vendored Penpot fork; `pnpm --filter @backsteros/design dev` → https://localhost:3449 |
| `backsterdesign/desktop/` | Tauri 2 shell — `pnpm --filter @backsteros/design-desktop tauri:dev` (needs `PENPOT_PUBLIC_URI`) |
| `tooling/design/` | Filter shim — `pnpm --filter @backsteros/design …` (includes `desktop` scripts) |

See [docs/20-repo-structure.md](docs/20-repo-structure.md) for the reorganization plan (`hub/` removed; `backsterdesign/` → `backsterdesign/` done).

## Runtime model

**Today:** local-core on this computer (Postgres, vault files, API, PowerSync). The LaunchAgent (`scripts/local-core/`) runs it. Firm desktop and Firm iOS talk to it over localhost / Tailscale.

**Target (ADR-035):** cloud-core is the center. iOS talks only to cloud-core. Local-core is the Mac replica for the desktop app. Shared files live in private R2; this computer keeps a working copy. See [docs/10-decisions-log.md](docs/10-decisions-log.md).

**Clients:** the BacksterOS Expo app (`mobile/`) and Tauri app (`backsteros/`) were removed on 27 Dec 2026 (ADR-042), and BacksterDEV (`backsterdev/`, the T3 Code agent console) with them, as it is no longer used. Firm desktop (`~/BacksterOS/Projects/FIR/Codebase`) and Firm iOS (`~/BacksterOS/Projects/BSH/Codebase`) are the apps; this repo is the core.
