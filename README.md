# BacksterOS

Everything under **`~/BacksterOS/Projects/OS/Codebase/`**.

## Workspace layout

```text
backsteros/   (repo root)
├── docs/           Architecture specs
├── core/
│   ├── server/     API (Hono + Postgres) — runs on a local computer
│   └── packages/   contracts, api-client, powersync-schema, cli
└── agents/         Public HTTPS door (agent.backsteros.com)
```

v1 Next apps are archived at `~/code/archive/backsteros-legacy/` (not in this workspace).
BacksterDESIGN lives in `~/BacksterOS/Projects/PEN/Codebase/`.
[STRUCTURE.md](STRUCTURE.md) · [docs/12-v2-local-computer.md](docs/12-v2-local-computer.md) · [docs/20-repo-structure.md](docs/20-repo-structure.md)

## Quick start

Root scripts are for **core / API / infra** only. The client apps are Firm desktop and Firm iOS, in their own repos (ADR-042). Design is project PEN (ADR-043).

```bash
pnpm db:up && pnpm db:migrate && pnpm dev   # core API on :8788
```

## For AI agents

Read **[AGENTS.md](AGENTS.md)** first.

## Documentation

| Doc | Topic |
| --- | --- |
| [docs/12-v2-local-computer.md](docs/12-v2-local-computer.md) | v2 local-computer model |
| [docs/19-penpot-integration.md](docs/19-penpot-integration.md) | BacksterDESIGN integration with core |
| [docs/09-phased-build-plan.md](docs/09-phased-build-plan.md) | Build order |
| [docs/llms.txt](docs/llms.txt) | Full index |

## Related (outside workspace)

- [circle.remondevries.com](../circle.remondevries.com) — legacy monolith
