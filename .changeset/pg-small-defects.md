---
"graph-eventstore": minor
---

Postgres store fixes (T08, first half). `PostgresStoreOptions.schema` (new, default `"public"`) names the schema the store's tables live in (the first schema of the client's `search_path`); the migration's column checks read it instead of `public`. `getById` inside a live transaction reads on that transaction's connection and does not cache what it read there, so it sees the transaction's own events and a rolled-back event is never served. Every `PersistedStorageError` carries a message and its cause (`captureContext` no longer fails with an empty one). A `live: false` reader on a database the store was never migrated in fails with `EventStoreSchemaPendingError` instead of a raw `SqlError`. An `OptimisticLockError` from `append` is no longer logged at error level, and the cache-hit counter counts hits only. The unused `graph_eventstore_subscription_events_total` metric is gone.
