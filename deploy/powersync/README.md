# PowerSync deployment

Self-hosted PowerSync for BacksterOS offline sync on the **local computer**.

## Local development

**Off by default since 2027-01-01.** Firm and the product shells sync against
cloud PowerSync (on the Mac, Caddy forwards `sync.local.backsteros.com` there), so
the local service had no clients. local-core and `pnpm db:up` start only Postgres.

**Before turning it back on:** move it to Postgres bucket storage first, like cloud
(since 2026-12-31, `8837c8a`; see `deploy/cloud/render-powersync-config.mjs`). Do not
go back to Mongo: `service.local.yaml` and the `mongo` service still describe the old
setup, and the old Mongo volume is due to be deleted on 2027-01-14.

To opt in, set `BACKSTEROS_LOCAL_POWERSYNC=1` in `~/.config/backsteros/local-core.env`
and restart local-core.

**When turning it off again**, stop the containers and drop PowerSync's replication
slot. An unused slot makes Postgres keep WAL forever and fills the disk:

```bash
docker stop backsteros-powersync backsteros-powersync-mongo
docker exec backsteros-postgres psql -U backsteros -d backsteros -c \
  "select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name like 'powersync_%' and not active"
```

Both services are still in root `docker-compose.yml`:

```bash
pnpm db:up          # Postgres only (wal_level=logical)
pnpm powersync:up   # optional: Mongo (replSet rs0) + PowerSync on :8080
pnpm db:migrate
pnpm db:powersync-setup
pnpm db:powersync-verify   # publication + grants match Tier A/B tables
```

Config: `service.local.yaml`, `sync-config.yaml`. Local Mongo runs as a single-node replica set (`--replSet rs0`) — required for PowerSync bucket-storage transactions.

After adding sync tables: update `sync-config.yaml` + `POWERSYNC_PUBLICATION_TABLES` in `core/server/src/db/powersync-tables.ts`, run `db:powersync-setup`, restart PowerSync.

## Sync rules

Tier A/B metadata only (no PDF bytes / markdown bodies):

`projects`, `tasks`, `documents`, `organizations`, `contacts`, `areas`, `letters`, `avatars`, `mentions`, `workspace_settings`, `bank_accounts`, `financial_categories`, `financial_goals`, `financial_recurrings`, `habits`, `meetings`, `task_comments`, `task_activities`, CRM tables, `email_threads`, `email_thread_comments`

(Not synced: `financial_transactions` — Tier C. AgentMail message bodies/attachments stay REST.)

See `sync-config.yaml` and `pnpm db:powersync-verify`.
