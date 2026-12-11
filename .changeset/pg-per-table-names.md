---
"graph-eventstore": minor
---

Postgres: every object a store owns is named for its table (T06, B6), so two stores share a database without sharing notifications or indexes. The store migrates to layout 2 on start: a per-table notify function, channel (`<table>_inserted`) and trigger replace `notify_event_inserted`, `event_updates` and `trg_event_inserted` (the shared function is dropped once no table uses it); the unread `<table>_effective_backlinks` view is dropped; `idx_tag` and `idx_synced_at` are dropped once `(tag, sequence_number)` is valid, and a fresh store no longer creates `idx_lineage`. The hard-coded `UserAccountCreated` payload indexes are gone: list them in the new `PostgresStoreOptions.payloadIndexes` (default none). `postgresStoreSchema(options)` (from `graph-eventstore/postgres`) returns the objects a store owns and the hash of its structure, as data.
