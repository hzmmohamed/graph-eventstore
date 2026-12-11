---
"graph-eventstore": minor
---

Positions in the SQLite store; the old positional arguments are removed (T27c). SQLite's conflict check reads the context's `at`, and `append({ validatedAgainst })` with a context another store instance captured fails with `PositionFromAnotherInstance` before anything is read or written (the instance id is in the store's layout record; a restore that changes it makes earlier positions foreign). With memory, Postgres and SQLite all on positions, what T27a deprecated is gone: `queryStream`, `queryEncodedStream` and `queryCount` take only `QueryBounds` (no `maxSequenceNumber`/`fromSequenceNumber`; `queryStream`'s `ReadOptions` is now its third argument, `queryStream(filter, bounds, readOptions)`), and `ReadContext.atSequence` and `AppendResult.lastSequenceNumber` are removed. Read `at` and `position`.

**Migrating:** `store.queryStream(filter, max, from)` becomes `store.queryStream(filter, { from, upTo })` with positions the store issued (a context's `at`, an append's `position`, a delivered event's `position`); `queryStream(filter, undefined, undefined, { onUndecodable })` becomes `queryStream(filter, undefined, { onUndecodable })`.
