---
"graph-eventstore": minor
---

The Postgres store's sync side table is opt-in (T07, B7). New `PostgresStoreOptions.trackPending`, default `false`: without it the store creates no `<table>_sync_status` table and writes no row per append; `getPendingLocalEvents` and `getPendingChains` return nothing, `markEventsSynced` does nothing and `localStats` counts every event as received. A store that pushes its own appends sets `trackPending: true`. `postgresStoreSchema` takes the option and reports it as `syncTable`. The boot-time copy of the legacy `is_replicated` / `is_synced` columns into the side table is gone: it re-queued settled events on every boot.
