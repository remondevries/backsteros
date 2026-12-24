# Clients

## Active surfaces (v2)

| Surface | Folder | How you reach it | Role |
| --- | --- | --- | --- |
| **Desktop** | `backsteros/` | Tauri app → `https://api.local.backsteros.com` | Day-to-day product UI. Does not start Docker. |
| **Mobile** | `mobile/` | Expo (iPhone / iPad) → local-core | Same product concepts; native layouts |
| **CLI** | `core/packages/cli/` | `pnpm cli -- …` | Task/project/comment CRUD |
| **API agents** | (external) | `https://agent.backsteros.com` + `sk_live_…` | Always-on writes via cloud-core door |

See [11-urls-and-routing.md](11-urls-and-routing.md), [12-v2-local-computer.md](12-v2-local-computer.md),
[13-hybrid-cloud-local-core.md](13-hybrid-cloud-local-core.md). Desktop decision: ADR-019.
**Target routing:** ADR-035 addendum — desktop and iOS sync client SQLite to cloud PowerSync; local Docker is an optional replica, not required to open desktop. Files in private R2. Product desktop uses the Mac HTTPS gateway (`https://api.local.backsteros.com` / `https://sync.local.backsteros.com`). See [17-desktop-without-docker.md](17-desktop-without-docker.md).

## Desktop — Tauri (`backsteros/`)

**Stack:** Tauri 2 + Vite + React SPA. Product desktop talks to cloud-core through
`https://api.local.backsteros.com` and syncs via `https://sync.local.backsteros.com`.
It does not start Docker. See [17-desktop-without-docker.md](17-desktop-without-docker.md). Does **not** load a Next.js build.

```text
backsteros/
  src/                 Vite + React product UI
  src-tauri/           Rust shell
  packages/ui/         desktop-owned UI (not shared with mobile)
```

### Separate from mobile

Desktop is **not** Expo. Share **non-UI** packages only (`api-client`, `contracts`,
`powersync-schema`). No shared visual UI — see [14-client-logic-inventory.md](14-client-logic-inventory.md).

### Offline and performance

- Lists/tasks via local SQLite (PowerSync)
- Document/PDF: fetch on open, discard on leave
- See [07-performance.md](07-performance.md)

### Codebase task Terminal (desktop)

Codebase project tasks reuse the right-hand Changes rail with a **Terminal** tab (alongside linked commit diffs). The shell talks only to the local PTY sidecar (`pnpm --filter @backsteros/desktop pty` on `127.0.0.1:3101`) via a minted per-session token — never through cloud-core or agent API keys. Task-shell requires `PTY_AUTH_TOKEN` / `VITE_PTY_AUTH_TOKEN` (fail closed) and rejects Expo tunnel Origins. Requested cwd may be any absolute path the desktop sends (owner-only; not sandboxed). See [12-v2-local-computer.md](12-v2-local-computer.md).

## Mobile — Expo (`mobile/`)

- Product experience only
- Expo Router + PowerSync RN
- Separate framework from desktop (ADR-004 / ADR-019)

## Always-on agents

Agents do **not** use the backsteros/mobile shells. They call cloud-core through the
public door:

```text
https://agent.backsteros.com/api/v1  +  Authorization: Bearer sk_live_…
```

Proxy code: `agents/`. Upstream: VPS cloud-core `:8788`. See `agents/README.md`.

## Client portal (separate repo)

`client.lemo-design.com` is **not** in this monorepo. It talks to cloud-core on the
same VPS (`BACKSTEROS_API_URL` → Docker network / `:8788`).

The portal is the **guest stage** for live meetings. The host side is
**Meet** (separate repo `~/BacksterOS/Projects/BMT/Codebase`, Tauri 2 host app). Both join the same LiveKit
SFU at `wss://client.lemo-design.com/livekit`; the meeting id is the LiveKit room name.
See AGENTS.md in that repo. The desktop app no longer hosts rooms; "Open in Meet" sends `lemo-meet://meeting/<id>`.

## Retired (v1 — do not extend)

| Surface | Was | Now |
| --- | --- | --- |
| Product web | `backsteros.com/app` (Next.js) | **410 Gone** — archived at `~/code/archive/backsteros-legacy/backsteros-app/` |
| Ops admin | `backsteros.com/admin` | **410 Gone** — archived at `~/code/archive/backsteros-legacy/backsteros-admin/` |
| Cloud API | `service.backsteros.com` | **410 Gone** |
| Cloud PowerSync | `sync.backsteros.com` | **410 Gone** |
| Legacy subdomain | `app.backsteros.com` | **410 Gone** |

Active work is `core/`, `backsteros/`, `mobile/`, `agents/`, `backsterdev/`. v1 Next trees are outside this repo.
