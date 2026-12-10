# Classic projectors, leases, setup, tracing

The "classic" (old-builder) projectors project events into Postgres tables: `RelationalProjector` (one handler per event tag) and `FreeRelationalProjector` (one stream handler). Around them sit the advisory-lock lease (`ProjectorLease.ts`, `LeaseSession.ts`), the setup gate (`ProjectorSetup.ts`), a log-based tracer (`ProjectorTrace.ts`), and the store-neutral in-memory fold projector (`InMemoryProjector.ts`).
The lease, setup gate and checkpoint helpers are shared with the declared projector runtime (`src/projector/Runtime.ts`); the run loop, queueing, poison handling and tracing are not: the classic builders and `Runtime.ts` each have their own.
Everything here is exported from the package root (`index.ts`) only. No classic projector module is exported from `projector.ts`, `postgres.ts`, `memory.ts`, `sqlite.ts` or `kv.ts`; all of them except `InMemoryProjector.ts` and `ProjectorTrace.ts` need Postgres.

Files covered, all under `packages/graph-eventstore/src/`: `RelationalProjector.ts`, `InMemoryProjector.ts`, `ProjectorLease.ts`, `LeaseSession.ts`, `ProjectorSetup.ts`, `ProjectorTrace.ts`, and `AGENTS.md` (checked against the code at the end). Read only, for context: `TransientError.ts`, `Cursor.ts`, the `EventStoreReader` service (`GraphEventStoreClient.ts:1091`), `projector/Checkpoint.ts`, and the headers and export lists of `projector/Runtime.ts`, `projector/Setup.ts`, `projector/Consumer.ts`, `projector/Undecodable.ts`.

## Cross-cutting: what the classic builders call

**Store members called** (all on `EventStoreReader`, `GraphEventStoreClient.ts:1091-1230`):

| Member | Called by | Use |
|---|---|---|
| `subscribe(filters, { from, onUndecodable })` | both builders (own tags, legacy path); both gap fillers (all other registry tags) | live stream: backlog then arrivals, scoped (`Scope.Scope` in R). `from` is a `CursorToken` built with `sequenceCursor(n)` (`Cursor.ts:56`), meaning "after n". `onUndecodable` is honoured by Postgres only (`Cursor.ts:71`) |
| `queryCount(filters, max, from)` | `advanceToFrontierEverySecond` (`RelationalProjector.ts:336`); Free builder backlog size (`:1996`) | count of events of own tags in `[from, max]` (both bounds inclusive) |
| `safeFrontier` (optional) | `advanceToFrontierEverySecond` (`:333`) | highest sequence that can no longer get an insert below it; falls back to `getLatestSequenceNumber` when the store has none |
| `getLatestSequenceNumber` | `getLag` (both builders), frontier fallback | head sequence |
| `unregisteredTagsBetween` (optional, Postgres) | via `Undecodable.warnUnregistered` (`projector/Undecodable.ts:187`) | names tags the registry does not know when the checkpoint jumps over them |
| `getById`, other reads | not called by these files directly (handlers may call them through `EventStoreReader` in their R channel) | |
| `queryStream`, `subscribeToLatestSequence`, `getLatestSequenceNumber` | `InMemoryProjector` | see its section |
| `readRange`, `safeFrontierChanges` | not called here; the shared feed (`projector/Feed.ts`) uses them | |

**Imports between these files and `src/projector/*`** (value imports unless marked):

- `RelationalProjector.ts` imports from `projector/Checkpoint.ts` (`advanceCheckpoint`, `CHECKPOINT_TABLE_DDL`, `claimCheckpointEpoch`, `leaseKey`, `markFreshness`, `notifyAdvanced`), `projector/Undecodable.ts` (namespace; also type `Summary`), `projector/Emit.ts` (`bindableArray`), `projector/CatchUp.ts` (namespace; type `CatchUpUnit`), `projector/Consumer.ts` (`make`, `runQueueProducer`, `withBatchPermit`), `projector/Feed.ts` (`EventFeed`, `isUndecodable`).
- `projector/Runtime.ts` imports `runWhileLeased` and type `ProjectorLeaseLostError` from `ProjectorLease.ts`, `isTransientError`/`retryTransient` from `TransientError.ts`, and type `BuiltRelationalProjector`, `ProjectorLastError` from `RelationalProjector.ts` (type only). `projector/testing.ts` imports type `BuiltRelationalProjector` from `RelationalProjector.ts`. So there is a cycle at the type level: `RelationalProjector.ts` -> `projector/*` -> `RelationalProjector.ts` (types only).
- `projector/Checkpoint.ts` imports `ProjectorLeaseLostError` from `ProjectorLease.ts`. `projector/CatchUp.ts`, `projector/Metadata.ts` import `readSetupRecord` from `ProjectorSetup.ts`; `projector/Setup.ts` imports `lockForSetup`, `readSetupRecord`, `recordSetup`. `RelationalProjector.ts` imports `projectorSetupHash`, `runGatedSetup`. `projector/CatchUp.ts` also imports `TransientError.ts`; `projector/Drain.ts` imports `TransientError.ts`.
- `ProjectorLease.ts` imports `LeaseSession.ts`; `LeaseSession.ts`, `ProjectorTrace.ts` import no internal module.

**External packages.** `effect` (incl. `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError`) in all; `effect-wide-event` only in `RelationalProjector.ts` (and `projector/Runtime.ts`); `@noble/hashes` indirectly through `DdlHash.ts` (from `ProjectorSetup.ts`). None of the files imports `@effect/sql-pg` or `pg`; they speak to Postgres only through the abstract `SqlClient` and raw SQL strings. `@effect/sql-pg` is named in a comment (`RelationalProjector.ts:193`) as the source of the DateTime binding gap.

---

## `RelationalProjector.ts` (2441 lines)

**Purpose.** Two fluent builders that turn an event registry plus a set of event tags into a long-running Postgres projector: `RelationalProjector.for(registry)` (per-tag handlers, one transaction per event that also commits the checkpoint) and `FreeRelationalProjector.for(registry)` (the developer gets the event stream and a `commitCheckpoint`). Both return the same `BuiltRelationalProjector` surface (`execute`, `getCheckpoint`, `getLag`, `checkpointStream`, metrics) and, optionally, a `catchUp` unit that the declared runtime's steps and drain can run. Each tenure is guarded by an advisory-lock lease and an epoch-fenced checkpoint row.

**Entry points.** Package root `index.ts` only (`export *`, `index.ts:48`). Not in `projector.ts`.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`, `UndecodableEvent`; types `EventNotFoundError`, `PersistedStorageError`), `Cursor.ts` (`sequenceCursor`), `LineageEventFilter.ts` (`makeLineageEventFilter`; type `LineageEventFilter`), `ProjectorLease.ts`, `ProjectorSetup.ts`, `TransientError.ts`, `ProjectorTrace.ts`, `projector/Checkpoint.ts`, `projector/Undecodable.ts`, `projector/Emit.ts`, `projector/CatchUp.ts`, `projector/Consumer.ts`, `projector/Feed.ts`; type-only `EventRegistry.ts` (`SealedEventRegistry`), `GraphNode.ts` (`LiveEventNode`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type), `effect-wide-event` (`WideEvent`, `withWideEvent`).
**Imported by.** src: `index.ts`; type-only `projector/Runtime.ts`, `projector/testing.ts`. Tests: `test/projector/Builder.pg.test.ts` (only a mention in a comment; not verified whether it builds one), `CatchUp.pg.test.ts`, `Feed.pg.test.ts`, `RelationalProjectorDateTime.pg.test.ts`, `Undecodable.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `ProjectorLastError` | interface | `{ message, stack, eventTag, eventSeq, occurredAt: string }` | last handler failure, kept in memory |
| `BuiltRelationalProjector` | interface | see below | the built projector |
| `SchemaSqlClient` | type | `= SqlClient.SqlClient` | alias; a Proxy that sets `search_path` per query |
| `WithSchemaTransaction` | type | `<A,E,R>(effect) => Effect<A, E | SqlError, R>` | runs `effect` in a transaction with `SET LOCAL search_path` |
| `SetupIdentity` | interface | `{ revision: number; tables: string[]; replay?: number }` | declared setup identity (see `withSetupIdentity`) |
| `WideEventContextFn<Reg>` | type | `(event) => Effect<Record<string, unknown>, PersistedStorageError | EventNotFoundError, EventStoreReader>` | extra wide-event fields per event |
| `RelationalProjectorBuilder<Reg, EventTags, HasId, HasName, Id>` | class | private ctor, immutable | per-tag builder (members below) |
| `RelationalProjector` | const | `{ for }` | entry: `RelationalProjectorBuilder.for` |
| `FreeHandlerContext<Reg, EventTags>` | interface | `{ stream, commitCheckpoint, sql, schemaSql, schema, withSchemaTransaction, metrics }` | what a free handler receives |
| `FreeStep<Reg, EventTags>` | type | `(events: NonEmptyReadonlyArray<LiveEventNode>, ctx: { sql, schemaSql, schema }) => Effect<void, SqlError | PersistedStorageError | EventNotFoundError, EventStoreReader>` | a free projector's catch-up step |
| `FreeRelationalProjectorBuilder<Reg, EventTags, HasId, HasName, HasEvents, HasHandler>` | class | private ctor, immutable | free builder |
| `FreeRelationalProjector` | const | `{ for }` | entry |

`BuiltRelationalProjector` members:

- `id`, `name`, `description`, `eventTags: readonly string[]`.
- `execute: Effect<void, SqlError | PersistedStorageError | EventNotFoundError | ProjectorLeaseLostError, EventStoreReader | SqlClient>`. Runs until interrupted or until a non-transient failure.
- `metrics: { eventsProcessed: Counter, eventsFailed: Counter, lag: Gauge }` (names `projector_events_processed`, `projector_events_failed`, `projector_lag`, labels `projector_name`, `projector_id`).
- `getLastError: Effect<Option<ProjectorLastError>>`.
- `getUndecodable?: Effect<UndecodableSummary>` (optional in the type, always set by both builders).
- `getCheckpoint: Effect<number, SqlError, SqlClient>`, `getLag: Effect<number, ..., EventStoreReader | SqlClient>`.
- `checkpointStream: Stream<number | null, unknown>`: emits `null`, then every checkpoint the tenure writes (a sliding queue of capacity 1, so slow readers see the latest); the stream fails with the tenure's final cause.

`RelationalProjectorBuilder` members (each returns a new builder; type flags `HasId`/`HasName` gate `build`):

- `static for(registry)`: defaults `schema: "public"`, no id/name, no tags, no handlers (`:563`).
- `withId(id)`: required; `Id` is kept as a const literal type. Checkpoint identity (`projection_id`) and lease key.
- `withName(name)`: required; used in logs, metric labels.
- `withSchema(name)`: Postgres schema for the projection tables and the bookkeeping tables; default `public`.
- `description(text)`.
- `events(tags)`: tags to subscribe to; **resets `handlers` to `{}`** (`:639`) so call it before `handle`; keeps `setupFn`/`setupIdentity`.
- `setup(fn)`: `fn(sql, schemaSql, schema)`; error channel may include `EventNotFoundError | PersistedStorageError | ProjectorLeaseLostError | SqlError`, R is `never`.
- `withSetupIdentity({ revision, tables, replay? })`: replaces the setup-source hash by a declared identity (see Logic).
- `withWideEventContext(fn)`: per-event extra fields for the wide event.
- `handle(tag, handler)`: `handler(event, sql, schemaSql, schema) => Effect<void, SqlError | PersistedStorageError | EventNotFoundError, EventStoreReader>`. The stored handler type is wider (also `SchemaError`, `ProjectorLeaseLostError`) but the public `handle` signature accepts the narrower one.
- `build()`: needs `HasId` and `HasName` (compile-time `this` constraint), plus runtime checks that throw (`Error`) for missing id, name, or an empty tag list (`:754-764`). Returns `BuiltRelationalProjector & { catchUp: CatchUpUnit<Id> }`.

`FreeRelationalProjectorBuilder` members:

- `for`, `withId`, `withName`, `withSchema`, `description`, `setup(fn)` (error channel only `SqlError`), `withSetupIdentity`: as above.
- `events(tags)`: sets `HasEvents`, **resets `handler` and `step`** (`:1745`), clears `HasHandler`.
- `withStep(step: FreeStep)`: needs `HasEvents`; makes the projector steppable.
- `withHandler(fn: (ctx: FreeHandlerContext) => Effect<void, SqlError | PersistedStorageError | EventNotFoundError | ProjectorLeaseLostError, EventStoreReader>)`: needs `HasEvents`. The handler owns the stream consumption; it should run forever or until the tenure should end.
- `build()`: needs id, name, events, handler; returns `BuiltRelationalProjector & { catchUp?: CatchUpUnit<string> }`.
- `buildSteppable()`: same constraints; throws `Error("A step is required for buildSteppable() - call withStep() first")` when there is no step; returns the result with `catchUp` required.
- private `make()` (`:1865`): shared body of both.

`FreeHandlerContext` members: `stream` (queue-fed `Stream<LiveEventNode, PersistedStorageError>`), `commitCheckpoint(event)` (`Effect<void, SqlError | ProjectorLeaseLostError>`), `sql`, `schemaSql`, `schema`, `withSchemaTransaction`, `metrics: { eventsProcessed, eventsFailed }` (not auto-updated, except by the framework in the unreadable/step paths).

### Internal (non-exported) functions and state

- `toSqlScalar` / `toSqlParam` (`:207-211`): convert an Effect `DateTime` to a JS `Date` and wrap arrays with `bindableArray` (from `projector/Emit.ts`) so `@effect/sql-pg` can infer the parameter type.
- `makeDateTimeSafeSql(sql)` (`:220`): a Proxy over `SqlClient` whose `apply` trap maps the tagged-template values through `toSqlParam`. Only the tagged-template call path is converted: `sql.unsafe(text, params)`, `sql.in(...)`, `sql.insert(...)` helpers are not.
- `makeSchemaSql(sql, schema)` (`:231`): returns `sql` unchanged for `public`; otherwise a Proxy whose `apply` runs `sql.withTransaction(SET LOCAL search_path TO <schema>, public; then the statement)` and logs a `SqlError` with annotation `pg_schema`. Each non-transactional call therefore becomes its own transaction (a savepoint when already inside one). All other members (`unsafe`, `withTransaction`, `literal`) are passed through untouched, so `schemaSql.unsafe` does not set `search_path`. A call like `schemaSql("ident")` (not a template) would be misrouted by the `apply` trap; not verified whether any handler does that.
- `makeWithSchemaTransaction(sql, schema)` (`:297`): `sql.withTransaction(SET LOCAL search_path ... then effect)`; plain `withTransaction` for `public`.
- `advanceToFrontierEverySecond(options)` (`:323`): a forever loop, one pass per second (`Effect.delay("1 second")`): read frontier (`store.safeFrontier ?? getLatestSequenceNumber`) and the checkpoint; if frontier <= checkpoint do nothing; count own-tag events in `[checkpoint+1, frontier]` with `queryCount`, minus `ownSkipped(checkpoint, frontier)`; if none remain, warn about unregistered tags and `advance(frontier)`.
- `setupSourceOf`, `setupHashOf` (`:362-381`): the hash input (see Logic).
- `runProjectorSetup(sql, schemaSql, schema, projectorId, identity, setupFn, leaseKey?)` (`:391`): calls `runGatedSetup`.
- `RuntimeConfig` (`:458`), `FreeRuntimeConfig` (`:1531`): the builders' immutable config records. `makeWatchedTQueue` (`:1563`): a `TxQueue` whose size is mirrored into a `SubscriptionRef<number>` on every `offer` and `take`; returns `{ queue, offer, stream }` (the `queue` field is not used by callers).
- Per-built-projector state, created once at `build()`/`make()` and surviving lease hand-offs: `lastErrorRef` (classic only), `undecodableTracker`, `cpMailbox` (`Queue.sliding(1)` created with `Effect.runSync`), `leaseKey`, `metrics`, `filters`.

### Logic

**The two builders at a glance.**

| | `RelationalProjector` | `FreeRelationalProjector` |
|---|---|---|
| Event delivery to user code | one handler call per event, in sequence order | `stream` (a queue-fed stream) given to the user's handler |
| Handler transaction | framework: `withSchemaTransaction(handler then updateCheckpoint)` per event (`:1134`) | user's: `withSchemaTransaction` / `commitCheckpoint` |
| Checkpoint commit | inside the handler's transaction | `commitCheckpoint` runs its own `withSchemaTransaction` (`:2067`), nested in the user's transaction as a savepoint if there is one |
| Resume point | `sequenceCursor(checkpoint)` = after the checkpoint (`:859`) | `sequenceCursor(max(0, checkpoint-1))`: re-delivers the checkpoint event itself (`:1990`) |
| Queue | `TxQueue.unbounded<event | UndecodableEvent>` + poll loop | `TxQueue` wrapped by `makeWatchedTQueue`, `SubscriptionRef` size, `Latch`, `PubSub` |
| Gap-filler coordination (legacy path) | race of gap filler vs `TxQueue.peek` inside the loop (`:1203-1231`) | worker: wait on `Latch`, race gap filler vs `PubSub.take` (`:2252-2288`) |
| Undecodable rows | queued in order; skipped inside the loop with checkpoint advance (`skipUndecodable`, `:927`) | recorded (`recordUnreadable`) and left out of the stream; checkpoint not advanced by itself |
| Wide events, `lastError`, `eventsProcessed`/`eventsFailed` updates | yes | no (`getLastError` is `Effect.succeed(Option.none())`, `:2426`) |
| `catchUp` | always | only with `withStep` |

**Run loop, classic (`RelationalProjectorBuilder.build`, `:750-1405`).**

1. `execute = runWhileLeased(leaseKey, runLeased).pipe(retryTransient({ label }), tapCause(fail cpMailbox + log "stopped"))` (`:1253`). `leaseKey = "projector:<schema>.<id>"` (`projector/Checkpoint.ts:8`).
2. Lease: `runWhileLeased` loops: take the Postgres advisory lock (details in the `ProjectorLease.ts` section), run `runLeased` while holding it; on `ProjectorLeaseLostError` wait and stand by again. The tenure is `Effect.scoped`, so its subscriptions end with it.
3. Tenure (`runLeased`, `:814`): resolve `EventStoreReader` and `SqlClient`; wrap the client with `makeDateTimeSafeSql`, derive `schemaSql` and `withSchemaTransaction`.
4. Setup: `runProjectorSetup` (gated, see `ProjectorSetup.ts`): user `setupFn` then the checkpoint-table DDL, only when the hash changed.
5. Claim: `claimCheckpointEpoch(schema, id)` upserts the checkpoint row, bumps `owner_epoch`, returns `{ checkpoint, epoch }` (`projector/Checkpoint.ts:40`). Every later checkpoint write is fenced on that epoch.
6. Queue and subscription: `TxQueue.unbounded`; `Effect.serviceOption(EventFeed)` decides the source. Without a feed: `store.subscribe(filters, { from: sequenceCursor(initialCheckpoint), onUndecodable: offer to queue })`, whose events are pushed into the queue by a producer fibre (`Effect.forkChild`, `:905`). With a feed: `makeFeedConsumer(feed, { id, tags })`, `markFreshness(requirementMs, paused: false)`, and `runQueueProducer` (`projector/Consumer.ts:442`) forked as the producer, with batch size 1000, `awaitsCommit: () => true`, `awaitDrained` on `TxQueue.isEmpty`, `advance = permit(updateCheckpoint)`, `beforeAdvance = warnUnregistered`.
7. `updateCheckpoint(seq)` (`:909`): `advanceCheckpoint({schema, projectorId, leaseKey, epoch, sequenceNumber})`, then `notifyAdvanced(schema, seq)` (a `pg_notify`), then `Ref.update(checkpointRef, max)`, then `Queue.offer(cpMailbox, seq)`.
8. Main loop (`:1053`, `Effect.forever`, raced with `Fiber.join(feedProducer)` when on the feed): `TxQueue.poll(queue)`.
   - Undecodable item: `skipUndecodable` (`:927`): `Undecodable.ensureTable(schema)`, then in one `withSchemaTransaction` `Undecodable.record` + `updateCheckpoint`; then `eventsFailed += 1` and `undecodableTracker.note`.
   - Event with handler: under `permit(...)` (a batch permit; `withBatchPermit` without a feed): set wide-event fields (`event.tag`, `event.seq`, `event.id`), apply `wideEventContextFn` (errors swallowed: `Effect.catch(() => Effect.void)`), then `withSchemaTransaction(handler(...).pipe(annotateLogs, andThen(updateCheckpoint(seq))))`, `eventsProcessed += 1`, clear `lastErrorRef`. The whole block is inside `withWideEvent({ service: name, method: "handle", level: "Debug", envelope: { "projector.schema": schema } })`.
   - Event without handler: log a warning and `updateCheckpoint` (no transaction).
   - Failure handling around a handler (`:1165-1192`): `catchTag("SchemaError")` logs "Corrupted payload ... Skipping" and calls `updateCheckpoint` (outside the rolled-back transaction); then `catchIf(not ProjectorLeaseLostError)` bumps `eventsFailed`, stores `lastErrorRef` (with `new Date().toISOString()`), and re-fails. A lease loss passes through untouched and returns the tenure to standby.
   - Queue empty: without a feed, `Effect.race(runGapFiller, TxQueue.peek(queue))`; with a feed, only `TxQueue.peek` (the producer's idle advance replaces the gap filler).
9. Gap filler (`runGapFiller`, `:943`, legacy path only): scoped; `store.subscribe` on **every registry tag not in this projector's tags**, one filter per tag (`Object.keys(registry.events).filter(...)`), from `sequenceCursor(currentCheckpoint)`, ignoring undecodable rows of other tags. Items are batched (`groupedWithin(1000, 500 ms)`) and the checkpoint is advanced to the last item of each batch. In parallel `advanceToFrontierEverySecond` covers tags the registry no longer knows and rows that fail to decode. The race ends the moment an own-tag event is queued.
10. Failure and shutdown: a transient SQL failure (deadlock, serialization failure, lock timeout, connection loss; `TransientError.ts`) anywhere in setup or a handler makes `retryTransient` restart the whole `runWhileLeased` effect from the checkpoint with jittered exponential backoff (1 s up to 60 s, reset after 10 minutes without failure). Any other failure is logged "non-transient error; terminating (not retried)" and ends `execute`; `tapCause` then fails the checkpoint mailbox, so `checkpointStream` consumers see it. Interruption closes the tenure scope (subscriptions detach, advisory lock released).

**Poison handling.** A handler failure that is not a `SchemaError`, not a lease loss and not transient ends the projector. There is no retry counter, no bisection and no dead-letter table for handler failures (the declared runtime has `ProjectorPoisonError` and batch bisection, `projector/Runtime.ts:171`). Only (a) a payload that fails schema decode inside a handler (`SchemaError`) and (b) a stored row the store cannot decode (`UndecodableEvent`) are skipped, the latter recorded in `projection_undecodable_events`.

**Run loop, free (`make`, `:1865-2432`).** Steps 1-5 are the same (`runWhileLeased`, `runProjectorSetup`, `claimCheckpointEpoch`). Differences:

- `recordUnreadable` (`:1967`): adds the sequence to `skippedRef` (a `HashSet<number>`), ensures the log table, records the row (a failure of the record is logged, not propagated), `eventsFailed += 1`, notes it in the tracker.
- Legacy path: `store.subscribe(filters, { from: sequenceCursor(max(0, checkpoint-1)), onUndecodable: recordUnreadable })`; `subscriptionBacklogSize = queryCount(filters, undefined, checkpoint)` (own events with sequence >= checkpoint). The `Latch` starts open only if that backlog is 0.
- Producer (`Effect.forkScoped`): per event `latch.close`, `queueOffer` (updates `queueSizeRef`), `PubSub.publish(eventArrivalSignal)`.
- Consumer side: `queueStream = watchedQueueStream.pipe(Stream.tap(latch.close))` (closing on each take).
- `commitCheckpoint(event)` (`:2148`): `updateCheckpoint(seq)`; then if `queueSizeRef` is 0, `latch.open`, else the latch stays closed.
- `updateCheckpoint` (`:2059`): `advanceCheckpoint` wrapped in `withSchemaTransaction` with the DateTime-safe client provided, `notifyAdvanced`, ref and mailbox updates.
- Gap-filler worker (legacy path, `:2252-2288`): `Effect.forkScoped` loop: subscribe to the arrival `PubSub`, `latch.await`, then `Effect.race(runGapFiller, PubSub.take(signal))`. `runGapFiller` is the same as the classic one, with `ownSkipped` fed from `skippedRef`.
- Feed path: same `makeFeedConsumer`/`markFreshness`/`runQueueProducer` use as the classic builder, but `offer` sends undecodable items to `recordUnreadable` and own events to the latch/queue/PubSub; `awaitsCommit: (item) => !isUndecodable(item)`; `awaitDrained` waits on `SubscriptionRef.changes(queueSizeRef)` for size 0. The user's `withSchemaTransaction` is wrapped in `permit(...)`.
- The tenure body is `handlerFn(ctx)`; on the feed it is raced against the producer fibre (`Effect.raceFirst(handling, Fiber.join(producer))`, `:2303`). The tenure ends when the user's handler returns; if the handler completes normally, `runWhileLeased` returns and `execute` succeeds (the projector stops without error).
- No `withWideEvent`, no `lastErrorRef`, no automatic `eventsProcessed`.

**Step (`catchUp`).** Both builders call `CatchUp.makeUnit({ id, name, schema, registry, tags, freshness: Option.none(), setup, install, runsAlone: () => false, apply, onUndecodable, onApplied })`. `setup` yields `SetupExpectation.Recorded()` when there is no `SetupIdentity` (the unit only requires a completed setup), else `SetupExpectation.Hash({ hash })` with the same `setupHashOf`. `install` runs `runProjectorSetup` with `Option.some(leaseKey)` so a replay waits for the unit's lease. Classic `apply(events)`: `CatchUp.prefetchParents(events)`, then each event runs sequentially in `sql.withTransaction(handler(...))` (a savepoint inside the step's transaction); `SchemaError` is caught, logged and counted as skipped; the result is `{ applied, skipped }`. Free `apply`: calls the user's `step(events, { sql, schemaSql, schema })` and returns `{ applied: events.length, skipped: 0 }`. How `CatchUp` sets `search_path` and the lock is in `projector/CatchUp.ts` (not read here).

**SQL owned or issued by these builders.**

- `projection_checkpoints` (per projector schema), `projector/Checkpoint.ts:14-30`:
  ```sql
  CREATE TABLE IF NOT EXISTS projection_checkpoints (
    projection_id TEXT PRIMARY KEY,
    last_sequence_number BIGINT NOT NULL
  )
  ALTER TABLE projection_checkpoints ADD COLUMN IF NOT EXISTS owner_epoch BIGINT NOT NULL DEFAULT 0
  ALTER TABLE projection_checkpoints
    ADD COLUMN IF NOT EXISTS advanced_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS oldest_pending_persisted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS requirement_ms INTEGER,
    ADD COLUMN IF NOT EXISTS paused BOOLEAN
  COMMENT ON TABLE projection_checkpoints IS E'@omit'
  ```
- Claim (`projector/Checkpoint.ts:40`): `INSERT ... (projection_id, last_sequence_number, owner_epoch) VALUES ($id, 0, 1) ON CONFLICT (projection_id) DO UPDATE SET owner_epoch = projection_checkpoints.owner_epoch + 1 RETURNING last_sequence_number, owner_epoch`.
- Advance (`projector/Checkpoint.ts:63`): `INSERT ... VALUES ($id, $seq, $epoch) ON CONFLICT (projection_id) DO UPDATE SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number) WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch RETURNING projection_id`. Zero rows returned means fenced, and the helper fails with `ProjectorLeaseLostError`, which rolls back the enclosing handler transaction.
- `pg_notify('projection_checkpoint_advanced', '{"schema":...,"sequence":...}')` after every checkpoint advance (`projector/Checkpoint.ts` `notifyAdvanced`). Inside the classic handler transaction it is delivered on commit; from the gap filler it is autocommit.
- `getCheckpoint` (both builders): `SELECT last_sequence_number FROM projection_checkpoints WHERE projection_id = $id` through `schemaSql`; returns 0 when no row. Its `search_path` handling makes it work against the projector's schema.
- `projection_setup` (see `ProjectorSetup.ts`) and `projection_undecodable_events` (`projector/Undecodable.ts:15`: columns `projection_id, sequence_number, event_id, tag, reason, detail, skipped_at`, primary key `(projection_id, sequence_number)`, created lazily by a `DO` block).
- `CREATE SCHEMA IF NOT EXISTS`, `SET LOCAL search_path` (via the gate and the wrappers).

**Setup hash.** `setupHashOf` = `projectorSetupHash({ schema, projectorId, setupSource, builderDdl: CHECKPOINT_TABLE_DDL.join(";\n") })`. `setupSource` is `setupFn.toString()` when there is no identity (so a bundler that renames identifiers changes the hash per bundle), else the string `"identity r<revision>[ replay g<replay>]: <tables sorted, comma joined>"` (`:362-368`). Both gates and the step compare this hash.

**Connections.** What the code shows: (1) one reserved pool connection for the lease for the whole tenure, unless a `LeaseSession` is in context, in which case the shared session's one connection serves every projector and the projector holds none (`ProjectorLease.ts:60`); (2) one pool connection at a time while a handler transaction runs; (3) the gap filler's checkpoint writes use further short pool connections and run concurrently with nothing else once an own-tag event arrives (the race interrupts it); (4) each `store.subscribe` (the tenure's own, plus the gap filler's) is a store-side resource whose connection cost belongs to the Postgres store, not to this file (not verified here). On the shared feed there is no per-projector subscription and no gap filler; the projector's cost is the lease plus handler transactions plus the feed's shared connections.

**Shared between the two builders** (module-level, defined once): `makeDateTimeSafeSql`, `makeSchemaSql`, `makeWithSchemaTransaction`, `advanceToFrontierEverySecond`, `SetupIdentity`, `setupHashOf`, `runProjectorSetup`, the checkpoint/lease/undecodable helpers from `projector/*`, the `BuiltRelationalProjector` shape.
**Duplicated** (copy-pasted blocks, not shared): the metrics record (`:780-799` vs `:1897-1916`); the `cpMailbox`/`leaseKey`/`undecodableTracker` set-up; `execute` (`:1253` vs `:2314`, identical shape); `getCheckpoint` (`:1266` vs `:2327`) and `getLag` (`:1278` vs `:2340`); `checkpointStream` (`:1290` vs `:2347`); `runGapFiller` (`:943` vs `:2081`, differs only in `ownSkipped` and a log text); `updateCheckpoint`; the feed consumer/producer wiring (`:1004-1050` vs `:2198-2247`); the `catchUp` unit (`:1305` vs `:2353`, differ only in `apply`); the builder boilerplate (`withId`, `withName`, `withSchema`, `description`, `setup`, `withSetupIdentity`, build-time checks).

**Versus the declared runtime (`projector/Runtime.ts`).** Header and exports only were read (`Runtime.ts:1-230`, `:1020-1050`):

- Same: `runWhileLeased` + `retryTransient` in `execute` (`Runtime.ts:1034-1043`), `claimCheckpointEpoch`/`advanceCheckpoint` fencing, `markFreshness`, `notifyAdvanced`, `Undecodable` tracker/table, the feed (`Feed.EventFeed` chosen by `serviceOption`), `withWideEvent`, `CatchUpUnit`.
- Different: the declared runtime uses `advanceCheckpointMeasured` (freshness columns), batches events and bisects a failing batch to a `ProjectorPoisonError` (which it turns into a defect), reports a `RuntimePhase` (`starting`, `standby`, `setup`, `replaying`, `live`, `stopped`, `error`) through `RuntimeStatus`, sets its phase to `stopped` on a clean interrupt (`Runtime.ts:1044`), and declares its tables instead of running arbitrary setup DDL. The classic builders have no phase, no bisection, no replay-with-pause, and run one transaction per event.
- Neither reuses the other's loop. The classic builders' `BuiltRelationalProjector` interface is the common surface (`BuiltRuntimeProjector extends BuiltRelationalProjector`, `Runtime.ts:231`).

**Metrics and tracing.** Counters `projector_events_processed`, `projector_events_failed` (classic updates both; free only `eventsFailed` for unreadable rows and both in the step path); gauge `projector_lag` is created but never updated anywhere in this file (grep: no `Metric.update(metrics.lag`). `projector_undecodable_events_total` comes from `projector/Undecodable.ts`. Logs: `Effect.logInfo` at start, `logTrace` everywhere else; each trace log is annotated with `trace(...)` from `ProjectorTrace.ts` (lanes `EventStore`, `Producer`, `Queue`, `Handler`, `Checkpoint`). `execute` is annotated with `projector.name`, `projector.schema`, `projector.id`. Wide event per handled event (classic only).

**Invariants relied on.** Sequence numbers start at 1 and are monotonic; `safeFrontier` (when present) is a hard bound for inserts; `subscribe` attaches before returning and delivers parents before children in the backlog; `subscribe`'s `from` token of kind `seq` (built by `sequenceCursor`) means "events after n" for Postgres, SQLite and memory stores; handlers are idempotent (redelivery of the checkpoint event by the free builder and of in-flight events after a fenced rollback is expected).

### Tests

- `test/projector/CatchUp.pg.test.ts`: old builder step (applies, advances, bounds, Busy, GREATEST, no double application, Paused); old builder with a setup identity; old builder with a replay generation; drain.
- `test/projector/Feed.pg.test.ts`: old builder and free builder on the shared feed (`:527`, `:547`), the fenced-hand-off scenario uses a `LeaseSession` layer (`:472`); the `LeaseSession` tests are here too.
- `test/projector/Undecodable.pg.test.ts:339`: classic projector skips and records an undecodable row; its gap filler advances past an unknown tag at the head.
- `test/projector/RelationalProjectorDateTime.pg.test.ts`: DateTime and number-array parameter binding.
- All are Postgres tests behind `PROJECTOR_IT=1` (stated in `Builder.pg.test.ts` header). Not tested (not found by grep): `FreeRelationalProjector.withHandler`'s latch/gap-filler behaviour on the legacy (no-feed) path, `withWideEventContext`, `lastError`, `getLag`, `checkpointStream`, `advanceToFrontierEverySecond` with a store that has no `safeFrontier`, handler-failure behaviour (`eventsFailed`, termination), the no-handler warning path.

### Notes

- Stale/orphan comments: the doc block `:150-189` describes `makeSchemaSql` but sits above the unrelated `toSqlScalar` block (`:190-206`) and the real `makeSchemaSql` (`:231`) has no doc; `:434-449` stacks three comment blocks on `RuntimeConfig`/`WideEventContextFn`; `:1503-1506` is an orphan comment above `FreeStep`'s own doc.
- Comment at `:1158-1164` starts with "BUG (Effect v3 -> v4 migration leftover) ... This catchTag never matched" while the code below already uses `"SchemaError"`; the comment reads as describing a fixed bug.
- `FreeHandlerContext.commitCheckpoint` doc (`:1438-1447`) says a non-increasing sequence number "will cause the projector to crash (Effect.die)". The code does not check; the `GREATEST` upsert silently ignores it.
- `projector_lag` gauge is dead (never updated). `FreeRuntimeConfig.id` is `string | undefined`; `build()` of the classic builder types `Id` const literal, free's does not.
- Casts: two TS-limitation casts on `subscribe` results (`:893`, `:2047`, comments name TS2345) and `as unknown as` for the step's registry-erased events (`:1349`, `:2394`); `Proxy ... as SqlClient.SqlClient` (`:228`, `:257`).
- Style disagreements with the owner's rules that appear here: `new Date().toISOString()` (`:1187`); `Effect.runSync` at build time (`:809`, `:1922`).
- The producer fibre in the classic and free legacy paths (`forkChild` `:905`, `forkScoped` `:2055`) is never joined; whether a failing `store.subscribe` stream surfaces anywhere other than the fibre's own log is not verified.
- Comments mention `PROJECTOR_FEED=1` (`:848`, `:1983`) but the code selects the feed by `Effect.serviceOption(EventFeed)`, not by environment variable.
- Examples in doc comments use RouteLab names (`network_model_projector`, `NetworkModelCreated`, `TerminalDocumented`, `org.id`).

---

## `InMemoryProjector.ts` (470 lines)

**Purpose.** A store-neutral, in-memory projector: fold events matching some tags (optionally lineage-scoped by `tracesTo`) into a value, once (`execute`) or live (`executeLive`, a `SubscriptionRef`). It has no SQL, no checkpoint and no lease. It is what a UI or a local-only runtime uses to hold derived state.

**Entry points.** Package root only (`index.ts:42`, `export *`): `LiveStrategy`, `BuiltInMemoryProjector`, `InMemoryProjectorBuilder`, `InMemoryProjector`, `executeLiveProjection`.

**Imports.** `GraphEventStoreClient.ts` (`EventStoreReader`; type `PersistedStorageError`), `LineageEventFilter.ts` (`makeLineageEventFilter`), types `EventRegistry.ts` (`SealedEventRegistry`), `GraphNode.ts` (`LiveEventNode`); external `effect` only.
**Imported by.** src: `index.ts`. Tests: `test/InMemoryProjector.test.ts`, `test/localOnlyContract.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `LiveStrategy` | type | `{mode:"subscribe"} | {mode:"poll", interval} | {mode:"changes", debounce?}` | how a live projection re-runs |
| `BuiltInMemoryProjector<A>` | interface | `{ execute: Effect<A, never, EventStoreReader>; executeLive(strategy): Effect<SubscriptionRef<A>, PersistedStorageError, EventStoreReader | Scope> }` | the built projector |
| `InMemoryProjectorBuilder<Reg, Tags, A, HasTags, HasState>` | class | private ctor | builder |
| `InMemoryProjector` | const | `{ for }` | entry |
| `executeLiveProjection(execute, strategy)` | function | `<A, R>(Effect<A, never, R>, LiveStrategy) => Effect<SubscriptionRef<A>, PersistedStorageError, R | EventStoreReader | Scope>` | lift any one-shot projection into a live ref (always the re-run path) |

Builder members: `static for(registry)`; `events(tags)` (resets handlers); `startFrom(effect)` (sequence lower bound for `execute`, default `Effect.succeed(0)`); `withInitialState(fn)` (resets handlers; sets state type); `tracesTo(record)` (lineage scope per tag, passed to `makeLineageEventFilter` with `as any`, `:110`); `handle(tag, (state, event) => Effect<A, never, EventStoreReader>)`; `build()` (needs `HasTags` and `HasState`; fold mode); `buildStream(handler)` (needs `HasTags`; handler gets the typed stream and returns the value; cast `stream as unknown as Stream<...>` at `:243`).

### Internal (non-exported) functions and state

- `FoldHandler`, `ErasedFoldHandler`, `HandlersMap`, `BuilderConfig` (types). `eraseHandlers` (`:98`) casts the typed handler map to a string-keyed record. `lineageFilters(config)` (`:102`) maps each tag to a lineage filter.
- `foldLive(execute, foldEvent, filters, window)` (`:263`): the incremental fold used by `build()` in `changes` mode.
- `makeExecuteLive(execute, _startFrom, filters, strategy)` (`:327`): the re-run implementation for `poll`, `subscribe`, and `changes` of opaque projections. `_startFrom` is unused.

### Logic

- **Definition shape.** Tags, `tracesTo`, initial-state factory, one handler per tag. A handler is a pure-ish fold step returning a new state (effectful, with `EventStoreReader` available, no error channel).
- **`execute`** (`build`, `:207`): `store.queryStream(filters, undefined, startSeq)` -> `Stream.runCollect` into an array -> `Effect.reduce(events, initialState, foldEvent)` in the order the store returns (sequence order on sequence stores; parents before children is the store's contract). Tags without a handler pass state through. Store errors become defects (`Effect.orDie`, so the error channel is `never`).
- **`executeLive` for `build()`**: `mode: "changes"` -> `foldLive`; `poll` and `subscribe` -> `makeExecuteLive` (full re-`execute` on each trigger). For `buildStream` and `executeLiveProjection` every mode re-runs the whole `execute`.
- **`foldLive`** (`:263`): (1) `store.subscribe(filters, { from: "now" })` first; (2) run `execute` for history and make the `SubscriptionRef`; (3) fork a scoped loop that groups arrivals with `Stream.groupedWithin(256, window ?? "100 millis")` and, for each batch, reads the ref, folds each delivered event, sets the ref once. Attaching before reading history means an event written in between is folded twice, not missed; handlers must be idempotent (documented at `:259-261`). A failing batch logs `live projection fold failed — subscription kept open` and keeps the previous state; if the whole loop ends for a reason other than interruption it logs `... updates have STOPPED`.
- **`makeExecuteLive`** (`:327`): runs `execute`, creates the ref, then by mode:
  - `poll` (`:400`): `let lastSeenSeq = getLatestSequenceNumber`; every `interval`, read the head; if it advanced, `refold` (full execute, then `SubscriptionRef.set`) and record the head. A failing tick is logged and the loop continues. `refold` never fails (it catches the cause and logs), so `lastSeenSeq` advances even when a refold failed; the failed refold is not retried until the head moves again.
  - `changes` (`:423`): subscribe to **every** tag of the registry (not just this projector's), `from: "now"`; debounce arrivals (`Stream.debounce`, default 100 ms) and `refold` once per burst; the arrivals subscription is attached before the initial value is re-set.
  - `subscribe` (`:438`): `store.subscribeToLatestSequence`, drop the first item (the current head), `refold` per later sequence number.
  - All loops are forked with `forkSupervised`: `Effect.forkScoped` plus a `tapCause` that logs everything except an interruption-only cause.
- **Store coverage (verified from the stores' source):** `changes` uses `subscribe(..., { from: "now" })`, which the memory, SQLite, Postgres and KV stores handle (KV: `GraphEventStoreClientKV.ts:586`). `subscribe` mode needs `subscribeToLatestSequence`: implemented by Postgres (`GraphEventStoreClientPostgres.ts:3456`), SQLite (`:2160`), memory (`:373`); KV dies with a defect (`GraphEventStoreClientKV.ts:2159`). `poll` mode needs `getLatestSequenceNumber`: KV dies (`:2145`). `execute` passes `fromSequenceNumber = 0`, which KV treats as "no bound" (`hasSequenceBound`, `:170`); a `startFrom` above 0 dies on KV. So the projector is store-neutral only in `changes` mode (and `execute`) with default `startFrom`. The doc comment on `BuiltInMemoryProjector.executeLive` says `subscribe` mode is "Postgres only", which is outdated (memory and SQLite also implement it).
- **Ordering assumptions.** Delivery is at-least-once, handlers idempotent and order-insensitive except for the causal order backlinks guarantee (stated at `:19-24`).
- **State exposure.** `SubscriptionRef<A>`: `SubscriptionRef.get` for the current value, `SubscriptionRef.changes` for a stream. The caller controls lifetime through the `Scope`.
- **Errors.** `execute` cannot fail (defects). `executeLive` fails only with `PersistedStorageError` from the initial subscribe in `changes`/`foldLive`; in `poll`/`subscribe` modes the initial `execute` and store calls die rather than fail. A permanently failing fold logs once per arrival.

### Tests

- `test/InMemoryProjector.test.ts`: over the KV store only: `execute` folds history; `changes` re-projects on append; `changes` folds each new event once and ignores sync bookkeeping (`markEventsSynced`).
- `test/localOnlyContract.ts:58`: uses `InMemoryProjector.for(...)` for a local-only contract (not read in full; not verified which modes).
- Not tested: `poll` mode, `subscribe` mode, `buildStream`, `executeLiveProjection`, `tracesTo`, `startFrom`, fold-failure recovery.

### Notes

- `_startFrom` in `makeExecuteLive` is unused; `startFrom` therefore only affects `execute`, never the live re-runs' trigger.
- `executeLiveProjection` has no user in `src` or tests (grep).
- Comments describe UI behaviour ("screen stopped updating", "remount", "unmount", "fn reactivity keys", "per-survey phase fold", "Commands kept working so the app looked frozen"): application context in a library file.
- `let lastSeenSeq` (`:401`) is mutable state inside an `Effect.gen`.
- `tracesTo` typed `Record<string, ReadonlyArray<string>>` and cast to `any` (`:109-110`, comment: per-tag lineage records are checked at the call site).

---

## `ProjectorLease.ts` (222 lines)

**Purpose.** Ensures at most one instance runs a projector at a time, using a Postgres session advisory lock, with a heartbeat and a loop that returns to standby when the lease is lost. It does not guarantee safety alone; the writes are fenced with the checkpoint epoch.

**Entry points.** Package root only (`index.ts:43`, `export *`).

**Imports.** `LeaseSession.ts` (`LeaseSession`); external `effect`, `effect/sql/SqlClient`, type `effect/sql/SqlError`.
**Imported by.** src: `RelationalProjector.ts`, `index.ts`, `projector/Checkpoint.ts`, `projector/Runtime.ts`. Tests: `test/projector/Runtime.pg.test.ts` (imports the error class only).

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `ProjectorLeaseLostError` | class | `Data.TaggedError("ProjectorLeaseLostError")<{ leaseKey: string; reason: string }>` | the lease is gone (session died, heartbeat failed, or a checkpoint write was fenced) |
| `ProjectorLeaseOptions` | interface | `{ pollInterval?, heartbeatInterval?, heartbeatTimeout?, onStandby?: Effect<void> }` (defaults 5 s, 10 s, 5 s) | options |
| `withProjectorLease(leaseKey, body, options?)` | function | `Effect<A, E | ProjectorLeaseLostError | SqlError, R | SqlClient>` | run `body` while holding the lease; picks the shared session if a `LeaseSession` is in context, else its own connection |
| `runWhileLeased(leaseKey, body, options?)` | function | same type | `withProjectorLease` that, on `ProjectorLeaseLostError`, logs a warning and retries (`Effect.retry({ while: isLeaseLost, schedule: spaced(pollInterval) })`) |

### Internal (non-exported) functions and state

- `isLeaseLost` (`:20`): `instanceof` guard.
- `withSharedLease` (`:71`): lease on the `LeaseSession`.
- `withOwnLeaseConnection` (`:118`): lease on a connection reserved for the tenure.

### Logic

- **Mechanism.** Session-level Postgres advisory locks keyed by `hashtextextended(<leaseKey>, 0)` (a 64-bit hash of the text key). There is no lock table; a crashed holder's lock disappears with its session. Both modes use the same hash, so instances in the two modes (and `ProjectorSetup`'s replay lock, which uses `pg_advisory_xact_lock(hashtextextended(leaseKey, 0))`) contend on the same lock.
- **Own-connection mode** (`:118-200`):
  1. `sql.reserve` takes one pool connection for the scope.
  2. Sets, at session level, `tcp_keepalives_idle=30`, `tcp_keepalives_interval=10`, `tcp_keepalives_count=3` through `set_config(..., false)` so a vanished client's lock frees in about a minute (the setting stays on the pooled connection after the scope closes).
  3. `tryAcquire`: `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, uninterruptible, with the unlock finalizer registered in the same masked region: `SELECT pg_advisory_unlock(hashtextextended($1, 0))` with a 5 s timeout, errors ignored.
  4. If not granted: log "held by another instance; standing by", run `onStandby`, then repeat `tryAcquire` every `pollInterval` (the sleep between attempts is interruptible).
  5. Heartbeat: `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted) AS held` on the same connection, every `heartbeatInterval`, each bounded by `heartbeatTimeout`. A SQL error, a timeout, or `held = false` fails with `ProjectorLeaseLostError` (reason `heartbeat failed: ...`, `heartbeat exceeded ...`, or `lock no longer granted to this session`). The check matches any advisory lock of the session, not the specific key (the connection holds only one).
  6. `Effect.raceFirst(body, heartbeat)`: the heartbeat failing interrupts the body and fails the whole effect with `ProjectorLeaseLostError`.
- **Shared mode** (`:71-116`): `session.tryAcquire(leaseKey)` (a `LeaseHandle` or none) in an uninterruptible region that registers `handle.release` as a finalizer; standby polling every `pollInterval`; after acquiring, `Effect.raceFirst(body, lost)` where `lost` is `handle.lost` failed as `ProjectorLeaseLostError`. `heartbeatInterval` and `heartbeatTimeout` of the options are ignored here: the session has its own (`LeaseSessionOptions`).
- **Standby** is observable only through logs and `onStandby`.
- **Used by.** Classic builders (`RelationalProjector.ts:1253`, `:2314`) and the declared runtime (`projector/Runtime.ts:1034`, with `onStandby: setPhase("standby")`). `projector/Checkpoint.ts` reuses the error class for fenced writes (`advanceCheckpoint`, `advanceCheckpointMeasured`). The same advisory key is what a step try-locks (comment at `ProjectorSetup.ts:196-200`); the lock's use inside `projector/CatchUp.ts` was not read.
- **Operational constraint (comment `:41-44`).** The lock must be taken on a session that stays the same: direct to the database or PgBouncer in session mode; transaction mode breaks it.

### Tests

- `test/projector/Runtime.pg.test.ts:479` asserts a `ProjectorLeaseLostError` from a fenced write. No direct test of `withProjectorLease`/`runWhileLeased` election, standby or heartbeat loss was found (grep); the shared session's behaviour is tested in `Feed.pg.test.ts` (see below).

### Notes

- `Effect.repeat({ until: Option.isSome })` plus a fall-through `Effect.die(new Error("lease ... repeat ended without the lock"))` (`:104`) is an unreachable defect guard.
- The error class lives here but is imported by `projector/Checkpoint.ts`, so `projector/*` depends on this file and this file on none of `projector/*`.
- In-comment references: "the runner's page shows it" (`:30`), "shared feed plan §2.2" (`:67`).

---

## `LeaseSession.ts` (278 lines)

**Purpose.** One reserved Postgres connection per process holding every projector's advisory lock, so N projectors cost one connection instead of N. A single heartbeat on that connection checks all held keys. If the connection dies, every holder is told at once.

**Entry points.** Package root only, partly: `LeaseSession` (the service), `leaseSessionLayer` (alias of `layer`), types `LeaseHandle`, `LeaseSessionOptions` (`index.ts:44-45`). Not exported from the root: `make`, `sessionUpGauge`, `sessionKeysGauge`.

**Imports.** None internal. External: `effect` (Context, Deferred, Duration, Effect, Exit, HashMap, HashSet, Layer, Metric, Option, Ref, Schedule, Scope, Semaphore), `effect/Array`, `effect/sql/SqlClient`, type `effect/sql/SqlError`.
**Imported by.** src: `ProjectorLease.ts`, `index.ts`. Tests: `test/projector/Feed.pg.test.ts`, `test/projector/FeedLoad.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `LeaseSessionOptions` | interface | `{ heartbeatInterval?: Duration.Input (10 s); heartbeatTimeout?: Duration.Input (5 s) }` | options |
| `LeaseHandle` | interface | `{ key: string; lost: Effect<string>; release: Effect<void> }` | a granted key; `lost` resolves with a reason; `release` unlocks (best effort) |
| `LeaseSession` | class (Context service, key `"graph-eventstore/LeaseSession"`) | `{ tryAcquire(key): Effect<Option<LeaseHandle>, SqlError>; held: Effect<HashSet<string>>; up: Effect<boolean> }` | the session service |
| `sessionUpGauge` | const | `Metric.gauge("projector_lease_session_up")` | 1 while a connection is open (exported from the module, not the root) |
| `sessionKeysGauge` | const | `Metric.gauge("projector_lease_session_keys")` | number of locks held |
| `make(options?)` | function | `Effect<LeaseSession shape, never, SqlClient | Scope>` | build the service; adds a finalizer that ends the current generation with "process shutting down" |
| `layer(options?)` | function | `Layer<LeaseSession, never, SqlClient>` | `Layer.effect(LeaseSession, make(options))` |

### Internal (non-exported) functions and state

- `Generation` (`:59`): one reserved connection: `{ id, query, scope, holders: Ref<HashMap<key, Deferred<reason>>>, ended: Deferred<reason> }`.
- `current: Ref<Option<Generation>>`, `opening: Semaphore(1)`, `counter: Ref<number>` (`:82-84`).
- `publishKeys` (`:86`): updates both gauges.
- `end(gen, reason)` (`:101`): idempotent via `Deferred.succeed(gen.ended)`; clears `current` if it still points at this generation; resolves every holder's deferred with the reason; logs a warning with the count lost; `SELECT pg_advisory_unlock_all()` (5 s timeout, errors ignored); closes the generation's scope (returns the connection); runs uninterruptibly.
- `heartbeatOf(gen)` (`:124`), `open` (`:175`), `generation` (`:212`), `tryAcquire` (`:218`), `acquireOn` (`:221`).

### Logic

- **Generation lifecycle.** `open` (under the `opening` semaphore, lazily on the first `tryAcquire`): create a `Scope`, `sql.reserve` into it, set the three TCP keepalive parameters (`set_config(..., false)`), fork the heartbeat into that scope (`forkIn`, made interruptible so scope close can end it), store as `current`, log "Lease session N opened". A generation lives until its heartbeat fails, an acquire query errors, or the process shuts down. It stays open with zero holders.
- **`acquireOn`** (`:221`): returns none if this process already holds the key (`holders` has it); else `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`; a query error ends the generation (`acquire failed: ...`) and fails with the `SqlError`; on grant, a `Deferred` is stored in `holders` under the key and a `LeaseHandle` is returned. `release` removes the entry only if it is still this handle's deferred, then `SELECT pg_advisory_unlock(hashtextextended($1, 0))` (5 s timeout, errors ignored). `lost` is `Effect.raceFirst(Deferred.await(lost), Deferred.await(gen.ended))`.
- **Heartbeat** (`:124`): one query for all keys held when the read began:
  ```sql
  SELECT k AS key FROM unnest($1::text[]) AS k
  WHERE EXISTS (
    SELECT 1 FROM pg_locks l
    WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
      AND l.objsubid = 1
      AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(k, 0)
  )
  ```
  Keys missing from the result are removed from `holders` and their deferreds resolved with `"lock no longer granted to the shared lease session"` (only that holder loses). A SQL error or a timeout (`heartbeatTimeout`) ends the whole generation, forked detached because `end` closes the scope the heartbeat runs in. Repeats `Schedule.spaced(heartbeatInterval)`. The bit arithmetic relies on the two-int form of a bigint advisory lock (`objsubid = 1`) and on bigint wrap-around for keys whose high half has the top bit set; not verified by running.
- **Loss handling**: all holders of a dead generation receive the reason; `ProjectorLease.withSharedLease` converts it to `ProjectorLeaseLostError`; `runWhileLeased` waits `pollInterval` and calls `tryAcquire` again, which opens a new generation. Locks are released in `end` by `pg_advisory_unlock_all()` and by returning the connection.
- **Concurrency.** Opening is serialised by the semaphore; queries from many fibres share one connection (queued by the driver). `tryAcquire` and `end` are uninterruptible; the generation's heartbeat is interruptible.
- **Who uses it.** Only `ProjectorLease.ts` (`serviceOption(LeaseSession)`). The library never provides the layer itself; it is provided by an application (the runner) and in the two `*.pg.test.ts` files. Without it each projector reserves its own connection. The declared runtime and the classic builders get the same behaviour through `runWhileLeased`.

### Tests

- `test/projector/Feed.pg.test.ts:472-515`: acquire two keys, a second acquire of a held key returns none, held set, a lost generation reports a reason matching `/heartbeat/`, `up` goes false, reacquire opens a new generation; a fenced hand-off scenario with a 200 ms heartbeat. `FeedLoad.pg.test.ts` imports it for load runs. PgBouncer behaviour, partial loss (one key stolen) and the gauges are not directly asserted (not found).

### Notes

- `make` is exported from the module but not from the root; the root exposes it only through `leaseSessionLayer`.
- Comments reference "shared feed plan §2.2" (`ProjectorLease.ts:67`) and "The server only notices a vanished client through TCP keepalives" (duplicated in `ProjectorLease.ts:134`).
- The keepalive `set_config(..., false)` is session-scoped and persists on the pooled connection after the generation closes.

---

## `ProjectorSetup.ts` (321 lines)

**Purpose.** Runs a projector's DDL only when its fingerprint changed, in one transaction, under a process- and instance-wide advisory lock and a short `lock_timeout`, and records what ran in `<schema>.projection_setup`. It also carries an old-builder "replay generation" that truncates tables and resets the checkpoint. It exists because idempotent DDL (`ADD COLUMN IF NOT EXISTS`) still takes ACCESS EXCLUSIVE locks and deadlocked against readers.

**Entry points.** Package root only (`index.ts:46`, `export *`).

**Imports.** `DdlHash.ts` (`hashDdl`: sha256 hex over the joined statements, via `@noble/hashes`); external `effect`, `effect/sql/SqlClient`, type `effect/sql/SqlError`.
**Imported by.** src: `RelationalProjector.ts`, `index.ts`, `projector/CatchUp.ts`, `projector/Metadata.ts`, `projector/Setup.ts`. Tests: `test/ProjectorSetup.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `projectorSetupHash(parts)` | function | `{ schema, projectorId, setupSource, builderDdl } => string` | `hashDdl(["projector-setup/v1", schema, projectorId, builderDdl, setupSource])` |
| `SetupRecord` | interface | `{ hash, version, modelHash: string | null, appliedAt: string, details: unknown }` | one row of `projection_setup` |
| `readSetupRecord(schema, projectorId)` | function | `Effect<Option<SetupRecord>, SqlError, SqlClient>` | the last recorded setup, none when the table or row is missing; reads `to_jsonb(s)`, so older tables without newer columns still read |
| `lockForSetup(lockTimeout = 5 s)` | function | `Effect<void, SqlError, SqlClient>` | inside a transaction: `pg_advisory_xact_lock(hashtextextended('projector-setup', 0))`, then `SET LOCAL lock_timeout = '<ms>ms'` |
| `recordSetup(schema, projectorId, record)` | function | `{ hash, version?, modelHash?, details? }` | create/upgrade `projection_setup` and upsert the row |
| `GatedSetupOptions<E, R>` | interface | `{ schema, projectorId, setupHash, apply, lockTimeout?, replay?: { generation, tables, leaseKey? } }` | input to the gate |
| `GatedSetupOutcome` | interface | `{ ran: boolean; replay: boolean }` | result |
| `runGatedSetup(options)` | function | `Effect<GatedSetupOutcome, E | SqlError, R | SqlClient>` | the gate |

### Internal (non-exported) functions and state

- `SETUP_GATE_VERSION = "projector-setup/v1"` (`:11`): bump to rerun every setup. `SETUP_LOCK_KEY = "projector-setup"` (`:18`). `DEFAULT_LOCK_TIMEOUT = 5 s` (`:27`). `quoteIdent` (`:92`). `readStoredSetupHash` (`:94`).

### Logic

- **Tables owned.** `<schema>.projection_setup`, created by `recordSetup` (`:133`):
  ```sql
  CREATE TABLE IF NOT EXISTS <schema>.projection_setup (
    projection_id TEXT PRIMARY KEY,
    setup_hash TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
  ALTER TABLE <schema>.projection_setup
    ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS model_hash TEXT,
    ADD COLUMN IF NOT EXISTS details JSONB
  COMMENT ON TABLE <schema>.projection_setup IS E'@omit\nThe setup DDL last applied per projector ...'
  ```
  The `ALTER` runs only when fewer than three of the three newer columns exist (a `pg_attribute` count, `:140-153`). The upsert: `INSERT ... ON CONFLICT (projection_id) DO UPDATE SET setup_hash = EXCLUDED.setup_hash, applied_at = now(), version = COALESCE($version::int, projection_setup.version), model_hash = COALESCE(EXCLUDED.model_hash, projection_setup.model_hash), details = COALESCE(EXCLUDED.details, projection_setup.details)`; a new row gets `version = COALESCE($version, 0)`.
- **Gate (`runGatedSetup`, `:239`)**:
  1. Unlocked fast path: `readSetupRecord` (a `to_regclass` catalog lookup, then one read); if the stored hash equals `setupHash`, log debug and return `{ ran: false, replay: false }`. Cost: ACCESS SHARE only.
  2. Otherwise, in one `sql.withTransaction`: `lockForSetup` (serialises all setups); re-read the record (another instance may have applied the same setup while this one waited: returns `ran: false`); `CREATE SCHEMA IF NOT EXISTS` unless `public`; `SET LOCAL search_path TO <schema>, public`; run `apply`.
  3. Replay (old builders' `SetupIdentity.replay`): replay is true only when there is a record whose `version < generation` (a fresh schema, no record, is no replay; an old builder's record has version 0, so generation 1 triggers one). If `version > generation`, a warning says no replay. On replay: if `leaseKey` is given, `pg_advisory_xact_lock(hashtextextended(leaseKey, 0))` (waits, under `lock_timeout`, for any step or session holder of that unit's lock); `TRUNCATE "<schema>"."<t>", ...` for every table; `UPDATE <schema>.projection_checkpoints SET last_sequence_number = 0 WHERE projection_id = $id` (the table must exist: `apply` creates it).
  4. `recordSetup` with the hash (and `version = generation` when a replay is declared); log "applied".
  5. Whole thing runs inside `Effect.withSpan("projector.setup", { attributes: { "projector.schema", "projector.id" } })`.
- **Errors.** A deadlock or `lock_timeout` (SQLSTATE 55P03) rolls back and fails with a `SqlError`; `TransientError.isTransientError` treats 55P03 and 40P01 as transient, and the classic builders' `retryTransient` re-runs the tenure with backoff. `apply` errors propagate as `E`.
- **Relationship to the declared runtime.** The declared `projector/Setup.ts` reuses `lockForSetup`, `readSetupRecord` and `recordSetup` (importing from this file) but has its own `runSetup` with its own version string `"projector-declared-setup/v1"` (`Setup.ts:15`), a model hash over the declaration (`modelHash`), catalog diffing (`Diff`) and migrations. It also puts `CHECKPOINT_TABLE_DDL` in its DDL. `SetupRecord.modelHash`, `.version`, `.details` are filled only by the declared builder (and `version` by the old builders' replay). `DdlHash.ts` is shared by both. `projector/Metadata.ts` and `projector/CatchUp.ts` read the record to report or compare setups.

### Tests

- `test/ProjectorSetup.test.ts`: `runGatedSetup` runs the DDL once per setup text and again when it changes; rolls back and records nothing when the DDL fails; a blocked lock wait ends in a transient lock timeout. Replay-generation behaviour is exercised in `test/projector/CatchUp.pg.test.ts:487`. Not directly tested: `lockForSetup` ordering under concurrent setups, the `ALTER` upgrade path of an old `projection_setup`, and the "version > generation" warning.

### Notes

- The setup hash covers the setup function's own source text; a change in a helper it calls is not seen (documented at `RelationalProjector.ts:388`), which is why `SetupIdentity` exists.
- `@omit` in the table comment is a PostGraphile smart tag baked into the DDL. Comment `:221` names "gql-api" as the reader that deadlocked.
- `hashtextextended(key, 0)` is used for all advisory locks in this area; a 64-bit hash collision between different keys is possible in theory.

---

## `ProjectorTrace.ts` (239 lines)

**Purpose.** A debug aid: lets classic-projector code annotate log lines with a lane-to-lane message (e.g. `Producer -> Queue: offer`), captures those annotations in an in-memory buffer through a custom `Logger`, and renders them as a Mermaid sequence diagram. It uses Effect logging only; it does not use `effect-wide-event` and records no spans.

**Entry points.** Package root only (`index.ts:47`, `export *`).

**Imports.** None internal; external `effect` (`Effect`, `Logger`, `Option`, `References`).
**Imported by.** src: `RelationalProjector.ts` (`trace` only), `index.ts`. Tests: none. No other use of `makeProjectorTraceLogger` or `renderMermaidSequenceDiagram` in `src` or the docs apart from a history note (`docs/history/2026-03-14-projector-sequence-diagram-tracer.md`).

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `Lane` | type | `"EventStore" | "Producer" | "Queue" | "Handler" | "Checkpoint"` | the five lanes |
| `TraceEventData` | interface | `{ tag?, seq?, count? }` | payload of a trace |
| `TraceEvent` | interface | `{ timestamp, projector, from: Lane, to: Lane, action, data? }` | a captured trace |
| `trace(projector, from, to, action, data?)` | function | returns `Effect.annotateLogs("trace", JSON.stringify({p,f,t,a,d?}))` (pipeable) | tags a log effect |
| `ProjectorTraceLoggerResult` | interface | `{ logger: Logger<unknown, void>; getEvents(): readonly TraceEvent[] }` | |
| `makeProjectorTraceLogger(opts?)` | function | `{ maxEvents? (500) } => ProjectorTraceLoggerResult` | a `Logger` that buffers trace-annotated entries |
| `renderMermaidSequenceDiagram(events)` | function | `(readonly TraceEvent[]) => string` | Mermaid `sequenceDiagram` text |

### Internal (non-exported) functions and state

- `TraceAnnotation` (compact wire form `{p,f,t,a,d?}`), `ASYNC_ACTIONS` (`"gap-event"`, `"gap-interrupt"`, `"latch-close"`), `ERROR_ACTIONS` (`"error"`), `abbreviate(name)` (initials of camel/space-separated words, else first two letters uppercased), `LANE_SUFFIXES` (ES, P, Q, H, C), `LANE_LABELS` (identity map), `formatData(action, data)`.

### Logic

- **Recording.** `trace(...)` is applied with `.pipe(...)` to an existing `Effect.logTrace(...)`; it annotates the log with key `"trace"` holding the JSON string. `JSON.stringify` runs when the pipe argument is built, i.e. each time that code path runs, whether or not any trace logger is installed or the trace level is enabled.
- **Capture.** `makeProjectorTraceLogger` builds a `Logger.make(({ fiber }) => ...)` that reads `fiber.getRef(References.CurrentLogAnnotations)["trace"]`, parses the JSON, and pushes `{ timestamp: Date.now(), projector, from, to, action, data }`; malformed JSON is skipped silently; once the buffer holds `maxEvents` it silently drops everything. Non-trace logs return early. The caller installs the logger (e.g. through `Logger.layer`) and reads `getEvents()`; nothing in the library does this.
- **Rendering.** One `box <projector>` per projector in order of first appearance, five participants each (`<abbr>_<lane suffix> as <lane>`; abbreviation collisions get a numeric suffix), then one message per event: `-x` for `error`, `-->>` for the async actions, `->>` otherwise; label `action(tag, seq, count)`. An empty list returns `sequenceDiagram\n  Note over ES: No trace events captured\n` where `ES` is not a declared participant.
- **Actions emitted by the code** (`RelationalProjector.ts`): `deliver`, `offer`, `take`, `gap-subscribe`, `gap-advance`, `gap-interrupt`, `latch-close`, `latch-open`, `skip`, `advance`, `error`. `gap-event` (in `ASYNC_ACTIONS`) is never emitted.
- **Observability scope.** No spans, no metrics, no wide event. Wide events (`effect-wide-event`) and the `projector.setup` span live in `RelationalProjector.ts` and `ProjectorSetup.ts`.

### Tests

None.

### Notes

- Uses `for`/`while`/`new Set`/`new Map` and mutable arrays (`:184-202`, `:210`), against the owner's style rules for Effect code.
- Doc example in `abbreviate` uses application names (`NetworkModel`, `SamplingTargetProgress`, "Projector (Legacy Schema)").
- The comment at `:78` says non-trace logs are "zero overhead"; the logger still runs for every log call, it only returns early.

---

## `AGENTS.md` (139 lines): which statements still hold

The document says it describes `RelationalProjector` and `FreeRelationalProjector`. Checked against `RelationalProjector.ts` and `projector/Checkpoint.ts`:

| Statement | Status |
|---|---|
| A checkpoint is a commitment: everything up to it is processed or acknowledged as irrelevant (lines 5-21) | True. |
| On restart the projector subscribes from `checkpoint + 1` (line 14) | True for `RelationalProjector` (`sequenceCursor(initialCheckpoint)` = after). False for `FreeRelationalProjector`, which starts at `max(0, checkpoint - 1)` and re-delivers the checkpoint event (`:1990`). |
| Irrelevant events are advanced by "the sync stream", an unfiltered `subscribeToLatestSequence` subscription, throttled to one write per 300 ms (lines 31-43, 86-92) | False. Neither builder calls `subscribeToLatestSequence` (only `InMemoryProjector` does). Irrelevant events are skipped by a **gap filler**: a `subscribe` on every registry tag not in the projector's tags, batched `groupedWithin(1000, 500 ms)`, plus `advanceToFrontierEverySecond` (every second, using `safeFrontier`). On the shared feed neither exists: `runQueueProducer`'s idle advance does it. |
| "Both projector builders use an Effect `Latch`" (line 40) | False. Only the free builder has a `Latch` (`:2017`). The classic builder coordinates with `TxQueue.peek` raced against the gap filler. |
| Classic lifecycle: `commit()` closes the latch, `Effect.ensuring(latch.open)` reopens it (lines 54-58) | False. No `commit()`, no latch, no `ensuring` in the classic builder. |
| Free lifecycle: the stream closes the latch on delivery (`Stream.tap(() => latch.close)`), `commitCheckpoint` persists and opens it (lines 64-68) | Partly true. The latch is closed in the producer (`:2043`) and on each take (`:2190`); `commitCheckpoint` opens it **only if the queue is empty** (`:2159-2167`), otherwise it stays closed. Accumulate-then-commit with replay on restart holds. |
| `latch.whenOpen(effect)` on the sync-stream side (line 81) | False. The code uses a worker that awaits the latch (`latch.await`, `:2261`) then races the gap filler against a `PubSub` signal. |
| Handler priority over the checkpoint advancer (lines 36, 76-84) | True in effect: arrival of an own-tag event interrupts the gap filler (classic: race with `peek`; free: race with `PubSub.take`). |
| Upsert uses `GREATEST` so the checkpoint never goes backwards (lines 94-102) | True, but incomplete: the upsert now also has `WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch` and fails with `ProjectorLeaseLostError` when fenced (`projector/Checkpoint.ts:63`). |
| `subscribeToLatestSequence` is implemented in Postgres by listening to the `event_updates` NOTIFY channel (lines 104-111) | Not verified here (store file not in this area). It exists in the memory and SQLite stores too, and the KV store dies (`GraphEventStoreClientKV.ts:2159`). |
| Do not use `let`/mutable state for cross-fibre signalling (line 125) | The advice is not followed everywhere: `InMemoryProjector.ts:401` and `TransientError.ts:143` keep `let` state. |
| `getLag = latestSeq - checkpoint` (lines 137-139) | True (`:1285`, `:2344`); it uses `getLatestSequenceNumber`, not `safeFrontier`, so a head of unknown-tag events can show as lag until the frontier step moves the checkpoint (within a second). |
| (absent from the document) | Lease and epoch fencing, setup gate and `projection_setup`, `search_path` isolation and the DateTime-safe client, undecodable-row skipping and `projection_undecodable_events`, the shared feed path, `catchUp` steps, `retryTransient` restarts, `SetupIdentity`. |
