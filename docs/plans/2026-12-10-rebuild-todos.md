# graph-eventstore: rebuild todos (detailed bodies)

> **The plan is now [`2026-12-11-rebuild-plan.md`](2026-12-11-rebuild-plan.md)** (review round 1). It holds every
> todo of every set with its id, milestone, dependencies and size, and folds in the scope notes below and the
> Alchemy study's amendments. This file keeps the **detailed bodies** of the T, E, C, V and U todos (files, scope,
> "done when"); where it and the plan differ, the plan wins. The waves, the scope-note tables and the dependency
> picture below are kept as the record of how the plan was first ordered, and are superseded. Todos withdrawn or
> merged in review round 1 are marked at their heading.

**Date:** 2026-12-10. **Status:** proposed. Nothing here is started.

**Built on:** [`../architecture/module-map/`](../architecture/module-map/README.md) (what every module is) and
[`../architecture/module-analysis.md`](../architecture/module-analysis.md) (what to do with it, with the evidence).
Bug ids (`B1`…`B37`) are defined in section 2 of the analysis.

Each todo is one thread and one pull request. Each can be started from its own text plus the "For every todo"
block below.

## For every todo

> **Superseded** (review round 2, R2A-29, R2C-23): the plan's "For every todo" block is the one threads follow. Two
> facts below are stale: the Postgres requirement ends with **T02**, not T01, and the suite is now 56 files and 661
> tests; and "keep the four stores in step" is three stores in 0.1 (the key-value store leaves the build, KV00).

- **Repository:** `/home/hfahmi/work/oss/graph-eventstore`, a pnpm workspace. The library is
  `packages/graph-eventstore` (source in `src/`, tests in `src/test/`); its sibling is
  `packages/json-logic-effect`. Effect 4 (`effect` and `@effect/sql-pg` 4.2.1 since 2026-12-10; what changed from
  4.1.1 is in [`../architecture/effect-4.2-changelog.md`](../architecture/effect-4.2-changelog.md)).
- **Checks:** in `packages/graph-eventstore`: `pnpm typecheck` (TypeScript Go, also checks the `*.test.types.ts`
  files) and `pnpm test` (vitest). Until T01 lands, six test files fail without a Postgres at
  `localhost:5432/routelab`; that is expected. With one (user `postgres`, password `password`) and
  `PROJECTOR_IT=1` the whole suite runs: 55 files, 658 tests on 2026-12-10. Do not install or download anything
  without saying so.
- **Read first:** the module-map file for the area you touch (named in the todo) and the analysis section named in
  the todo. They hold the line references; verify each against the current code before relying on it, because
  earlier todos move lines.
- **Rules:** change only what the todo names. A behaviour change comes with a test that fails before it. Keep the
  four stores in step: a todo that changes the store contract changes all four stores and the contract tests in
  the same pull request. Short names: PG = `GraphEventStoreClientPostgres.ts`, SQ = `GraphEventStoreClientSqlite.ts`,
  KV = `GraphEventStoreClientKV.ts`, Mem = `GraphEventStoreClientMemory.ts`, GESC = `GraphEventStoreClient.ts`.
- **Sizes:** S = under a day; M = one to three days; L = three to five days; XL = more than a week, split it if
  you can.

## Waves at a glance

| Wave | Purpose | Todos | Parallel? |
|---|---|---|---|
| 0 | Decide the four contract rules; make the tests runnable and honest | T01–T04 | T01 and T02 in parallel; T03 after both; T04 any time |
| 1 | Fix defects that sit in one file each | T05–T15 | All in parallel (one file group each) |
| 2 | Cut the import knot; one append pipeline; one filter rule | T16–T25 | Two tracks; see the table in the wave |
| 3 | Reshape the store contract: positions, capabilities, plain events | T26–T31 | Mostly sequential |
| 4 | Commands and the intent algebra | T32–T40 | Two tracks (commands, projection), parallel with wave 3 |
| 5 | Split the big files, then the packages; publishable | T41–T48 | Sequential within; after waves 2–4 |
| 6 | Cloudflare: a scope store on Durable Objects; Postgres through Hyperdrive | C01–C16 | C02, C15 now; C13 after wave 1; the rest after waves 2–3 |
| any | Second-pass additions: Effect features, the API report | E01, E02, E03, T49 | Independent |

After wave 5 the evaluation's stage 2 (the query registry) can start; its three prerequisites are T22 (one filter
rule), T27 (positions) and T36 (a closed intent algebra).

The Alchemy comparison adds three more (details at the end of this file):

| Wave | Purpose | Todos | Parallel? |
|---|---|---|---|
| 6+ | The Alchemy host and deploy experience | C17–C20 | C20 with C01; C17–C19 after C01 |
| 7 | Verified rules over the DAG: generators, laws, explorer, `Verify.model` | V01–V10 | V01–V04 before the query registry; V10 is a boxed spike |
| 8 | Generated surfaces: `Api`, RPC client, HTTP/OpenAPI, MCP, CLI | U01–U03 (were S01–S03) | After T35 |

---

## Wave 0: decisions and a safety net

### T01. Record the four contract decisions

- **Goal:** the owner's answer to the four open rules, written down so every later todo can cite it.
- **Decisions (analysis 1.3, with the recommendation):** (1) an `append` whose external parent is not stored fails
  with `MissingCausalParent` on every store; (2) reads and contexts take an opaque `Position`, sequence numbers
  become a `Sequenced` capability, and the key-value store gets contexts; (3) a list of filters is a union and each
  filter is evaluated on its own (tag, window, ids, predicate, lineage); (4) SQLite decodes payloads like the other
  stores.
- **Status: decided 2026-12-10**, recorded in `docs/decisions/2026-12-contract-rules.md`. Rules 1, 2 (positions) and
  4 as recommended. **Rule 3 differs:** there is no implicit meaning for a list of filters; filters combine only
  through explicit combinators (`or`, `and`, possibly `not`), each leaf evaluated on its own. T22 and T23 are
  edited accordingly.
- **Files:** new `docs/decisions/2026-12-contract-rules.md`. No code.
- **Out of scope:** implementing any of them.
- **Depends on:** nothing. **Blocks:** T03, T19, T22, T24, T27.
- **Done when:** the file states each rule in one paragraph with a short example, and says "decided by the owner on
  <date>". If the owner chooses otherwise on any rule, the dependent todos below are edited in the same pull
  request.
- **Size:** S. **Risk:** low; needs the owner.

### T02. Make `pnpm test` self-contained

- **Goal:** the suite passes on a machine with no database, and says clearly what it skipped.
- **Files:** `src/test/fixtures.ts` (split into `fixtures.ts`, store-neutral, and `postgresFixtures.ts`);
  `src/test/PostgresBatchedLookup.test.ts`, `PostgresGraphEventStore.test.ts`, `PostgresLiveDelivery.test.ts`,
  `PostgresParentCache.test.ts`, `PostgresRegistryEvolution.test.ts`, `ProjectorSetup.test.ts`; the eight
  `src/test/projector/*.pg.test.ts`; `src/projector/testing.ts` (only its `enabled` flag and connection literals);
  `vitest.config.ts`; delete `src/test/probe.test.ts`.
- **In scope:** one environment variable, `GES_PG_URL`; without it every test that needs Postgres is skipped with
  `describe.skipIf` and a one-line reason; with it they connect to that URL. The connection literals (`routelab`,
  `password`), repeated in six files, live in `postgresFixtures.ts` only. `PROJECTOR_IT` is removed. Memory-only
  tests (`CommandBuilder.test.ts`, `ContextReads.test.ts`) stop importing anything that loads `@effect/sql-pg`.
- **Out of scope:** changing what any test asserts; `projector/testing.ts`'s public shape (T40).
- **Depends on:** nothing. **Parallel with:** T03, T04.
- **Done when:** `pnpm test` exits 0 with no database and prints the skipped Postgres files; with `GES_PG_URL` set
  the same tests run as before; `grep -rn "routelab" src/test` matches only `postgresFixtures.ts` and comments.
- **Size:** S. **Risk:** low.

### T03. One conformance suite, driven by capabilities, pinning today's behaviour

- **Goal:** every contract case runs on all four stores from one place; differences between stores are visible as
  named expectations, not as flags and tolerant assertions.
- **Read first:** module-map `10` (sections "Contract suites", "Coverage gaps") and `11`; analysis 3.17.
- **Files:** the nine contract files in `src/test/` (`advisoryReadContract.ts`, `backlinkTagContract.ts`,
  `deleteContract.ts`, `encodedReadContract.ts`, `idsReadContract.ts`, `localOnlyContract.ts`,
  `queryWindowContract.ts`, `subscribeContract.ts`, `unionCommutativityContract.ts`); new
  `src/test/conformance/index.ts` and `src/test/conformance/capabilities.ts`; the four store test files that call
  them; one neutral fixture registry `src/test/conformance/libraryRegistry.ts` (books, members, loans) replacing
  the four re-declared `testRegistry`/`seedProjectHierarchy` copies.
- **In scope:** `runConformance(name, layer, capabilities)` where `capabilities` is
  `{ sequenced, contexts, frontier, prunable, syncQueue, syncInbox, syncStatus }`; the per-store options
  `contexts`, `sequences`, `parking` become those. New cases, each written to pass on the stores that behave
  correctly today and marked `it.fails` with the bug id on the stores that do not: missing parent (`B1`),
  multi-filter read with different predicates and with different `tracesTo` (`B2`), concurrent conflicting appends
  (`B3`), empty-context append (`B4`), read order (parents before children), append idempotence and id
  determinism across stores, undecodable row (`B20`), duplicate delivery after a replicated insert of a held event
  (`B8`), a reader view hearing a writer view (`B9`), `revisePayload` upcast on read (`B10`). Replace
  `subscribeContract.ts:178` (`toBeLessThanOrEqual(2)`) and `backlinkTagContract.ts:386-414` with exact
  expectations per capability.
- **Out of scope:** fixing any store. Exporting the suite as a package (T46).
- **Depends on:** T01 (the rules say which behaviour is "correct"), T02. **Parallel with:** T04.
- **Done when:** the four stores run the same case list; every `it.fails` carries a bug id; removing an `it.fails`
  marker makes that case fail (so each marker is real).
- **Size:** L. **Risk:** medium (finding more divergences than listed is likely; add them to the analysis table).

### T04. Type-cost benchmark for the registry

- **Goal:** numbers to choose the event-definition style, before the typed command registry (T35) and the typed
  store (T30) depend on it.
- **Files:** new `packages/graph-eventstore/bench/types/` with a generator script and three generated fixtures of
  300 events with realistic backlink depth: chained `.add` (today), one object literal (`defineEvents({...})`
  prototype), a class per event (prototype); a script that runs `tsgo --extendedDiagnostics` on each and writes
  `bench/types/RESULTS.md`.
- **Out of scope:** changing `EventRegistry.ts`. The prototypes live in the bench folder only.
- **Depends on:** nothing. **Parallel with:** everything.
- **Done when:** `RESULTS.md` reports check time, instantiation count and memory for 100, 300 and 600 events per
  style, plus one lineage-filter and one commutativity declaration per style, and names a recommendation.
- **Size:** M. **Risk:** low.

---

## Wave 1: defects that sit in one file each

All of these can run at the same time. T05, T06 and T07 touch different regions of PG; expect a rebase.

### T05. Postgres: stop running every query twice

- **Goal:** fix `B5` and the per-row debug work.
- **Files:** PG only. `queryCount` (the `Effect.logDebug` near line 1347) and `queryStream` (near 1436) evaluate
  `yield* query.raw`, which executes the statement; the per-row `Stream.tap` with `JSON.stringify` (near
  1442-1460); `Effect.runSync` per decoded node (near 3650).
- **In scope:** log the compiled SQL text (the statement's `compile()`), not its result; remove the per-row tap or
  put it behind a log-level check evaluated once.
- **Out of scope:** any change to which rows a query returns.
- **Done when:** a test with a counting `SqlClient` wrapper (or `pg_stat_statements` in the Postgres suite) shows
  one execution per `queryStream` and per `queryCount`; the existing Postgres suite passes.
- **Size:** S. **Risk:** low.

### T06. Postgres: every owned object is named per table; payload indexes are an option

- **Goal:** fix `B6`; remove the hard-coded `UserAccountCreated` indexes.
- **Files:** PG (the DDL block, roughly lines 553-1123, and `subscribeToLatestSequence` near 3456);
  `PostgresLiveDelivery.ts` (the channel name); `src/test/PostgresGraphEventStore.test.ts` (new case).
- **In scope:** prefix the notify function, the NOTIFY channel and every index with the table name. Drop
  `idx_synced_at` (no query uses it) and `idx_tag` (covered by the `(tag, sequence_number)` index); stop creating
  then dropping `idx_lineage` on a fresh store; delete the `effective_backlinks` view (never read). One helper
  for "create index if absent and valid" (four copies) and one for the `pg_index` validity query (three copies).
  New option `PostgresStoreOptions.payloadIndexes: ReadonlyArray<{ tag: string; field: string }>`, default empty,
  replacing the literal list near line 906. The DDL hash changes: provide the migration for an existing table
  (rename or recreate indexes; old function and channel dropped).
- **Out of scope:** the sync side table (T07).
- **Done when:** a test creates two stores with different `tableName`s in one database, appends to one, and the
  other's `subscribeToLatestSequence` stays silent and both tables have their indexes; an existing table at the old
  DDL hash migrates.
- **Size:** M. **Risk:** medium (a migration on RouteLab's production table; write it to be re-runnable).

### T07. Postgres: the sync side table is opt-in

- **Goal:** fix `B7`.
- **Files:** PG (`_sync_status` creation and the insert near line 2900; the legacy column migration near
  1068-1094; `localStats` near 2460-2499; `getPendingLocalEvents`, `markEventsSynced`, `getPendingChains`).
- **In scope:** new option `PostgresStoreOptions.trackPending: boolean`, default `false`. When false: no side
  table, no row per append, and the pending members report nothing pending. Finish the legacy column migration
  (run once, recorded) or delete it; it must not re-queue events on every boot.
- **Out of scope:** removing the sync members from the service (T28).
- **Done when:** with the default options, appending 1,000 events leaves no `_sync_status` table; with
  `trackPending: true` the existing pending tests pass; a second boot does not change the pending set.
- **Size:** M. **Risk:** medium (RouteLab's server must set nothing; its phone does not use this store).

### T08. Postgres: smaller defects

- **Goal:** fix `B17`.
- **Files:** PG only.
- **In scope:** `getById` inside a transaction reuses the transaction's connection (near 3246); the cache-hit
  counter counts hits only (3253); every `PersistedStorageError` carries a message and its cause (3450 and the
  sites near 1766, 1830, 1865, 1890, 1928, 2498); the wrong message "error in subscribe.live" in
  `getLatestSequenceNumber` (1704); `OptimisticLockError` is not logged at error level (2985); a `live: false`
  reader on a database without the table fails with `EventStoreSchemaPendingError`, not a raw `SqlError` (1120);
  the schema name comes from an option instead of the literal `public` (611, 627, 1070); delete
  `subscriptionEventsTotal`, the unused `cacheHitsTotal` parameter, the `Chunk` import and the unreachable
  `tapCause` near 2130; correct the stale comments at 1720, 2360 and 3006.
- **Out of scope:** the `deleteEvents` table scan (note it in a comment; an index is a schema change for T06 or
  later).
- **Done when:** a test covers each of: cause preserved, schema-pending error, non-`public` schema; the Postgres
  suite passes.
- **Size:** M. **Risk:** low.

### T09. SQLite: delivery, sequence numbers, cache, parameters

- **Goal:** fix `B8`, `B11`, `B22`, and SQLite's half of `B6`.
- **Files:** SQ only, plus cases in the conformance suite.
- **In scope:** publish to subscribers only for rows actually inserted, and after the transaction commits
  (`append` near 1798; `insertReplicatedEvent` near 1006-1009). Allocate sequence numbers from a counter in
  `<table>_schema_meta` so a deleted number is never reused (today `MAX + 1`, near 874). `deleteEvents`
  invalidates the event cache; lookups that fail are not cached. Bind ids and tags as parameters everywhere they
  are interpolated (485, 637, 933, 990-992, 1054, 1230). Prefix index names with the table name (364-380), with a
  migration. Subscribe before reading the head in `subscribeToLatestSequence` (2163-2177). In the live path,
  filter by tag before decoding and migrating (1979-1987). One span prefix, `graph_eventstore.sqlite.*`.
- **Out of scope:** payload decoding (T24); layers (T21).
- **Done when:** the `it.fails` markers for `B8` and the new cases "delete the head, append, resume from a saved
  cursor delivers the new event" and "getById after delete fails with `EventNotFoundError`" pass on SQLite.
- **Size:** M. **Risk:** medium.

### T10. Chains: `provide`, `compose`, `concatAllScoped`, typed decode failures

- **Goal:** fix `B23` and `B29`.
- **Files:** `DraftEventChain.ts`, `src/test/DraftEventChain.test.ts`, `src/test/DraftEventChain.test.types.ts`.
- **In scope:** `provide({ x: undefined })` and a `compose` mapping to `undefined` leave the slot required
  (lines near 585, 646, 678-681). A slot name reused with a different tag is a runtime error, not a silent
  overwrite. A payload that fails to decode in `add`/`addWithRef` becomes a `ChainExecutionError` raised when the
  chain is appended, not a thrown exception at build time (the two TODOs near 444-445). `concatAllScoped` types
  `namedIds` as the `"i:name"` keys the stores return. `concat` rejects chains built on different registries.
  Delete `DraftEventChain.Satisfied`, `UnnamedEventCounts` and `getUnnamedEventCounts()` (no caller); update
  `README.md` and `src/AGENTS.md` mentions.
- **Out of scope:** a chain resolver (T18).
- **Done when:** a test for each bullet; `pnpm typecheck` passes with the type tests updated.
- **Size:** M. **Risk:** low.

### T11. Registry: refuse bad definitions, real `seal`, delete what nothing reads

- **Goal:** fix `B24`; remove dead weight from `EventRegistry.ts` before it is split (T17).
- **Read first:** module-map `01`, section `EventRegistry.ts`; analysis 3.1.
- **Files:** `EventRegistry.ts`, `src/test/registry-evolution.test.ts`, `index.ts` (exports).
- **In scope:** `add` throws on a duplicate tag; `addBacklink` throws when the target is the tag itself or a tag
  registered later; `seal()` freezes the registry's maps and the sealed object no longer has `add`,
  `revisePayload`, `addBacklink`, `deprecate`, `defineGroups` at run time. Delete: `HistoryGrade` and
  `GroupMetadata.grade`; `GetFlattenedTransitive`, `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`,
  `CausalNode`, `RegistryEventUnion`, `BacklinkTargetTags`; the commented-out blocks near lines 10-26 and
  229-244; `schemaGraph` and `findNodeIndexByTag`, replacing `tagsReaching`'s use of them with an adjacency map.
  Replace the span attribute computed with `tag.replace(/Created_v\d+/, "")` by the tag, and the span name
  `CommandRegistry.validateEventId` by `EventRegistry.eventId`.
- **Out of scope:** moving `eventId`/`liveEventNode` (T17); the definition style (T04).
- **Done when:** tests for the three refusals and for a sealed registry; `grep` finds none of the deleted names
  in `src` or `examples`.
- **Size:** M. **Risk:** medium (RouteLab may use `HistoryGrade` in `defineGroups`; the changelog must say so).

### T12. Sync hub: result order, duplicates, failures

- **Goal:** fix `B13`, `B14`, `B15`.
- **Read first:** module-map `06`, sections `SyncServer.ts` and `SyncClient.ts`.
- **Files:** `SyncServer.ts`, `SyncProtocol.ts`, `SyncClient.ts` (only `pushOnce` and `submitWithinBytes`'
  pairing), `SyncRpc.ts`, `src/test/DistributedSync.test.ts`, `src/test/SyncRpc.test.ts`.
- **In scope:** `processBatch` returns results in request order, in the normal and the cycle branch; every result,
  success or error, carries `chainId`; the client pairs by `chainId`. `DuplicateChainError` counts as an
  acknowledgement in `pushOnce` (events marked synced). Replace `Effect.die("TODO: catchTags()…")` in
  `persistChain` (near 440) with a retryable `SyncPersistenceError`. A `PersistedStorageError` while checking
  external backlinks (near 314) is a retryable error, not `MissingParentError`. Delete the unused helpers at
  `SyncServer.ts:882-930`, `getProcessedTime`, and from `SyncProtocol.ts`: `getAcks`, `getErrors`,
  `getRetryDelay`, `chainValidationError`, `missingParentError`, `syncPersistenceError`; remove
  `ChainTooLargeError` from the wire union.
- **Out of scope:** the worker loop (T13); moving files (T44).
- **Done when:** new tests: a batch of two chains where the second depends on the first and is listed first, with
  one rejected, acknowledges and rejects the right chains; a re-submitted chain ends synced, not parked; a store
  failure after persist yields a retryable result for that chain and results for the others.
- **Size:** M. **Risk:** medium (wire format gains a field; keep it optional on decode for one release).

### T13. Sync device: worker backoff, honest idle, tests

- **Goal:** fix `B16` on the device side.
- **Files:** `SyncClient.ts`, `PushScheduler.ts` (only where `nextBatch` errors are mapped), new
  `src/test/SyncClient.test.ts`.
- **In scope:** a cycle whose verdicts are all retryable backs off (use the server's `retryAfterMs` when present,
  else an exponential schedule with a cap); a storage failure in `nextBatch` is reported as a failure in
  `SyncHealth`, not as `Idle`; `drainPending` then stops with a failure reason, not `DONE`. Use the Effect clock
  instead of `Date.now()` (lines near 542, 607, 625). Delete `WorkerConfig.concurrency` (never read),
  `RemoteEventSender.submit` and the single-chain request, `TransportNotConnectedError`, `PushSelector`.
- **Out of scope:** `Replicator` (T14).
- **Depends on:** T12 if run after it (pairing by `chainId`); otherwise parallel, rebase expected in
  `SyncClient.ts`.
- **Done when:** tests against a stub `Sender` and the memory store cover: acknowledgement marks synced; rejection
  records a failure; retryable verdicts back off (test clock); storage failure is not idle; `drainPending` stops
  on each `DrainStop` reason.
- **Size:** M. **Risk:** low.

### T14. Replicator: record what it did; one declaration per shape

- **Goal:** the rest of `B16`; remove duplicate declarations in the pull path.
- **Files:** `Replicator.ts`, `ReplicationStream.ts`, `StreamState.ts`, `SyncRpc.ts`, `SyncServer.ts` (types
  only), `src/test/ReplicationStream.test.ts`.
- **In scope:** `Replicator.run` takes an optional `StreamStateStore` and records the run, the probe and the
  confirmed watermark on completion (its header comment says it does); export a `ReplicatorLive` layer. One
  declaration each for the seed filter (three today: `SyncRpc.ts:38`, `ReplicationStream.ts:58`,
  `SyncServer.ts:156`) and the `fetchByFilter` result (four). `fetchByFilter` asks the gate about each ancestor id
  it lists (near `SyncServer.ts:810-816`). `probe` reports "changed" and its doc says so. Clamp `limit` to an
  integer in 1..100 in the server, not only in the RPC decoder. Delete `Replicator.resolve`, `drainSeed`,
  `PersistedEventSchema`, the legacy watermark migration (`StreamState.ts:407-463`). Move
  `RemoteSourceFromSyncServer` into the test that uses it, so `Replicator.ts` stops importing `SyncServer.ts`.
- **Out of scope:** cursor paging on stores without sequence numbers (T27).
- **Done when:** tests: a completed run leaves a watermark and a run record; a hidden ancestor is not listed; a
  `limit` of `NaN` or 1000 is clamped.
- **Size:** M. **Risk:** low.

### T15. Declared projector: steps classify failures like a tenure; the drain reports what happened

- **Goal:** fix `B30`, `B31`.
- **Read first:** module-map `09`, sections `Runtime.ts`, `CatchUp.ts`, `Drain.ts`.
- **Files:** `projector/Runtime.ts` (`catchUp.apply`, near 1085-1105, against the tenure's classification near
  700), `projector/Drain.ts` (`settleUnit` near 458-461; `Failed` near 234 and 254; `countsOfUnit`),
  `src/test/projector/CatchUp.pg.test.ts`, `src/test/projector/DrainConcerns.test.ts`.
- **In scope:** one function classifies a handler failure (skip and record as `PAYLOAD`/`READ`, poison, or fail),
  used by both the tenure and the step. `settleUnit` returns a `Busy`, `Paused` or `SetupMismatch` settle outcome
  instead of `CaughtUp`. `Failed` carries the steps, applied and skipped counts committed before the failure.
  Delete `Drain.countsOfUnit` and `CatchUp.withFreshness` (no caller).
- **Out of scope:** the classic builders.
- **Done when:** a Postgres test steps a projector over an event whose payload does not decode: the step skips it,
  records it in `projection_undecodable_events` and advances; drain tests cover the three settle outcomes and a
  failure after two committed steps.
- **Size:** M. **Risk:** low.

---

## Wave 2: cut the knot, one pipeline, one rule

Two tracks. **Track A** (T16 → T18 → T19 → T20 → T21) rewrites the write path of all four stores and must be
sequential. **Track B** (T22 → T23, then T24, T25) rewrites the read path. A and B touch different functions of
the same four store files: run one todo of each at a time and rebase. T17 is independent of both.

### T16. Sync ports leave the files the stores import

- **Goal:** break the 15-module type cycle (module-map README, "Cycles"); stop every store entry point from
  loading the sync client.
- **Files:** new `SyncPorts.ts`; `SyncClient.ts` (remove `Fetcher`, `RemoteEventFetcher`), `SyncProtocol.ts`
  (remove `FetchEventResponse` and its schema), GESC (imports; move `ParkedEvent`, `ScopeSelector`,
  `ScopeProgressRequest`, `ScopeProgress`, `ScopeProgressResult`, `LocalTagStats`, `ReplicationResult` out to
  `SyncPorts.ts`), the four stores (import `Fetcher` from `SyncPorts.ts`), `index.ts` (same export names).
- **In scope:** pure moves and import rewrites. `SyncPorts.ts` imports only `effect`, `EventHash.ts` and
  `LineageEventFilter.ts`.
- **Out of scope:** changing any signature.
- **Depends on:** nothing in wave 1 strictly; easier after T12–T14.
- **Done when:** a script over the import graph (add it as `scripts/import-cycles.ts`, run in CI) reports no cycle
  that includes GESC and a `Sync*` file; `memory.ts` no longer reaches `SyncClient.ts`, `PushScheduler.ts` or
  `ReplicationStream.ts` by value imports; all tests pass unchanged.
- **Size:** S. **Risk:** low.

### T17. The registry stops importing a service

- **Goal:** `EventRegistry.ts` is pure definitions; fix `B25`.
- **Files:** `EventRegistry.ts`; new `StoreSchemas.ts` (functions `eventIdSchema(registry, tag)` and
  `liveEventNodeSchema(registry, tag)`, requiring `EventStoreReader`); new `CommutativityPath.ts` (the path
  builder and its types, today `EventRegistry.ts:300-570`); `index.ts`; a new test `src/test/StoreSchemas.test.ts`.
- **In scope:** the two store-backed schemas keep working as free functions; `registry.eventId` and
  `registry.liveEventNode` stay for one release as deprecated one-line delegates (RouteLab calls `eventId`). In
  the new functions: a missing id is "not found"; a storage failure or defect propagates as a failure and is never
  reported as "does not exist"; the tag mismatch error is not re-wrapped. `Commutativity.ts` is renamed
  `AppendChecks.ts` (it also holds `enforceBacklinkTags`, `backlinkPathEntry`, `presentBacklinks`).
- **Out of scope:** the definition style; ghosts (T29).
- **Depends on:** T11 (same file). **Parallel with:** tracks A and B.
- **Done when:** `EventRegistry.ts` has no value import of GESC; tests cover existing id, missing id, wrong tag,
  and a store that fails (the decode fails with the storage error, not `false`).
- **Size:** M. **Risk:** low.

### T18. One chain resolver and one append plan (track A)

- **Goal:** the nine steps every store's `append` repeats exist once; fix `B1`.
- **Read first:** analysis 3.6; module-map `03` (memory and KV `append`), `04`, `05`.
- **Files:** new `ChainResolution.ts` (`resolveChain(registry, chain, now)`), new `AppendPlan.ts`
  (`planAppend(registry, chain, now, parents)` where `parents` is `(ids) => Effect<Map<id, { tag, flatIds }>>`);
  the `append` of Mem (roughly 940-1181), KV (1775-1962), SQ (1424-1707), PG (2517-2843); `AppendChecks.ts`;
  conformance cases.
- **In scope:** `planAppend` does: refuse deprecated tags; resolve and hash; read external parents in one call;
  **fail with `MissingCausalParent` for a parent that is neither in the chain nor stored** (decision 1 of T01);
  derive ancestor closures and `backlink_paths` in one pass without `indexOf` in the loop; check backlink tags
  with `enforceBacklinkTags` (Postgres and SQLite drop their inline copies); derive pending backlink migrations;
  check commutativity. It returns `{ events, namedIds }`. Each store keeps: its transaction, its conflict check,
  its write, its notification.
- **Out of scope:** the conflict check (T21, T23); positions (T27).
- **Depends on:** T01, T03, T10, T17 (for the `AppendChecks` name). **Blocks:** T19, T20.
- **Done when:** the `it.fails` marker for `B1` is gone on all four stores; golden hash tests are unchanged
  (`src/test/golden-hashes.test.ts`); each store file loses its copy of the resolution, closure and tag-check
  code; a property test appends random chains to the memory store through `planAppend` and through the old path
  (kept in the test only) and gets identical ids and closures.
- **Size:** L. **Risk:** high (the write path of every store; RouteLab data written with a missing parent exists
  in production and will now be refused on re-append, which is intended; note it in the changelog).

### T19. Replication and pending chains as shared functions (track A)

- **Goal:** one `replicateFromRemote`, one replicated-insert check, one pending-chain builder; fix `B21`.
- **Files:** new `Replication.ts` (`replicateFromRemote(inbox, eventId)` over a port `{ has, insertReplicated }`
  and `Fetcher`; `checkReplicated(registry, event, parents)`), `PendingChains.ts` (gains
  `buildPendingChains(rows, options)`), the four stores, conformance cases.
- **In scope:** the stores' `replicateFromRemote` (Mem:803-878, KV:1678-1748, SQ:1219-1302) become one call;
  Postgres gets it too instead of `Effect.die`. `checkReplicated` re-hashes the event, checks its own tag is
  registered, checks parents exist and have declared tags, derives the closure; all four stores call it, in the
  same order (parents before the "already held" shortcut). The pending-chain algorithm (PG:1912-2036,
  SQ:1084-1216, Mem:516-638, KV:1456-1546) moves to `buildPendingChains`; the key-value store's component budget
  becomes an option. One predicate `isPending(meta)` replaces the six written copies.
- **Out of scope:** `scope` on stores other than the key-value store (stays unsupported until T28 gives it a
  type).
- **Depends on:** T16, T18. **Blocks:** T28.
- **Done when:** the sync tests pass unchanged on memory; new conformance cases run `replicateFromRemote` and
  `getPendingChains` (structure and order) on all four stores; a replicated event whose content does not hash to
  its id is refused by `insertReplicatedEvent` on every store.
- **Size:** L. **Risk:** medium.

### T20. Reader and writer are derived; no second store instance (track A)

- **Goal:** fix `B9`; remove the hand-copied service types.
- **Files:** GESC (`EventStoreReader`, `EventStoreWriter`, `projectLayer`; new `readerOf`, `writerOf`), the layer
  sections of the four stores, `memory.ts`, `sqlite.ts`, `kv.ts`, `postgres.ts`, conformance cases.
- **In scope:** the reader's and writer's shapes are `Pick`s of `EventStore`'s; `getPendingChains` has one
  signature. Each store builds one instance and exposes three services from it. Delete `InMemoryReaderLayer`,
  `InMemoryWriterLayer`, `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `KVReaderLayer`, `KVWriterLayer` as
  separate-instance layers (keep the names as aliases of the one layer for one release); delete `SqliteStoreLayer`
  (same body as `SqliteStoreLayerWith`). `PostgresReaderLayer` and `PostgresWriterLayer` keep separate instances
  (they share the database) and get a test.
- **Depends on:** T19 (same layer sections). 
- **Done when:** the `it.fails` marker for `B9` is gone; GESC is about 250 lines shorter; a type test asserts
  `EventStoreReader`'s members equal the pick.
- **Size:** M. **Risk:** low.

### T21. Memory store: strict, and simple inside (track A)

- **Goal:** fix `B3` and memory's part of `B4` and `B20`; make the reference store the strictest.
- **Files:** Mem only, plus conformance cases.
- **In scope:** the conflict check runs inside the write transaction (today the read is near 1060 and the write
  near 1192); it honours `occurredAt` windows; a context with no pinned filter never conflicts (the SQL
  stores follow in T23). Replace the `Graph` structure with a map by id, an array in
  sequence order and a per-tag index (edges are written and never read). A stored payload that does not decode is
  `StoredPayloadUndecodable`, and `onUndecodable` is honoured on `queryStream` and `subscribe`. `localStats`
  stays as is.
- **Depends on:** T18, T20 (same file).
- **Done when:** the `it.fails` markers for `B3` and `B20` are gone on memory; a test runs 50 concurrent appends
  validated against one context with a pinned filter they all match: exactly one succeeds.
- **Size:** M. **Risk:** medium.

### T22. Filter combinators and their reference matcher (track B)

- **Goal:** the semantics of `B2`, decided in T01 (decision 3), implemented where it is defined.
- **Files:** `FilterMatch.ts`, `LineageEventFilter.ts` (doc of the rule; delete the unused `GetLineageUnion`),
  `src/test/FilterMatch.test.ts`, Mem and KV call sites if they pre-pool lineage, `README.md` (the filters
  section).
- **In scope (rule 3 of `docs/decisions/2026-12-contract-rules.md`: explicit combinators, no implicit list):** a
  filter expression type (leaf filters plus `or` and `and`; decide and document whether `not` ships now) replaces
  `ReadonlyArray<filter>` in reads, counts, subscriptions and contexts; `filterMatcher(expr)` is the reference
  semantics; each leaf is matched on its own tag, window, ids, predicate and `tracesTo`. Remove the pooling at
  `FilterMatch.ts:64-80`. Callers that passed a list migrate to `or(...)` explicitly.
  Within one filter, several ids under one `tracesTo` key keep meaning "all of them" (state it in the doc).
  A predicate that throws during evaluation is a failure, not "no match" (`FilterMatch.ts:23-27`).
- **Out of scope:** the SQL stores (T23); the operator set (T25).
- **Depends on:** T01, T03. **Blocks:** T23.
- **Done when:** `FilterMatch.test.ts` has a table of cases including two filters with different `tracesTo`
  (union) and two filters with different predicates; the memory and key-value stores pass the multi-filter
  conformance cases.
- **Size:** S. **Risk:** medium (a read-semantics change; RouteLab call sites that relied on pooling must be found
  with a grep for multi-filter `queryStream` calls and listed in the pull request).

### T23. One SQL filter compiler per SQL store, following the rule (track B)

- **Goal:** `queryStream`, `queryCount` and the conflict check of each SQL store build their WHERE clause from one
  function; fix the SQL half of `B2` and of `B4`.
- **Files:** PG (the builders near 341-391 and 1125-1404, `checkConflicts` near 1230-1290, the batched
  `captureContext` near 3330-3414, `subscribe`'s matcher near 3177); SQ (462-663, 740-813, 495-556, 2004-2012);
  new `PostgresFilterSql.ts` and `SqliteFilterSql.ts` beside them.
- **In scope:** `compileFilter(expr, bounds)` renders the combinator tree (`or` → `OR`, `and` → `AND`) where each
  leaf is that filter's tag, window, ids, predicate and lineage; used by all three callers. Conflict checks honour windows. An append
  validated against a context with no pinned filter does not conflict (today `sql\`true\``, PG near 1268; `1=1`
  in SQ). `introspectSchema` results are cached per tag (today computed per filter per query). `subscribe`
  matches on the stored payload in both SQL stores (Postgres today matches on the decoded one).
- **Out of scope:** JSONLogic operators (T25).
- **Depends on:** T22; T05 and T09 merged first (same regions).
- **Done when:** the `it.fails` markers for `B2` and `B4` are gone on Postgres and SQLite; a differential test
  appends random events and compares `queryStream`, `queryCount` and `filterMatcher` over the memory store for
  random filter lists.
- **Size:** L. **Risk:** high (query plans change on Postgres: compare `EXPLAIN` for the three most common shapes
  — one filter with lineage, many filters same tag, payload predicate with an expression index — before and
  after, and put the plans in the pull request).

### T24. SQLite decodes; every store reports undecodable rows the same way (track B)

- **Goal:** fix `B10` and the rest of `B20`.
- **Files:** SQ (`toLiveEventNode` near 2305-2348, `EntrySql` near 77, every read path); KV (`getById` and the
  pending reads call the undecodable hook; `onUndecodable` honoured); `GraphNode.ts:180-191` and
  `LiveEventNodeBuilder.ts:14-21` (remove the documented SQLite exception); `Cursor.ts` and GESC comments
  ("Postgres only" removed from `onUndecodable`); `src/test/revise-payload.test.ts` (run on all four stores).
- **In scope:** SQLite decodes with the registry schema, so `revisePayload` upcasts run; a row whose tag is not in
  the registry is skipped on reads (as Postgres does) and reported to `onUndecodable` as `UNKNOWN_TAG`; a row
  whose payload does not decode is reported as `PAYLOAD` or, without the callback, fails with
  `StoredPayloadUndecodable`. Same on the key-value store.
- **Depends on:** T01 (decision 4), T09, T21.
- **Done when:** the `it.fails` markers for `B10` and `B20` are gone everywhere; `revise-payload.test.ts` passes
  on four stores.
- **Size:** M. **Risk:** medium (a consumer that read raw payloads from SQLite breaks; none is known).

### T25. One predicate language

- **Goal:** fix `B37`; make `json-logic-effect` publishable.
- **Read first:** module-map `05`, the `json-logic-effect` sections.
- **Files:** `packages/json-logic-effect/src/*` and `package.json`; `FilterMatch.ts`; `LineageEventFilter.ts`
  (the predicate type); PG option plumbing for literal keys; new
  `packages/json-logic-effect/src/test/conformance.test.ts`; `packages/graph-eventstore/package.json`.
- **In scope:** the supported operators are the ones the SQL compiler accepts; `TypedRulesLogic` admits only
  those; constructing a filter with another operator is a type error and, for untyped input, a typed
  `JsonLogicError` at construction. The in-memory matcher evaluates the same set with the same rules for null,
  missing fields, numeric strings and dates as the two SQL dialects (choose one behaviour per case and make the
  three engines agree; table in the test). The third argument of `<`/`<=` works or is rejected. `JsonLogicError`
  is exported and extends `Error`. Predicates are evaluated over the encoded payload everywhere. The Postgres
  literal-key special case (`jsonlogic-to-sql.ts:288-308`) becomes an option the store passes. Package: remove
  `private`, add the `require` condition, delete the sample constants (`jsonlogic-types.ts:394-434`) and the
  unreachable `date` branch; in graph-eventstore's `package.json`, list the dependency once.
- **Depends on:** T23 (same SQL call sites).
- **Done when:** the conformance test runs every operator over a value table through the in-memory engine, SQLite
  and (when `GES_PG_URL` is set) Postgres, with identical results.
- **Size:** L. **Risk:** medium.

---

## Wave 3: the store contract

### T26. Design note: positions (withdrawn: absorbed by Q01, `docs/architecture/queries.md` §4)

- **Goal:** a short design, agreed before code, for the largest contract change.
- **Files:** new `docs/decisions/2026-12-positions.md`.
- **Content to settle:** `Position` as an opaque value issued by a store (the `CursorToken` kinds `seq` and `kv`
  in `Cursor.ts` are the start); `captureContext` returns `{ at: Position, … }`; `append({ validatedAgainst })`
  asks "any matching event after `at`?"; reads take `{ from?: Position, upTo?: Position }` in an options object;
  how the key-value store answers "after these writer heads" from its index (it already tracks per-writer heads
  for `subscribe`, KV near 578-597); what `AppendResult.lastSequenceNumber` becomes (`position`); what the sync
  hub's cursors and RouteLab's read-your-writes wait (a sequence number today) use.
- **Depends on:** T01 (decision 2).
- **Done when:** the owner has accepted the note; it lists every signature that changes.
- **Size:** S. **Risk:** low.

### T27. Positions in the contract and in all four stores

- **Goal:** implement T26; commands run on the key-value store.
- **Files:** `Cursor.ts` → `Position.ts`; `FineGrainedContext.ts` → `ReadContext.ts`; GESC; the read and
  conflict-check paths of the four stores; `ContextReads.ts`; `CommandBuilder.ts` (only where it reads
  `atSequence` and `lastSequenceNumber`); `InMemoryProjector.ts`; `SyncServer.ts` (cursors); `projector/*` call
  sites of `queryStream(filters, max, from)`; conformance suite.
- **In scope:** as designed. Sequence-number overloads stay available on stores that provide `Sequenced`
  (introduced as a type here, moved in T28). The key-value store implements `captureContext` and the conflict
  check; `KVGraphEventStore.test.ts`'s cases that pin the die are replaced.
- **Depends on:** T26, T21, T23, T24. **Blocks:** T28.
- **Done when:** `advisoryReadContract` and the conflict cases run on all four stores with no capability skip;
  `CommandBuilder.test.ts` runs on the key-value store.
- **Size:** XL. **Risk:** high. Split by store if needed: contract plus memory first, then one pull request per
  store, with the old positional arguments kept until the last one lands.

### T28. The store service becomes a core plus capabilities

- **Goal:** no member that dies. A store's layer type says what it can do.
- **Read first:** analysis 3.5 and the capability table in section 6.
> Review round 2 (R2A-18): the plan's T28 entry wins. The members take the 16-member shape (`query`, `count`,
> `head`), the capabilities are `Sequenced` (with `head`) and `Prunable`, and there is **no `Frontier`
> capability**; sync members are moved, not redesigned, in 0.1 (DR-15); the key-value store is out of 0.1 (KV00).

- **Files:** GESC splits into `EventStore.ts` (members `registry`, `append`, `getById`, `query`, `count`,
  `subscribe`, `captureContext`), `StoreErrors.ts`, `StoreCapabilities.ts` (`Sequenced`, `Prunable`); `SyncPorts.ts` gains `SyncQueue`, `SyncInbox`, `SyncStatus`; the four
  stores (each layer provides the services it implements); every caller: `SyncServer.ts`, `SyncClient.ts`,
  `PushScheduler.ts`, `Replicator.ts`, `projector/Feed.ts`, `Runtime.ts`, `CatchUp.ts`, `Drain.ts`,
  `RelationalProjector.ts`, `InMemoryProjector.ts`; conformance suite (capabilities come from the layer type).
- **In scope:** move members, do not change their behaviour. Delete `CycleDetected`, `AnyEmittableEvent`,
  `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value, `makeGetByIdAndTag` (replace with
  `getById(id, tag)`), `getPendingLocalEvents` from the reader (it goes to `SyncQueue`). Every `Effect.die("…not
  supported…")` in the stores disappears with the member it implemented. Rewrite each member's doc comment as a
  contract statement with no SQL, JSONB, NOTIFY, application event names or incident dates. Rename the store
  files `GraphEventStoreClient*.ts` → `EventStore{Postgres,Sqlite,KV,Memory}.ts`.
- **Depends on:** T19, T20, T27.
- **Done when:** `grep -n "Effect.die" src/EventStore*.ts` finds no "not supported" or "implemented only by";
  a type test asserts that requiring a capability the memory layer does not provide (`Prunable`) does not
  compile; the conformance suite derives its skips from the layer type.
- **Size:** L. **Risk:** high (every consumer's imports change; keep the old `EventStore` name for the core
  service).

### T29. One plain event type; ghosts are opt-in

- **Goal:** what a read returns is plain data; fix `B26`.
- **Files:** `GraphNode.ts`, `LiveEventNodeBuilder.ts` → `Event.ts` and `Ancestors.ts`; `BacklinkMigration.ts`
  (closure types reused); the stores' node construction; `CmdRegistry.ts` (drop `BasicLiveEventNode`);
  `InMemoryProjector.ts`, `projector/Lookup.ts`, `projector/Runtime.ts` handler contexts.
- **In scope:** `StoredEvent<Reg, Tag>` = `{ id, tag, payload, occurredAt, parents, ancestors }`; `stored: {
  position, persistedAt }` filled by the store; `syncedAt` leaves the node (it is the append time on every store
  today, `B19`). `withAncestors(event)` returns the lazy typed walk (`backlinks.x.fetch`, `narrow`, `match`) and
  is the only thing that needs `EventStoreReader`; it refuses unknown keys, checks the fetched tag, and its error
  types are complete. `LiveEventNode` stays as a deprecated alias for one release.
- **Depends on:** T28.
- **Done when:** handlers in the tests receive plain events; a type test shows an event is assignable to a
  `Schema`-encodable struct; ghost tests cover unknown key, wrong tag and missing ancestor.
- **Size:** L. **Risk:** high (the most-used type in consumer code).

### T30. A store typed by its registry once

- **Goal:** remove per-method `Reg` type parameters and the `as any` on `append` and `subscribe` in every store.
- **Files:** `EventStore.ts`, the four stores, `CommandBuilder.ts`, call sites in tests.
- **In scope:** `EventStore.for(registry)` (or a service class generic in `Reg`) so `store.getById(id, "BookAdded")`
  and `store.append(chain)` infer from the store. Decide the form using T04's numbers.
- **Depends on:** T04, T28, T29.
- **Done when:** the example and the tests pass no explicit type argument to a store method; the count of `as any`
  and `@ts-expect-error` in the store files drops to zero or each remaining one names a library.
- **Size:** L. **Risk:** medium.

### T31. Key-value store: atomic chains and honest counters

- **Goal:** fix `B18` and the key-value half of `B19`.
- **Files:** `ListenableKeyValueStore.ts` (add `setMany(entries)`), `ListenableKeyValueStoreMemory.ts`, KV
  (`append` write phase near 1976-2010; `scopeProgress` near 1230-1289; `recordSyncFailure` near 1082-1108; the
  three computations of "parked or behind a parked event"; `compileSelector` against `pendingInScope`),
  `KVStoreMetrics.ts` (un-export `UNLABELLED`, `resolveCallLabel`), `src/test/KVGraphEventStore.test.ts`.
- **In scope:** a chain is written with one `setMany`; if the underlying store has none, events are written
  parents-first and the doc says a failure leaves a valid prefix. `oldestPendingAt` is computed.
  `recordSyncFailure` uses the Effect clock. `getPendingLocalEvents` and `getPendingChains` agree about parked
  events. Remove MMKV, Expo, Hermes and device names from comments.
- **Depends on:** T19. **Parallel with:** T26–T30 except where T27 touches KV (run before or after it).
- **Done when:** a test with a key-value store that fails on the third write shows nothing written; a
  `scopeProgress` test asserts `oldestPendingAt`.
- **Size:** M. **Risk:** low (the application's MMKV adapter must add `setMany`; optional member).

---

## Wave 4: commands and the intent algebra

Two tracks that touch different files from wave 3. **Commands:** T32 → T33 → T34 → T35. **Projection:** T36 →
T37 → T38; T39 and T40 independent.

### T32. A command returns what it created

- **Goal:** `execute` returns ids; `.emits` is checked.
- **Files:** `CommandBuilder.ts` (`execute`, result type near the append at 841; `ChainHandler`'s unused `_Emits`),
  `CmdRegistry.ts` (types), `src/test/CommandBuilder.test.ts`, `examples/library-loans.ts`.
- **In scope:** success is `{ ids, namedIds, insertedIds, position }` plus an optional typed `reply` declared with
  `.reply(schema)` and produced by the handler. At run time, a chain that contains a tag outside `.emits([...])`
  is a handler defect; at the type level the handler's chain must have appended tags within `Emits` (use
  `DraftEventChain.InferAppended`).
- **Depends on:** nothing in wave 3 (reads `AppendResult` as it is; rebase over T27 for `position`).
- **Done when:** the example prints the new loan's id from `execute`; a test proves an undeclared emitted tag is
  rejected, and a type test proves it does not compile.
- **Size:** M. **Risk:** medium.

### T33. Request context replaces `userData`

- **Goal:** remove RouteLab's auth shape from the command pipeline.
- **Files:** `CommandBuilder.ts` (`execute(payload, userData)` near 622; `withUserData`; the `SchemaError`
  mapping near 883-892), `DomainPrecondition.ts` (delete `defineUserScopedPrecondition`,
  `UserScopedPreconditionBuilder`, `UserScopedPreconditionDescription`, `BoundUserScopedPrecondition`),
  `CmdRegistry.ts`, `index.ts`, tests.
- **In scope:** `.uses(Tag)` adds a service to the command's environment (review round 1, A-05: `require` and
  "requirement" mean domain rules only); the handler reads it with `yield* Tag`; requirements never read the
  `Actor`. `execute(input)` has one argument. Provide a migration note for a
  consumer: `withUserData(schema)` becomes a `Context.Service` the host provides per request.
- **Depends on:** T32 (same file).
- **Done when:** no `userData` identifier remains in `src`; a test command uses the `Actor` service and fails to
  compile when it is not provided.
- **Size:** M. **Risk:** medium (every RouteLab command changes; the note must be exact).

### T34. Command execution: all violations, reads in the context, optional retry

- **Goal:** fix `B28`; cover the untested paths.
- **Files:** `CommandBuilder.ts` (precondition evaluation near 730-778; `.queryById` near 796-799 and 899; the
  phase check near 351), `ContextReads.ts` (budget as an option; remove the deployment-sizing comment near
  29-37), new cases in `src/test/CommandBuilder.test.ts`.
- **In scope:** preconditions run with bounded concurrency and all violations are returned in declaration order;
  `.queryById` reads inside the captured context and a missing id is a typed domain error; a `.queryById` key
  equal to a `.query` key is rejected when the command is built; calling `require`/`query` after `handler` does
  not type-check; a command that pins nothing skips `captureContext` and `validatedAgainst`; `.retryOnConflict(n)`
  re-runs the whole pipeline on `OptimisticLockError`. Precondition streams are keyed by a structured key, not the
  `inv_<key>_<name>` string, and the two casts that the prefix forced are removed.
- **Depends on:** T33.
- **Done when:** tests exist for: a rejection through `execute`; two violations both reported; `alsoRefusesWith`;
  `.queryById` hit and miss; a conflict produces `OptimisticLockError`; a conflict with `retryOnConflict(2)`
  succeeds; each defect mapping.
- **Size:** M. **Risk:** low.

### T35. An immutable, typed command registry

- **Goal:** the command registry can be used to derive a typed client later.
- **Files:** `CmdRegistry.ts` → `CommandRegistry.ts`; `DomainPrecondition.ts` → `Requirement.ts` (review round 1,
  A-04: "requirement", decided, not "precondition");
  `CommandBuilder.ts`; `index.ts`; tests; `README.md`.
- **In scope:** `commands.add(definition)` returns a registry whose type records the command's name, input,
  errors, emitted tags and reply; no `MutableHashMap`, no throw on duplicate at run time (a duplicate name is a
  type error and a construction error). Delete `materializeStreamContext`, `PreconditionsBinder`,
  `PreconditionDescription.bindToCommand`, `CommandExecutionError`, `CommandMetadata.deprecated`,
  `PreconditionViolationError.description`/`.context`, the unread `reg` fields. "Requirement" replaces both
  "invariant" and "precondition" in every identifier, comment and README line (`PreconditionViolationError` →
  `RequirementFailed`, `definePrecondition` → `Requirement.make`).
- **Depends on:** T34; T04 for the cost of the accumulated type.
- **Done when:** a type test extracts `InputOf<typeof commands, "LoanBook">` and `ErrorsOf<…>`; `grep -riE
  "invariant|precondition" src README.md` finds nothing (the rule kind is `Rule.always`).
- **Size:** L. **Risk:** medium.

### T36. Close the intent algebra: stamped deletes, a reference applier, the permutation law

- **Goal:** fix `B12`; make "the result does not depend on arrival order" a tested property.
- **Read first:** module-map `08`, sections `Intent.ts`, `Combine.ts`, `Emit.ts`, `internal/ModelTable.ts`;
  analysis 3.14.
- **Files:** `projector/Intent.ts`, `Combine.ts`, `internal/ModelTable.ts` → `projector/ModelTable.ts`,
  `Emit.ts` (the delete renderer near 300-320 and the upsert guards near 346 and 476-513), `Declaration.ts`
  (a table declares its tombstone column or opts out), `Diff.ts` (the new column), tests
  `src/test/projector/Combine.test.ts`, new `ModelTable.test.ts`, `Emit.pg.test.ts`.
- **In scope:** `del(key, stamp)`; a deleted row is kept as a tombstone `(key, deleted_stamp)` (a nullable
  `__deleted` stamp column on the table, hidden from readers by a view or a filter the declaration states), so an
  upsert older than the delete loses in any order and a newer one revives the row. `ModelTable` gains what `Emit`
  does and it lacks: key and group validation, `-infinity` for unwritten stamped groups, the touch column, the
  applied log for undo, miss counts. Property tests (fast-check): for any multiset of intents, every permutation
  and every batching yields the same `ModelTable`; with `GES_PG_URL`, the Postgres table equals `ModelTable`.
  Delete `Combine.sequential`, the `Sequential` segment (and its no-op branch in `Runtime.ts` near 419),
  `Intent.stampGreaterThan`.
- **Out of scope:** splitting pure from SQL intents (T37).
- **Done when:** the properties pass with at least 1,000 runs; a regression test reproduces the resurrect-on-late-
  upsert case and passes.
- **Size:** L. **Risk:** high (changes stored table shape for every declared projector: a setup migration is part
  of the work).

### T37. Pure intents apart from SQL; PostGraphile apart from the declaration

- **Goal:** the algebra has no SQL import; the declaration model has no PostGraphile field.
- **Files:** `projector/Intent.ts` (keep `upsert`, `insert`, `delta`, `del`, `undo`, `stamp`, `Key`, `Stamp`) and
  new `projector/SqlIntent.ts` (`raw`, `restate`, which hold a `Statement` and a `SqlClient`);
  `projector/Declaration.ts` (`SmartTagSpec`, `ForeignKeyTag`, `OmitTag`, `ColumnSpec.omit`/`rename` move out),
  `projector/SmartTags.ts`, `projector/Lint.ts` (rule `UNKNOWN_FK_TARGET` moves; delete the kinds `COMMENT_DRIFT`,
  `MISSING_SHARD_COLUMN`, `PARTITION_KEY`, which nothing produces), `projector/Emit.ts` (`parentsOf`/`depthOf`
  near 721-747 read a declared `dependsOn`, which the PostGraphile layer fills from `@foreignKey`), the
  bookkeeping DDL comments `E'@omit'` in `projector/Checkpoint.ts`, `projector/Undecodable.ts`,
  `ProjectorSetup.ts` (behind an option), new folder `projector/postgraphile/`.
- **Depends on:** T36 (same files).
- **Done when:** `Intent.ts`, `Combine.ts`, `ModelTable.ts` import only `effect`; a projector declared without the
  PostGraphile layer produces DDL with no smart-tag comment; existing declaration tests pass with the layer
  applied.
- **Size:** M. **Risk:** medium.

### T38. Split the emitter; one home for SQL text helpers

- **Goal:** `Emit.ts` (855 lines) in four files; remove triplicated helpers.
- **Files:** `projector/Emit.ts` → `projector/SqlText.ts` (`quoteIdent`, `literal`, array casts and parameters),
  `projector/Carriers.ts` (parameter binding, the `@effect/sql-pg` array workaround near 105-160),
  `projector/Statements.ts` (delete, upsert, delta, undo renderers), `projector/Emit.ts` (ordering and
  execution); delete the private copies of `quoteIdent` in `SmartTags.ts:63` and `ProjectorSetup.ts` and of
  `literal` in `Diff.ts:96`; `RelationalProjector.ts` imports `bindableArray` from `Carriers.ts`;
  `projector/Rows.ts` (the generated header text becomes a parameter, replacing the literal `pnpm --filter
  @routelab/projectors-runner generate:rows` near lines 5-9, 113, 229-231; numeric columns typed consistently
  with their delta-ability near 150-185).
- **Depends on:** T37.
- **Done when:** pure move plus the two `Rows` fixes; the emitter snapshot test (`Emit.test.ts.snap`) is unchanged.
- **Size:** M. **Risk:** low.

### T39. Projector runtime: one of each, options instead of environment names

- **Goal:** remove the duplicated mechanisms in the runtime half; fix `B33`, `B34`.
- **Deployment boundary (L01, DR-09):** [`../decisions/2026-12-deployment-boundary.md`](../decisions/2026-12-deployment-boundary.md): the option-as-value rule and the three Layers per port (values, `Config`, resources).
- **Read first:** module-map `09`; analysis 3.15.
- **Files:** `projector/Feed.ts` (`readRangeVia` near 419), `projector/CatchUp.ts` (`read` near 414; bounds near
  472 and 506), `projector/Runtime.ts` (`backlog` near 773, `idleStep` near 807, `runLeased` near 845-855,
  `process.env["PROJECTOR_BATCH_SIZE"]` near 273), `projector/Consumer.ts` (split into `Consumer.ts`, the declared
  lane's cursor; `BatchPermits.ts`; `QueueProducer.ts`, which only the classic builders use),
  `projector/Drain.ts` (bound near 270), new `projector/ReadRange.ts` and `projector/ProjectionLocks.ts`,
  `ProjectorLease.ts` and `LeaseSession.ts` (use `ProjectionLocks`), `projector/Checkpoint.ts`.
- **In scope:** one `readRangeOf(store)` (native when the store provides `Frontier`, else one fallback with one
  completeness rule and a bounded read); one idle-advance function; the advisory-lock key expression
  (`hashtextextended(key, 0)`) in one module; steps and the drain bound at `safeFrontier ?? head`; the
  subscription producer fibre is joined so a failing subscription ends the projector with its error;
  `runUntilCaughtUp` reads in batches; `FeedOptions` and `RuntimeOptions` replace every environment-variable name
  in comments and metric descriptions, and the one `process.env` read. Delete `projector/Process.ts` (no caller)
  and the `projector_lag` gauges that are never updated.
- **Depends on:** T15; T28 for `Frontier` as a capability (or run before T28 with the optional members and adjust
  there).
- **Done when:** `Feed.test.ts` and `Consumer.test.ts` pass on the memory store; a test fails a subscription and
  sees the projector end with that error; `grep -n "process.env" src/projector` matches nothing.
- **Size:** L. **Risk:** medium.

### T40. Leases, setup gates, tracing, transient errors, test helpers

- **Goal:** one lease module, one setup gate; remove the dead tracing code; test helpers take a connection.
- **Files:** `ProjectorLease.ts` + `LeaseSession.ts` → `projector/Lease.ts` (one election path; one keepalive
  statement; `ProjectorLeaseLostError` in its own small module so `projector/Checkpoint.ts` does not import the
  lease); `ProjectorSetup.ts` + `projector/Setup.ts` → one gate (`lockForSetup`, compare hash, run, record) with
  one version string and a migration for the two existing ones; an `escape` is identified by a declared name, not
  `run.toString()` (`projector/Builder.ts:204`, `B35`); `ProjectorTrace.ts` (delete `makeProjectorTraceLogger`,
  `renderMermaidSequenceDiagram`, `ASYNC_ACTIONS`, `LANE_LABELS`; build the trace annotation only when a trace
  logger is installed); `TransientError.ts` (`retryTransient` bounded by an option; `isConflictError` follows
  `errors[]`; delete `isLockTimeoutError`, `transientRetrySchedule`, `conflictRetrySchedule`);
  `projector/testing.ts` (no `process.env` read at import; `layer` takes a `PgClient` layer or a URL from the
  caller; no literal database name or password); delete `src/AGENTS.md`.
- **Depends on:** T39 (lock keys), T02.
- **Done when:** the lease and setup tests pass; an existing `projection_setup` row written under either old
  version string is accepted; `grep -n "routelab\|password" src/projector/testing.ts` matches nothing.
- **Size:** L. **Risk:** medium (leases guard production projectors: keep the lock keys byte-identical and test
  that an old and a new process exclude each other).

---

## Wave 5: files, packages, publishing

### T41. Split the Postgres store file (withdrawn: merged into T44a)

- **Goal:** `EventStorePostgres.ts` (3,677 lines when this was written) becomes the nine files of analysis 3.7.
- **Files:** new folder `src/store-postgres/`: `Schema.ts`, `FilterSql.ts`, `Decode.ts`, `Caches.ts`, `Append.ts`,
  `Read.ts`, `Subscribe.ts`, `SyncTables.ts`, `Layers.ts`, plus `LiveDelivery.ts` (from `PostgresLiveDelivery.ts`)
  and `SqlErrors.ts` (the Postgres part of `PostgresUtils.ts`); `failureFields`/`failureMessage` move to
  `src/Failure.ts`; `DdlHash.ts` moves to `src/internal/`; `postgres.ts` re-exports.
- **In scope:** moves only. Un-export what only the store uses (`make`, `tagLineage*`, `payloadFieldIndexOf`,
  `contiguousEnd`, `PendingGap`, `FrontierState`, `FrontierView`, `ListenConnectionError`,
  `liveNodesCreatedTotal`, `decodeLiveEventNode`, `toLiveEventNode`).
- **Depends on:** every todo that edits the Postgres store (T05–T08, T18–T20, T23, T27, T28).
- **Done when:** no file in the folder exceeds 700 lines; the Postgres suite passes; the public exports of
  `postgres.ts` are the layers, the options type and `describeSqlError`.
- **Size:** M. **Risk:** low.

### T42. Split the SQLite and key-value store files (withdrawn: merged into T44a and T44b)

- **Goal:** the same for `EventStoreSqlite.ts` and `EventStoreKV.ts`.
- **Files:** `src/store-sqlite/` (`Schema.ts`, `FilterSql.ts`, `Append.ts`, `Read.ts`, `Subscribe.ts`,
  `SyncColumns.ts`, `Layers.ts`); `src/store-kv/` (`Layout.ts` for key formats and the index, `Append.ts`,
  `Read.ts`, `Subscribe.ts`, `SyncState.ts`, `Layers.ts`, `ListenableKeyValueStore.ts`,
  `ListenableKeyValueStoreMemory.ts`, `Metrics.ts`); `src/store-memory/`; `sqlite.ts`, `kv.ts`, `memory.ts`.
- **Depends on:** T09, T24, T31 and the wave 2 and 3 todos that edit these stores.
- **Done when:** moves only; tests pass; entry points export layers, option types, `ListenableKeyValueStore` and
  `withStoreCallLabel`.
- **Size:** M. **Risk:** low.

### T43. The root entry exports the core only

- **Goal:** `import "graph-eventstore"` loads no SQL driver, no parser, no RPC, no `effect-wide-event`.
- **Files:** `index.ts`; new entry files `sync.ts`, `projection.ts` (intents, combiner, `ModelTable`),
  `projection-postgres.ts` (everything else under `projector/` plus leases and setup), `delivery.ts` (`Feed`,
  `Consumer`, `BatchPermits`, `TieredSemaphore`, `Freshness`); `tsup.config.ts`; `package.json` `exports`; delete
  `display-alias.ts` and its export; move `RelationalProjector.ts` and `projector/QueueProducer.ts` behind a
  `legacy.ts` entry marked deprecated; a compatibility note listing every moved export.
- **In scope:** turn `splitting` on for the ESM build so shared classes exist once; add the import-graph script
  check "root reaches none of: `@effect/sql-pg`, `pg`, `pgsql-parser`, `effect-wide-event`, `effect/rpc`".
- **Depends on:** T16, T17, T28, T37–T40.
- **Done when:** the check passes in CI; a smoke test imports every `exports` path from `dist` in both module
  formats and asserts `OptimisticLockError` from the root is the same class the memory store throws.
- **Size:** M. **Risk:** medium (the breaking change RouteLab feels most; ship the note).

### T44. Workspace packages: stores and sync

- **Goal:** `graph-eventstore-postgres`, `-sqlite`, `-kv`, `-sync` exist as packages.
- **Deployment boundary (L01, DR-09):** [`../decisions/2026-12-deployment-boundary.md`](../decisions/2026-12-deployment-boundary.md): `graph-eventstore-alchemy` joins the workspace with no package depending on it, and no other package imports Alchemy.
- **Files:** `packages/graph-eventstore-postgres/` (from `src/store-postgres/`), `-sqlite/`, `-kv/`, `-sync/`
  (`protocol/`: `SyncProtocol`, `WireChain` from `EventChain.ts` with `ChainId` and its seven unused helpers
  deleted, the wire id helpers from `EventHash.ts`, `SyncRpc`, the middleware with the caller type as a parameter
  instead of `CurrentUser { sub, email }`; `hub/`: `SyncServer`, `SyncRpcServer`; `device/`: `SyncClient`,
  `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`, `PendingChains`, `LocalOnly`); each with its
  `package.json` (driver as a peer dependency: `@effect/sql-pg` and `pg`; `@effect/sql-sqlite-node`; none),
  `tsup.config.ts`, `tsconfig.json`; `pnpm-workspace.yaml`.
- **In scope:** moves and import rewrites. In sync: `RPC_PROTOCOL_HEADER` and the span attribute prefix become
  options with neutral defaults (`x-ges-rpc`, `ges.sync.*`); `PushSettings` and `StandingScope` become a list of
  named selectors with priorities supplied by the caller; `deviceId` becomes `origin`.
- **Depends on:** T41, T42, T43.
- **Done when:** core's `package.json` has no SQL or RPC dependency; each package builds and runs its tests alone
  (`pnpm --filter <pkg> test`); the conformance suite runs from each store package.
- **Size:** L. **Risk:** medium.

### T45. Workspace packages: projection

- **Goal:** `graph-eventstore-projection` (pure), `-projection-postgres`, `-projection-postgraphile`,
  `-projection-hosting`; the classic builders in a private `legacy-projectors`.
- **Files:** from `src/projector/` and the lease, setup, trace and transient-error modules, following the table in
  analysis section 5; `Drain.ts` and `ReadFreshness.ts` to hosting; `effect-wide-event` becomes a dependency of
  `-projection-postgres` only (or is replaced by spans; decide in the pull request after checking its licence).
- **Depends on:** T36–T40, T43.
- **Done when:** `graph-eventstore-projection` depends on `effect` and core only; each package builds and tests
  alone; `legacy-projectors` is `private: true` and imports nothing the public packages do not export.
- **Size:** L. **Risk:** medium.

### T46. The testing package

- **Goal:** a fifth store can prove itself; users get the fixture and the differential test.
- **Files:** `packages/graph-eventstore-testing/`: `conformance/` (from `src/test/conformance/`), `differential.ts`
  (random chains appended to the memory store and to a store under test, results compared as sets and as
  parent-before-child orders), `libraryRegistry.ts`; each store package's tests import it.
- **Depends on:** T03, T28, T44.
- **Done when:** a README shows the ten lines needed to run the suite against a new store layer; the four stores
  pass it with skips derived only from their capability types.
- **Size:** M. **Risk:** low.

### T47. Publishable packages

- **Goal:** `npm publish --dry-run` succeeds for every public package.
- **Deployment boundary (L01, DR-09):** [`../decisions/2026-12-deployment-boundary.md`](../decisions/2026-12-deployment-boundary.md): no core package names an Alchemy package, as a dependency or a peer.
- **Files:** every `package.json` (remove `private`; real `repository`, `homepage`, `bugs` in place of `OWNER`;
  `prepack` builds; `files`; `exports` with correct `types` for both formats; peer and optional peer
  dependencies), `tsconfig.json` (drop `emitDecoratorMetadata`, `experimentalDecorators`), a script that
  type-checks `examples/` with `examples.tsconfig.json`, `tsx` as a dev dependency or a different run instruction
  in the example, `LICENSE` holder confirmed by the owner, a CI workflow (typecheck, tests without Postgres, tests
  with a Postgres service, the import-cycle and root-reach checks, the type benchmark as a non-blocking job).
- **Depends on:** T25, T44, T45, T46.
- **Done when:** the dry run lists `dist` for each package; a scratch project installs the packed tarballs of core
  and the memory store and runs the example with no cast.
- **Size:** M. **Risk:** low.

### T48. Documentation and the leftover sweep

- **Goal:** a stranger can read the packages; no application name outside history.
- **Read first:** analysis section 4.
- **Files:** `README.md` of each package (the core README rewritten: the model and its limits; the corrected
  claims about stores and commands; a snippet that compiles; "preconditions"); `examples/library-loans.ts` (no `as
  any`; add a return, a query with `InMemoryProjector`, and a precondition refusal); `CHANGELOG.md`; doc comments
  in every public module, rewritten as API documentation; new
  `packages/graph-eventstore/docs/history/incidents.md` collecting each dated incident comment with the rule it
  produced; the comments listed in analysis section 4 (application event names, application paths, deployment
  facts, plan references).
- **In scope:** comments and documents only. Replace application examples with the library-loans domain.
- **Depends on:** T44, T45 (so the sweep runs once over files in their final place).
- **Done when:** `grep -rniE "routelab|observer|gql-api|networkmodel|tripcreated|useraccountcreated|mmkv|hermes|lambda"
  packages/*/src --include=*.ts` matches nothing outside test fixtures named for the purpose; the example is
  type-checked in CI.
- **Size:** L. **Risk:** low.

---

---

## Second pass (2026-12-10): additions

Three companion documents were written after this plan: [`interface-redundancy.md`](../architecture/interface-redundancy.md),
[`effect-features.md`](../architecture/effect-features.md) and [`cloudflare.md`](../architecture/cloudflare.md).
They add two independent todos, one wave, and scope notes to existing todos.

### Scope notes for existing todos

> Folded into the plan's entries (each row appears under its todo as "Also (second-pass scope note)"). Kept here as
> the record.

| Todo | Add to its scope | Source |
|---|---|---|
| T08 | Replace the hand-written event-cache resolver (PG:173-329) with `SqlResolver.findById` + `RequestResolver.batchN(1000)`; first write a test with two concurrent transactions calling `getById` (a batch must not run on another transaction's connection). Decode per entry; map `NoSuchElementError` to `EventNotFoundError` | effect-features 1.1 |
| T09 | SQLite append as one bound `sql.insert(rows)`, chunked by bound-parameter count (make the chunk size an option; a Durable Object allows 100) | effect-features 1.4; cloudflare 2.1 |
| T10 | One `add` (overloaded with a name) and one `concat(chains, { names })`; un-export `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` and the four free concat functions | redundancy 4 |
| T11 | `group` becomes an optional label; delete `defineGroups`' typing and `grade`; un-export the helper types listed in redundancy section 3 | redundancy 3 |
| T12–T14 | One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data | redundancy 7 |
| T18, T46 | Generate random payloads with `Arbitrary.schema` from each event's schema | effect-features 4 |
| T21 | The fix for `B3` is to call `checkConflicts` on the state read inside the existing `Effect.tx`; no new primitive | effect-features 3 |
| T28 | Take the 16-member shape: `query(filters, { decode, from, upTo, onUndecodable })` replaces `queryStream` and `queryEncodedStream`; `count`; one `head { current, changes }` on `Sequenced` (the safe head) replaces `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges`; `recordSyncOutcome` replaces `markEventsSynced`, `recordSyncFailure`, `unparkEvents`; `syncProgress` replaces `localStats` and `scopeProgress`; delete `getPendingLocalEvents`; `advisory` moves from the filter to the command's read declaration | redundancy 2, 5 |
| T29 | One `parents` field in place of `backlinks`, `immediateBacklinkIds`, `encodedBacklinks`; `persistedAt` off the node with `syncedAt`; bound the backlink-migration cache with `Cache.make` | redundancy 2; effect-features 2 |
| T32–T35 | `.read` and `.require` only (`.queryById` as sugar with the same semantics); three failure names; `version` optional | redundancy 6 |
| T38 | Typed array parameters (`PgTypes.Parameter` with an array OID from the column's declared type) in place of `bindableArray`'s inference workaround; geometry, enums and domains keep the text path | effect-features 1.5 |
| T39, T40 | A built projector is `{ run, step, status }`; one freshness constructor; classify transient errors through `SqlError.reason`, keeping a short SQLSTATE list; make `projector/Parse.ts`'s parser load lazy and `projector/testing.ts` free of import-time reads | redundancy 8; effect-features 4; cloudflare 1.1 |
| T43–T45 | Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal` | redundancy 8, 10 |

### Scope notes from the Effect 4.2.1 upgrade (2026-12-10)

Source for every row: [`effect-4.2-changelog.md`](../architecture/effect-4.2-changelog.md). Two new todos follow
(E02, E03). Folded into the plan's entries ("Also (Effect 4.2.1 note)").

| Todo | Add to its scope | Changelog section |
|---|---|---|
| T05 | When measuring the read path, try `PgClient.queryTextValues` (4.1.6) for `queryEncodedStream` and the feed, which decode rows only to encode them again. Adopt only with a benchmark | 2 |
| T06, T09 | If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6 | 3 |
| T08 | Since 4.1.3 a statement under a transaction that has ended fails with `SqlError` "the transaction has already ended". Add two cases to the concurrent-transaction test: (1) a caller inside a transaction is interrupted while a caller outside waits on the same id: the outside caller gets the event, not that error; (2) a failed lookup is not cached (`timeToLive` as a function returning zero for a failure; today PG:306 caches failures for five minutes, as SQ:240 does). Use `SqlClient.activeTransactionConnection` where the code asks "is there a live transaction" (PG:318, PG:2744). `SqlResolver` is unchanged in 4.2.1, so the replacement stands | 1 |
| T12 | In `SyncRpc.ts`, drop the middleware's errors from each RPC's own `error` schema: since 4.1.3 a handler may fail with them directly. Document for hosts that `RpcServer.make({ onInvalidRequest })` (4.2.0) reports requests rejected before dispatch | 2 |
| T18 | In the Postgres `append`, send the insert and the `MAX(sequence_number)` read as one `sql.batch` (PG:2876, 2915), and the advisory lock with the first read. The pending-row insert depends on `RETURNING`; after T07 it is off by default, and when on it becomes a CTE of the insert. The property test uses `Arbitrary.checkEffect`, which hung on non-blank string filters before 4.2.1 | 2, 3 |
| T38 | `bindableArray` now covers only arrays mixing `int4`, `int8` and `float8`: the all-null branch was deleted on the upgrade branch because sql-pg 4.2.0 binds arrays of only strings and nulls as an untyped literal itself. Typed parameters are still the goal. Plain string arrays are no longer `text[]`: keep the explicit `::type[]` cast on every array placeholder the emitter writes | 1, 3 |
| T39 | A gauge per pool from `PgClient.poolStats` (`used`, `pending`, and `acquiring`, new in 4.2.0), so an exhausted pool is visible instead of silent. Optional: `Semaphore.withPermitsTraced` around the batch permits | 2 |
| T40 | E03 does the connection-error part now; T40 finishes the move to `SqlError.reason`. Note for hosts: `PgClient.layer({ connectRetrySchedule })` (4.2.0) retries a failed connect before any statement is sent, which makes `retryTransient`'s connect cases a second line of defence | 1, 2 |
| T46 | Same `Arbitrary` note as T18 | 3 |
| T47 | The peer range `effect: ^4.0.0` is wider than what is tested and than the pinned `@effect/sql-pg` 4.2.1 allows. Set it to the tested floor (`^4.2.1`; `sql.batch` in E02 needs 4.2.0) | 5 |
| C01 | Read `@effect/platform-cloudflare` (experimental, 4.1.3) as a second source for the Durable Object glue: one alarm per object, SQLite mailboxes, a length-prefixed name codec | 2 |
| C03 | The check is answered: `@effect/sql-sqlite-do` 4.2.1 is on npm (`latest`, seen 2026-12-10). Adopt it; record how it treats transactions (the 4.2.1 `SqlClient` docs say it does not start one with a SQL statement). If a client is hand-built after all, pass `isTransaction` (statements after a rollback are then refused, 4.2.1) and implement `Connection.executeBatch` (4.2.0) so `sql.batch` is one synchronous commit, which is what C04 needs | 1, 2 |

### E02. The projector step commit in one or two round trips

- **Goal:** stop paying one network round trip per statement inside a projector step. Today a step that renders
  N statements costs N + 5: `BEGIN`, `SET LOCAL search_path`, the N statements, the checkpoint write,
  `pg_notify`, `COMMIT`.
- **Read first:** `effect-4.2-changelog.md` section 2 and `effect-features.md` section 1 (the `SqlClient.batch`
  table: unnamed statements, one implicit transaction, no dependent results).
- **Files:** `projector/Emit.ts` (`execute`, near 816), `projector/Runtime.ts` (`inTransaction`, `checkpointWrite`,
  `commit`, near 489-545, and the restate path near 414), `projector/Checkpoint.ts` (`advanceCheckpoint`,
  `advanceCheckpointMeasured`, `notifyAdvanced`), `RelationalProjector.ts` (`makeSchemaSql`, near 231: the old
  builders wrap every handler statement in its own `BEGIN; SET LOCAL; stmt; COMMIT`), a new case in
  `src/test/projector/Emit.pg.test.ts` or `Runtime.pg.test.ts`.
- **In scope:** (1) `execute` sends the rendered statements of a segment as one `sql.batch` and maps each
  statement's `touched` / `missed` row as today. (2) Step two, only if step one measures well: the whole commit
  (`SET LOCAL`, statements, checkpoint, notify) as one batch outside `withTransaction`, which Postgres runs as one
  implicit transaction. The checkpoint statement must then raise when the lease epoch does not match (today the
  caller reads its row count and fails), because a batch cannot branch on a result. (3) `makeSchemaSql` uses
  `sql.batch([setLocal, statement])` instead of a transaction per statement. (4) Keep the failing statement
  identifiable: a batch fails as a whole, so a poison event is found by re-running the segment statement by
  statement on failure (the slow path already exists as today's code).
- **Out of scope:** the store's `append` (T18 scope note); typed array parameters (T38); the measured-checkpoint
  read from the event store, which is another database.
- **Depends on:** nothing. Rebase over T15 and T38 if they land first. **Parallel with:** anything outside
  `projector/Emit.ts` and `projector/Runtime.ts`.
- **Done when:** a test with a counting `SqlClient` wrapper (or `pg_stat_statements`) shows a step of 20 rendered
  statements issuing at most 5 client round trips (step one) or 2 (step two); the emitter snapshot and the
  `PROJECTOR_IT=1` suites are unchanged; a failing statement still yields `ProjectorPoisonError` with the right
  sequence number and tag; a note records the before and after of `FeedLoad.pg.test.ts` (`FEED_LOAD=1`), since a
  batch skips the prepared-statement cache and could lose on a local database what it gains on a remote one.
- **Size:** M. **Risk:** medium (the commit path of every declared projector; step one alone is low).

### E03. A connection error from the driver is transient

- **Goal:** `retryTransient` retries what `@effect/sql-pg` itself marks as retryable connection loss.
- **Why now:** since sql-pg 4.2.0 a connection is retired when a cancelled statement is not confirmed by the
  backend, and later queries on it fail with `SqlError(ConnectionError)`, message "Connection retired after
  unconfirmed cancellation", with no SQLSTATE and no socket code. `isTransientError` (`TransientError.ts:73`)
  finds no code and no known message (`:40`, node-postgres wording), so a projector under `retryTransient` ends
  on an error whose `isRetryable` is `true`.
- **Files:** `TransientError.ts`, `src/test/TransientError.test.ts`.
- **In scope:** `isTransientError` returns true for a `SqlError` whose `reason._tag` is `ConnectionError` (walk the
  existing `cause` chain; the `SqlError`'s `cause` is its reason). Keep the SQLSTATE and message tables as they
  are. `transientCode` reports `ConnectionError` when there is no code.
- **Out of scope:** replacing the SQLSTATE table by `SqlError.reason` everywhere, bounding `retryTransient`,
  deleting the schedules (all T40). `SqlError(UnknownError)` "the transaction has already ended" stays
  non-transient: retrying the same fibre cannot cure it.
- **Depends on:** nothing. **Parallel with:** everything; T40 rebases over it.
- **Done when:** tests: the retired-connection error is transient; an `AuthenticationError` and the
  transaction-ended error are not; the existing cases pass.
- **Size:** S. **Risk:** low (it widens what is retried, by one reason the driver already calls retryable).

### E01. Batch the backlink-migration side table

- **Goal:** remove the one query per event on reads of a migrated tag.
- **Files:** `GraphEventStoreClientPostgres.ts` (the side-table `load` and `save`, near lines 1598-1641, and the
  places `migrator.apply` runs per node: `queryStream` near 1473, `decodeBatchRows` near 3355),
  `BacklinkMigration.ts` (the `MigrationMaterialisation` port), a new case in
  `src/test/PostgresRegistryEvolution.test.ts`.
- **In scope:** `load` becomes a `SqlResolver.grouped` keyed on `event_id` (no rows means "derive"); `save` becomes
  a `SqlResolver.void` (one multi-row insert); `apply` runs with `Stream.mapEffect(…, { concurrency: 16 })`, order
  kept.
- **Out of scope:** the other stores (in-process, nothing to batch).
- **Effect 4.2.1:** unchanged. `SqlResolver.ts` is identical to 4.1.1; `sql.batch` (4.2.0) runs a fixed list of
  statements and does not collect requests from different fibres, so it is not a substitute here.
- **Depends on:** nothing; rebase over T08. **Parallel with:** anything not touching those regions.
- **Done when:** a test reading 500 events of a tag with an added backlink issues at most 40 side-table reads
  (counted with a wrapping `SqlClient`); results equal the unbatched path.
- **Size:** S. **Risk:** low.

### T49. An API report per package

- **Goal:** the public surface is written down and cannot grow unnoticed (709 exported declarations today; 238
  with no user in source, tests or the example).
- **Files:** new `scripts/api-report.ts` (lists every exported declaration reachable from each `exports` path,
  with its kind and source file); generated `api/<package>.api.md` checked in; a CI step that fails when the
  generated files differ from the checked-in ones; a budget per package in `api/budget.json`.
- **In scope:** the script and the first reports. Budgets start at today's counts and are lowered by the todos
  that remove exports.
- **Depends on:** nothing; most useful before T43. **Parallel with:** everything.
- **Done when:** adding an export without updating the report fails CI; the core report after T43 lists fewer
  than 120 declarations.
- **Size:** S. **Risk:** low.

---

## Wave 6: Cloudflare

Read [`cloudflare.md`](../architecture/cloudflare.md) first. Statements about the platform in it are marked as
coming from memory; **each todo here starts by checking the limits it relies on against current Cloudflare
documentation** and correcting the document. Installing `wrangler`, Miniflare or `@cloudflare/vitest-pool-workers`
needs the owner's agreement (network).

### C01. Design note: scopes and the home rule (withdrawn)

> Withdrawn in review round 1 (A-01): the owner rejected declared scope roots and the home rule. The decision is
> recorded by P01 (`docs/architecture/dynamic-placement.md`). Kept as the record of what was proposed.

- **Goal:** settle what a scope is, which scope an event lives in, what is copied across, and how positions and
  cursors are scoped.
- **Files:** new `docs/decisions/2026-12-scopes.md`.
- **Content:** registry additions (`scopeRoot: true` on a tag; `home: "<backlink key>"` on the others); where root
  events live; foreign copies of ancestors (idempotent, re-hashed); cross-scope reads (parent scope fed by
  outboxes, bounded fan-out, external read model); cross-scope commands (parent-scope writer, two-step protocol,
  or refused); two identical commands in one frozen millisecond.
- **Depends on:** T01, T26.
- **Done when:** accepted by the owner; lists every signature it adds.
- **Size:** S. **Risk:** low; needs the owner.

### C02. A SQL port for Durable Objects and a Node shim

- **Goal:** develop and test the scope store without Cloudflare tooling.
- **Files:** new `src/store-sqlite/DoSql.ts` (port: `exec(sql, ...binds): Iterable<Row>` and
  `transactionSync<A>(fn: () => A): A`); new `src/test/doSqlShim.ts` over `node:sqlite`'s `DatabaseSync` that
  refuses what a Durable Object refuses: `BEGIN` / `SAVEPOINT` / `COMMIT` statements, more than 100 bound
  parameters, statements over 100 KB, values over 2 MB (limits as constants, checked against the documentation).
- **Depends on:** nothing.
- **Done when:** a test shows each refusal; a round trip of a table works.
- **Size:** S. **Risk:** low.

### C03. A `SqlClient` over Durable Object SQLite

- **Goal:** the SQLite store's reads run on the port of C02.
- **Files:** first check whether the Effect 4 line publishes `@effect/sql-sqlite-do`; if so adopt it and record
  how it treats transactions. Otherwise new `src/store-sqlite/DoSqlClient.ts`: `SqlClient.make` with a
  single-connection acquirer over the port; `withTransaction` is a defect with a message naming C04's commit.
- **Depends on:** C02.
- **Done when:** the read contracts of the conformance suite pass on the shim-backed client.
- **Size:** M. **Risk:** medium.

### C04. A synchronous commit for the SQLite store

- **Goal:** `append` and the replicated insert are an asynchronous prepare followed by one synchronous commit, on
  every host.
- **Files:** `src/store-sqlite/Append.ts`, `Schema.ts`, `SyncColumns.ts`; conformance cases.
- **In scope:** prepare = `planAppend` (T18). `commit(plan, at)` is a plain synchronous function over the port:
  conflict check after `at`, parents still present, sequence allocation, inserts, outbox rows; it returns what to
  notify. On Node it runs inside the driver's transaction; on a Durable Object inside `transactionSync`. Notify
  subscribers after it returns. A test proves that an asynchronous step inside the commit aborts it.
- **Depends on:** T09, T18, T42, C02.
- **Done when:** both hosts pass the subscribe and conflict cases of the conformance suite.
- **Size:** L. **Risk:** high.

### C05. A normalised ancestors table (option)

- **Goal:** lineage queries and conflict checks probe an index instead of scanning JSON.
- **Files:** `src/store-sqlite/Schema.ts` (`ancestors(ancestor_id, tag, seq)`, `WITHOUT ROWID`; a migration that
  fills it from `flat_ids`), `FilterSql.ts` (lineage as `seq IN (SELECT seq FROM ancestors …)`), `Append.ts`.
  Option `SqliteStoreOptions.lineage: "json" | "table"`.
- **Depends on:** T23, C04.
- **Done when:** the lineage and multi-filter conformance cases pass with either setting; a test counts rows read
  (`EXPLAIN QUERY PLAN` or the port's row counter) and shows the table probing an index.
- **Size:** M. **Risk:** medium.

### C06. `graph-eventstore-do`: the unit store (reworded)

- **Goal:** a store layer for one Durable Object: one unit holding everything in 0.3 (review round 1, A-01; there
  are no scopes).
- **Files:** new package `packages/graph-eventstore-do/`: `UnitStoreLayer(registry, ctx)`, building one store
  instance in the object's constructor on C03 and C04; capabilities `Sequenced` (with `head`), `Prunable`,
  `SyncInbox`; a post-commit hook; a restore epoch in the cursor's instance id; cache sizes as options
  with small defaults; the synchronous Effect scheduler.
- **Depends on:** T24, T28, C03, C04 (C05 is an option, not a dependency).
- **Done when:** the conformance suite passes on the shim with no skip beyond the capability types.
- **Size:** L. **Risk:** medium.

### C07. The unit router and outbox (split into C07a and C07b in review round 2; later, under P11 and P16)

> Rewritten in review round 2 (R2A-22, R2A-30) to the plan's wording; the original body (a home declaration in
> the registry, copy-on-`MissingCausalParent`) described the rejected design and is in git history.

**C07a. The unit router.**

- **Goal:** a command reaches the unit that owns its conflict keys.
- **Files:** `packages/graph-eventstore-do/src/Router.ts` (the owning unit from the placement map, P11, and a
  command's footprint, P03), `UnitObject.ts` (runs the command pipeline; exposes reads).
- **In scope:** copies follow contract rule 1′: a unit holds stubs and known ids past horizons and fails reads of
  their bodies with `BeyondHorizon`, which the router answers by fetching from the owning unit.
- **Depends on:** C06, P11, P16a.
- **Done when:** a two-unit example runs a command whose keys live on the other unit, routed there on the first
  attempt; a read past a horizon is answered by fetching, never "not found".
- **Size:** L. **Risk:** high.

**C07b. The unit outbox.**

- **Goal:** events committed on one unit reach the units and read models that follow them.
- **Files:** `Outbox.ts` (rows written in the commit; delivered after it through a `FeedTransport`).
- **In scope:** the Queue binding is `Cloudflare.Queues.QueueSink`; retries are an `Alchemy.Callbacks` job, not a
  hand-set alarm; an object-stub `Fetcher` that returns a closure in one call.
- **Depends on:** C07a, P08.
- **Done when:** a crash after commit and before delivery delivers exactly once after restart; every delivered
  event re-hashes to its id.
- **Size:** L. **Risk:** high.

### C08. WebSocket subscription bridge

- **Goal:** `subscribe` for remote clients without a fibre per client.
- **Files:** `packages/graph-eventstore-do/src/Subscriptions.ts`: accept a hibernatable socket with the filter
  tags; keep filters and cursor in the socket's attachment; send the backlog in pages, then push after each commit
  through `filterMatcher`; resume from a cursor; a stream variant for Worker-to-object calls.
- **Depends on:** C06, T22, T27.
- **Done when:** a test evicts the object between two appends and the client receives both, once each, in order.
- **Size:** M. **Risk:** medium.

### C09. Keyed alarm scheduler

- **Goal:** many scheduled jobs on the one alarm an object has.
- **Files:** `packages/graph-eventstore-do/src/Schedule.ts`: table `schedule(id, due_at, payload)`; the alarm is
  set to the earliest due time; handlers run at least once; scheduling and cancelling happen inside the commit.
- **Depends on:** C06.
- **Done when:** tests cover: two jobs, the earlier fires first; a handler that fails is retried; a job scheduled
  in a commit that aborts does not exist.
- **Size:** M. **Risk:** low.

### C10. SQLite projection target and an alarm step host

- **Goal:** declared projections materialised in the object's own SQLite.
- **Files:** new `packages/graph-eventstore-projection-sqlite/`: an emitter from the pure intents (T36, T37) with
  `json_each(?)` carriers, upsert plus `changes()` in place of DML in CTEs, scalar `max()` for `GREATEST`, a
  sentinel for `-infinity`; checkpoints without `pg_notify`; table declarations as typed specs (no SQL parser);
  a step host driven by C09, and an inline mode that steps inside the append's commit. The Postgres-only
  constructs to replace are listed in `cloudflare.md` 5.2.
- **Depends on:** T15, T36–T39, C04, C09.
- **Done when:** one intent fixture yields identical rows in Postgres, SQLite and `ModelTable`; an inline
  projection is readable in the same request as the command that fed it.
- **Size:** XL. **Risk:** high.

### C11. Sync hub on a Durable Object

- **Goal:** offline devices sync against scopes.
- **Files:** `packages/graph-eventstore-do/src/SyncHub.ts`: `SyncRpc` served by the object over HTTP and
  WebSocket; the Worker splits a submitted batch by home scope and reassembles results by `chainId`; cursors are
  per scope.
- **Depends on:** T12, T13, T28, T44, C07.
- **Done when:** a memory-store device pushes chains for two scopes through the router and pulls both back.
- **Size:** L. **Risk:** medium.

### C12. Conformance under workerd

- **Goal:** the suite runs in the real runtime, not only on the shim.
- **Files:** a test Worker exporting `ScopeObject`; a vitest project using `@cloudflare/vitest-pool-workers` whose
  tests call `runInDurableObject(stub, (_, state) => runConformance(ScopeStoreLayer(registry, state)))`.
- **Depends on:** T46, C06; the owner's agreement to install the tooling.
- **Done when:** the same case list passes on the shim and under workerd; differences between the two are fixed
  in the shim.
- **Size:** M. **Risk:** low.

### C13. Postgres through Hyperdrive

- **Goal:** the existing Postgres store and drain run from Workers.
- **Files:** a guide and an example Worker; in `graph-eventstore-postgres`, a `stream` factory from
  `cloudflare:sockets` if workerd's `node:net` falls short; a Queue consumer that runs `Drain` steps on
  `onAppended`; the documentation says leases, the long-running runtime and the feed are not for this host.
- **Depends on:** T05–T08, T39, T40.
- **Done when:** with `live: false`, a Worker appends, a Queue-woken consumer steps a projector, and a read sees
  the projection; verified under workerd (needs the tooling of C12).
- **Size:** M. **Risk:** medium.

### C14. R2 export and backfill

- **Goal:** a scope's log can leave and return.
- **Files:** `packages/graph-eventstore-do/src/Export.ts`: an alarm job writes segments
  (`scope/<id>/<fromSeq>-<toSeq>.ndjson`) under a conditional PUT; import replays through the replicated insert
  (hash-checked); fold-state snapshots.
- **Depends on:** C06, C09.
- **Done when:** export, wipe, import yields the same event ids and the same query results.
- **Size:** M. **Risk:** low.

### C15. Workers hygiene

- **Goal:** importing any package has no side effect and needs no Node global.
- **Files:** `projector/Parse.ts` (the parser's WebAssembly load becomes lazy, with a hook to supply a
  pre-imported module); `projector/testing.ts` (no `process.env` at import); `projector/Runtime.ts:273`; a CI
  script that bundles each entry for `workerd` conditions and fails on a `node:` import in the packages that
  should have none, and on a gzipped size over a budget.
- **Depends on:** nothing (folds into T39, T40 and T43 if they land first).
- **Done when:** the script passes for core, memory, sync protocol and projection.
- **Size:** S. **Risk:** low.

### C16. Deploy example

- **Goal:** the library-loans example deployed with one command.
- **Files:** `examples/cloudflare/`: `wrangler.jsonc` (a Durable Object binding with a SQLite class migration),
  a Worker with the router, the example's commands and one live query; the same as an Alchemy resource.
- **Depends on:** C07, C08.
- **Done when:** the README's three commands deploy it and a browser page shows a live list of open loans.
- **Size:** M. **Risk:** low.

---

## From the Alchemy comparison (2026-12-10): waves 7 and 8, wave 6 additions

Source: `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` (section 5; the reasoning is in sections 3 and 4). V01–V04 need no query registry; U01–U03 (were S01–S03) come after T35.

## Wave 7: rules

V01–V04 depend only on waves 0–2 and can run alongside waves 3–5. V05–V09 follow wave 4. In the dependency
picture: `T03 → V01 → V02 → V03`, `T36 → V04`, `V02 → V04`, `T21 → V05`, `T35 → V05`, `V05 → V06 → V07 → V08 →
V09`, `V06 → V10`.

### V01. History generator from the registry

- **Goal:** random well-formed histories from any registry, shrinkable, as the input to every law.
- **Read first:** this document, 3.3 (G1); module-map `01`; `effect-features.md` (the `Arbitrary.schema` row).
- **Files:** new `laws/History.ts`, `laws/History.test.ts`. Reads `EventRegistry.ts` (`backlinkTargets:127`,
  `isOptionalBacklink:117`, `isUnionBacklink:136`, `CommutativityRule:334`, `deprecationOf:1333`).
- **In scope:** `History.arbitrary(registry, { maxEvents, maxRootsPerTag, sharing })` producing a *plan* (tags,
  parent picks as indices, payload seeds, logical times) and `History.realise(plan)` producing a satisfied
  `DraftEventChain` list; payloads from `Arbitrary.schema`; optional and union backlinks; structural
  commutativity rules satisfied by choosing the meeting ancestor first, with rejection through the memory store
  as the fallback and a reported discard rate; deprecated tags never generated.
- **Out of scope:** commands (V05); old registry revisions (V03).
- **Depends on:** T03 (the neutral library fixture), T11 (the registry refuses bad definitions).
- **Done when:** every realised history appends to the memory store without error for the library fixture and
  for `unionCommutativityContract.ts`'s registry; the discard rate is under 20% on both; a shrunk plan is still
  valid (property test).
- **Size:** L. **Risk:** medium (commutativity constraints; the type cost of a registry-generic signature).

### V02. Linear extensions: enumerate, sample, reduce to one swap

- **Goal:** "every legal arrival order" as a library function.
- **Files:** new `laws/Orders.ts`, `laws/Orders.test.ts`.
- **In scope:** `Orders.all(history)` (backtracking, lazy, with a count cap); `Orders.sample(history, n, seed)`;
  the three adversarial orders of 3.3; `Orders.batchings(order)`; `Orders.singleSwap(orderA, orderB, differs)`
  returning the adjacent pair of causally unrelated events at which `differs` flips; `Orders.downSets(history)`
  (downward-closed subsets, capped).
- **Out of scope:** uniform sampling.
- **Depends on:** V01.
- **Done when:** on DAGs of up to 7 events `all` returns exactly the linear extensions (checked against a naive
  permutation filter); `singleSwap` is exercised by a deliberately order-dependent fold.
- **Size:** M. **Risk:** low.

### V03. Store laws: convergence, conformance, contract, evolution

- **Goal:** the convergence and contract rules over generated histories, on every store.
- **Read first:** `docs/decisions/2026-12-contract-rules.md`; module-map `11`; analysis 3.17.
- **Files:** new `laws/StoreLaws.ts`; the four store test files call it; reads `FilterMatch.ts`,
  `EventHash.ts`, `test/registryEvolutionFixtures.ts`.
- **In scope:** *idempotence* (appending a history twice changes nothing); *order* (every linear extension
  yields the same event set, ids and ancestor closures); *missing parent* (any non-extension order fails with
  `MissingCausalParent` and stores nothing); *convergence* (two stores given two halves and then each other's
  half, in any legal order, are equal, through `insertReplicatedEvent` and through the sync path); *conformance*
  (reads, counts and subscriptions for generated filter expressions equal the memory store's); *filter algebra*
  (`or`/`and` commutative, associative, idempotent; each SQL compiler agrees with `filterMatcher`); *positions*
  (a subscription resumed from any position has no gap and no repeat); *evolution* (a history written under
  registry revision n reads under n+1 with every payload decoding and every migrated backlink inside the
  event's ancestor closure).
- **Out of scope:** fixing what it finds (mark with the bug id, as T03 does).
- **Depends on:** V02, T03; the filter laws on T22; the position law on T27. Land in parts as those land.
- **Done when:** each law runs at 200 histories per store in `pnpm test`; every known divergence it reproduces
  carries its bug id; removing a marker fails.
- **Size:** L. **Risk:** medium (it will find more divergences).

### V04. Order-independence as a user-facing law

- **Goal:** `Verify.orderIndependent(fold)` for `InMemoryProjector` folds and declared projectors, with the
  one-swap report; and the by-construction class stated in types.
- **Files:** new `laws/OrderIndependence.ts`; reads `InMemoryProjector.ts`, `projector/Intent.ts`,
  `projector/Combine.ts`, `projector/ModelTable.ts` (after T36), `projector/Lookup.ts`.
- **In scope:** run a fold over sampled and (to 8 events) all linear extensions and batchings of generated
  histories; compare answers; on a difference, `Orders.singleSwap` and print the two events and the row;
  footprint-based reduction (3.4, item 2) so independent swaps are skipped; a classification function
  `orderClass(projector)` returning `"by-construction"` (handlers return only `Upsert`, `Delta`, stamped
  `Delete`, read no lookup) or `"searched"` (anything using `Restate`, `Raw`, `Undo`, a lookup, or a reducer).
- **Out of scope:** the query registry's folds (they get the same function when they exist).
- **Depends on:** V02, T36 (without stamped deletes the law fails on `B12` by design; ship with that case marked).
- **Done when:** a deliberately order-dependent fold is caught and reduced to one swap; the fixture's folds pass;
  the reduction's saving is printed (orders run versus orders possible).
- **Size:** M. **Risk:** low.

### V05. Command explorer with stale snapshots

- **Goal:** every sequence of up to `depth` commands, each decided against a snapshot up to `staleness` back, on
  the memory store; the reachable histories for the always, stable and sometimes rules.
- **Read first:** this document 3.3 (G2), 3.4; module-map `02`.
- **Files:** new `laws/Explore.ts`; reads `CommandBuilder.ts` (execution pipeline), `ContextReads.ts`,
  `FineGrainedContext.ts`, `GraphEventStoreClientMemory.ts`, `FilterMatch.ts`.
- **In scope:** command plans (3.3); event-id inputs drawn from the store by tag; command-fixed logical time;
  staleness by capturing the context at an earlier position and appending with `validatedAgainst`; outcomes
  `Accepted`, `Refused` (with all violations), `Conflict`; visited states keyed by the hash of the sorted ids;
  independence of two commands via `filterMatcher` to skip redundant orders; `budget`, `truncated`, and an
  *outcomes* table (each command's events and each declared refusal with the shortest sequence that reaches it,
  as `Explore.report` prints) so an unreachable refusal is visible; seeded walks.
- **Out of scope:** replicas (V07); rules (V06).
- **Depends on:** T21 (`B3`: the memory store's lock check must be inside the write, or every stale-snapshot run
  is meaningless), T32 (a command returns its ids), T34 (all violations), T35 (typed registry to enumerate).
- **Done when:** on the library fixture, two `LoanBook` commands for one book against the same snapshot yield
  one `Accepted` and one `Conflict`; removing the pinned filter from the precondition yields two `Accepted`.
- **Size:** L. **Risk:** medium.

### V06. Rules: always, stable, sometimes; the static checks

- **Goal:** the declarations of 3.7 and their checking over V05's histories; the static cone of influence and
  the unpinned-filter lint.
- **Files:** new `Rule.ts` in the core package (declarations are pure data), `laws/Rules.ts`. `Footprint` comes
  from P03 (review round 1, A-20), not a `laws/Footprint.ts` of its own.
- **In scope:** `Rule.always`, `Rule.stable`, `Rule.sometimes` over a fold (a query, Q02) with `forEach: <tag>`;
  checking "always" at every reachable history, "stable" across `Orders.downSets` pairs, "sometimes" by first hit;
  `Footprint.of(rule)` and P03's `Footprint.of(command)` (source tags, emitted tags, pinned-filter tags); skip
  commands that cannot affect a rule; lint "command C can break rule R and pins no filter over R's sources". (The
  home-rule check is dropped with C01.)
- **Out of scope:** merge (V07); reporting (V08).
- **Depends on:** V05, P03, Q02.
- **Done when:** the fixture's three rules are checked; the lint fires on the fixture with the pin removed,
  before any history is generated.
- **Size:** L. **Risk:** medium (the footprint is tag-level and therefore conservative; say so in the report).

### V07. Replicas and rules under merge

- **Goal:** the under-merge rule and the replica half of convergence: classify each rule as *holds under merge* or
  *needs coordination*.
- **Files:** new `laws/Replicas.ts`; reads `SyncServer.ts` (`insertReplicatedEvent` path near 363),
  `Replicator.ts`, `PendingChains.ts`.
- **In scope:** `k` memory stores; commands placed on replicas; sync steps moving downward-closed sets; one
  partition by default; children-before-parents delivery asserted to park and later apply; after quiescence all
  replicas equal (R6) and each rule re-checked (R4); `merge: "required" | "coordinated"` on a rule and
  `offline: true | false` on a command, with the test failing only on a contradiction (a `required` rule
  broken, or a `coordinated` rule breakable by commands that are all `offline: true`); the two-branch
  counterexample.
- **Out of scope:** clock skew; more than one partition by default; the real transport.
- **Depends on:** V06, T19 (in-memory replicas through `insertReplicatedEvent`; review round 1, C-05). The variant
  through the real sync path is V11 (0.2, after T12).
- **Done when:** on the fixture, `OneOpenLoanPerBook` is reported as needing coordination with the counterexample
  of 3.5, and `AReturnedLoanStaysReturned` as holding under merge.
- **Size:** L. **Risk:** medium.

### V08. `Verify.model`: one call, the report, shrinking, stories

- **Goal:** the single test of 3.7 and the report of 3.5.
- **Files:** new `Verify.ts`, `laws/Report.ts`, `laws/Shrink.ts`, `Story.ts` in the testing package.
- **In scope:** `Verify.model(model, options)` composing V03–V07; the report sections *By construction*,
  *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*, *Not done*; a pass means the whole
  check was done, with `allow: { truncated }`; shrinking by descendant-closed removal and the order of 3.5; a
  minimal `Story` (given a chain, when a command, then events or a refusal, strict about unasserted events) and
  every counterexample rendered as one; a Mermaid rendering of the counterexample DAG.
- **Out of scope:** clocks, stubs and the rest of Alchemy's `Story`.
- **Depends on:** V07.
- **Done when:** a snapshot test of the report on the fixture passes (review round 1, C-19); a counterexample's
  story, pasted into a test, fails the same way.
- **Size:** L. **Risk:** low.

### V09. Rule lock and `require`

- **Goal:** a rule cannot be deleted, weakened or silently downgraded.
- **Files:** `laws/Lock.ts`.
- **In scope:** a lock file per model holding each rule's name, kind, footprint, `merge` class and source text;
  failure on a missing rule, a narrower footprint, a changed class or changed text; `UPDATE_VERIFY_LOCK=1`
  outside `CI` only; `require: { byConstruction: [...], underMerge: [...] }`.
- **Out of scope:** semantic comparison of predicates (Alchemy uses the solver for it).
- **Depends on:** V08.
- **Done when:** weakening a fixture rule fails the test with the rule named.
- **Size:** S. **Risk:** low.

### V10. Spike: can Alchemy's prover read a fold?

- **Goal:** find out, in a time box, whether `Verify.aggregate` can prove a rule of this library unbounded.
- **Files:** `docs/evaluation/` note only; a throwaway example outside the workspace packages.
- **In scope:** write the library fixture's `OpenLoans` fold and `LoanBook`/`ReturnBook` by hand as a
  `Domain.Aggregate` (state = fold state, `evolve` = handlers, `decide` = precondition and handler), with
  `OneOpenLoanPerBook` as an invariant; run `Verify.aggregate`; record what was proved, what the prover refused
  to read, and whether such a facade could be generated from a query definition.
- **Out of scope:** any dependency on Alchemy in the library.
- **Depends on:** V06 (for the rule to compare with). Needs the owner's agreement to install
  `@alchemy.run/domain` and `z3-solver` (network).
- **Done when:** the note says yes, no, or under which restrictions, with the report output.
- **Size:** S (two days, boxed). **Risk:** high that the answer is no; low cost.

## Wave 6 additions: the Alchemy host and the deploy experience

### C17. Scope object on `alchemy/Workers/ObjectHost` (withdrawn: merged into L10)

> Merged into L10 in review round 1 (A-16), with the Alchemy study's corrections: the adapter from `ObjectStorage`
> to the key-value port is a write-through mirror with its own commit rule, and the neutral host is a second
> declaration, not the foundation.

- **Goal:** one scope-object implementation that runs on Cloudflare, Rivet, Effect Cluster and memory.
- **Read first:** this document 4.2 (I1); `alchemy/src/Workers/ObjectHost.ts` at the pinned tag; module-map `03`.
- **Files:** new `packages/graph-eventstore-alchemy/`: `ObjectStorageKv.ts` (an adapter from `ObjectStorage` to
  `ListenableKeyValueStore`), `Scopes.ts` (`layerScopes()` calling `ObjectHost.declare`), tests on Alchemy's
  in-memory host.
- **In scope:** methods `execute`, `read`, `append`, `pull`, `push`, and `fetch` for live reads over
  `ObjectState.sockets`; `exclusive` around the commit; per-scope layout version in storage.
- **Out of scope:** SQL storage (C02–C10); cross-scope commands.
- **Depends on:** C01, T27 (contexts on the key-value store), T31 (atomic chains), T28. Needs the owner's
  agreement to add `alchemy` as a dev dependency.
- **Done when:** the conformance suite passes against a scope object on the in-memory host; the memory index at
  start is measured for a 10,000-event scope and recorded.
- **Size:** L. **Risk:** medium (Alchemy's contract is a fortnightly beta; the key-value store's start-up index).

### C18. `GraphCloudflare.layerScopes()` and `providers()` (withdrawn: merged into L09)

> Merged into L09 in review round 1 (A-16): declared with `declareHostClass`, providers registered with
> `ProviderLayer.dual`, one unit in 0.3.

- **Goal:** the SQLite scope store of C06–C08 declared through `@alchemy.run/cloudflare`, with no `wrangler` file.
- **Files:** `packages/graph-eventstore-alchemy/Cloudflare.ts`; `examples/cloudflare/alchemy.run.ts`.
- **In scope:** the Durable Object class declared in code; `providers()` that stamps the layout version, refuses
  a newer one, and on a new or changed projection replays the affected scopes before the deploy finishes, with
  progress.
- **Out of scope:** Rivet and Cluster (C17 covers them).
- **Depends on:** C07, C08, C10. **Replaces** the "same as an Alchemy resource" half of C16.
- **Done when:** `alchemy deploy` deploys the example from four files; adding a projection and deploying again
  fills it from history.
- **Size:** L. **Risk:** medium.

### C19. Function and Postgres constructs, extracted from RouteLab's stack (withdrawn: split into L05 and L06)

- **Goal:** a second one-command target: a stateless function, a Postgres store with `live: false`, the drain
  behind a queue.
- **Files:** `packages/graph-eventstore-alchemy/Aws.ts` (or `Function.ts`); `examples/aws/`. Source of the
  pattern: RouteLab `infra/stack` (not copied wholesale; RouteLab names removed).
- **Depends on:** T15 (the drain reports what happened), T39, C13 for the Cloudflare variant.
- **Done when:** the example deploys to an AWS account and to the local emulator with one command.
- **Size:** M. **Risk:** low.

### C20. Add to C01: the cross-scope protocol and the home-rule law (withdrawn with C01)

- **Goal:** C01's note takes a position on cross-scope commands and states the checks.
- **Files:** `docs/decisions/2026-12-scopes.md` (C01's file).
- **Content to add:** first cut: pinned filters in one scope, others advisory, parent scope as writer; second
  cut: prepare (hold appends matching the pinned filters), one committing write at the home scope, idempotent
  tell, recovery by re-running, no timeouts, with Alchemy's measured costs as the expectation; the home-rule
  check of V06; the mapping table of 4.1.
- **Depends on:** C01. **Size:** S. **Risk:** low; needs the owner.

## Wave 8: surfaces (now U01–U03)

### U01 (was S01). `Api`: a typed, exposed subset, and an RPC group with a typed client

- **Goal:** one declaration that names which commands (and later queries) a client may reach, and serves them.
- **Files:** new `packages/graph-eventstore-api/`: `Api.ts`, `Rpc.ts`.
- **In scope:** `Api(name, { commands, expose })`, nothing exposed by default; an Effect `RpcGroup` (a procedure
  per command, with its declared refusals as typed errors); `clientHttp`, `clientInProcess`; request context
  through middleware (T33).
- **Depends on:** T32–T35.
- **Done when:** the example's web page calls `LoanBook` through the generated client with typed refusals.
- **Size:** L. **Risk:** medium (type cost; measure with T04's benchmark).

### U02 (was S02). HTTP with OpenAPI, and MCP tools

- **Goal:** the same Api for scripts and agents.
- **Files:** `packages/graph-eventstore-api/Http.ts`, `Ai.ts`.
- **In scope:** `toHttpApi(api)` on Effect `HttpApi`; `toToolkit(api)` and `toMcp(api)` on `effect/ai`; a
  `description` annotation feeding all three; a refusal as a tagged JSON result. State the same limits Alchemy
  states (no per-caller tool listing, no approval prompt).
- **Depends on:** U01.
- **Done when:** an MCP client lists and calls `LoanBook`; `/openapi.json` validates.
- **Size:** M. **Risk:** low.

### U03 (was S03). Live reads and the CLI

- **Goal:** `watch` over a WebSocket or Server-Sent Events; a command-line tool from the Api.
- **Depends on:** U01; Q03 for `watch`; C08 for sockets on Cloudflare.
- **Size:** M. **Risk:** low.

---

## Dependencies in one picture (superseded by the plan's per-milestone graphs)

```mermaid
flowchart LR
  T01 --> T03
  T02 --> T03
  T01 --> T18
  T03 --> T18
  T10 --> T18
  T11 --> T17 --> T18
  T16 --> T19
  T18 --> T19 --> T20 --> T21
  T01 --> T22
  T03 --> T22 --> T23 --> T25
  T05 --> T23
  T09 --> T23
  T09 --> T24
  T21 --> T24
  T01 --> T26 --> T27
  T21 --> T27
  T23 --> T27
  T24 --> T27
  T27 --> T28
  T19 --> T28
  T20 --> T28
  T28 --> T29 --> T30
  T04 --> T30
  T19 --> T31
  T32 --> T33 --> T34 --> T35
  T04 --> T35
  T36 --> T37 --> T38
  T15 --> T39 --> T40
  T02 --> T40
  T28 --> T41
  T28 --> T42
  T28 --> T43
  T37 --> T43
  T40 --> T43
  T41 --> T44
  T42 --> T44
  T43 --> T44
  T43 --> T45
  T44 --> T46 --> T47
  T45 --> T47
  T25 --> T47
  T44 --> T48
  T45 --> T48
```

## What is deliberately not here (superseded: the plan now contains all of these)

- **The query registry, generated surfaces, stories and laws, materialisation policies, deployment targets**
  (stages 2 to 6 of the evaluation). They start after wave 5. Their prerequisites in this list are T22 (one filter
  rule), T27 (positions), T36 (a closed algebra) and T46 (a differential harness to grow the laws from).
- **RouteLab's migration.** Each todo that breaks an import says so; the migration itself is work in the RouteLab
  repository.
- **Performance work** beyond removing the doubled query: the `deleteEvents` table scan, uncached schema
  introspection outside T23, the unbounded backlink-migration cache (bounded as part of T29 if it is in the way).
