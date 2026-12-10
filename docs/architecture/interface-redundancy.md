# graph-eventstore: what in the interfaces is unnecessary or redundant

**Date:** 2026-12-10. **Status:** analysis for the owner; continues
[`module-analysis.md`](module-analysis.md). No library code was changed.

The first analysis asked where each module should live. This one asks a narrower question of each public
interface: **which members, options, types and exports does it not need**, either because nothing uses them, or
because they say something another member already says. Line references are into `packages/graph-eventstore/src/`.
PG, SQ, KV, Mem and GESC are the four store files and `GraphEventStoreClient.ts`, as before.

**Method.** (1) A script listed every exported declaration of every source module (825) and counted its uses in
other source modules, in tests and in the example. (2) Each interface was then read member by member against its
callers. A public symbol with no user inside the repository is not dead by that fact alone: it may be API for the
application. The lists below say which is which. RouteLab's own usage could not be checked from this repository;
where a symbol is "unused here", check RouteLab before deleting.

## 1. The size of the public surface

| Entry point | Exported declarations |
|---|---:|
| root (`index.ts`) | 366 |
| `./projector` | 306 |
| `./kv` | 26 |
| `./postgres` | 11 |
| `./sqlite` | 8 |
| `./display-alias` (also in the root) | 5 |
| `./memory` | 4 |
| **Total, counted once** | **709** |

Of those 709:

- **238 are used by no other source module, no test and no example.** About half are types that only make sense
  to a caller (option and service types); the rest are listed by interface below.
- **63 are used only by tests.**
- 116 more declarations are exported from their module and appear on no entry point; 60 of those have no user in
  another source module either (they are `export` out of habit).

A library with the model this one has needs a public surface of roughly 60 to 80 names in core. The numbers above
are what "one package grew inside an application" looks like: everything the application ever reached for is
public.

## 2. The store service

`EventStore` has 25 members (GESC:556). Read against their callers:

### Members that say the same thing twice

| Members | Overlap | Keep |
|---|---|---|
| `queryStream`, `queryEncodedStream`, `queryCount` | Three members with the same filter arguments, differing in what comes back: decoded nodes, stored rows, a number. `queryEncodedStream` has **no caller in this repository** outside its contract test (the application uses it for one expensive-to-decode tag). Each store builds the same selection three times (SQ:593-663, 706-738, 740-813; the same in PG). | One `query(filters, options)` whose options carry `{ decode: false }` and the position bounds, plus `count(filters, options)`. Internally one selection function per store. |
| `getById(id)` and a filter with `ids: [id]` | `LineageEventFilter.ids` (added later) selects by id through the general path; `getById` is the same read with a cache and a different error (`EventNotFoundError`). | Both, but `getById` defined as "the single-id case of `query`, cached". Add the tag: `getById(id, tag)`; delete `makeGetByIdAndTag` (GESC:1300), which exists only because `getById<Reg, T>` lets the caller assert any tag unchecked. |
| `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges` | Four ways to ask "how far is the log". The first two are the unsafe head (value, stream); the last two the safe head (value, stream). Callers that want correctness use `safeFrontier ?? getLatestSequenceNumber` (Runtime, Feed, the classic builders); `subscribeToLatestSequence` has one caller, `InMemoryProjector`'s `subscribe` mode. On single-writer stores the two heads are the same number. | One `head: { current, changes }` on the `Sequenced` capability, defined as the safe head. Stores without concurrent writers return their head. Delete the unsafe pair from the public contract. |
| `captureContext` and `queryStream(…, maxSequenceNumber)` | `captureContext(filters)` is "read the head, then `queryStream` each filter up to it" in three stores (Mem:470-489, SQ:2102-2119; PG batches). | `captureContext` stays (it is the thing commands need) but is specified as exactly that, over a `Position`. |
| `subscribe(filters, { from })` and `queryStream(filters, max, from)` | A subscription's backlog is a bounded query; `subscribe` with `until` set and no tail is a query. The two take their position differently (a `CursorToken` against two positional numbers). | Both, with one position type (todo T27). |
| `replicateFromRemote(id)` and `insertReplicatedEvent(event)` | The first is "fetch, verify, insert ancestors, call the second"; three stores carry identical copies and Postgres dies. One is marked `@deprecated` in favour of the other on `EventStore` and not on `EventStoreWriter`, while `SyncServer` and `SyncClient` call the deprecated one. | Only `insertReplicated` is a store member (on `SyncInbox`); `replicateFromRemote` is a function over it (todo T19). |
| `getPendingLocalEvents()` and `getPendingChains(deviceId, scope, options)` | Both list unsynced local events; the second groups them. `getPendingLocalEvents` has **no caller in the library** (only tests and one helper in `LocalOnly.ts`), returns an unbounded array of decoded nodes, and disagrees with `getPendingChains` about parked events on the key-value store. | `getPendingChains` only. A count is in `localStats`. |
| `localStats()` and `scopeProgress(requests)` | Both count local events by sync state; one per tag, one per caller-defined bucket. `scopeProgress` with one catch-all request is `localStats` summed. Neither has a caller in the library. | One `syncProgress(groupBy)` on `SyncStatus`, or leave both out of the library and let the application fold `getPendingChains` and a tag count. |
| `markEventsSynced(ids)`, `recordSyncFailure(ids, error, parkAfter)`, `unparkEvents(ids)` | Three writes to the same per-event sync record (synced flag, attempts, parked-at). | One `recordSyncOutcome(ids, outcome)` with `outcome` = `Synced` \| `Rejected { error, parkAfter }` \| `Retry`. |
| `EventStore`, `EventStoreReader`, `EventStoreWriter` | Three services, the second and third hand-copied subsets (about 250 lines) that have drifted. | Derive (todo T20). After the capability split the reader is "everything but `append`" and may not need a name of its own. |

### Members and fields nothing needs

- **`registry` on the service.** Every caller that has a store already has the registry it built the store with.
  It is read through the store in a few places for convenience (`CommandBuilder`, the projector runtime). Keep it
  only if the store is typed by its registry (todo T30), where it is the thing that carries the type.
- **`CycleDetected`** in `GraphStoreError`: raised by no store; cycles are impossible by construction.
- **`AppendResult.lastSequenceNumber`** on a store without sequence numbers (always 0 on the key-value store):
  becomes `position`.
- **Node fields `syncedAt`** (the append time on every store, never updated: `B19`), **`persistedAt`** (the same
  instant as `syncedAt` for local events), and the three spellings of an event's parents on one node:
  `backlinks` (lazy ghosts), `immediateBacklinkIds` (ids, optional ones wrapped in `Option`) and
  `encodedBacklinks` (ids as stored). `payload` and `encodedPayload` are the same value on SQLite. Target: one
  `parents` record of ids; ghosts through an opt-in wrapper; the stored form only on `EncodedEventNode`.
- **`ReadOptions`** exists to carry one field (`onUndecodable`), as the fourth positional argument of
  `queryStream`, and is absent from `queryEncodedStream` and `queryCount`.
- **`SubscribeOptions.onUndecodable`** duplicates it; the key-value store has a third, store-level spelling
  (`KVStoreOptions.onUndecodablePayload`). One spelling, in the read options.
- **`AnyEmittableEvent`, `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value**: unused.
- **Layer zoo.** Twelve store layers are exported: `InMemoryStoreLayer`, `InMemoryReaderLayer`,
  `InMemoryWriterLayer`, `SqliteStoreLayer`, `SqliteStoreLayerWith`, `SqliteReaderLayerWith`,
  `SqliteWriterLayerWith`, `PostgresStoreLayer`, `PostgresReaderLayer`, `PostgresWriterLayer`, `KVStoreLayer`,
  `KVReaderLayer`, `KVWriterLayer`. Eight have no user anywhere; two are the same function. Target: one layer per
  store.
- **Store entry points export internals:** `decodeLiveEventNode`, two different functions both named
  `toLiveEventNode`, `liveNodesCreatedTotal` (twice), `sequenceCursor` (three times), `makeKVEventStore`,
  `UNLABELLED`, `resolveCallLabel`.

### What the service looks like without the redundancy

| Service | Members | Count |
|---|---|---:|
| `EventStore` (core) | `append`, `getById`, `query`, `count`, `subscribe`, `captureContext` (+ `registry` if typed) | 6 |
| `Sequenced` | `head` (value and changes) | 1 |
| `Frontier` | `readRange`, `unregisteredTagsBetween` | 2 |
| `Prunable` | `deleteEvents` | 1 |
| `SyncQueue` | `getPendingChains`, `recordSyncOutcome` | 2 |
| `SyncInbox` | `has`, `insertReplicated` | 2 |
| `SyncStatus` | `getParkedEvents`, `syncProgress` | 2 |
| **Total** | | **16** (from 25, with no member that dies) |

This is two members smaller than the capability split in `module-analysis.md` 3.5 (which kept `queryEncodedStream`
and `queryCount` as they are and the two heads apart). Todo T28 should take this shape.

## 3. The registry

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| `seal()` / `SealedEventRegistry` as a second type for the same object | `seal()` returns `this` (`EventRegistry.ts:1113`); the README never calls it | Make it real (todo T11) or delete the method and the type. Do not keep a no-op |
| `eventId(tag)` and `liveEventNode(tag)` on the class | No caller in this repository; the only reason the registry imports a service | Free functions (todo T17) |
| `defineGroups` and `group` on every event, with `GroupMetadata.grade` | Groups are documentation; `grade` (`HistoryGrade`) is read by nothing; `group` is not validated at run time | Keep `group` as an optional string label; delete `defineGroups`' typing machinery and `grade` |
| `schemaGraph` beside `events` | A second representation of the backlink graph, built on every `add`, read by nothing outside the file | Delete; derive adjacency from `events` when needed |
| Two ways to declare commutativity paths | The typed `PathBuilder` proxy and string paths (`formatCommutativityPath`, `extractPathSteps`); `createPathBuilder` and `extractPathSteps` are exported and unused outside | One (the typed builder); un-export the helpers |
| Type helpers exported and unused | `GetFlattenedTransitive`, `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`, `CausalNode`, `RegistryEventUnion`, `BacklinkTargetTags`, `WritePayloadSchema`, `PathTerminal`, `AnyPathTerminal`, `RuleFn`, `CommutesOption`, `DeprecationInfo`, `deprecationOf` | Delete the first six; un-export the rest |
| `tagsReaching` | Used only by a test | Un-export or delete |
| `BacklinkMigration` exports with no user elsewhere | `ClosureEvents`, `MigratedBacklinks`, `MigrationMaterialisation`, `BacklinkMigrator`, `SourceEvent`, `withMigratedBacklinks`, `ClosureNode`, `ClosureBacklinks` | Keep the three a `migrate` function's author needs (`BacklinkMigrationSpec`, `ClosureNode`, `ClosureBacklinks`); un-export the rest |

## 4. Chains

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| `add` and `addWithRef` | The same method with and without a name; their bodies are copies (`DraftEventChain.ts:433-437`, `:495-499`) | One `add(spec)` / `add(name, spec)` overload sharing one body |
| `concat`, `concatAll`, `concatAllScoped`, and the free functions `concatChains`, `concatAllChains`, `concatAllScopedChains`, `namedIdsOfChains` | Three static methods plus four exported functions that the methods wrap; the free functions have no user outside the file. The three differ only in how names are treated (kept, forbidden, prefixed) | One `concat(chains, { names: "keep" \| "scope" })`; un-export the free functions |
| `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` | Exported internals of the builder; no user outside the file and its tests. Stores use `isNodeRef` and `isInputSlot` only, and will not after the shared resolver (todo T18) | Un-export |
| `getUnnamedEventCounts()`, `DraftEventChain.Satisfied`, `UnnamedEventCounts` | No caller | Delete (todo T10) |
| `EventChain` beside `DraftEventChain` | Two words for a chain; `EventChain` is the wire form, with seven unused helper functions and an unused `ChainId` | `WireChain` in the sync package (analysis 3.3) |
| `ChainExecutionError` and `MissingCausalParent` for the same failure | SQLite raises the first for a missing parent, the key-value store the second | One (`B1`, todo T18) |

## 5. Filters, cursors, contexts

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| `makeLineageEventFilter(registry, tag, options)` takes a registry it does not read | The parameter exists for type inference | `registry.filter(tag, options)` or a typed event handle; keep the free function as the untyped form |
| `GetLineageUnion`, `GetLineageRecord`, `ExtractFilterTag` exported | First unused anywhere; the other two used only in the file | Delete the first; un-export the others |
| `advisory` on the filter | A property of how a command uses a read, stored on the read's description; it means nothing to `queryStream`, `subscribe` or sync | Move to the command: `.query(name, filters, { pin: false })`. `pinnedFilters` goes with it |
| `SubscribeFrom` variants, `CursorToken`, `sequenceCursor`, `seqCursorFor`, `sequenceStart`, `CursorEnvelope` | Positions have five spellings across `Cursor.ts`, the positional `maxSequenceNumber` / `fromSequenceNumber`, `FineGrainedContext.atSequence`, `AppendResult.lastSequenceNumber` and the sync cursor | One `Position` (todos T26, T27) |
| `FineGrainedContext.streams` typed as infallible | The streams can fail; two stores need `@ts-expect-error` to return them | Type them honestly |
| `windowContains`, `MatchableEvent` exported | Used by tests and the stores only | Internal |

## 6. Commands

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| `defineCommand(...)…build()` then `registerCommand(definition)` | Two steps to do one thing; nothing uses an unregistered definition | `commands.add(...)` (todo T35) |
| `.require`, `.query`, `.queryById` | Three ways to declare a read. A precondition is a read plus a verdict; `.queryById` is `.query` with an `ids` filter (and behaves differently: outside the context, a miss is a defect) | Two: `.read(name, filters)` and `.require(name, precondition)`; `.queryById` becomes sugar over `.read` with the same semantics |
| `definePrecondition` and `defineUserScopedPrecondition`; `PreconditionDescription` and `UserScopedPreconditionDescription`; `BoundPrecondition` and `BoundUserScopedPrecondition` | The user-scoped family duplicates the plain one to carry `userData`, which its `validate` never receives; `.userData(schema)` on its builder is stored and never read | Delete the user-scoped family (todo T33) |
| `withUserData` and the second argument of `execute` | One application's auth shape | Request context (todo T33) |
| `.emits([...])` | Declared, unchecked | Enforce or delete (todo T32) |
| `PreconditionViolated`, `PreconditionViolationError`, `PreconditionErrorInfo`, `PreconditionOutcome`, `CommandDomainError`, `CommandInfrastructureError`, `CommandHandlerDefect`, `CommandExecutionError` | Eight names for how a command fails; `CommandExecutionError` is deprecated and unused; `PreconditionViolationError.description` and `.context` are never set; five of the eight have no user outside their file | Three: a refusal (tagged, declared by the command), `OptimisticLockError`, and infrastructure failures as the store's own errors |
| `materializeStreamContext`, `PreconditionsBinder`, `bindToCommand`, `CommandMetadata.deprecated`, `version` | Unused; `version: "1.0.0"` is passed by every command and read by nothing in the library | Delete; make `version` optional metadata |

## 7. Sync

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| Three ports for "talk to the hub": `Transport`, `Sender` (`RemoteEventSender`), `Fetcher` (`RemoteEventFetcher`), plus `RemoteSource` in the replicator | `Transport` is `Sender` and `Fetcher` together; `RemoteSource` is a fourth port with fetch-by-id, fetch-by-filter and counts; the library implements none of them | One `Hub` client port (`submit`, `fetch`, `fetchByFilter`, `count`) and one implementation over `SyncRpc` |
| `submit(chain)` and `submitBatch(chains)` | The single form is unused; `clientSequence` is always 0 | Batch only |
| `SubmitChainRequestSchema`, `FetchEventRequestSchema`, `ChainResultSchema`, `ChainAckSchema`, `SyncErrorSchema`, `SubmitBatchRequestSchema` in `SyncProtocol.ts` and the same payloads re-declared in `SyncRpc.ts` | Two declarations of the wire shapes | `SyncRpc.ts` derives from `SyncProtocol.ts` |
| The seed filter: `LineageEventFilterWireSchema`, `StreamSeed`, and an inline type in `SyncServerService` | Three declarations | One |
| `PushScheduler` selectors `allPending`, `allWindow`, `since`, `between`, `olderThan`; `PushWindow`; `PushSelector` (unused); `PushTier`; `PushSettings` with three application booleans; `StandingScope` | A small language for "which pending events next" with eleven exported names, shaped by one application's screens | A list of `{ name, scope?, window?, priority }` supplied by the caller |
| `StreamState` exports: `isCold`, `isFresh`, `unconfirmedSeeds`, `oldestSeedConvergedAt`, `scopeConvergedAt`, `recordedCounts`, `RUN_HISTORY_LIMIT`, `emptyStreamState`, three schemas and their types | Fifteen names; the predicates are used only by tests here (the application's sync screen uses them) | Keep the store and the state type; move the screen predicates to the application or a `status` helper module |
| `authzMetadata`, `pendingEventCount`, `lastSyncedAt`, `deviceId` in the submit request | Sent, logged, otherwise unused by the hub | Remove from the protocol or make them one opaque `clientInfo` |
| `RPC_PROTOCOL_HEADER`, `RPC_PROTOCOL_EFFECT4` | Read by nothing in the library | Delete or move to the application |
| `Replicator.resolve`, `drainSeed`; `getAcks`, `getErrors`, `getRetryDelay`, three error constructors; `SyncServer`'s five graph helpers | Unused | Delete (todos T12, T14) |

## 8. Projectors

| Redundant or unnecessary | Evidence | Do |
|---|---|---|
| Four builders | `RelationalProjector`, `FreeRelationalProjector`, `Projector.for`, `InMemoryProjector` | Two for now (declared, in-memory); one concept after the query registry |
| `ProjectorBuilder.reference` | A pure alias of `.table` | Delete |
| Namespace exports **and** named exports of the same things from `./projector` | `export * as Combine` and `export type { Batch, BatchItem, Segment, TableIntents }`; `export * as Feed` and `export { EventFeed }` plus seven types; `Freshness`, `Freshnesses` and `FreshnessRequirement` for one module; `ReadFreshness` and `ReadFreshnesses`; the same for `Emit`, `Intent`, `Diff`, `Lookup`, `Runtime`, `Setup`, `Lint`, `CatchUp`, `Consumer`. 306 exported declarations reach this entry | One style: namespaces only, with a short list of top-level names (`Projector`, `ddl`, the intent constructors) |
| `InMemoryProjector` live modes `changes`, `poll`, `subscribe`; `executeLiveProjection`; `buildStream`; `startFrom` on `executeLive` | Three strategies for the same result; two die on the key-value store; `executeLiveProjection` has no user; `startFrom` is ignored by the live path | `changes` only |
| `Freshness.waited`, `notWaited`, `waitedByDefault`, `tierOf`, `Priority`, `Tier`, `FreshnessRecord` | Seven names for "a latency requirement in one of three tiers"; the waited/not-waited distinction serves one application's write path | `Freshness.of(tier \| duration)` and `Priority` |
| `Combine.sequential` / the `Sequential` segment; `Intent.stampGreaterThan`; three unproduced lint kinds; `SmartTags.statements` (tests only); `CatchUp.withFreshness`; `Drain.countsOfUnit`; `ReadFreshness.settledUnits`, `describe`; `Process.provideBounded` | Unused in the library | Delete (todos T15, T36, T37, T39) |
| `ProjectorLease` options `heartbeatInterval`, `heartbeatTimeout` | Ignored on the shared-session path | One lease path (todo T40) |
| `ProjectorSetup.runGatedSetup` and `projector/Setup.runSetup`; `GatedSetupOptions`, `GatedSetupOutcome`, `SetupSpec`, `SetupOutcome`, `SetupReport` | Two gates and five result or option types | One gate (todo T40) |
| `BuiltRelationalProjector` members duplicated per builder: `execute`, `getCheckpoint`, `getLag`, `checkpointStream`, `getLastError`, `catchUp` | `getLag` is `head - checkpoint` (derivable); `getLastError` is a constant on one builder; `checkpointStream` and `getCheckpoint` are one `SubscriptionRef` | `{ run, step, status }` where `status` is a `SubscriptionRef` carrying checkpoint, phase and last error |
| Metrics that are created and never updated | `projector_lag` (three places), `subscriptionEventsTotal` | Delete |

## 9. Options with one value in practice

Options are interface too. These exist, and nothing in the repository sets them to anything but the default:

- `PostgresStoreOptions`: read the option list in module-map `04`; `live` and `migrate` are real (the serverless
  hosts set them), the cache sizes and poll intervals are not set by any test.
- `SqliteStoreOptions.tableName`: every test uses the default, and a second table in one database gets no indexes
  (`B6`), so the option does not work.
- `KVStoreOptions` role and writer-id options: documented as "must differ per instance", not enforced.
- `WorkerConfig.concurrency`: never read.
- `ContextReads` row budget: a module constant sized for one deployment.
- `FeedConfig`: nine fields whose defaults are documented by environment-variable names that no code reads.

Rule for the rebuild: an option exists when a test sets it to a non-default value.

## 10. Entry points

- `DisplayAlias` is exported from the root and from `./display-alias`.
- `sequenceCursor` is exported from three store entries and not from the root or `./kv`.
- `failureFields` and `failureMessage` (from `PostgresUtils.ts`) are root exports.
- `CurrentUser`, `CurrentUserTag`, `SyncAuthDenied`, `SyncAuthMiddleware`: application auth on the root.
- `./projector/testing` is a published entry that connects to a database.
- 116 `export`s reach no entry point. An `export` that is not public should not be an `export` unless a test
  needs it, and then a `/** @internal */` tag and an `internal/` path say so.

## 11. What to do with this

Nothing here needs a new wave. It changes the shape of todos that already exist:

| Todo | Add |
|---|---|
| T10 (chains) | One `add`, one `concat`; un-export the builder internals and the four free concat functions |
| T11 (registry) | Delete `defineGroups` typing and `grade`; un-export or delete the helper list in section 3 |
| T19, T28 (store service) | The 16-member shape of section 2: `query` with a decode option, `count`, one `head`, `recordSyncOutcome`, `syncProgress`; `getPendingLocalEvents` deleted; `advisory` leaves the filter |
| T12–T14 (sync) | One `Hub` port; batch-only submit; one declaration per wire shape; selectors as data |
| T29 (events) | One `parents` field; `syncedAt` and `persistedAt` off the node |
| T32–T35 (commands) | `.read` and `.require` only; three failure names; `version` optional |
| T39, T40 (projector runtime) | `{ run, step, status }`; one freshness constructor; one lease; one gate |
| T43–T45 (entry points) | Namespaces only from the projection packages; no symbol exported twice |

And one new todo, added to the plan as **T49**: an API report (a generated file listing every public declaration
per package, checked in, diffed in review) so the surface cannot grow back unnoticed, with a budget per package.
