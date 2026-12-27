# v2 — local-computer core

## Model

BacksterOS v2 runs **core** on a **local computer** (any always-on workstation you control — do not hard-code machine names like “Mac mini” in docs).

```text
local computer
  · core/server (API)
  · Postgres
  · files / object storage
  · PowerSync

clients (UI only, other repos)
  · Firm desktop — ~/BacksterOS/Projects/FIR/Codebase
  · Firm iOS     — ~/BacksterOS/Projects/BSH/Codebase
```

Clients reach core via localhost or Tailscale. Public hosting portals (Next.js) are a later concern.

**Today:** Opening Firm does **not** start Docker. The optional replica starts from the `com.backsteros.local-core` LaunchAgent (boot + KeepAlive). The LaunchAgent runs the API from a fixed non-git runtime (`~/.backsteros/local-core-runtime/current`), published from a dedicated `origin/production` worktree (`~/.backsteros/local-core-build`) — see [scripts/local-core/README.md](../scripts/local-core/README.md). iOS is not on cloud-core yet.

**Target (ADR-035 addendum, 2026-09-19):** Product desktop syncs its PowerSync client SQLite to cloud PowerSync and does not start Docker. The compose stack is an optional replica. iOS talks only to cloud-core. Shared files live in private R2; this computer keeps a local working copy. See [17-desktop-without-docker.md](17-desktop-without-docker.md).

### Starting local services

```bash
pnpm db:up && pnpm db:migrate && pnpm dev   # core API on :8788
```

The LaunchAgent is the always-on path. `BACKSTEROS_START_LOCAL_REPLICA=1` remains a client-side flag for starting that replica. Product UI does **not** embed the API process.

## Layout

See [STRUCTURE.md](../STRUCTURE.md). Shared non-UI packages live under `core/packages/`. Client UI lives in Firm, not in this repo.

## Non-goals (for now)

- Hetzner / Sevalla-style client hosting dashboard
- Next.js product web as a BacksterOS shell
- Shared visual component library across Firm desktop and Firm iOS
- Developing / reviving archived v1 Next apps (`~/code/archive/backsteros-legacy/`)
- Agent terminals on **public** internet hosts
- Storing PTY process ids in core — only the Cursor `agentChatId` is synced on the task

## PTY

The PTY sidecar that lived in the removed BacksterOS desktop app is gone (ADR-042). Core still brokers `GET /api/v1/agent-pty/connection` from `AGENT_PTY_PUBLIC_URL` and `AGENT_PTY_AUTH_TOKEN`, and reports unavailable until a sidecar is configured.

Agent sessions, Chat, and task Terminal UI belong to the client repos. This repo keeps task presence, `agentChatId`, and the connection broker.
