# Declared projector: runtime, feed, catch-up, drain, freshness

The dynamic half of `src/projector/`: `Runtime.ts` turns a declaration plus handlers into a long-running projector (lease, epoch-fenced checkpoint, batches in one transaction, poison bisection); `Feed.ts` and `Consumer.ts` let many projectors in one process share one event reader; `CatchUp.ts`, `Drain.ts` and `ReadFreshness.ts` step a projector one bounded transaction at a time without a long-running fibre.
`Checkpoint.ts` and `Undecodable.ts` own the two bookkeeping tables (`projection_checkpoints`, `projection_undecodable_events`) that this runtime shares with the classic projectors; `Freshness.ts` holds the latency-tier vocabulary; `TieredSemaphore.ts` and `Process.ts` are small helpers; `testing.ts` is the Postgres test harness (published as `graph-eventstore/projector/testing`).
The events come from any `EventStoreReader` (the memory store works, `testing.ts` proves it); the projection tables, the checkpoint, the locks and the notifications are Postgres only (`SqlClient` plus raw Postgres SQL). Several comments and names (gql-api, Lambda, SQS, ECS, Kubernetes runner, `PROJECTOR_FEED`, `routelab` database) belong to the application this library was extracted from.

Source root: `packages/graph-eventstore/src/projector/`. Paths in the section headings are relative to `src/`. Tests live in `src/test/projector/`. Entry points: everything except `testing.ts` is exported from `projector.ts` (subpath `graph-eventstore/projector`) through `projector/index.ts`; the package root, `memory`, `sqlite`, `postgres`, `kv` and `display-alias` export none of it. `testing.ts` is the separate subpath `graph-eventstore/projector/testing`. The static half (`Builder`, `Declaration`, `Intent`, `Combine`, `Emit`, `Diff`, `Setup`, `Lookup`, `Metadata`) is mapped in `08-projector-declared-model.md`; the classic builders and the lease are in `07-projectors-classic.md`.

## How the pieces fit

```
Projector.for(registry)....build()            (Builder.ts, map 08)
      |
      v  Runtime.make(spec)  ->  BuiltRuntimeProjector
           .execute            long-running: lease -> tenure -> lane loop     (host 1: runner)
           .catchUp            CatchUpUnit: one bounded step                  (hosts 2 and 3)
           .runUntilCaughtUp   no lease, whole backlog, then returns          (tests, harness)
           .openTenure         setup + epoch claim + lookups, no lease        (tests, harness)

Host 1  a long-running runner      Runtime.execute  (per projector, one fibre each)
        |  feed absent  -> store.subscribe per projector, unbounded Queue, own idle tick
        |  feed present -> Feed.EventFeed: ONE reader per process, a window of decoded events,
        |                  each projector is a cursor (Consumer.make); database catch-up under a
        |                  TieredSemaphore; handler transactions under BatchPermits
Host 2  a serverless drain         Drain.run / Drain.runAll over CatchUpUnit.step
        |  "run until caught up, then exit" within a time budget; transaction advisory locks only
        |  (no lease session), so it works behind a transaction-mode pooler; Process.provideBounded
        |  bounds the teardown of a one-shot CLI process
Host 3  read-time freshness        ReadFreshness.ensure(requirements, deadline)
           steps the INTERACTIVE units a read depends on up to a sequence token, before the
           caller (an API server) falls back to waiting for the checkpoint to advance
```

What the three hosts share:

- **The step lock.** The runner holds a session-level advisory lock `pg_try_advisory_lock(hashtextextended('projector:<schema>.<id>', 0))` for its whole tenure (`ProjectorLease.ts`, map 07). A step takes `pg_try_advisory_xact_lock` on the same key (`CatchUp.ts:388`). Session and transaction advisory locks on one key conflict, so while a runner holds a projector, steps return `Busy`; while a step runs, a runner waits in standby. There is no other coordination between the hosts.
- **The checkpoint row.** `projection_checkpoints` in the projector's schema. The runner writes it fenced by `owner_epoch` (`advanceCheckpoint`, `advanceCheckpointMeasured`); a step writes it with `GREATEST` and no epoch (`advanceCheckpointStep`). All writers use `GREATEST`, so the row never moves backwards.
- **The model hash gate.** The runner runs `Setup.runSetup` itself (DDL, replay on a `.version` bump). A step never runs DDL; it compares `projection_setup` with what its code declares and answers `SetupMismatch` if they differ (`CatchUp.ts:330`). The DDL owner for steppers is the `CatchUpUnit.setup` effect (`install`), called by a deploy/backfill process.
- **Unreadable rows.** Both runtimes and steps record rows the store cannot decode in `projection_undecodable_events` and advance past them.
- **Freshness.** A projector declares a latency requirement (`Freshness`: INTERACTIVE 1 s, NEAR 5 s, ANALYTIC 1 min). On the feed it sets the linger, batch cap and permit priority and is measured; for steps it sets the batch size (`maxBatch`); for read-time freshness it decides eligibility (INTERACTIVE only).

Optional store members used (all four live on `EventStoreReader`, `GraphEventStoreClient.ts:1091-1131`; only the Postgres store implements the last four, `GraphEventStoreClientPostgres.ts:3207-3214`):

| Member | Optional? | Called by | Without it |
|---|---|---|---|
| `getLatestSequenceNumber` | required | Runtime (`getLag`, frontier fallback), Feed (frontier fallback, stall watchdog), CatchUp (the upper bound of every step), Drain (`head`) | n/a |
| `queryStream(filters, max, from, {onUndecodable})` | required | Runtime `backlog` (`:778`), Feed fallback `readRangeVia` (`:428`), CatchUp fallback `read` (`:416`) | n/a; `onUndecodable` is honoured by Postgres only, others ignore it |
| `queryCount(filters, max, from)` | required | Runtime `idleStep` (`:813`) | n/a |
| `subscribe(filters, {from, onUndecodable})` | required | Runtime `runLeased` (`:848`), feed-less path only | n/a |
| `getById` | required | CatchUp `prefetchParents` (`:238`); handlers through `HandlerContext`/lookup | n/a |
| `safeFrontier` | optional, Postgres only | Runtime `openTenureWith` (`:458`), `runUntilCaughtUp` (`:792`), `idleStep` (`:810`); Feed `frontierNow` (`:501`) | each falls back to `getLatestSequenceNumber` (`store.safeFrontier ?? store.getLatestSequenceNumber`). CatchUp and Drain never read `safeFrontier`; they always use the head |
| `safeFrontierChanges` | optional, Postgres only | Feed `awaitFrontierAbove` (`:578`) | the reader sleeps `pollInterval` (default 5 s) between fills instead of waking on a change |
| `readRange` | optional, Postgres only | Feed `readRange` (`:500`), CatchUp `read` (`:407`) | Feed uses `readRangeVia(store)` (`Feed.ts:419`, built on `queryStream`, no limit pushed down); CatchUp uses `queryStream` + `Stream.take(limit)` (`CatchUp.ts:414`) |
| `unregisteredTagsBetween` | optional, Postgres only | `Undecodable.warnUnregistered` (`Undecodable.ts:193`), called by Runtime (`:797`, `:815`, `:1011`) and the classic builders | silently does nothing |

---

## `projector/Runtime.ts` (1140 lines)

**Purpose.** Builds a long-running projector from a `RuntimeSpec`: the declared tables, one handler per event tag, optional freshness, version, escapes, migrations and a deferred `settle` step. `make` returns a `BuiltRuntimeProjector` that is also a `BuiltRelationalProjector` (the classic builders' public surface), plus a `catchUp` unit for the drain and read-time steps. A tenure runs setup, claims an epoch, then loops: take events, run their handlers (which return `Intent` values), merge the intents (`Combine`), render and run SQL (`Emit`), and write the checkpoint, all in one transaction per batch. A failing batch is bisected to the single event that fails.

**Entry points.** `projector.ts`: namespace `Runtime` (everything), types `BuiltRuntimeProjector`, `Handler`, `HandlerContext`, `HandlerSpec`, `LaneItem`, `RuntimePhase`, `RuntimeSpec`, `RuntimeStatus`, `Tenure`, and the classes `DeclarationError`, `ProjectorPoisonError`. `make` and `SetupError` are reachable only as `Runtime.make` and `Runtime.SetupError`. `Builder.ts` calls `make`.

**Imports.** Internal: `Cursor.ts` (`sequenceCursor`), `GraphEventStoreClient.ts` (`EventStoreReader`, `UndecodableEvent`; type `PersistedStorageError`), `LineageEventFilter.ts`, `ProjectorLease.ts` (`runWhileLeased`; type `ProjectorLeaseLostError`), `TransientError.ts` (`isTransientError`, `retryTransient`), `projector/CatchUp.ts`, `Checkpoint.ts`, `Combine.ts`, `Consumer.ts`, `Declaration.ts`, `Emit.ts`, `Feed.ts`, `Freshness.ts`, `Lint.ts`, `Lookup.ts`, `Setup.ts`, `Undecodable.ts`; type-only `EventRegistry.ts`, `RelationalProjector.ts` (`BuiltRelationalProjector`, `ProjectorLastError`), `Diff.ts`, `Intent.ts`, `Parse.ts`. External: `effect`, `effect/Array`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type), `effect-wide-event` (`WideEvent`, `withWideEvent`).
**Imported by.** src: `Builder.ts`, `index.ts`, `testing.ts`, `Metadata.ts` (type). Tests: `Builder.pg.test.ts`, `Feed.pg.test.ts`, `FeedLoad.pg.test.ts`, `Runtime.pg.test.ts`, `Undecodable.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `HandlerContext` | interface | `{ lookup: Lookup.Lookup; schema: string; sql: SqlClient }` | what a handler receives with the event; `sql` is for building `raw` intents only (the runtime runs them in the batch transaction) |
| `Handler` | type | `(event: AnyEvent, ctx) => Effect<ReadonlyArray<Intent>, unknown, EventStoreReader>` | a handler returns intents; it may read the DAG (`backlinks.x.fetch`) through the store |
| `HandlerSpec` | interface | `{ run: Handler; sequential?: boolean; bulk?: boolean }` | `sequential`: flush the batch before it, run it alone in its own transaction. `bulk`: a batch that is mostly bulk tags takes its permit one priority lower |
| `RuntimeSpec` | interface | see below | the whole definition |
| `RuntimePhase` | type | `"starting" \| "standby" \| "setup" \| "replaying" \| "live" \| "stopped" \| "error"` | where the projector is in its life |
| `RuntimeStatus` | interface | `{ phase; setup: Option<SetupOutcome>; replayUntil: Option<number> }` | the value of `status` |
| `ProjectorPoisonError` | class (`Data.TaggedError`) | `{ projectorId, seq, tag, eventId, cause }` | the event a bisected batch isolated: it fails on its own |
| `DeclarationError` | class (`Data.TaggedError`) | `{ projectorId, detail }` | the declaration has parse problems or lint findings |
| `Tenure` | interface | `{ epoch; checkpoint; process(items); settle; advanceTo(seq) }` | the open tenure's operations (see Logic) |
| `LaneItem` | type | `AnyEvent \| UndecodableEvent` | what a lane takes, in sequence order |
| `SetupError` | type | `DeclarationError \| DeclarationDriftError \| DdlParseError \| PersistedStorageError` | errors of opening a tenure besides `SqlError` |
| `BuiltRuntimeProjector<Id>` | interface | extends `BuiltRelationalProjector` | the built projector (members below) |
| `make` | function | `<const Id>(spec: RuntimeSpec & {id: Id}) => BuiltRuntimeProjector<Id>` | the constructor; synchronous, does no I/O |

`RuntimeSpec` fields: `id`, `name`, `description?`, `schema`, `registry: SealedEventRegistry`, `declaration: ReadonlyArray<DeclarationItem>`, `handlers: Record<tag, HandlerSpec>` (the keys are the subscribed tags), `batchSize?` (default `PROJECTOR_BATCH_SIZE` env, else 1000), `idleTick?` (default 1 s: how often an idle lane reads the frontier), `carrier?` (force an emission carrier, benchmarks), `version?` (default 0; a bump truncates the declared tables and replays from 0), `escapes?`, `migrations?`, `lint?` (`LintOptions`; its `schema` is the schema the declaration's smart tags name, kept when a harness rebinds `schema`), `wideEventContext?(event)`, `freshness?: Freshness`, `settle?: Effect<unknown, unknown, SqlClient>` (deferred work, see below).

`BuiltRuntimeProjector` members (besides the classic `id`, `name`, `description`, `eventTags`, `execute`, `metrics`, `getLastError`, `getUndecodable`, `getCheckpoint`, `getLag`, `checkpointStream`):

- `schema`, `declarationItems`, `spec` (the harness rebinds `schema` by spreading it), `version`.
- `declaration: Effect<ProjectorDeclaration, DeclarationError>`: parsed once (`Effect.cached`, `:373`); fails with the parse problems plus `Lint.lint` findings joined into one `detail` string.
- `status: SubscriptionRef<RuntimeStatus>`.
- `openTenure: Effect<Tenure, SetupError | SqlError, SqlClient | EventStoreReader | Scope>`: setup, epoch claim and lookups, no lease. The entry for tests and the harness.
- `runUntilCaughtUp: Effect<number, ..., SqlClient | EventStoreReader>`: no lease; processes every stored event of the tags after the checkpoint, advances to the frontier, runs `settle`, returns the checkpoint.
- `catchUp: CatchUpUnit<Id>`: the step unit (see `CatchUp.ts`).

### Internal (non-exported) functions and state

- `BatchFailed` (`:186`): private `TaggedError { cause }`, "a batch attempt failed for a reason other than a fence". Bisection keys on it.
- `CATCH_UP_GROWTH = 4` (`:69`): the feed lane may grow its batch up to 4x its own while it reads full batches from the database.
- `batchSizeFromEnv` (`:271`): reads `process.env["PROJECTOR_BATCH_SIZE"]`; accepts a positive integer, else 1000.
- `isParseError` (`:284`): `Schema.isSchemaError`. `isStoredUndecodable` (`:287`): `Predicate.isTagged(u, "StoredPayloadUndecodable")`. Both mean "the handler could not read what it needs"; those events are skipped, not poison.
- `isEvent`, `bySequence`, `messageOf`, `runsOf` (`:305`, recursive: splits a list into runs at items for which `isSequential` holds; a sequential item is a run of one).
- Per-built-projector state (survives lease hand-offs): `undecodableTracker`, `metrics`, `lastErrorRef`, `cpMailbox` (`Queue.sliding(1)` made with `Effect.runSync`, `:360`), `statusRef` (`:363`), `declaration` (cached).
- `emitSegmentWith(tables, sql)` (`:394`): runs one `Combine` segment: `Data` -> `Emit.emit` for its tables, then runs each `restate` (`r.run({sql})`), `combine`s the resulting intents and recurses; `Raw` -> runs `raw.raw.sql` and reports no statement results; `Sequential` -> nothing (a marker).
- `tablesOf` (`:426`), `installSetup` (`:438`: `runSetup({schema, projectorId, declaration, version, escapes, migrations, freshness?})`).
- Inside `openTenureWith` (`:450`): `advanced`, `inTransaction`, `checkpointWrite`, `advanceTo`, `commit`, `batchContext`, `attempt`, `poison`, `skipUndecodable`, `isolated`, `settle` (the bisecting function, not the spec's `settle`), `settleRun`, `process`, `settleDeferred`.
- After it: `backlog` (`:773`), `idleStep` (`:807`), `settleWhenIdle` (`:824`), `runLeased` (`:837`), `runLeasedOnFeed` (`:889`), `runLeasedChosen` (`:1030`).

### Logic

**Phases and status.** `statusRef` starts `{ phase: "starting", setup: none, replayUntil: none }`. `openTenureWith` sets `setup`, runs `installSetup`, then sets `replaying` if `outcome.replay` (with `replayUntil` = the safe frontier or head at that moment) else `live`. `advanced(seq)` flips `replaying` to `live` once `seq >= replayUntil`. `runWhileLeased(..., { onStandby: setPhase("standby") })` sets `standby` while another instance holds the lease. `execute` sets `stopped` on a clean interrupt and `error` plus fails `cpMailbox` on any other termination (`:1044`). The phase is not reset to `starting` on a lease hand-off; after a re-acquire it passes `setup` again.

**`execute` (`:1034`).** `runWhileLeased(leaseKey, runLeasedChosen, {onStandby})` where `leaseKey = "projector:<schema>.<id>"` (`Checkpoint.leaseKey`). Then `catchTags` turns `ProjectorPoisonError`, `DeclarationError`, `DeclarationDriftError`, `DdlParseError` into defects (`Effect.die`): they end the projector and are not retried. Then `retryTransient({label})` (`TransientError.ts`): a transient SQL cause (deadlock, serialization failure, connection loss, lock timeout; also defects, because `settle` dies on a transient batch failure, `:719`) restarts the whole leased effect from the checkpoint with jittered exponential backoff; any other cause is logged "non-transient error; terminating" and ends `execute`. `ProjectorLeaseLostError` is a typed failure that `runWhileLeased` retries by returning to standby. The effect is annotated with `projector.name`, `projector.schema`, `projector.id`.

**Opening a tenure (`openTenureWith(measure)`, `:450`).** In order:
1. `setPhase("setup")`; `installSetup` -> `Setup.runSetup` (advisory lock, hash gate, version replay, migrations, escapes, DDL plan; map 08). May fail with `SetupError | SqlError`.
2. `claimCheckpointEpoch(schema, projectorId)`: upserts the checkpoint row, increments `owner_epoch`, returns `{checkpoint, epoch}`. This bumps the epoch every time, so any older tenure (even one still running) is fenced from this point.
3. `Lookup.make(schema, tables)` (reads of declared tables for handlers), `checkpointRef`, `committedRef` (both start at the claimed checkpoint), `ctx = { lookup, schema, sql }`, and `Queue.offer(cpMailbox, checkpoint)` so `checkpointStream` shows the resume point.
4. Returns a `Tenure` whose effects have `SqlClient` already provided (`Effect.provideService(..., sql)`), so they take no requirement.

**Checkpoint write (`checkpointWrite(seq)`, `:497`).** Without a `measure` (feed absent, `openTenure`, `runUntilCaughtUp`): `advanceCheckpoint` (fenced upsert, `GREATEST`). With a `measure` (the feed lane): `m.pendingAfter(seq)` gives the persisted-at (ms) of the first event of the tags still to apply; then `advanceCheckpointMeasured` writes `advanced_at = clock_timestamp()` and `oldest_pending_persisted_at`, returning the database's commit time, stored in `lastCommitAt`. Both are followed by `notifyAdvanced(schema, seq)` (`pg_notify`, delivered on commit). A fenced write fails with `ProjectorLeaseLostError`, which rolls the enclosing transaction back.

**Transaction (`inTransaction`, `:489`).** `sql.withTransaction(SET LOCAL search_path TO "<schema>", public; body)`. The schema name is double-quote-escaped by hand. Every batch, every skip and every `advanceTo` uses it.

**The batch loop step by step (`Tenure.process(items)`, `:736`).**
1. Drop items with `sequenceNumber <= committedRef` (a redelivery after a rolled-back take is harmless).
2. `runsOf(items, runsAlone)`: split at sequential handlers and unreadable rows (`runsAlone = !isEvent || isSequential`). Each such item is a run of one; the events between them are one run each.
3. For each run, `settleRun`: an unreadable row goes to `skipUndecodable`; events go to `settle` (the bisecting function).
4. `settle(events)` calls `attempt(events)`. On `BatchFailed`: if the cause is transient (`isTransientError`) -> `Effect.die(cause)` (the whole tenure restarts via `retryTransient`; the transaction has already rolled back). Else if one event: `isolated(event, cause)`. Else split at `ceil(n/2)`, `settle(left)` then `settle(right)` (so the left half commits first, in order).
5. `attempt(events)` (`:576`), inside `withWideEvent({service: projectorName, method: "batch", level: "Debug", envelope: {"projector.schema": schema}})`:
   - Run every handler with `Effect.exit`, `concurrency: "unbounded"`, providing `EventStoreReader`. A tag with no handler yields no intents. The first failed exit becomes `BatchFailed(Cause.squash(cause))`. (A comment says each outcome is captured "on effect 3.21" because a failure there that is not the last element never completed the forEach; the library is on Effect 4, so the comment is a leftover.)
   - Set wide-event fields `batch.events`, `batch.first_seq`, `batch.last_seq`, then `batchContext(events)` (the spec's `wideEventContext` over every event; one value stays a value, several become the list of distinct values; a failing lookup is skipped).
   - `commit(combine(intents), lastSeq)`: one `inTransaction` that runs `emitSegment` for every `Combine` segment in order (errors mapped to `BatchFailed`), then `checkpointWrite(lastSeq)` (a `SqlError` becomes `BatchFailed`; a `ProjectorLeaseLostError` passes through as is), returns the statement results. A `SqlError` out of `withTransaction` (begin/commit) also becomes `BatchFailed`.
   - After the commit: `committedRef := last`, `advanced(last)` (updates `checkpointRef`, `cpMailbox`, replay phase), then, with a `measure`, `m.onCommitted(events, lastCommitAt)`; counters `eventsProcessed += n`, `lastErrorRef := none`; wide-event fields `batch.statements`, `batch.rows_touched`, `batch.duration_ms`; a Debug log with the tag histogram.
6. `isolated(event, cause)`: if the cause is a schema error or a `StoredPayloadUndecodable` defect, the event is skipped: a synthetic `UndecodableEvent` (`reason: "PAYLOAD"` or `"READ"`, detail "its handler could not read what it needs: ...") goes through `skipUndecodable` ("handler skipped, checkpoint advanced past it"). Anything else -> `poison(event, cause)`: `eventsFailed += 1`, `lastErrorRef` set (timestamp from `DateTime.now`), an error log, and a typed failure `ProjectorPoisonError`. In `execute` that becomes a defect, so a poison event stops the projector; the events before it in the bisected batch are already committed.
7. `skipUndecodable(undecodable, action)` (`:686`): `Undecodable.ensureTable(schema)`; then in one `inTransaction`: `Undecodable.record` and `checkpointWrite(seq)`; `committedRef`, `advanced`, `eventsFailed += 1`, `undecodableTracker.note` (error log, metric, summary). A `SqlError` is turned into a defect (`Effect.catchTag("SqlError", Effect.die)`), so a failed skip is retried only if `isTransientError` finds it transient at the `execute` level.
8. `Tenure.settle`: runs the spec's `settle` effect in one `inTransaction` with a `projector.settle` span; `Effect.void` when the spec has none. `Tenure.advanceTo(seq)`: `inTransaction(checkpointWrite(seq))` then `advanced(seq)`.

The deferred `settle` exists so a composed projector can recompute whole-network figures once per quiet period rather than per batch. Where it runs: at the end of `runUntilCaughtUp` (`:801`, errors become defects), when the runner's lane is idle after batches (`settleWhenIdle`, `:824`; a failure is logged and left due), and from `CatchUpUnit.settle` after a drain's steps. What is due must live in the projector's tables, because the settle itself keeps no state.

**Lane without the feed (`runLeased`, `:837`).** Opens the tenure; subscribes with `store.subscribe(filters, { from: sequenceCursor(checkpoint), onUndecodable: offer to queue })`; forks (`forkScoped`) a fibre that offers every delivered event to an unbounded `Queue<LaneItem>` (no back-pressure: a long backlog is held in memory). The step: take up to `batchSize` ready items and `process` them; if the queue is empty, race `Queue.take` against `Effect.sleep(idleTick)`; on timeout run `settleWhenIdle` then `idleStep`; on an item, take up to `batchSize - 1` more and process. `Consumer.recordApplied` samples apply latency against the local clock for the comparison; `unsettled := true` after every processed batch.
`idleStep` (`:807`): frontier = `store.safeFrontier ?? getLatestSequenceNumber`; if above the checkpoint and `queryCount(filters, frontier, checkpoint+1) == 0`, warn about unregistered tags and `advanceTo(frontier)`. This is what lets a projector pass events of tags it does not handle. Note the producer fibre is forked with `forkScoped` and never joined: if the subscription stream fails, the lane keeps ticking with an empty queue (not verified whether the failure surfaces elsewhere).

**Lane on the feed (`runLeasedOnFeed`, `:889`).** Chosen when `Effect.serviceOption(EventFeed)` finds a feed in the context (`:1030`). Creates a `Consumer` (`Consumer.make(feed, {id, tags, freshness?, bulkTags})`), a `pending` ref (the take in flight, for the checkpoint row's oldest pending event) and opens the tenure with a `Measure` built from it. Then:
- A forked fibre follows `status` and calls `consumer.setPaused(phase == "replaying")` plus `markFreshness({requirementMs, paused})` (writes `requirement_ms` and `paused` to the checkpoint row) on each change; failures are logged.
- `limit = consumer.limit(batchSize)` (the freshness `maxBatch` when declared, else the spec's batch size). `batchLimit` doubles while takes come from the database and are full, up to `limit * 4`, and returns to `limit` once a take is short or from the window.
- `step(cursor)`: if `consumer.position > cursor`, `consumer.take(cursor, position, batchLimit)`; with items, set `pending`, then `consumer.withBatchPermit(tenure.process(items), consumer.priorityOf(items))`, `unsettled := true`; `Effect.yieldNow`; the new cursor is `taken.upTo`. Otherwise (caught up): `consumer.idle(cursor)`; if `unsettled`, run `settleWhenIdle` under a batch permit; if the checkpoint already is at the cursor, `consumer.wake(cursor)` and loop; else, at most once per `idleTick`, `warnUnregistered`, clear `pending`, `consumer.withBatchPermit(tenure.advanceTo(cursor))`.
- The loop is `Effect.flatMap(step(cursor), loop)`; it never returns.
`Measure.pendingAfter(seq)` is the first item of the in-flight take above `seq` (its `persistedAt`), else `after`, which is the persisted-at of the last item after a full database read (more exist, no younger) or `consumer.pendingAfter(taken.upTo)` (the window's next event of the tags). `Measure.onCommitted` calls `consumer.committed(events, Option.some(commitMs))`: apply-latency samples on the database clock.

**`runUntilCaughtUp` (`:788`).** Scoped, no lease. Opens a tenure (setup, **epoch claim**: it fences any running runner of the same projector), `head = store.safeFrontier ?? getLatestSequenceNumber`, `backlog(checkpoint, head)`: `queryStream(filters, head, checkpoint+1, {onUndecodable})` collected **entirely in memory**, plus the unreadable rows, sorted by sequence. Processes it in `chunksOf(events, batchSize)`, then if `head > checkpoint` warns about unregistered tags and `advanceTo(head)`, runs `settle`, returns the checkpoint. Used by tests (`testing.ts`) and ad hoc.

**`catchUp` unit (`:1069`).** `CatchUp.makeUnit` with: `setup` expectation `SetupExpectation.Model({ modelHash: modelHash(declaration), version })`; `runsAlone = isSequential`; `install = installSetup` mapped to `{ran, replay}`; `settle` when the spec has one; `apply(events)`: for the step's transaction, `Lookup.make`, run every handler (`concurrency: "unbounded"`, no `Effect.exit` wrapping, no per-event isolation), `combine` and `emitSegmentWith`, return `{ applied: events.length, skipped: 0 }`; `onUndecodable` bumps `eventsFailed` and the tracker; `onApplied` bumps `eventsProcessed`. So a step has no bisection, no `ProjectorPoisonError`, and a handler `SchemaError` or `StoredPayloadUndecodable` is **not** skipped there (it fails the step as `StepFailed(ApplyFailed)`), unlike in a tenure (see Notes).

**Limits and numbers.** Batch size 1000 (env `PROJECTOR_BATCH_SIZE`), idle tick 1 s, catch-up growth 4x, handlers run unbounded-concurrent within a batch (the handler's own store reads are bounded by `Lookup`/`FETCH_CONCURRENCY`, map 08). `Queue.sliding(1)` for `cpMailbox`: a slow `checkpointStream` reader sees the latest value only.

**Observability.** Counters `projector_events_processed`, `projector_events_failed`, gauge `projector_lag` (labels `projector_name`, `projector_id`; `lag` is created but never updated in this file, see Notes), wide event per batch (`method: "batch"`), `projector.settle` span, logs at Info (start), Debug (batch), Error (poison, stop, settle failure), Warning (freshness mark failure). The feed lane's start line states tier, requirement, linger and batch.

### Tests

- `Runtime.pg.test.ts` (Postgres, `PROJECTOR_IT=1`): 300 events in one transaction; combined batches equal one-event batches (`diffSchemas`); replay idempotence; poison bisection (199 committed, seq 200 reported); sequential handler sees earlier rows and restates run once per key; a stale epoch rolls back the whole batch; live lane drains the subscription and idles past unhandled tags; ParseErrors skipped.
- `Feed.pg.test.ts` / `FeedLoad.pg.test.ts`: the feed lane (late join, slow lane, lease loss mid-batch, freshness columns, bulk burst), load.
- `Undecodable.pg.test.ts`: the declared runtime records and skips an unreadable row, live and in `runUntilCaughtUp`.
- `CatchUp.pg.test.ts`: the declared `catchUp` unit.
- Not found tested: `Tenure.settle` and `settleWhenIdle` behaviour, `wideEventContext`, `PROJECTOR_BATCH_SIZE`, the `batchLimit` growth, a transient failure restarting the tenure, `DeclarationError` through `execute`, the phase transitions `standby`/`error`/`stopped`, `getLag`, the step's handling of a `SchemaError`.

### Notes

- Stale comment `:579`: "on effect 3.21 a failure there ... never completes". The code is Effect 4.
- `isParseError` doc (`:279-283`) records a 2026-11-05 incident (the v3 `ParseError` tag was still checked, so such events were treated as poison). Application history in a library file.
- Doc comments cite the application's plan documents (`freshness SLA §2`, `shared feed plan §4.4`, `P0.9`, `analytics projector performance §5 L4`, `inline projections design §5.2`); none is in this repository.
- Comments `:883`, `:1029` say the feed is selected by `PROJECTOR_FEED=1`. The code selects it by the presence of the `EventFeed` service, not an environment variable.
- `projector_lag` (`:351`) is never updated; `getLag` computes `head - checkpoint` on demand but does not set the gauge.
- The inner function `settle` (bisection, `:714`) and the spec's `settle` (deferred work, `settleDeferred`, `:748`) share a name root; the exported `Tenure.settle` is the second.
- `Effect.runSync` at construction (`:360`, `:363`, `:373`): `make` is synchronous and allocates the queue, the status ref and the cached declaration eagerly.
- The `runLeased` queue is unbounded and its producer fibre is not joined (above). The feed path is bounded by the window, the batch and the permit.
- `openTenureWith` claims a new epoch each call, so `runUntilCaughtUp` or `openTenure` against a live runner of the same projector fences the runner's next write (it then returns to standby). That is the intended hand-off, but there is no lease taken to prevent two `runUntilCaughtUp` calls from fencing each other.
- `DateTime.formatIso(now)` replaces `new Date()` here (the classic builder uses `new Date().toISOString()`).

---

## `projector/Feed.ts` (737 lines)

**Purpose.** The shared event feed: one reader per process fills a bounded, sequence-indexed WINDOW of decoded events `(lo, hi]` up to the store's safe frontier. Every projector is a cursor that takes `(cursor, position]` from the window when the window covers it, and from the database (under a catch-up semaphore) when it does not. The window is a cache; nothing in it is state. No events go through a PubSub: the only fan-out is `SubscriptionRef.changes(position)`, a stream of numbers that wakes the cursors. The header says the feed is built once per process "when `PROJECTOR_FEED=1`"; in the code the feed is simply a service (`EventFeed`) that the runtimes pick up with `Effect.serviceOption`.

**Entry points.** `projector.ts`: namespace `Feed` (everything), the service `EventFeed`, types `ConsumerMode`, `ConsumerSettings`, `FeedConfig`, `FeedItem`, `FeedStats`, `FeedTake`, `WindowState`. Not named at top level: `Entry`, `WindowCaps`, `TakeSource`, `ConsumerView`, `FeedOptions`, and all functions/constants (reachable as `Feed.x`).

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`, `PersistedStorageError`; types `RangeItem`, `RangeRead`, `RangeReadOptions`, `UndecodableEvent`), `LineageEventFilter.ts`, `projector/Freshness.ts` (`toRecord`; types), `projector/TieredSemaphore.ts`, type `projector/Lookup.ts` (`AnyEvent`). External: `effect`, `effect/Array`.
**Imported by.** src: `Runtime.ts`, `Consumer.ts`, `CatchUp.ts`, `RelationalProjector.ts`, `index.ts`. Tests: `Feed.test.ts` (window logic and memory store), `Feed.pg.test.ts`, `FeedLoad.pg.test.ts`, `Consumer.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `FeedItem` | type | `AnyEvent \| UndecodableEvent` | an event or the marker of a row the store could not decode |
| `isUndecodable` | function | `(item) => item is UndecodableEvent` | `Predicate.isTagged(item, "UndecodableEvent")` |
| `Entry` | interface | `{ seq, tag, item, bytes }` | a window entry; `bytes` is the estimated in-memory size |
| `WindowState` | interface | `{ lo, hi, entries, bytes }` | everything stored in `(lo, hi]` of known tags is in `entries`, ascending |
| `WindowCaps` | interface | `{ events, bytes }` | the two caps |
| `emptyWindow` | function | `(at) => WindowState` | `{lo: at, hi: at, entries: [], bytes: 0}` |
| `trim` | function | `(w, caps) => WindowState` | drops from `lo` upwards until both caps hold; a single entry over the byte cap stays; `events = 0` empties; `lo` becomes the last dropped entry's seq |
| `fill` | function | `(w, entries, hi, caps) => WindowState` | appends the rows of `(w.hi, hi]` and trims; `hi` moves even if no row came (burned numbers, unknown tags); a `hi` not above `w.hi` returns `w` |
| `takeFromWindow` | function | `(w, cursor, upTo, tags, limit) => { items, upTo }` | items of `tags` in `(cursor, upTo]`, at most `limit`; the result `upTo` is the last item's seq when `limit` was reached, else `upTo` |
| `FeedConfig` | interface | `windowEvents, windowBytes, bytesFactor, eventOverheadBytes, catchUpConcurrency, catchUpReserved, fillBatch, pollInterval, stallWarnAfter` | the config |
| `defaultConfig` | const | `FeedConfig` | 5000 events, 64 MiB, factor 3, overhead 2048 B, catch-up 4, reserved `[1,1,0]`, fill batch 1000, poll 5 s, stall warning 2 min |
| `ConsumerSettings` | interface | `{ tier, priority, requirementMs, lingerMs, maxBatch? }` | what a consumer runs with |
| `defaultConsumerSettings` | const | ANALYTIC, priority 2, 60 000 ms, linger 0 | settings without a requirement |
| `settingsOfFreshness` | function | `(Freshness) => ConsumerSettings` | from `toRecord` |
| `metrics` | const | record of 19 `Metric`s | see below |
| `TakeSource` | type | `"window" \| "database" \| "empty"` | |
| `FeedTake` | interface | `{ items, upTo, source }` | result of a take |
| `ConsumerMode` | type | `"window" \| "catching_up" \| "idle"` | |
| `CONSUMER_MODES` | const | the three modes | |
| `ConsumerView` | interface | `{ id, mode, cursor }` | one registry row |
| `FeedStats` | interface | `{ fills, rowsRead, catchUpQueries, servedFromWindow, servedFromDatabase, takes }` | counters since start |
| `EventFeed` | class (`Context.Service`, key `"graph-eventstore/EventFeed"`) | members below | the service |
| `FeedOptions` | interface | `Partial<FeedConfig> & { startAt?, settingsFor? }` | |
| `make` | function | `(options?) => Effect<EventFeed shape, PersistedStorageError, EventStoreReader \| Scope>` | builds the feed in the current scope |
| `layer` | function | `(options?) => Layer<EventFeed, PersistedStorageError, EventStoreReader>` | `Layer.effect(EventFeed, make(options))` |

`EventFeed` members: `config`; `position: SubscriptionRef<number>` (the window's `hi`, at or below the safe frontier); `window: Effect<WindowState>`; `awaitAbove(seq): Effect<number>` (waits until the position passes `seq`); `take(consumer, cursor, tags, upTo, limit, priority?) : Effect<FeedTake, PersistedStorageError>`; `settingsFor(consumer, declared: Option<Freshness>): ConsumerSettings` (the runner's override from `FeedOptions.settingsFor`, over the declared requirement, over the defaults); `consumers: Ref<HashMap<string, ConsumerView>>`; `stats: Effect<FeedStats>`; `catchUpWaiting: Effect<number>`.

`metrics` (names): `projector_feed_position`, `_window_lo`, `_window_events`, `_window_bytes`, `_window_capacity_events`, `_window_capacity_bytes` (gauges); `projector_feed_fill_duration_seconds` (histogram, 14 exponential buckets from 1 ms); `projector_feed_rows_read_total`, `_reads_total` (label `source`), `_events_served_total` (label `source`), `_catchup_queries_total` (counters); `projector_catchup_waiting`, `projector_feed_consumers` (label `mode`) (gauges); the freshness metrics `projector_apply_latency_seconds` (histogram, boundaries 0.05..900 s), `projector_apply_within_requirement_total`, `projector_apply_total`, `projector_current_latency_seconds`, `projector_latency_requirement_seconds`, `projector_sla_paused`.

### Internal (non-exported) functions and state

- `sumBytes` (`:91`), `firstAbove` (`:147`, binary search for the first entry above a cursor), `emptyStats` (`:377`).
- `readRangeVia(store)` (`:419`): the fallback `readRange` for stores without one.
- Inside `make`: `readRange`, `frontierNow`, `windowRef`, `position`, `consumers`, `statsRef`, `catchUp` (a `TieredSemaphore`), `waitingRef`, `movedAt`, `toEntry`, `publish`, `fillStep`, `awaitFrontierAbove`, `reader`, the stall watchdog, `awaitAbove`, `fromDatabase`, `take`.

### Logic

**Window invariant.** Every stored row with `lo < seq <= hi` of a tag this build knows is in `entries` (decoded, or as an `UndecodableEvent` marker), ascending; `hi` never moves backwards and never passes the safe frontier. A consumer decides between window and database by comparing its cursor with `lo` on one immutable snapshot (`Ref.get(windowRef)`), so a trim racing a take cannot remove what that take reads. The pure functions `trim`, `fill`, `takeFromWindow` are property-tested in `Feed.test.ts`. `trim` and `takeFromWindow` use imperative loops (`while`, `for`) on the hot path, with comments saying so.

**Start (`make`).** `readRange = store.readRange ?? readRangeVia(store)`; `frontierNow = store.safeFrontier ?? store.getLatestSequenceNumber`. `frontier0` = current frontier. The window starts at `startAt` (the lowest checkpoint of the process's projectors, from `FeedOptions.startAt`) if it is at or below the frontier and within `windowEvents` of it, else at the frontier. So a restart near the head serves every projector from memory; otherwise projectors behind the window read the database.

**Reader (`:590`).** `fillStep`: read the frontier; if not above `w.hi`, nothing. If `windowEvents <= 0`, publish an empty window at the frontier (no rows are read; every take becomes a database read). If the gap is larger than `windowEvents` (a restore), start an empty window `windowEvents` below the frontier rather than read rows only to trim them. Else `readRange({after: base.hi, upTo: frontier, limit: fillBatch})` (no `tags`: every tag the registry knows), `fill(...)` with each `RangeItem` converted by `toEntry` (`bytes = eventOverheadBytes + storedBytes * bytesFactor`), `publish`. `fillStep` returns true while `read.complete < frontier` (a full page): the reader loops at once. Otherwise it waits (`awaitFrontierAbove`): with `safeFrontierChanges` it takes the first change above `hi` with a `pollInterval` timeout (errors ignored); without it, a plain `Effect.sleep(pollInterval)` (default 5 s). Any failure of a fill (`catchCause`) is logged as a warning and retried after 1 s; the reader is `Effect.forever`, forked in the scope. `publish` sets `windowRef`, advances `position` (a `SubscriptionRef`, so `changes` wakes waiters) if `hi` grew, resets `movedAt`, updates the position/lo/events/bytes gauges.

**Fallback for stores without `readRange` (`readRangeVia`, `:419`).** Tags = `options.tags ?? Object.keys(store.registry.events)`; builds a lineage filter per tag; `store.queryStream(filters, upTo, after + 1, {onUndecodable})` collected **in full** (no limit pushed to the store), unreadable rows added as markers (`storedBytes: 128`), events with `storedBytes = JSON.stringify(payload ?? null).length + 128`, sorted by sequence, `take(limit)`; `complete = upTo` unless more than `limit` rows came, then the last kept row's sequence. Consequence: with the memory store each fill reads the entire `(hi, frontier]` range and trims to `fillBatch`, so a large gap costs the whole range per page. The stall watchdog and a `getLatestSequenceNumber` frontier apply as usual. Because `queryStream`'s `onUndecodable` is honoured by Postgres only, the fallback never produces markers on the other stores.

**Take (`:657`).** `upTo = min(requested, w.hi)`. If `upTo <= cursor`: empty take (`source: "empty"`, `upTo: cursor`). Else if `w.lo <= cursor`: `takeFromWindow` (`source: "window"`). Else `fromDatabase`: increment `waitingRef` and the `projector_catchup_waiting` gauge, then `catchUp.withPermit(priority, readRange({after: cursor, upTo, tags, limit}))` on the catch-up `TieredSemaphore` (the waiting counter is decremented exactly once, on acquire or on exit). Result `upTo = read.complete`. Only database takes get the `feed.take` span. Updates the labelled metrics and `statsRef`.

**Memory bounds.** Two caps on the window: `windowEvents` (5000) and `windowBytes` (64 MiB), with the byte size an estimate: `eventOverheadBytes` (2048, "the node, its ghost backlinks, its dates"; the comment says a decoded event costs 2 to 5 kB of heap against about 100 B of stored JSON) plus `storedBytes * bytesFactor` (3). A single entry larger than the byte cap stays. The cap is on entries, not on a consumer's take: a take can return up to `limit` items (the consumer's batch) held by the lane while it processes.

**Back-pressure and concurrency.** There is no queue between the feed and a lane: the lane pulls. A slow lane costs the others nothing (it falls behind the window and reads the database). Database catch-ups share a `TieredSemaphore` with `catchUpConcurrency - sum(catchUpReserved)` shared permits (at least 1) and `catchUpReserved = [1,1,0]` reserved per priority (defaults 4 in all: 1 + 1 + 2 shared). The reader is one fibre. `position` wakes all waiting cursors at once.

**Stall watchdog (`:603`).** A forked loop every `max(1 s, stallWarnAfter/4)` warns when the position has not moved for `stallWarnAfter` (2 min) while `getLatestSequenceNumber` (errors replaced by the position) is above it. Note it compares the head, not the safe frontier.

**Config and defaults.** The doc comments name environment variables (`FEED_WINDOW_EVENTS`, `FEED_WINDOW_BYTES`, `FEED_BYTES_FACTOR`, `FEED_EVENT_OVERHEAD_BYTES`, `FEED_CATCHUP_CONCURRENCY`, `FEED_CATCHUP_RESERVED`, `FEED_CONSUMER_SETTINGS`, `PROJECTOR_FEED`). None is read by this library (grep of `src/projector` for `process.env` finds only `PROJECTOR_BATCH_SIZE` in `Runtime.ts:273` and `PROJECTOR_IT` in `testing.ts:18`); they are the application's runner's names for `FeedOptions` fields. The metric descriptions repeat them (`:286`, `:289`, `:292`).

**Observability.** Spans `feed.fill` (attribute `feed.window_events`), `feed.take` (database only). The metrics above. Logs: Info at start (`feed: started at N (frontier ...; window ... events / ... MB, catch-up ...)`), Warning on a failed fill or a stall.

### Tests

- `Feed.test.ts`: property test that fills, trims and restarts keep `(lo, hi]` complete, `hi` monotone, caps respected; `takeFromWindow` limit and `upTo`; a row over the byte cap stays and `events = 0` empties; over the memory store (the `readRangeVia` path): the feed fills and serves, `startAt` within the window.
- `Feed.pg.test.ts`: late join under concurrent appends (exactly once, in order), slow lane not holding a fast one, lease loss mid-batch, lease session, old builders on the feed, window byte estimate against the heap, freshness on the checkpoint row, a bulk burst not starving an INTERACTIVE lane. `FeedLoad.pg.test.ts`: a load run.
- Not found tested: `safeFrontierChanges` wake-up versus the polling fallback, the stall watchdog, `windowEvents = 0` over Postgres, a fill failure retry.

### Notes

- Header says the feed is "built once per process (`layer`), in the runner's scope, when `PROJECTOR_FEED=1`": the application's configuration, not the library's.
- Header cites `docs/plans/2026-10-15-shared-feed-pubsub-implementation.md §4, D1`; `Feed.pg.test.ts` and `Feed.test.ts` are the only in-repo evidence.
- `Entry.item as FeedItem` and `r.item as AnyEvent` casts (`:439`, `:531`, `:687`) because `RangeItem.item` is `LiveEventNode<SealedEventRegistry,string> | UndecodableEvent` and `AnyEvent` is the projector view of it (no stated library bug).
- `consumers` (a `Ref<HashMap>`) is written by `Consumer.make` and read by the runner's console; the feed itself never reads it.
- `ConsumerSettings.maxBatch` is optional; a consumer's `limit(fallback)` returns `maxBatch ?? fallback`.

---

## `projector/Consumer.ts` (486 lines)

**Purpose.** Three things in one file: (1) `make`, a projector's cursor over the feed: settings, linger, registry entry, apply-latency and SLI samples, the "current latency" gauge; (2) `BatchPermits`, the process-wide bound on handler transactions in flight with priority tiers; (3) `runQueueProducer`, the classic builders' producer/gap-filler replacement on the feed. A consumer holds no events: its cursor is the lane's (`Runtime` keeps it in the `step` loop).

**Entry points.** `projector.ts`: namespace `Consumer` (everything), the service `BatchPermits`, type `FeedConsumer`.

**Imports.** Internal: type `GraphEventStoreClient.ts` (`PersistedStorageError`), `projector/Feed.ts` (`CONSUMER_MODES`, `EventFeed`, `isUndecodable`, `metrics`, `takeFromWindow`; types), `projector/Freshness.ts` (`lower`; types), `projector/TieredSemaphore.ts`. External: `effect`, `effect/Array`.
**Imported by.** src: `Runtime.ts`, `CatchUp.ts` (`applyLatencyOf`, `recordApplied`), `RelationalProjector.ts` (`make`, `runQueueProducer`, `withBatchPermit`), `index.ts`. Tests: `Consumer.test.ts`, `Feed.pg.test.ts`, `FeedLoad.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `applyLatencyOf` | function | `(projector) => Metric.Histogram` | the apply-latency histogram with label `projector` |
| `recordApplied` | function | `(histogram, items) => Effect<void>` | local-clock `persisted_at -> now` samples for the events among `items` (the classic lane's measurement) |
| `FeedConsumer` | interface | see below | the consumer |
| `make` | function | `(feed, {id, tags, freshness?, bulkTags?}) => Effect<FeedConsumer, never, Scope>` | registers the consumer with the feed for the scope's life and forks the current-latency ticker |
| `batchWaitingGauge`, `batchInUseGauge` | consts | gauges `projector_batch_waiting`, `projector_batch_in_use` | |
| `BatchPermits` | class (`Context.Service`, key `"graph-eventstore/BatchPermits"`) | `{ withPermit(effect, priority?), waiting, inUse }` | the permit service |
| `makeBatchPermits` | function | `(permits, reserved = [2,2,1]) => Effect<BatchPermits shape>` | builds it over a `TieredSemaphore` with `max(1, permits - sum(reserved))` shared |
| `batchPermitsLayer` | function | `(permits, reserved?) => Layer<BatchPermits>` | |
| `withBatchPermit` | function | `(effect, priority = 2) => Effect` | runs under a permit when the context has `BatchPermits`, as is otherwise |
| `QueueProducerOptions<E, R>` | interface | `{ consumer, from, batchSize, offer, awaitsCommit, awaitDrained, isDrained, checkpoint, advance, beforeAdvance, idleTick? }` | the classic builder's wiring |
| `runQueueProducer` | function | `(options) => Effect<never, E \| PersistedStorageError, R>` | pull a batch, queue it, wait for the queue to drain, repeat; plus the idle advance |

`FeedConsumer` members: `id`, `tags`, `settings`, `limit(fallback)`, `position`, `awaitAbove`, `wake(cursor)`, `take(cursor, upTo, limit)`, `idle(cursor)`, `priorityOf(items)`, `withBatchPermit(effect, priority?)`, `committed(items, committedAtMs: Option<number>)`, `setPaused(paused)`, `pendingAfter(seq)`.

### Internal (non-exported) functions and state

- `persistedMs` (`:56`), `modeOf` (`:122`: database take -> `catching_up`, empty take -> `idle`, else `window`), `permitHeld` (`:313`, a `Context.Reference<boolean>` default false, key `"graph-eventstore/projector/Consumer/permitHeld"`).
- Inside `make`: refs `readCursor`, `inflight`, `lastDatabaseOldest`, `caughtUpOnce`, `paused`, `skewMs`; `report`, `mineAbove`, `pendingAfter`, `wake`, `take`, `committed`, `oldestPending`.

### Logic

**Settings.** `feed.settingsFor(id, Option.fromNullishOr(options.freshness))`. Modes (the three `ConsumerMode`s) are reported to the feed's `consumers` registry through `report(mode, cursor)`: each `take` reports `window`/`catching_up`/`idle`; `idle(cursor)` reports `idle` and sets `caughtUpOnce`. `acquireRelease` removes the entry when the scope ends. `report` also recounts consumers per mode into the `projector_feed_consumers` gauge by iterating the whole registry (O(n) per take).

**`wake(cursor)`.** `feed.awaitAbove(cursor)`; then, if `lingerMs > 0`, count the items of the consumer's tags visible in the window above the cursor (`mineAbove`, only when the window covers the cursor). If there are none (an idle advance) or at least `cap` (= `maxBatch ?? MAX_SAFE_INTEGER`), return at once. Otherwise race `sleep(lingerMs)` against "position changes until `cap` items are visible". So a lane that wakes to its first item waits at most `lingerMs` for more, less when a batch is already full, and never lingers in catch-up (the window does not cover the cursor).

**`take`.** `feed.take(id, cursor, tags, upTo, limit, settings.priority)`, then records `readCursor = t.upTo`, `inflight = persisted-at of the first item` (if any item is an event), `lastDatabaseOldest` (the last item's persisted-at, for database takes), and `report(modeOf(t), t.upTo)`.

**`committed(items, committedAtMs)`.** Sets the clock skew `committedAtMs - local` (when given), clears `inflight`, returns if paused; else for every event in `items`: `latencyMs = max(0, at - persistedAt)`, one `projector_apply_latency_seconds` sample, and, once `caughtUpOnce` is set, `projector_apply_total += 1` and `projector_apply_within_requirement_total += 1` if within the requirement. Paused (a `.version` replay) records nothing. `setPaused` also sets the `projector_sla_paused` gauge.

**Current latency ticker.** A forked loop each second: the age of the oldest pending event (the in-flight take's first persisted-at, else the first of its tags above the read cursor in the window, else `lastDatabaseOldest` when the window does not cover it), using `local clock + skewMs` as "now"; 0 when none; set on `projector_current_latency_seconds`.

**`priorityOf(items)`.** The settings' priority, one lower (`lower`: 0->1, 1 and 2 -> 2) when more than half of the batch is `bulk` tags.

**`BatchPermits.withPermit`.** Re-entrant per fibre: the `permitHeld` reference is set to true inside a permit, and a nested `withPermit` runs the effect directly (a free handler's transaction inside its commit never waits on itself). Otherwise it increments `waiting`, takes a `TieredSemaphore` permit at the priority (own reserve, then shared, then lower reserves), increments `inUse`, runs the effect with `permitHeld = true`, and decrements on exit. Counts are `Ref`s mirrored to gauges. Defaults: the doc says `BATCH_CONCURRENCY` (default 8 = `[2,2,1]` reserved + 3 shared); `makeBatchPermits` takes `permits` explicitly, with `[2,2,1]` as the default reserve; the value 8 is the application's configuration.

**`runQueueProducer`** (used by `RelationalProjector.ts`, not by the declared runtime). `produce(cursor)`: `awaitDrained`, `consumer.wake(cursor)`, take up to `consumer.limit(batchSize)` items up to the position; record the last item that `awaitsCommit` in `lastAwaited` before the offers (so the idle advance cannot pass an item in flight); offer all items; `yieldNow`; the next cursor is `taken.upTo`. Raced (`raceFirst`) against `idleAdvance`: every `idleTick` (1 s): if the builder's queue is drained and its checkpoint has reached `lastAwaited`, call `consumer.committed([], none)` (clears in-flight), and if the read cursor is above the checkpoint, `consumer.idle(cursor)`, `beforeAdvance(checkpoint, cursor)`, `advance(cursor)`. This replaces the classic gap filler.

### Tests

- `Consumer.test.ts` (in-memory, test clock): linger 300 ms coalesces a second item, linger 0, the cap ends the linger, an idle advance never lingers, SLI counted only after the first catch-up and never while paused, current latency 0 at the position and the pending age otherwise.
- `Feed.pg.test.ts`: permits via the lanes (a bulk burst; INTERACTIVE under 1 s), old builders on the feed (uses `runQueueProducer`).
- Not found tested: `priorityOf` with bulk tags, `withBatchPermit` re-entrancy, `batchWaitingGauge` values, `recordApplied`.

### Notes

- `Consumer.ts` mixes the declared lane's consumer, the permit service and the classic producer; the third is the only part used by `RelationalProjector`.
- Header cites the application's plans (`feed plan §4.1, §4.4`, `freshness SLA §3`, `T6`).
- `FeedConsumer.awaitAbove` is `feed.awaitAbove` unchanged; `position` is `SubscriptionRef.get(feed.position)`.
- `pendingAfter` and `wake` read `feed.window` repeatedly (one `Ref.get`); the linger race re-evaluates `mineAbove` on every position change.

---

## `projector/CatchUp.ts` (654 lines)

**Purpose.** The projector "step": one bounded transaction on the projector's target that brings its checkpoint row up to a sequence number, without a long-running fibre, a lease or an epoch. Both builders give a `CatchUpUnit` (`catchUp` on what they build); the drain and read-time freshness run it. A unit also has a `setup` (the DDL owner's entry) and an optional `settle` (deferred work).

**Entry points.** `projector.ts`: namespace `CatchUp` (everything), types `CatchUpUnit`, `SetupReport`, `StepBound`, `StepOutcome`, classes `ApplyFailed`, `StepFailed`. `SettleOutcome`, `SetupExpectation`, `Applied`, `UnitSpec`, `makeUnit`, `prefetchParents`, `withFreshness`, `reachedOf` are reachable only as `CatchUp.x`. Note `StepOutcome` is exported by name as a type only; its value constructors are `CatchUp.StepOutcome`.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`, `UndecodableEvent`), `LineageEventFilter.ts`, `ProjectorSetup.ts` (`readSetupRecord`; type `SetupRecord`), `TransientError.ts` (`retryConflicts`), `projector/Checkpoint.ts`, `Consumer.ts`, `Emit.ts` (`quoteIdent`), `Feed.ts` (metrics; type `FeedItem`), `Lookup.ts` (`FETCH_CONCURRENCY`), `Undecodable.ts`; type-only `EventRegistry.ts`, `Freshness.ts`. External: `effect`, `effect/Array`, `effect/sql/SqlClient`.
**Imported by.** src: `Runtime.ts`, `Drain.ts`, `ReadFreshness.ts`, `RelationalProjector.ts`, `index.ts`. Tests: `CatchUp.pg.test.ts`, `BackfillFailure.test.ts`, `PostgresBatchedLookup.test.ts`, `FailureFields.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `StepBound` | interface | `{ to, maxEvents, owner? }` | apply up to `to` (clamped to the head), at most `maxEvents` rows; `owner` lets the DDL owner's step apply a paused row |
| `StepOutcome` | tagged enum (type + `Data.taggedEnum`) | `UpToDate{checkpoint} \| Advanced{from,to,applied,skipped,committedAtMs} \| Busy{} \| Paused{checkpoint} \| SetupMismatch{detail}` | how a step ended; `Advanced.to < bound.to` means the bound was hit |
| `reachedOf` | function | `(StepOutcome) => Option<number>` | the checkpoint a step answers for; None for Busy/Paused/SetupMismatch |
| `SettleOutcome` | tagged enum | `Settled{} \| Busy{} \| Paused{} \| SetupMismatch{detail}` | |
| `StepFailed` | class (`TaggedError`) | `{ projectorId, cause }` | the step rolled back (handler, SQL, read) |
| `ApplyFailed` | class (`TaggedError`) | `{ checkpoint, firstSequence, lastSequence, tags, events, cause }`, `message` getter | the `cause` of a `StepFailed` when the handlers failed: which events |
| `SetupExpectation` | tagged enum | `Model{modelHash, version} \| Hash{hash} \| Recorded{}` | what the step checks of the setup record |
| `SetupReport` | interface | `{ ran, replay }` | what a unit's `setup` did |
| `CatchUpUnit<Id>` | interface | `{ id, name, schema, tags, freshness: Option<Freshness>, step(bound), setup, settle? }` | one projector's unit |
| `prefetchParents` | function | `(events) => Effect<void, never, EventStoreReader>` | reads the backlink parents outside the run into the store's cache, `FETCH_CONCURRENCY` (200) at a time |
| `withFreshness` | function | `(unit, freshness) => unit` | the unit with a declared requirement |
| `Applied` | interface | `{ applied, skipped }` | |
| `UnitSpec<Id>` | interface | `{ id, name, schema, registry, tags, freshness, setup, install, runsAlone, apply, settle?, onUndecodable?, onApplied? }` | what a builder gives `makeUnit` |
| `makeUnit` | function | `(spec) => CatchUpUnit<Id>` | builds the step and settle |

### Internal (non-exported) functions and state

- `metrics` (`:288`): `projector_steps_total` (counter, labels `projector`, `outcome`), `projector_settles_total`, `projector_step_duration_seconds` (histogram, 5 ms to 5 s).
- `isEvent`, `bySequence`, `Read` and `PreRead` interfaces, `mismatchOf` (`:330`, compares the setup record with the `SetupExpectation`).
- Inside `makeUnit`: `leaseKey`, `filters`, `latency`, `within`, `total`, `recordSli`, `setupMatched` (a `Ref.makeUnsafe(false)`: cached once the setup matched), `tryLock`, `setSearchPath`, `setupMismatch`, `read`, `cut`, `preRead`, `recordUndecodable`, `inTransaction`, `step`, `settleIn`, `settle`.

### Logic

**One step (`step(bound)`, `:569`).** `preRead(bound)` then `sql.withTransaction(inTransaction(bound, prefetched))`, wrapped in `retryConflicts({label: "projector step"})` (a deadlock or serialization failure reruns the whole step from its read, 250 ms jittered doubling, at most 4 retries), `StepFailed` mapping, timing, metrics, a `projector.step` span.

`preRead` (before the transaction, no lock): read the checkpoint row (`readCheckpointState`); if paused (and not `owner`) or at/above `bound.to`, none; `upTo = min(bound.to, getLatestSequenceNumber)`; read rows `(from, upTo]` limited to `maxEvents`, then `cut`. Any failure yields none and the transaction reads for itself. The reason it exists: a read inside the transaction left the target session idle in transaction while the store answered, and an `idle_in_transaction_session_timeout` of 60 s killed a production backfill (2026-11-06, per the comment).

`inTransaction` (`:486`):
1. `tryLock`: `SELECT pg_try_advisory_xact_lock(hashtextextended('projector:<schema>.<id>', 0))`. False -> `Busy`.
2. `setupMismatch` (cached once matched): `readSetupRecord(schema, id)` against the `SetupExpectation`. A missing record, an incomplete setup (`hash == ""`, "a concurrent index build is unfinished"), a different model hash or version, or a different hash -> `SetupMismatch{detail}`. The step does nothing.
3. Checkpoint row: paused (and not owner) -> `Paused`; `checkpoint >= bound.to` -> `UpToDate`.
4. The prefetched read is used only if `p.from === state.checkpoint` (nobody moved the row). Otherwise `upTo = min(bound.to, head)` and the read is repeated inside the transaction. `upTo <= checkpoint` -> `UpToDate`.
5. `SET LOCAL search_path`. Unreadable rows (`UndecodableEvent` items) are recorded in `projection_undecodable_events` (`ensureTable` then `record`). Events go to `spec.apply(events)`; a failure becomes `ApplyFailed{checkpoint, firstSequence, lastSequence, tags, events, cause}` (inside the `StepFailed`).
6. `advanceCheckpointStep` writes the checkpoint to `taken.complete` (never backwards, no epoch), with `oldest_pending_persisted_at` set to the last event's persisted-at only when the bound was hit (`taken.complete < upTo`), else null. `notifyAdvanced(schema, written.checkpoint)`.
7. `sql.afterCommit(...)`: `Consumer.recordApplied` (apply latency), `recordSli` (SLI counters on the database clock against the unit's requirement, when it has one), per-row `onUndecodable`, `onApplied`.
8. Result `Advanced{from, to, applied, skipped: applied.skipped + undecodable.length, committedAtMs}`.

**The read (`read(after, upTo, limit)`, `:405`).** With `store.readRange`: `readRange({after, upTo, tags, limit})`, items and `complete` as the store reports them. Without (the memory store): `queryStream(filters, upTo, after+1, {onUndecodable})`, `Stream.take(limit)` collected, `complete = last event's seq` if `limit` events came else `upTo`, unreadable rows up to `complete` added, sorted by sequence. (In the fallback, `Stream.take(limit)` limits events but the unreadable list is collected as the stream is consumed, so an unreadable row beyond the cut may be dropped; fine since `complete` excludes it.)

**`cut(read)`.** If the first item runs alone (`spec.runsAlone`, the declared runtime's `sequential`), the read ends after it; else it ends just before the first such item (`complete = next.sequenceNumber - 1`). So a sequential handler's event starts a step and sees what earlier steps committed.

**Settle (`:625`).** Present when `spec.settle` is given: one `withTransaction(settleIn)`: the same lock (`Busy`), setup check (`SetupMismatch`) and paused check (`Paused`), then `SET LOCAL search_path` and the body; `retryConflicts({label: "projector settle"})`, `projector_settles_total`.

**What the step lacks on purpose.** No setup, no epoch claim, no session lease, no cursor, no bisection and no poison handling ("that stays with the runner / drain"); every step trusts the checkpoint row. The upper bound is the store's head (`getLatestSequenceNumber`), not `safeFrontier`: the header argues "a committed sequence is settled: appends commit in sequence order under the append lock", i.e. a token the writer got back is committed; a drain that starts from the head (not a token) relies on the same claim (see Findings).

**Concurrency.** Mutual exclusion is the transaction-scoped advisory lock only. `GREATEST` keeps the row monotonic if two writers overlap.

### Tests

`CatchUp.pg.test.ts`: both builders' units apply, advance, respect bounds, `Busy`, `GREATEST`, no double application, `Paused`; `Busy` while a live runner holds the lease; `SetupMismatch`; old builder setup identity and replay generation; the drain (to the head within the budget, `AtHead`, `Busy`, owner applies a paused row, a unit whose step dies is `Failed`, a step that overruns its slice is retried smaller); a slow store never leaves the target session idle in transaction. `BackfillFailure.test.ts`: `retryConflicts`. `PostgresBatchedLookup.test.ts`, `FailureFields.test.ts` use units (not read). Not found tested: the memory-store fallback of `read`, `prefetchParents`, `settle` outcomes, a step over a `readRange`-less store with unreadable rows.

### Notes

- `withFreshness` has no caller in `src` or `examples` (grep), only the comment at `:189` mentions it. `Applied` and `UnitSpec` are used by the builders.
- Header says read-time freshness runs it "today, the drain and the backfill will (§8)": the drain exists in `Drain.ts`, so the sentence is stale.
- The comment on `prefetchParents` records the 2026-11-06 OOM of the application's drain (1 GB). Application history.
- `ApplyFailed.message` is an `override get message()` getter on a `TaggedError`.

---

## `projector/Drain.ts` (626 lines)

**Purpose.** "Run until caught up, then exit": step every unit up to the store's head at wake time within a time budget, at most `concurrency` units at a time. It needs no lease session (steps hold only transaction locks), so it works behind a transaction-mode pooler beside a long-running runner (whose leases make the steps `Busy`), beside read-time steps and beside other drains. It is a plain function over `CatchUpUnit`s; it contains no queue consumer, no scheduler and no AWS code. The header says callers are "the NEAR drain woken by SQS, the ANALYTIC drain on a schedule, the backfill (`owner`, after the setups)": those are applications of it, outside this repository.

**Entry points.** `projector.ts`: namespace `Drain` (everything).

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`), `PostgresUtils.ts` (`failureFields`, `failureMessage`), `projector/CatchUp.ts`, `projector/Checkpoint.ts` (`readCheckpointState`; type `CheckpointState`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`.
**Imported by.** src: `index.ts` only. Tests: `CatchUp.pg.test.ts`, `BackfillFailure.test.ts`, `DrainConcerns.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `UnitDrain` | tagged enum | `AtHead{checkpoint} \| CaughtUp{checkpoint,steps,applied,skipped} \| Busy{...counts} \| Paused{} \| SetupMismatch{detail} \| Failed{message,...counts} \| OutOfTime{...counts}` | how one unit ended a run |
| `DrainReport` | interface | `{ head, byUnit: HashMap<id, UnitDrain>, before: HashMap<id, Option<number>>, elapsed }` | |
| `DrainOptions` | interface | `{ units, to?, budget, concurrency, maxEvents?, owner?, stepSlice? }` | |
| `STEP_SLICE` | const | `Duration.minutes(2)` | the step guard |
| `OWNER_BUSY_WAIT` | const | `Duration.seconds(2)` | the owner's wait before retrying a busy unit |
| `DEFAULT_MAX_EVENTS` | const | 500 | rows per step for a unit with no declared requirement |
| `run` | function | `(DrainOptions) => Effect<DrainReport, never, SqlClient \| EventStoreReader>` | one drain run; never fails |
| `UnitIncomplete` | class (`TaggedError`) | `{ unit, outcome }` | the owner's run could not bring a unit to the head |
| `reachedHead` | function | `(UnitDrain) => boolean` | true for AtHead, CaughtUp, Busy |
| `describeUnit` | function | `(UnitDrain) => string` | one outcome as a log fragment |
| `runAll` | function | `(Omit<DrainOptions,"owner">) => Effect<DrainReport, UnitIncomplete, ...>` | the DDL owner's run; fails at the first unit that ends short of the head |
| `describe` | function | `(DrainReport) => string` | outcome counts then every unit not caught up |
| `appliedOf` | function | `(DrainReport) => number` | events applied over all units |
| `countsOfUnit` | function | `(UnitDrain) => {steps, applied, skipped}` | |
| `Concern` | tagged enum | `Paused{} \| Skipped{reason} \| Stalled{reason} \| Late{latencyMs, requirementMs}` | what a run's summary flags |
| `UnitReading` | interface | `{ before, after, pending, latencyMs, requirementMs }` | where the caller found a unit after a run |
| `concernsOf` | function | `(UnitDrain, UnitReading) => ReadonlyArray<Concern>` | the concerns of a unit |
| `UnitOutcome`, `UnitConcern` | types | aliases of `UnitDrain`, `Concern` | exist because tsup's dts rollup keeps only the constructor of a type and value sharing a name inside `export * as Drain` |

### Internal (non-exported) functions and state

`metrics` (`projector_drain_units_total` counter with `projector`, `outcome`; `projector_drain_duration_seconds` histogram, 50 ms to 300 s), `startOf` (`:129`: the row or none), `atHead` (`:135`), `positionFields` (`:145`: log fields from `ApplyFailed` or the starting checkpoint), `drainUnit` (`:156`), `settleUnit` (`:440`), `countsOf` (`:483`), `describeOutcomes` (`:490`).

### Logic

**`run`.** `head = options.to ?? store.getLatestSequenceNumber` (a failure is a defect). For each unit (concurrency `options.concurrency`): read its row (`startOf`, failures swallowed to none); if not paused and `checkpoint >= head`, the outcome is `AtHead` (then `settleUnit`); else `drainUnit`, then `settleUnit`. Rows per step: `options.maxEvents`, else the unit's `freshness.maxBatch`, else 500. Metrics per unit outcome and the run's duration; span `projector.drain` with attributes `drain.head`, `drain.units`, `drain.outcomes`. Every log in a unit is annotated with `projector`, `schema`, `head`. The whole effect never fails.

**`drainUnit` loop.** Each iteration: `remaining = deadline - now`; if <= 0, `OutOfTime`. The step runs with `timeoutOption` of `min(stepSlice, remaining)` (the slice only applies when `size > 1` and the slice is below the remaining time). On timeout: if sliced, log "projector step sliced" and retry with `max(1, floor(size / 4))` rows (the interrupted transaction rolled back); if not sliced, `OutOfTime`. Step outcomes: `UpToDate` -> `CaughtUp`; `Advanced` with `to >= head` -> `CaughtUp`, else loop with `min(maxEvents, size * 2)` (a step that commits doubles the size back); `Busy` -> `UnitDrain.Busy` (the runner or another holder applies it), but for the owner it sleeps `OWNER_BUSY_WAIT` and retries; `Paused`, `SetupMismatch` map to their outcomes. A `StepFailed` is logged at Error ("projector step failed", with the `failureFields` of the cause: the server's message and SQLSTATE, plus `positionFields`) and becomes `Failed` (counts reset to 0). A defect (for example `withTransaction` dying when its ROLLBACK fails on a terminated session) is caught and turned into `Failed` with `defect: true` in the log, so other units go on.

**`settleUnit`.** For a unit with `settle` whose outcome is `CaughtUp` or `AtHead` and time left, run `settle({owner})` with the remaining time as timeout. Timeout -> `OutOfTime` with the earlier counts; `StepFailed` or a defect -> `Failed`; `Busy` etc. outcomes of the settle itself are not reflected in the unit's outcome (the `onSome: () => outcome` branch ignores the `SettleOutcome` value; see Notes).

**`runAll`.** The owner's (backfill's) run: units run one at a time each through `run({units: [unit], to: head, budget: remaining, concurrency: 1, owner: true})`, with `options.concurrency` of them in parallel (`Effect.forEach` `concurrency`). The first unit whose outcome is not `reachedHead` fails the whole effect with `UnitIncomplete`, interrupting the others (a step in flight rolls back). Note `reachedHead` treats `Busy` as reached, but the owner's runs never return `Busy` (they wait it out).

**`concernsOf`.** Pure. `stuck = pending && !moved` (moved means `after > before`, a missing `before` counts as 0). `Paused` and `SetupMismatch` are concerns regardless; `Busy` is `Skipped` only when stuck; `Failed` and `OutOfTime` are `Stalled` only when stuck; `Late` when the measured age exceeds the declared requirement and the unit is not paused.

**Environment assumed.** A `SqlClient` on the projections target, an `EventStoreReader`, and a clock. The caller supplies the budget (the comment says "the Lambda's timeout minus a margin"), the units and the reading of where each unit ended (`apps/projectors-drain/health.ts` in the application). No environment variables, no SQS, no schedule: those are the caller's.

### Tests

`CatchUp.pg.test.ts` (the drain cases listed above), `BackfillFailure.test.ts` (`Drain.runAll`: every unit to the head, ends at the first failed unit and interrupts the rest, a budget-cut unit fails the run), `DrainConcerns.test.ts` (`concernsOf`). Not found tested: `describe`, `describeUnit`, `countsOfUnit`, `settleUnit` paths (timeout, failure), `OWNER_BUSY_WAIT`.

### Notes

- `countsOfUnit` has no caller (grep in `src` and `examples`); `describe`/`appliedOf` are used by `describe` and tests.
- `settleUnit`'s `onSome: () => outcome` ignores `SettleOutcome`: a settle that returns `Busy`, `Paused` or `SetupMismatch` leaves the unit reported as `CaughtUp`/`AtHead`.
- The header, `positionFields` and `Concern` docs name `apps/projectors-drain` (`health.ts`), Lambda, SQS and Kubernetes.
- Comments record incidents of 2026-11-06 and 2026-11-24 (production backfill) with dates.
- `Failed{steps: 0, applied: 0, skipped: 0}` discards the counts of steps that committed before the failure.

---

## `projector/Checkpoint.ts` (268 lines)

**Purpose.** The checkpoint table and every query on it: claiming an epoch, the fenced advance used by runners, the unfenced `GREATEST` advance used by steps, freshness bookkeeping, pause/resume, the notify call, and reads. Shared by the classic builders and the declared runtime.

**Entry points.** `projector.ts`: namespace `Checkpoint` (everything). The classic builders import it directly.

**Imports.** Internal: `ProjectorLease.ts` (`ProjectorLeaseLostError`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`.
**Imported by.** src: `RelationalProjector.ts`, `projector/CatchUp.ts`, `Drain.ts`, `Runtime.ts`, `Setup.ts`, `index.ts`. Tests: `CatchUp.pg.test.ts`, `Feed.pg.test.ts`, `FeedLoad.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `leaseKey` | function | `(schema, projectorId) => string` | `"projector:<schema>.<projectorId>"`: the advisory-lock key and the checkpoint row's identity |
| `CHECKPOINT_TABLE_DDL` | const | `ReadonlyArray<string>` | the four statements below (unqualified: run with `search_path` set) |
| `Claim` | interface | `{ checkpoint, epoch }` | |
| `claimCheckpointEpoch` | function | `(schema, projectorId) => Effect<Claim, SqlError, SqlClient>` | upsert, bump `owner_epoch`, return both |
| `advanceCheckpoint` | function | `({schema, projectorId, leaseKey, epoch, sequenceNumber}) => Effect<void, SqlError \| ProjectorLeaseLostError, SqlClient>` | fenced advance |
| `advanceCheckpointMeasured` | function | same plus `oldestPendingPersistedAtMs: number \| null` => `Effect<number, ...>` | fenced advance with freshness columns; returns the database's commit time in ms |
| `markFreshness` | function | `({schema, projectorId, requirementMs, paused}) => Effect<void, SqlError, SqlClient>` | writes `requirement_ms`, `paused` |
| `setPaused` | function | `(schema, projectorId, paused) => Effect<void, SqlError, SqlClient>` | upsert of the `paused` flag |
| `notifyAdvanced` | function | `(schema, sequence) => Effect<void, SqlError, SqlClient>` | `pg_notify` |
| `readCheckpoint` | function | `(schema, projectorId) => Effect<number, SqlError, SqlClient>` | the stored checkpoint, 0 if none |
| `CheckpointState` | schema + type | `Struct({checkpoint: Finite, paused: Boolean})` | |
| `readCheckpointState` | function | `(schema, projectorId) => Effect<Option<CheckpointState>, SqlError \| SchemaError, SqlClient>` | row as a step reads it; none when there is no row |
| `advanceCheckpointStep` | function | `({schema, projectorId, sequenceNumber, oldestPendingPersistedAtMs}) => Effect<{checkpoint, committedAtMs}, ...>` | the step's advance: `GREATEST`, no fencing |

### Internal (non-exported) functions and state

`decodeCheckpointState` (`:205`), `StepAdvance` schema and `decodeStepAdvance` (`:226`).

### Logic

**The table** (`CHECKPOINT_TABLE_DDL`, `:12-28`, one per schema, in each projector's own schema):

```sql
CREATE TABLE IF NOT EXISTS projection_checkpoints (
	projection_id TEXT PRIMARY KEY,
	last_sequence_number BIGINT NOT NULL
)
ALTER TABLE projection_checkpoints
	ADD COLUMN IF NOT EXISTS owner_epoch BIGINT NOT NULL DEFAULT 0
ALTER TABLE projection_checkpoints
	ADD COLUMN IF NOT EXISTS advanced_at TIMESTAMPTZ,
	ADD COLUMN IF NOT EXISTS oldest_pending_persisted_at TIMESTAMPTZ,
	ADD COLUMN IF NOT EXISTS requirement_ms INTEGER,
	ADD COLUMN IF NOT EXISTS paused BOOLEAN
COMMENT ON TABLE projection_checkpoints IS E'@omit'
```

`@omit` is a PostGraphile smart tag (the table is hidden from the generated GraphQL schema). `setup` runs these (`Setup.ts:73,205`); the classic builders run them too (`RelationalProjector.ts:428`).

**Epoch fencing.** `claimCheckpointEpoch`: `INSERT ... VALUES (id, 0, 1) ON CONFLICT (projection_id) DO UPDATE SET owner_epoch = projection_checkpoints.owner_epoch + 1 RETURNING last_sequence_number, owner_epoch`. The update waits on the row lock of any in-flight write of a previous holder. `advanceCheckpoint`: `INSERT ... VALUES (id, seq, epoch) ON CONFLICT DO UPDATE SET last_sequence_number = GREATEST(old, new) WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch RETURNING projection_id`; zero rows (the `WHERE` failed) fails with `ProjectorLeaseLostError{leaseKey, reason: "checkpoint fenced: another instance holds a newer epoch than N"}`, which rolls back the enclosing transaction (the handler's writes). `advanceCheckpointMeasured` is the same with `advanced_at = clock_timestamp()` and `oldest_pending_persisted_at = to_timestamp(ms/1000)`; it returns `extract(epoch from clock_timestamp()) * 1000` as the commit time (the database's clock, used for apply-latency samples).

**Step advance.** `advanceCheckpointStep` writes `last_sequence_number = GREATEST(...)`, `advanced_at = clock_timestamp()`, and `oldest_pending_persisted_at` only when the new sequence is at least the row's current one (else keeps the old). It does not touch `owner_epoch` (a new row starts at 0 via the column default) and does not fence: the step holds the transaction advisory lock instead. Result decoded with a schema (`S.NonEmptyArray(StepAdvance)`).

**Notify channel.** `pg_notify('projection_checkpoint_advanced', '{"schema":"...","sequence":N}')`. Delivered on commit when called inside a transaction. The comment says it tells "gql-api's read-your-writes waiter"; nothing in this library listens on it (grep of `src`), so it is a published interface for the application's server.

**Reads.** `readCheckpoint`: `SELECT last_sequence_number` (0 if none). `readCheckpointState`: `SELECT last_sequence_number::float8 AS checkpoint, COALESCE(paused, false) AS paused`, decoded by schema. Numbers are read as `float8`/`Number()` (BIGINT comes back as string from the driver); exact up to 2^53.

**Freshness columns** are written by the feed lane (`advanceCheckpointMeasured`), by steps (`advanceCheckpointStep`), and `markFreshness`/`setPaused` (the runner and the backfill). The comment at `:21` says an exporter computes the current latency as `COALESCE(now() - oldest_pending_persisted_at, 0)`; no exporter is in this library.

### Tests

`CatchUp.pg.test.ts` (step advance, `GREATEST`, `setPaused`), `Feed.pg.test.ts` (freshness columns, `readCheckpoint`), `Runtime.pg.test.ts:458` (a stale epoch rolls back the whole batch, through the runtime). No direct test of `claimCheckpointEpoch` concurrency, `markFreshness`, or `notifyAdvanced` delivery was found.

### Notes

- `ProjectorLeaseLostError` lives in `ProjectorLease.ts` but is raised here; `Checkpoint.ts` depends on the lease module.
- `leaseKey` is hashed with `hashtextextended(key, 0)` in three places (`ProjectorLease.ts`, `LeaseSession.ts`, `CatchUp.ts:388`); the key is not escaped, so a schema or id containing `.` could in theory collide with another pair (not verified; unrealistic).
- A paused row is only a flag: the runner's writes ignore it; steps read it (`Paused`).

---

## `projector/Freshness.ts` (160 lines)

**Purpose.** The latency requirement vocabulary: three tiers, the numbers that follow from each (linger, batch cap, priority), an explicit-budget constructor, and the serialised `FreshnessRecord` the setup hash and the console use.

**Entry points.** `projector.ts`: named `Freshness` (the value object with `INTERACTIVE`, `NEAR`, `ANALYTIC`, `of`, `notWaited`; also the interface type, exported by name as `FreshnessRequirement` for the type), `FreshnessRecord` (schema and type), `Priority`, `Tier` (schema and type); namespace `Freshnesses` (everything else: `waitedByDefault`, `tierOf`, `toRecord`, `fromRecord`, `lower`).

**Imports.** External: `effect` (`Duration`, `Schema`). None internal.
**Imported by.** src: `Feed.ts`, `Consumer.ts`, `Runtime.ts`, `Builder.ts` (type), `Setup.ts` (type), `CatchUp.ts` (type), `TieredSemaphore.ts` (type), `index.ts`. Tests: `Freshness.test.ts`, `Builder.pg.test.ts`, `CatchUp.pg.test.ts`, `Consumer.test.ts`, `Feed.pg.test.ts`, `TieredSemaphore.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `Tier` | schema + type | `Literals(["INTERACTIVE","NEAR","ANALYTIC"])` | the words the console and alerts use |
| `Priority` | schema + type | `Literals([0,1,2])` | 0 is served first |
| `Freshness` | interface + const | `{ requirement, linger: Duration; maxBatch; priority; tier; waited: boolean }` | the requirement; the const has `INTERACTIVE`, `NEAR`, `ANALYTIC`, `of(requirement, overrides?)`, `notWaited(f)` |
| `waitedByDefault` | function | `(tier) => boolean` | true for INTERACTIVE only |
| `tierOf` | function | `(Duration) => Tier` | <= 1 s INTERACTIVE, <= 10 s NEAR, else ANALYTIC |
| `FreshnessRecord` | schema + type | `Struct({tier, requirementMs: Int > 0, lingerMs: Int >= 0, maxBatch: Int > 0, priority})` | what declarations hash and serialise |
| `toRecord` | function | `(Freshness) => FreshnessRecord` | milliseconds; leaves out `waited` |
| `fromRecord` | function | `(FreshnessRecord) => Freshness` | `waited` takes the tier default |
| `lower` | function | `(Priority) => Priority` | one step lower, never below 2 |

### Logic

Tier values (`:69-71`): INTERACTIVE = 1 s requirement, linger 0, `maxBatch` 200, priority 0; NEAR = 5 s, 300 ms, 500, 1; ANALYTIC = 1 minute, 2 s, 1000, 2. `Freshness.of(requirement, overrides)` takes the base of `tierOf(requirement)`; the linger defaults to `min(base.linger, floor(requirement_ms / 10) ms)`; `maxBatch`, `priority`, `waited` may be overridden. `waited` says whether an API server may block a writer's read on this projector; it is deliberately not in `FreshnessRecord`, so changing it never changes the setup hash and never replays. Where each field is used: `linger` and `maxBatch` and `priority` by `Feed`/`Consumer` (settings) and `Drain`/`ReadFreshness` (`maxBatch` = rows per step); `requirement` by the SLI counters and `ReadFreshness` eligibility (tier INTERACTIVE); the record's `requirementMs` by `markFreshness` (checkpoint row) and the setup hash (`Setup.ts`). No side effects.

### Tests

`Freshness.test.ts`: tier defaults, `of` thresholds, record round trip, a builder without `.freshness` does not build (type test), the setup hash changes with the requirement, `waited` defaults. `TieredSemaphore.test.ts`, `Consumer.test.ts` use it.

### Notes

- Header and field docs name `gql-api`'s `CONSISTENCY_SCHEMAS`, "the dashboard", "interactive scope audit §5.1" and dated owner decisions (2026-11-01): application context.
- `waitedByDefault` and `tierOf` have no caller outside this file and its tests (`tierOf` is used by `of`; `waitedByDefault` by `make` and `fromRecord`).
- `Freshness` is both a type and a const of the same name, as `Tier` and `Priority` are. `index.ts` re-exports the type under the extra name `FreshnessRequirement`, which collides in meaning with `ReadFreshness.FreshnessRequirement` (re-exported as `ReadRequirement`).

---

## `projector/ReadFreshness.ts` (325 lines)

**Purpose.** Read-time freshness: before a read that carries a sequence requirement waits on checkpoints, the INTERACTIVE projectors behind what it reads are stepped (`CatchUp`) up to the requirement, bounded per unit and by the request's deadline. What is not settled (busy lock, paused row, setup mismatch, a failure, the deadline) is the caller's to wait for. It is a `Context.Reference` whose default is disabled, so a process that provides no layer behaves as before.

**Entry points.** `projector.ts`: named `ReadFreshness` (the reference); namespace `ReadFreshnesses` (all); types `EnsureReport`, `ReadRequirement` (= this file's `FreshnessRequirement`), `Placement`, `ReadFreshnessShape`, `UnitFreshness` (type only; the constructors are `ReadFreshnesses.UnitFreshness`). `Targets`, `ReadFreshnessConfigError`, `layer`, `describe`, `disabled`, `emptyReport`, `settledUnits`, `isSettled` are namespace-only.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`), `projector/CatchUp.ts` (namespace; types `CatchUpUnit`, `StepOutcome`). External: `effect`, `effect/Array`, `effect/sql/SqlClient`.
**Imported by.** src: `index.ts` only. Tests: none.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `FreshnessRequirement` | interface | `{ unit: string; tags: Option<ReadonlyArray<string>>; to: number }` | what a read needs of one projector: its id, the writer's emitted tags if known, the sequence |
| `UnitFreshness` | tagged enum | `Fresh{checkpoint: Option} \| Applied{checkpoint,steps,applied} \| Busy{} \| Paused{} \| SetupMismatch{detail} \| Failed{message} \| OutOfTime{} \| Unreached{checkpoint}` | how a unit stands after `ensure` |
| `isSettled` | function | `(UnitFreshness) => boolean` | Fresh or Applied |
| `EnsureReport` | interface | `{ byUnit: HashMap<string, UnitFreshness>, elapsed }` | one entry per unit this process can step; a unit it cannot is absent |
| `emptyReport` | const | | |
| `settledUnits` | function | `(EnsureReport) => ReadonlySet<string>` | the units the caller need not wait on |
| `ReadFreshnessShape` | interface | `{ enabled, units: ReadonlySet<string>, ensure(requirements, deadline) => Effect<EnsureReport> }` | `ensure` never fails |
| `disabled` | const | `{enabled: false, units: empty, ensure: () => emptyReport}` | |
| `ReadFreshness` | `Context.Reference<ReadFreshnessShape>` | key `"graph-eventstore/projector/ReadFreshness"`, default `disabled` | the service; absent from the context it is disabled |
| `Placement<Units, T>` | type | `{ [K in Units[number]["id"]]: T }` | every unit's target by id; a unit without one does not compile |
| `Targets<T, E, R>` | type | `{ [K in T]: Layer<SqlClient, E, R> }` | a target's `SqlClient` layer |
| `ReadFreshnessConfigError` | class (`TaggedError`) | `{ detail }` | a unit given to the layer is not INTERACTIVE |
| `layer` | function | `({units, placement, targets, concurrency?}) => Layer<never, E \| ReadFreshnessConfigError, R \| EventStoreReader>` | builds the reference's value |
| `describe` | function | `(EnsureReport) => string` | `unit:Outcome` pairs |

### Internal (non-exported) functions and state

`DEFAULT_MAX_EVENTS = 200` (`:131`), `Bound` (`{unit, client, maxEvents}`), `mergeRequirements` (`:140`), `make` (`:211`: `ensureUnit`, `handlesAny`, `ensure`).

### Logic

**`layer`.** Reads `EventStoreReader` from the context. Refuses (`ReadFreshnessConfigError`) any unit whose declared tier is not INTERACTIVE (units with no declared requirement are accepted). Builds one `SqlClient` per distinct target name with `Layer.build(options.targets[name])` in the layer's scope; binds each unit to its target's client and to `maxEvents` (its `freshness.maxBatch`, else 200). Returns `make(bound, store, concurrency = 2)`. The layer's `Layer<never, ...>` provides the `ReadFreshness` reference (`Layer.effect(ReadFreshness, ...)`).

**`ensure(requirements, deadline)`.** `mergeRequirements`: one requirement per unit: the maximum `to` and the union of the tags (None, meaning "any tag", if any requirement has none). For each requirement whose unit is bound here (others are absent from the report): if the writer's tags are known and the unit handles none of them, `Fresh{checkpoint: none}` without a step; else `ensureUnit`. Units run with `concurrency` (default 2). Span `read_freshness.ensure` with attributes. Never fails.

**`ensureUnit`.** Loop: `remaining = deadlineAt - now`; <= 0 -> `OutOfTime`. `unit.step({to: requirement.to, maxEvents})` with `SqlClient` = the target client and `EventStoreReader` = the layer's store, `timeoutOption(remaining)` (timeout -> `OutOfTime`; the transaction rolls back). Outcomes: `UpToDate` below the requirement -> `Unreached` (the store's head is below the token), at it with no steps -> `Fresh`, after steps -> `Applied`; `Advanced` reaching `to` -> `Applied`, else step again; `Busy`, `Paused`, `SetupMismatch` map to themselves. `StepFailed` -> warning log and `Failed{message: String(cause)}`.

**What it assumes of the host.** A caller (in the application: the GraphQL server `gql-api` before it waits on `x-required-event-seq`) that holds a sequence token from `append` and knows which projector ids/tags to require; the units (built projectors' `catchUp`) in its own process; a target `SqlClient` per placement name; the same store. "The event store knows nothing of it; the only coupling is the sequence `append` returns." No schema names or GraphQL types appear in the code; they appear in comments only (`:51` "their NOTIFY wakes the waiter"). The units' `step` uses the transaction advisory lock, so a runner holding the projector makes the unit `Busy`, and the caller waits for the runner's `pg_notify` (the Checkpoint notify channel) or polling.

### Tests

None (no test imports `ReadFreshness.ts`; `index.ts` re-exports it and `CatchUp.pg.test.ts` tests `step` directly).

### Notes

- Header: renamed from `InlineProjections` "owner 2026-11-05"; cites "inline projections design §5.3-5.5", "W2 query registry", "interactive scope audit §6" (application documents).
- `ReadFreshnessConfigError`, `Targets`, `settledUnits`, `emptyReport` and `describe` have no caller in `src` (`settledUnits` and `describe` neither in tests). `settledUnits` is the intended consumer API for the host.
- The step's bound is the head of the store: a requirement `to` above the head ends `Unreached`.
- `isSettled` is true for `Fresh` and `Applied` only. `Unreached` (the head is below the token) is not settled, so the caller still waits.

---

## `projector/TieredSemaphore.ts` (133 lines)

**Purpose.** A permit pool with reserved capacity per priority, used for two resources: the process-wide handler transactions (`BatchPermits`, default `[2,2,1]` reserved + 3 shared = 8) and database catch-up reads of the feed (`catchUpReserved [1,1,0]` + shared). The code (`eligible`, `:60-64`) lets an acquirer of priority `p` use its own reserve, then the shared pool, then the reserves of the numerically higher (less urgent) priorities `p+1..2`. So an INTERACTIVE (0) acquirer can use every permit; a NEAR (1) one cannot take the INTERACTIVE reserve; an ANALYTIC (2) one has only its own reserve and the shared permits.

**Entry points.** `projector.ts`: namespace `TieredSemaphore` (everything).

**Imports.** type `projector/Freshness.ts` (`Priority`); `effect`, `effect/Array`. **Imported by.** `Consumer.ts`, `Feed.ts`, `index.ts`. Tests: `TieredSemaphore.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `TieredSemaphore` | interface | `{ withPermit(priority, body), waiting: Effect<[n,n,n]>, available: Effect<{reserved: Triple, shared}> }` | |
| `make` | function | `(reserved: readonly [n,n,n], shared: number) => Effect<TieredSemaphore>` | one `Semaphore` per tier plus one shared; negative sizes clamp to 0 |

### Logic

`eligible(priority)` = `[priority, -1 (shared), ...(priority+1..2)]`. `tryOnce` goes through the list calling `semaphore.withPermitsIfAvailable(1)` (a non-waiting acquire) around `acquireUseRelease(count(i,-1), body, count(i,+1))` (the counts are `Ref`s for `available`); the first free one runs the body. If none is free the caller increments `waiting[priority]`, waits on `SubscriptionRef.changes(releases)` for any release anywhere (`releases` is bumped in `onExit` whenever a permit was held), and retries. The permit is held only inside `withPermitsIfAvailable`, so interruption anywhere leaves the counts unchanged (tested with 10,000 contended acquires under random interruption). `semaphoreOf` throws a plain `Error` for an out-of-range index (unreachable given `Priority`). No fairness among waiters of one priority (all wake and race). Any acquire with all permits busy loops once per release.

### Tests

`TieredSemaphore.test.ts`: NEAR/ANALYTIC holding all they may take do not block INTERACTIVE; ANALYTIC never takes a NEAR/INTERACTIVE reserve and a released permit wakes a waiter; 10,000 contended acquires under random interruption keep every count.

### Notes

- The header says "`reserved[p]` permits are usable by priorities `<= p` only". That agrees with `eligible` when read as "priority number <= p" (more urgent or equal); the wording is easy to invert.
- `TieredSemaphore` the namespace and `TieredSemaphore` the interface share a name inside the module.

---

## `projector/Process.ts` (42 lines)

**Purpose.** `provideBounded(layer, timeout)`: like `Effect.provide(layer)`, but closing the layer's scope is bounded by a timeout, so a finalizer that never completes cannot keep a one-shot process (a drain CLI as an ECS task) alive after its work ended. It builds the layer in a fresh `Scope`, runs the effect, forks the scope close on a detached fibre, waits for it up to `timeout` (default `TEARDOWN_TIMEOUT` = 30 s), logs one ERROR line if it did not finish, and returns the effect's own exit.

**Entry points.** `projector.ts`: namespace `Process`. **Imports.** `effect` only. **Imported by.** `index.ts`. Tests: `BackfillFailure.test.ts` (`Process.provideBounded`: a failure still ends the run when teardown hangs; a success too; a completing teardown is waited for).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `TEARDOWN_TIMEOUT` | const | `Duration.seconds(30)` | |
| `provideBounded` | function | `(layer, timeout?) => (self) => Effect<A, E \| E2, RIn \| Exclude<R, ROut>>` | as above; `uninterruptibleMask`, restores interruptibility around the run and the wait |

### Notes

- Nothing in this library calls it; it exists for an application CLI (header: "apps/projectors-drain's CLI: the backfill task, `drain`, `jobs`", "the ECS task"). It is deployment hosting, unrelated to projectors, and could be a general utility.

---

## `projector/Undecodable.ts` (210 lines)

**Purpose.** The log of stored rows a projector skipped because the store could not decode them (or because a handler could not read what it needs), plus the in-process tracker (counter, summary, error log) and the warning for checkpoint advances over events of tags the registry does not know.

**Entry points.** `projector.ts`: namespace `Undecodable` (everything). The classic builders import it directly.

**Imports.** type `GraphEventStoreClient.ts` (`EventStoreReader`, `UndecodableEvent`); `effect`, `effect/Array`, `effect/sql/SqlClient`, type `effect/sql/SqlError`. **Imported by.** src: `Runtime.ts`, `CatchUp.ts`, `RelationalProjector.ts`, `index.ts`. Tests: `Runtime.pg.test.ts`, `Undecodable.pg.test.ts`.

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `TABLE` | const | `"projection_undecodable_events"` | |
| `ensureTable` | function | `(schema) => Effect<void, SqlError, SqlClient>` | creates the table if missing (race-safe) |
| `record` | function | `(schema, projectorId, UndecodableEvent) => Effect<void, SqlError, SqlClient>` | idempotent insert |
| `RecordedRow` | interface | `{ sequenceNumber, eventId, tag, reason, detail, skippedAt }` | |
| `list` | function | `(schema, projectorId, limit = 50) => Effect<ReadonlyArray<RecordedRow>, SqlError, SqlClient>` | newest first; empty when the table does not exist |
| `Skipped`, `Summary` | interfaces | `{sequenceNumber, eventId, tag, reason, detail, at}`; `{total, byTag, last}` | the in-process summary |
| `emptySummary` | const | | |
| `counter` | const | `Metric.counter("projector_undecodable_events_total", { incremental: true })` | |
| `Tracker` | interface | `{ summary: Effect<Summary>, note(event, action): Effect<void> }` | |
| `makeTracker` | function | `({id, name}) => Tracker` | `Ref.makeUnsafe` summary; `note` logs at Error, bumps the metric (labels `projector_name`, `projector_id`, `tag`) and the summary |
| `summaryOf` | function | `(projector with optional getUndecodable) => Effect<Summary>` | the summary, empty if absent |
| `warnUnregistered` | function | `(store, projectorName, after, upTo) => Effect<void>` | warns about events of unknown tags passed by an advance |

### Logic

**The table** (`ensureTable`, `:15-37`), created lazily in the projector's schema (not by setup) by a `DO` block:

```sql
DO $undecodable$ BEGIN
  IF to_regclass('"<schema>".projection_undecodable_events') IS NULL THEN
    CREATE TABLE "<schema>".projection_undecodable_events (
      projection_id TEXT NOT NULL,
      sequence_number BIGINT NOT NULL,
      event_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      reason TEXT NOT NULL,
      detail TEXT NOT NULL,
      skipped_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (projection_id, sequence_number)
    );
    COMMENT ON TABLE "<schema>".projection_undecodable_events
      IS E'@omit\nEvents this schema''s projectors skipped because the store could not decode them.';
  END IF;
EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL;
END $undecodable$
```

`record`: `INSERT ... ON CONFLICT (projection_id, sequence_number) DO NOTHING`, run in the skip's transaction with the checkpoint write. **Who writes it:** `Runtime.skipUndecodable` (unreadable stored rows and handler-isolated events, `reason` `UNKNOWN_TAG`/`PAYLOAD`/`READ`; note `UNKNOWN_TAG` rows are filtered out by the Postgres store's `readRange` and never reach here), `CatchUp.recordUndecodable` (steps), `RelationalProjector` (classic builders). `list` checks `to_regclass(format('%I.%I', schema, table))` first.
**`warnUnregistered`.** Calls `store.unregisteredTagsBetween` (optional, Postgres only); with tags found, one warning with count and last sequence per tag; a failure of the count is logged as a warning; a store without the member: nothing. Called when an idle advance or catch-up advance jumps over a range.
**`note`.** Metrics and summary are per process (a tracker per built projector), not durable; the table is the durable record.

### Tests

`Undecodable.pg.test.ts` (Postgres store reports an undecodable row per event and fails other reads with the named defect; the declared runtime records, skips and catches up, live and in `runUntilCaughtUp`; the classic runtime skips and records and its gap filler passes an unknown tag at the head); `Runtime.pg.test.ts` (ParseErrors skipped: `Undecodable.list`, `summaryOf`). Not found tested: `warnUnregistered`'s warning text, `emptySummary`, the `ensureTable` race.

### Notes

- `ensureTable` is called before every skip (a catalog check each time).
- Comment `:113`: "What `/api/projectors` shows" refers to the application's HTTP route.
- `summaryOf`'s doc mentions "billing, ..." (application projectors without a tracker).
- The `COMMENT ... @omit` is a PostGraphile smart tag, as on `projection_checkpoints`.

---

## `projector/testing.ts` (337 lines)

**Purpose.** The SQL integration-test harness for the declared runtime, published as `graph-eventstore/projector/testing`: a Postgres connection layer, scratch schemas created and dropped per test, table reading and cross-schema diff, and wrappers that build a projector (new runtime or classic) against an in-memory event store and a scratch schema.

**Entry points.** `graph-eventstore/projector/testing` only (`tsup.config.ts:12`, `package.json:106`). Not in `projector.ts` or `index.ts`.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStoreReader`), `GraphEventStoreClientMemory.ts` (`InMemoryStoreLayer`), `LineageEventFilter.ts`, `projector/Emit.ts` (`quoteIdent`), `projector/Runtime.ts` (`make`, types); type-only `EventRegistry.ts`, `RelationalProjector.ts`. External: `@effect/sql-pg` (`PgClient`), `effect`, `effect/Array`, `effect/sql/SqlClient`, type `effect/sql/SqlError`.
**Imported by.** src: none. Tests: `Builder.pg.test.ts`, `CatchUp.pg.test.ts`, `Emit.pg.test.ts`, `RelationalProjectorDateTime.pg.test.ts`, `Runtime.pg.test.ts`, `Undecodable.pg.test.ts` (the other `*.pg.test.ts` files define their own connection).

### Exports

| Symbol | Kind | Signature in brief | What it does |
|---|---|---|---|
| `enabled` | const | `process.env["PROJECTOR_IT"] === "1"` | read at import; tests use `describe.skipIf(!enabled)` |
| `SCHEMA_PREFIX` | const | `"zz_projtest_"` | prefix of every harness schema, the only kind it drops |
| `layer` | const | `Layer<SqlClient \| PgClient, unknown>` | `PgClient.layer({host: "localhost", port: 5432, database: "routelab", username: "postgres", password: Redacted.make("password"), maxConnections: 8})` |
| `scratchName` | function | `(id) => Effect<string>` | `zz_projtest_<slug of id up to 32 chars>_<6 base-36 random chars>` |
| `withScratchSchema` | function | `(id, body(schema)) => Effect<A, E \| SqlError, R \| SqlClient>` | `CREATE SCHEMA`, run, `DROP SCHEMA IF EXISTS ... CASCADE` (also on failure; the drop failing is a defect) |
| `JsonRow` | type | `Readonly<Record<string, unknown>>` | |
| `rows` | function | `(schema, table, {orderBy?}) => Effect<ReadonlyArray<JsonRow>, SqlError, SqlClient>` | `SELECT to_jsonb(t) AS row ... ORDER BY` (default `to_jsonb(t)::text`) |
| `TableDiff` | interface | `{ table, onlyInA, onlyInB, samplesA, samplesB }` | |
| `diffSchemas` | function | `(a, b, tables, {ignore?, round?}) => Effect<ReadonlyArray<TableDiff>, SqlError, SqlClient>` | `EXCEPT ALL` both ways per table, every column compared as text (scratch schemas have their own enum types); up to 20 sample rows per side |
| `StoreContext` | type | `Layer.Success<ReturnType<typeof InMemoryStoreLayer>>` | |
| `Harness` | interface | `{ schema, projector, withStore, run, rows, checkpoint }` | |
| `memoryStore` | function | `(registry) => Effect<Context<StoreContext>, never, Scope>` | `Layer.build(InMemoryStoreLayer(registry))` |
| `withProjector` | function | `(spec: Omit<RuntimeSpec,"schema">, body(harness)) => Effect<...>` | fresh memory store + scratch schema + `Runtime.make({...spec, schema})` |
| `withStore` | function | same over a given store, so several projectors can share it | |
| `withBuilt` | function | `(builtProjector, store, body)` | rebinds a built projector (`Projector.for(...).build()`) to a scratch schema, keeping `lint.schema` as the home schema |
| `OldHarness` | interface | `{ schema, projector: BuiltRelationalProjector, run, rows }` | |
| `withOldProjector` | function | `(id, build(schema), store, body, {timeout?})` | runs a classic projector (`execute` forked) until its checkpoint reaches the last stored event of its own tags (polling every 50 ms, default timeout 60 s), then interrupts it |

### Logic

**Connection.** `layer` hardcodes host `localhost`, port 5432, database `routelab`, user `postgres`, password `password`, pool 8 (the doc: "the dev Postgres the integration tests use (the `fixtures.ts` connection; localhost only)"). It is a dev default, not configurable by environment variable. Only the `PROJECTOR_IT` gate is read from the environment; the harness assumes the database exists and the role may create schemas.

**Schemas.** `scratchName` uses `Random.nextIntBetween(0, 36**6)`; `assertScratch` refuses any name not starting with the prefix or not matching `^[a-z0-9_]+$`, as a guard against dropping a real schema (a defect, `Effect.die`). `withScratchSchema` is `acquireUseRelease` (create, body, drop cascade), so tests leave nothing behind unless the process dies. The runtime is rebound to the scratch schema by spreading the spec; the home schema survives only in `lint.schema` for smart tags.

**Memory store plus Postgres target.** `withProjector`/`withStore` provide the event store (`InMemoryStoreLayer`) to `projector.runUntilCaughtUp` and the projection tables in Postgres. So the runtime's event side works over the memory store (no `safeFrontier`, no `readRange`, no `unregisteredTagsBetween`; `Runtime.ts` uses `getLatestSequenceNumber`); the target is always Postgres. `Harness.withStore` runs an effect (appends) against the same store.

**Old runtime conformance.** `withOldProjector` exists to compare the classic and the declared runtime on the same events; `lastOwn` queries the store for the last event of the projector's tags (not the head, which only the classic gap filler's one-second frontier step reaches).

### Tests

It is test support; the files that use it are listed above. Its own behaviour (`diffSchemas`, `withScratchSchema` refusal) is exercised through them; no dedicated test file was found.

### Notes

- `layer` hardcodes the application's database name (`routelab`) and the dev password `password`; it is exported from a published subpath.
- `enabled` reads `process.env` at module load, so `PROJECTOR_IT` must be set before import.
- Comment refers to `fixtures.ts`, a test file of the application, not present (not verified in this repository).
- Imports `@effect/sql-pg` at runtime: a published subpath that needs the optional Postgres driver; other `projector/*` modules use only `SqlClient`.
- `withOldProjector`'s `lastOwn` collects the whole stream with `Stream.runFold`.
