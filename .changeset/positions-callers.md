---
"graph-eventstore": minor
"graph-eventstore-api": minor
---

Positions reach the callers (T27a, second half; `docs/architecture/queries.md` §4). A command's `CommandSuccess.position` is the store's `Position` after the append (with `ids`, the commit token), and a query's `Answer.frontier` and `RunOptions.upTo` are positions; `Queries.run` can fail with `PositionFromAnotherInstance` when `upTo` came from another store instance. `Sequenced` is removed. On the wire (`graph-eventstore-api`) `position` and `frontier` are the position's string. `InMemoryProjector`'s `startFrom` takes a position (events after it). The sync hub's `FetchByFilter` cursor is an encoded position; an old numeric cursor is refused. The Postgres and SQLite stores now read position bounds on `queryStream`, `queryEncodedStream` and `queryCount` (a position from another instance is refused); their conflict check moves onto `at` in T27b and T27c.
