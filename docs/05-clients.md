# Clients

This repo is the core. Product UI lives in Firm (ADR-042). Design lives in PEN (ADR-043). Meet lives in BMT.

## Active surfaces

| Surface | Where | How you reach it | Role |
| --- | --- | --- | --- |
| **Firm desktop** | `~/BacksterOS/Projects/FIR/Codebase` | Desktop app → local-core / cloud-core | Day-to-day product UI |
| **Firm iOS** | `~/BacksterOS/Projects/BSH/Codebase` | iPhone / iPad → core | Same product concepts; native layouts |
| **CLI** | `core/packages/cli/` | `pnpm cli -- …` | Task/project/comment CRUD |
| **API agents** | external + `agents/` | `https://agent.backsteros.com` + `sk_live_…` | Always-on writes via cloud-core door |
| **BacksterDESIGN** | `~/BacksterOS/Projects/PEN/Codebase` | Penpot fork; talks to core | Design workspace (docs/19) |
| **Meet** | `~/BacksterOS/Projects/BMT/Codebase` | Tauri host app | Live meeting host |

See [11-urls-and-routing.md](11-urls-and-routing.md), [12-v2-local-computer.md](12-v2-local-computer.md),
[13-hybrid-cloud-local-core.md](13-hybrid-cloud-local-core.md).
**Target routing:** ADR-035 addendum — desktop and iOS sync client SQLite to cloud PowerSync; local Docker is an optional replica. Files in private R2. See [17-desktop-without-docker.md](17-desktop-without-docker.md).

## Firm desktop

Product desktop is a separate repo. It talks to core over the API and PowerSync. It does not start Docker by default. See [17-desktop-without-docker.md](17-desktop-without-docker.md).

Share **non-UI** packages only (`api-client`, `contracts`, `powersync-schema`). Visual UI stays in the client repo.

### Offline and performance

- Lists/tasks via local SQLite (PowerSync)
- Document/PDF: fetch on open, discard on leave
- See [07-performance.md](07-performance.md)

## Firm iOS

- Product experience only
- Talks to core over the API and PowerSync
- Separate codebase from desktop (ADR-004 / ADR-019)

## Always-on agents

Agents call cloud-core through the public door:

```text
https://agent.backsteros.com/api/v1  +  Authorization: Bearer sk_live_…
```

Proxy code: `agents/`. Upstream: VPS cloud-core `:8788`. See `agents/README.md`.

## Client portal (separate repo)

`client.lemo-design.com` is **not** in this monorepo. It talks to cloud-core on the
same VPS (`BACKSTEROS_API_URL` → Docker network / `:8788`).

The portal is the **guest stage** for live meetings. The host side is
**Meet** (`~/BacksterOS/Projects/BMT/Codebase`). Both join the same LiveKit
SFU at `wss://client.lemo-design.com/livekit`; the meeting id is the LiveKit room name.
See AGENTS.md in that repo.

## PTY

The PTY sidecar that lived in the old BacksterOS desktop app left with that app (ADR-042). Core still exposes `GET /api/v1/agent-pty/connection` and reports unavailable until a sidecar is configured (`AGENT_PTY_PUBLIC_URL`, `AGENT_PTY_AUTH_TOKEN`).

## Retired (v1 — do not extend)

| Surface | Was | Now |
| --- | --- | --- |
| Product web | `backsteros.com/app` (Next.js) | **410 Gone** — archived at `~/code/archive/backsteros-legacy/backsteros-app/` |
| Ops admin | `backsteros.com/admin` | **410 Gone** — archived at `~/code/archive/backsteros-legacy/backsteros-admin/` |
| Cloud API | `service.backsteros.com` | **410 Gone** |
| Cloud PowerSync | `sync.backsteros.com` | **410 Gone** |
| Legacy subdomain | `app.backsteros.com` | **410 Gone** |
| BacksterOS desktop / Expo | `backsteros/`, `mobile/` | Removed from this repo (ADR-042) |
| BacksterDEV | `backsterdev/` | Removed; no longer used (ADR-042) |
| BacksterDESIGN | `backsterdesign/` | Moved to PEN (ADR-043) |

Active work in this repo is `core/` and `agents/`.
