# Performance and lightweight clients

Target hardware: **iPhone 16**, **MacBook M1**. Goal: snappy UI, low memory.

## Why this stack is lightweight

| Choice | Effect |
| --- | --- |
| PowerSync + partial sync | Small local DB; instant list reads |
| Tier D on demand | No 100 GB on device |
| Native shells, not Electron / Next | Firm desktop and Firm iOS stay thin over core |
| Vite client, no Node sidecar | No 200–500 MB Next server in the desktop app |
| Native iOS UI | Not full Next.js in WebView |
| Postgres FTS / ILIKE on server (`GET /api/v1/search`) | Search not scanning 1500 files on phone |

## Non-negotiable performance rules

1. **No Tier C/D bulk sync** to clients by default
2. **Discard content cache** when user leaves document screen
3. **FlashList** (or equivalent) for task/project lists
4. **Desktop: no embedded API server** — remote `backsteros-api` only
5. **PDF:** stream pages or presigned URL; do not load entire 50 MB into RAM
6. **CodeMirror:** avoid multi-MB single buffers on mobile v1

### Desktop Tier D session cache (allowed)

Desktop may **warm** Tier D markdown via hover / keyboard highlight into a
**bounded session LRU** (not PowerSync). That is not a vault replica.

- Metadata stays in PowerSync; bodies use `/api/v1/documents/{id}/content`
- Discard the open document’s body when leaving its detail screen
- **Do not** session-cache PDF blobs — hold them in component state for the open
  letter only; clear on unmount
- Prefer presigned URL / range requests later; avoid loading multi‑tens‑of‑MB
  PDFs into RAM when that path exists
- Never bootstrap the full vault or all PDFs

Client UI lives in Firm (ADR-042). The rules below still apply to those apps.

## iPhone (Firm iOS)

| Do | Avoid |
| --- | --- |
| Sync task/project/letter **indexes** | Bootstrap all markdown bodies |
| Fetch content on tap | Keep PDFs in memory after close |
| Native iOS UI | Duplicate large route shims |
| PowerSync bounded sync rules | Full vault replica |

Expected: tens to low hundreds MB RAM at idle.

## MacBook M1 (Firm desktop)

| Do | Avoid |
| --- | --- |
| Load the product SPA against core | Bundle Node + Next standalone |
| Keep desktop UI in the Firm repo | Drift into a second unrelated desktop design |
| PowerSync SQLite for offline metadata | Sync entire object store locally |
| Close unused document tabs | Background full-corpus index build |

Legacy Circle desktop (Tauri + Next sidecar) is significantly heavier than target
architecture. See ADR-019. Desktop code no longer lives in this repo.

## Snappiness = architecture not framework

Linear feels fast because:

- UI reads local DB first
- Network only for deltas
- Heavy blobs fetched on demand

Same rules apply here.

## PowerSync sync rule guidance

Sync to mobile/desktop:

- `tasks`, `projects`, `contacts`, `organizations` (full rows)
- `documents` metadata columns only — **not** `body`
- `letters` metadata only — **not** `pdf_bytes`
- `journal` date + title + snippet — **not** full entry body by default

## Monitoring (later)

- Client: optional debug overlay for local DB size
- Server: object storage growth, `document_search_index` size, Postgres row counts

## Phase 1 performance bar

| Action | Target |
| --- | --- |
| Open task list (offline) | &lt; 100 ms perceived |
| Open task list (online, cached) | &lt; 100 ms |
| Open document (online) | &lt; 500 ms to first content |
| Agent edit → open editor refresh | &lt; 2 s (Phase 2 live docs) |
