# Tests, entry points and packaging

Scope: `packages/graph-eventstore/` (all paths below are relative to it unless they start with `/` or say "repo root"). The eight entry points (`src/index.ts` and seven others) export 355 + 4 + 7 + 9 + 15 + 5 + 113 + 17 symbols; `src/test/` holds 72 files (56 `*.test.ts`, 4 `*.test.types.ts`, 11 contract/fixture modules, 1 snapshot) with 439 static test call sites.
Nothing is published: `package.json:3` is `"private": true`, and `json-logic-effect` (a `workspace:*` dependency) is private too.
The contract suites run on Memory, SQLite and KV without any service; the Postgres ones need a live `localhost:5432` database `routelab` (user `postgres`, password `password`), and the `*.pg.test.ts` projector ones additionally need `PROJECTOR_IT=1`. No suite runs on all four stores with the same options: KV skips two suites, and four option flags (`contexts`, `sequences`, `parking`, plus the KV die-surface) switch cases off per store.

Counts and reachability in this file were computed from the source (TypeScript compiler API on the eight entry files, plus the import graph file). "Not verified" marks anything that would need a build or a run.

---

## Entry points

`tsup.config.ts:4-13` lists eight entry files: `src/index.ts`, `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `display-alias.ts`, `projector.ts`, `projector/testing.ts`. `src/projector/index.ts` is not an entry of its own; `projector.ts` is the single line `export * from "./projector/index.js"`.
The `exports` map in `package.json:70-112` names the same eight, as `.`, `./sqlite`, `./memory`, `./postgres`, `./kv`, `./display-alias`, `./projector`, `./projector/testing`, plus `./package.json`.

### `graph-eventstore` (`src/index.ts`, 170 lines, 355 exported symbols)

Types and values with the same name count once. `export *` lines pull every export of the module (no filtering). Line numbers are the `from` line in `index.ts`.

| index.ts line | Source module | Exported symbols |
|---|---|---|
| 1 | `CmdRegistry.ts` (`export *`, 10) | `CommandRegistry`, types `PreconditionMetadata`, `PreconditionDescription`, `UserScopedPreconditionDescription`, `BoundPrecondition`, `BoundUserScopedPrecondition`, `AnyBoundPrecondition`, `MaterializedContext`, `CombinedContext`, `PreconditionsBinder` |
| 2 | `DomainPrecondition.ts` (2 of 12 named) | `PreconditionViolated`, type `PreconditionOutcome` |
| 10 | `CommandBuilder.ts` (6) | types `CommandDefinition`, `CommandDomainError`, `CommandInfrastructureError`, `CommandHandlerDefect`, `PreconditionErrorInfo`; class `PreconditionViolationError` |
| 11 | `EventRegistry.ts` (`export *`, 39) | `EventRegistry`, `EventTagSchema`, `backlinkTargets`, `isUnionBacklink`, `ghostTagOf`, `backlinkTagMismatch`, `isOptionalBacklink`, `createPathBuilder`, `extractPathSteps`, `deprecationOf`, `ensureEmittable`, `tagsReaching`, types `SealedEventRegistry`, `SchemaNoContext`, `OptionalBacklink`, `UnwrapBacklinkTarget`, `BacklinkTargetTags`, `WritePayloadSchema`, `WritePayloadEncoded`, `RequiredBacklinkKeys`, `OptionalBacklinkKeys`, `GetFlattenedTransitive`, `GetFlattenedTransitiveAsTuple`, `CausalNode`, `GetNestedTransitive`, `HistoryGrade`, `GroupMetadata`, `PathStep`, `CommutativityRule`, `PathTerminal`, `AnyPathTerminal`, `PathBuilder`, `TypedCommutativityRule`, `AnyTypedCommutativityRule`, `RuleFn`, `CommutesOption`, `DeprecationInfo`, `EmittableTag`, `RegistryEventUnion` |
| 18 | `BacklinkMigration.ts` (5 of ~14) | `backlinkMigrationsOf`, types `BacklinkMigrationSpec`, `ClosureBacklinks`, `ClosureNode`, `ClosureNodeSingle` |
| 26 | `EventHash.ts` (6 of ~13) | `EventIdSchema`, `EventIdString`, `canonicalStringify`, `hashCanonical`, `hashEvent`, type `EventId` |
| 27 | `LineageEventFilter.ts` (`export *`, 10) | `makeLineageEventFilter`, `isPinned`, `pinnedFilters`, types `LineageEventFilter`, `AdvisoryRead`, `OccurredAtWindow`, `GetLineageUnion`, `GetLineageRecord`, `ExtractFilterTag`, `TagsFromFilters` |
| 28 | `FilterMatch.ts` (`export *`, 5) | `windowContains`, `matchesPayload`, `filterMatcher`, types `MatchableEvent`, `FilterMatcher` |
| 29 | `DisplayAlias.ts` (`export *`, 5) | `ALIAS_MAX_LENGTH`, `ALIAS_DEFAULT_LENGTH`, `displayAlias`, `isDisplayAlias`, `allocateAlias` |
| 30 | `Cursor.ts` (4 of ~12) | `CursorToken`, types `Delivered`, `SubscribeFrom`, `SubscribeOptions` |
| 32 | `DraftEventChain.ts` (`export *`, 18) | `DraftEventChain` (class and namespace), `ChainExecutionError`, `concatChains`, `concatAllChains`, `concatAllScopedChains`, `namedIdsOfChains`, `nodeRef`, `inputSlot`, `isNodeRef`, `isInputSlot`, types `NodeRef`, `InputSlot`, `BacklinkValue`, `ChainBacklinks`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext`, `ChainTypeError` |
| 33 | `GraphEventStoreClient.ts` (`export *`, 42) | services `EventStore`, `EventStoreReader`, `EventStoreWriter`; `projectLayer`, `makeGetByIdAndTag`, `SequenceNumberSchema`, `DeletionRefusalReason`; error classes `MissingCausalParent`, `InvalidBacklinkTag`, `CycleDetected`, `PersistedStorageError`, `EventDeletionRefused`, `OptimisticLockError`, `EventStoreSchemaPendingError`, `EventNotFoundError`, `EventTagMismatchError`, `StoredPayloadUndecodable`, `UndecodableEvent`, `ContentAddressMismatch`, `CommutativityViolationError`, `DeprecatedEventEmitted`, `BacklinkMigrationError`; types `SequenceNumber`, `AppendResult`, `DraftRegistryEventUnionWithNow`, `ParkedEvent`, `ScopeSelector`, `ScopeProgressRequest`, `ScopeProgress`, `ScopeProgressResult`, `UndecodableReason`, `OnUndecodable`, `ReadOptions`, `EncodedEventNode`, `RangeItem`, `RangeRead`, `RangeReadOptions`, `UnregisteredTagCount`, `ReplicationResult`, `AnyEmittableEvent`, `GraphStoreError`, `LocalTagStats` |
| 34 | `PendingChains.ts` (`export *`, 5) | `takeWithinBudget`, `chainBounds`, `selectPendingChains`, types `ChainBounds`, `PendingChainsOptions` |
| 35 | `LocalOnly.ts` (2) | `resolveLocalOnlyTags`, type `LocalOnlyOptions` |
| 41 | `GraphNode.ts` (4 of ~10) | types `DistributedEventIdBrand`, `EventIdBrand`, `LiveEventNode`, `LiveEventNodeSingle` |
| 42 | `InMemoryProjector.ts` (`export *`, 5) | `InMemoryProjector`, `InMemoryProjectorBuilder`, `executeLiveProjection`, types `LiveStrategy`, `BuiltInMemoryProjector` |
| 43 | `ProjectorLease.ts` (`export *`, 4) | `ProjectorLeaseLostError`, `withProjectorLease`, `runWhileLeased`, type `ProjectorLeaseOptions` |
| 44-45 | `LeaseSession.ts` (4) | `LeaseSession`, `leaseSessionLayer` (alias of `layer`), types `LeaseHandle`, `LeaseSessionOptions` |
| 46 | `ProjectorSetup.ts` (`export *`, 8) | `projectorSetupHash`, `readSetupRecord`, `lockForSetup`, `recordSetup`, `runGatedSetup`, types `SetupRecord`, `GatedSetupOptions`, `GatedSetupOutcome` |
| 47 | `ProjectorTrace.ts` (`export *`, 7) | `trace`, `makeProjectorTraceLogger`, `renderMermaidSequenceDiagram`, types `Lane`, `TraceEventData`, `TraceEvent`, `ProjectorTraceLoggerResult` |
| 48 | `RelationalProjector.ts` (`export *`, 12) | `RelationalProjector`, `RelationalProjectorBuilder`, `FreeRelationalProjector`, `FreeRelationalProjectorBuilder`, types `ProjectorLastError`, `BuiltRelationalProjector`, `SchemaSqlClient`, `WithSchemaTransaction`, `SetupIdentity`, `WideEventContextFn`, `FreeHandlerContext`, `FreeStep` |
| 49 | `TransientError.ts` (`export *`, 12) | `isTransientError`, `isTransientCause`, `transientCode`, `transientRetrySchedule`, `retryTransient`, `isConflictError`, `isLockTimeoutError`, `conflictRetrySchedule`, `isRetriedConflict`, `retryConflicts`, types `RetryTransientOptions`, `RetryConflictsOptions` |
| 50 | `PostgresUtils.ts` (2 of 8) | `failureFields`, `failureMessage` |
| 63 | `ReplicationStream.ts` (9; `constant` and `define` renamed) | `ReplicationStreamDescriptor`, `constantReplicationStream`, `defineReplicationStream`, `deriveSeedKey`, `deriveStreamKey`, `isUnfiltered`, `seedOf`, types `StreamKey`, `StreamSeed` |
| 80 | `Replicator.ts` (15) | `makeReplicator`, `RemoteSource`, `Replicator`, `ReplicationDenied`, `ReplicationIntegrityError`, `ReplicationStorageError`, `ReplicationUnavailable`, `ReplicationUnsupported`, types `FetchByFilterResult`, `RemoteCounts`, `RemoteSourceService`, `ReplicationError`, `ReplicationPlan`, `ReplicatorService`, `RunStats` |
| 102 | `StreamState.ts` (19) | `emptyStreamState`, `isCold`, `isFresh`, `makeKVStreamStateStore`, `makeMemoryStreamStateStore`, `oldestSeedConvergedAt`, `recordedCounts`, `RUN_HISTORY_LIMIT`, `scopeConvergedAt`, `unconfirmedSeeds`, `SeedWatermarkSchema`, `RunRecordSchema`, `StreamStateSchema`, `StreamStateStore`, types `ScopeState`, `SeedWatermark`, `RunRecord`, `StreamState`, `StreamStateStoreService` |
| 105 | `SyncProtocol.ts` (`export *`, 37) | error classes `ChainValidationError`, `MissingParentError`, `BacklinkTagMismatchError`, `PendingDependencyError`, `DuplicateChainError`, `SyncPersistenceError`, `AuthorizationError`, `EventNotFoundInRemoteError`, `BatchTooLargeError`, `ChainTooLargeError`; `SyncErrorSchema`, `SYNC_MAX_BATCH_BYTES`, `encodedChainBytes`, `encodedBatchBytes`, `splitByBytes`, `SubmitChainRequestSchema`, `AuthzMetadataSchema`, `SubmitBatchRequestSchema`, `ChainAckSchema`, `ChainResultSchema`, `SubmitBatchResponseSchema`, `FetchEventRequestSchema`, `FetchEventResponseSchema`, `chainValidationError`, `missingParentError`, `syncPersistenceError`, namespace `SyncProtocol`; types `SyncError`, `SizedChain`, `SubmitChainRequest`, `AuthzMetadata`, `SubmitBatchRequest`, `ChainAck`, `ChainResult`, `SubmitBatchResponse`, `FetchEventRequest`, `FetchEventResponse` |
| 106-107 | `SyncServer.ts` (6) | `SyncGatekeeper`, `SyncServer`, `SyncServerLive`, types `GateReadableNode`, `SyncCallerGate`, `SyncServerService` |
| 110 | `SyncRpc.ts` (`export *`, 5) | `RPC_PROTOCOL_HEADER`, `RPC_PROTOCOL_EFFECT4`, `LineageEventFilterWireSchema`, `FetchByFilterResponseSchema`, `EventSyncRpcs` |
| 116 | `SyncRpcMiddleware.ts` (4) | `CurrentUser`, `CurrentUserTag`, `SyncAuthDenied`, `SyncAuthMiddleware` |
| 117 | `SyncRpcServer.ts` (2) | `EventSyncHandlers`, `SyncMaxBatchBytes` |
| 120 | `EventChain.ts` (3) | `ChainId`, `EventChainSchema`, type `EventChain` |
| 135, 147 | `SyncClient.ts` (21) | `defaultWorkerConfig`, `drainPending`, `Fetcher`, `initialSyncHealth`, `pushOnce`, `Sender`, `submitWithinBytes`, `SubmitTransportError`, `SyncWorker`, `SyncWorkerLive`, `Transport`, types `DrainResult`, `DrainStop`, `PushBudget`, `PushCycle`, `RemoteEventFetcher`, `RemoteEventSender`, `SyncHealth`, `SyncTransport`, `SyncWorkerService`, `WorkerConfig` |
| 160, 170 | `PushScheduler.ts` (17) | `PushScheduler`, `PushSchedulerLive`, `allPending`, `allWindow`, `between`, `defaultPushSchedulerConfig`, `defaultPushSettings`, `olderThan`, `since`, types `PushBatch`, `PushSchedulerConfig`, `PushSchedulerService`, `PushSelector`, `PushSettings`, `PushTier`, `PushWindow`, `StandingScope` |

Not exported from the root (but present in `src/`): the three store layers (`memory`, `sqlite`, `postgres`, `kv` entries), `Cursor.sequenceCursor`/`encodeCursor`/`decodeCursor`, `EventHash.toWireEventId`/`fromWireEventId`/`toWireBacklinks`/`toWireEventIds`, `Uuid7`, `Commutativity`, `ContextReads`, `EventDeletion`, `LiveEventNodeBuilder`, `DdlHash`, `GraphNode.makeGhost`, `LineageEventFilter` internals. `toWireEventId` is what a transport author needs to turn an `EventIdBrand` into the wire `EventId`; tests import it from `../EventHash.js` (`backlinkTagContract.ts:5`, `registryEvolutionFixtures.ts:10`), a consumer cannot.

### `graph-eventstore/memory` (`src/memory.ts`, 7 lines, 4 symbols)

| Symbol | Source module |
|---|---|
| `InMemoryStoreLayer`, `InMemoryReaderLayer`, `InMemoryWriterLayer` | `GraphEventStoreClientMemory.ts` |
| `sequenceCursor` | `Cursor.ts` |

### `graph-eventstore/sqlite` (`src/sqlite.ts`, 10 lines, 7 symbols)

| Symbol | Source module |
|---|---|
| `SqliteStoreLayer`, `SqliteStoreLayerWith`, `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `toLiveEventNode`, type `SqliteStoreOptions` | `GraphEventStoreClientSqlite.ts` |
| `sequenceCursor` | `Cursor.ts` |

`GraphEventStoreClientSqlite.ts:2183` also defines `liveNodesCreatedTotal` but `sqlite.ts` does not export it (`postgres.ts` exports the Postgres one).

### `graph-eventstore/postgres` (`src/postgres.ts`, 13 lines, 9 symbols)

| Symbol | Source module |
|---|---|
| `PostgresStoreLayer`, `PostgresReaderLayer`, `PostgresWriterLayer`, `liveNodesCreatedTotal`, `decodeLiveEventNode`, `toLiveEventNode`, type `PostgresStoreOptions` | `GraphEventStoreClientPostgres.ts` |
| `describeSqlError` | `PostgresUtils.ts` |
| `sequenceCursor` | `Cursor.ts` |

### `graph-eventstore/kv` (`src/kv.ts`, 20 lines, 15 symbols)

| Symbol | Source module |
|---|---|
| `KVStoreLayer`, `KVReaderLayer`, `KVWriterLayer`, `makeKVEventStore` (alias of `make`) | `GraphEventStoreClientKV.ts` |
| `ListenableKeyValueStore`, type `ListenableKV` | `ListenableKeyValueStore.ts` |
| `makeMemoryListenableKV`, `MemoryListenableKVLayer`, `ListenableKVLayerFrom` | `ListenableKeyValueStoreMemory.ts` |
| `StoreCallLabel`, `UNLABELLED`, `resolveCallLabel`, `withStoreCallLabel`, types `KVStoreMetric`, `KVStoreOp` | `KVStoreMetrics.ts` |

`kv.ts` does not export `sequenceCursor` (the other three store entries do); the KV store uses a different cursor envelope (`Cursor.ts` `KVEnvelope`).

### `graph-eventstore/display-alias` (`src/display-alias.ts`, 1 line, 5 symbols)

`export * from "./DisplayAlias.js"`: `ALIAS_MAX_LENGTH`, `ALIAS_DEFAULT_LENGTH`, `displayAlias`, `isDisplayAlias`, `allocateAlias`. `DisplayAlias.ts` imports nothing, so this entry loads no dependency at all.

### `graph-eventstore/projector` (`src/projector.ts` re-exporting `src/projector/index.ts`, 94 lines, 113 top-level names)

The 113 names include 23 `export * as <Name>` namespaces; the symbols inside those namespaces are not counted (counts of top-level `export` lines in the module: `CatchUp` 17, `Drain` 21, `Process` 2, `Catalog` 10, `Checkpoint` 14, `Combine` 16, `Declaration` 23, `Diff` 7, `Emit` 18, `Feed` 25, `Freshness` 13, `TieredSemaphore` 2, `Consumer` 12, `Intent` 31, `Lint` 5, `Lookup` 6, `Metadata` 8, `ReadFreshness` 15, `Rows` 11, `Runtime` 13, `Setup` 10, `SmartTags` 5, `Undecodable` 13).

| index.ts line | Source module | Exported names |
|---|---|---|
| 11-12 | `Builder.ts` | `Projector`, `ProjectorBuilder`, type `ProjectorHandler` |
| 13-14, 17 | `CatchUp.ts` | namespace `CatchUp`; `ApplyFailed`, `StepFailed`; types `CatchUpUnit`, `SetupReport`, `StepBound`, `StepOutcome` |
| 15, 16 | `Drain.ts`, `Process.ts` | namespaces `Drain`, `Process` |
| 18, 19, 20-21 | `Catalog.ts`, `Checkpoint.ts`, `Combine.ts` | namespaces `Catalog`, `Checkpoint`, `Combine`; types `Batch`, `BatchItem`, `Segment`, `TableIntents` |
| 22 | `Ddl.ts` | `ddl`, `DdlText` |
| 23-31 | `Declaration.ts` | namespace `Declaration`; types `ColumnModel`, `EnumModel`, `IndexModel`, `ProjectorDeclaration`, `TableModel`, `ViewModel` |
| 32-34 | `Diff.ts` | namespace `Diff`; type `DdlPlan`, `Step`; class `DeclarationDriftError` |
| 35, 54-55 | `Emit.ts` | namespace `Emit`; types `Carrier`, `EmitOptions`, `Rendered`, `StatementResult`; class `EmitError` |
| 36-46 | `Feed.ts` | namespace `Feed`; `EventFeed`; types `ConsumerMode`, `ConsumerSettings`, `FeedConfig`, `FeedItem`, `FeedStats`, `FeedTake`, `WindowState` |
| 47-49 | `Freshness.ts` | `Freshness`, `FreshnessRecord`, `Priority`, `Tier`, type `FreshnessRequirement` (alias of `Freshness` type), namespace `Freshnesses` |
| 50 | `TieredSemaphore.ts` | namespace `TieredSemaphore` |
| 51-53 | `Consumer.ts` | namespace `Consumer`; `BatchPermits`; type `FeedConsumer` |
| 56-58 | `Intent.ts` | namespace `Intent`; `del`, `delta`, `insert`, `raw`, `restate`, `stamp`, `undo`, `upsert`; types `Key`, `Stamp` |
| 59, 62 | `Lint.ts` | namespace `Lint`; type `Diagnostic` |
| 60-61 | `Lookup.ts` | namespace `Lookup`; types `AnyEvent`, `Row` |
| 63-64 | `Metadata.ts` | namespace `Metadata`; types `CatalogStats`, `DeclarationView`, `LeaseView`, `ProjectorMetadata` |
| 65-66 | `Parse.ts` | `DdlParseError`, `parseDeclaration`, type `ParsedStatement` |
| 67-75 | `ReadFreshness.ts` | namespace `ReadFreshnesses`; `ReadFreshness`; types `EnsureReport`, `ReadRequirement` (alias of `FreshnessRequirement`), `Placement`, `ReadFreshnessShape`, `UnitFreshness` |
| 76-77 | `Rows.ts` | namespace `Rows`; types `Ewkt`, `Intents`, `RowsShape`, `RowsSource`, `TableRows`, `Untyped` |
| 78-90 | `Runtime.ts` | namespace `Runtime`; `DeclarationError`, `ProjectorPoisonError`; types `BuiltRuntimeProjector`, `Handler`, `HandlerContext`, `HandlerSpec`, `RuntimePhase`, `RuntimeSpec`, `RuntimeStatus`, `LaneItem`, `Tenure` |
| 91-92 | `Setup.ts` | namespace `Setup`; types `Escape`, `Migration`, `SetupOutcome` |
| 93, 94 | `SmartTags.ts`, `Undecodable.ts` | namespaces `SmartTags`, `Undecodable` |

`projector/index.ts:1-10` is the header comment; it still says "exported as `graph-eventstore/projector`" and "(P0.3)... (P0.9)" plan-phase labels.

### `graph-eventstore/projector/testing` (`src/projector/testing.ts`, 337 lines, 17 symbols)

All defined in `testing.ts` itself: `enabled` (:18, `process.env["PROJECTOR_IT"] === "1"` evaluated at import), `SCHEMA_PREFIX` (:21, `"zz_projtest_"`), `layer` (:24, a `PgClient.layer` to `localhost:5432` database `routelab`, user `postgres`, password `"password"`, `maxConnections: 8`), `scratchName` (:39), `withScratchSchema` (:49), `rows` (:81), `diffSchemas` (:112), `memoryStore` (:191), `withProjector` (:200), `withStore` (:207), `withBuilt` (:229), `withOldProjector` (:270), and types `JsonRow`, `TableDiff`, `StoreContext`, `Harness`, `OldHarness`. It imports `@effect/sql-pg` as a value (`PgClient`), `InMemoryStoreLayer`, `Runtime`, `Emit.quoteIdent`.

### Exports

Symbols exported from more than one entry point (computed by name across the eight):

| Symbol | Entry points | Same implementation? |
|---|---|---|
| `ALIAS_MAX_LENGTH`, `ALIAS_DEFAULT_LENGTH`, `displayAlias`, `isDisplayAlias`, `allocateAlias` | `graph-eventstore` (via `export * from "./DisplayAlias.js"`, `index.ts:29`) and `graph-eventstore/display-alias` | Yes, one module |
| `sequenceCursor` | `memory`, `sqlite`, `postgres` (not `kv`, not root) | Yes, `Cursor.ts:56` |
| `toLiveEventNode` | `sqlite` (`GraphEventStoreClientSqlite.ts:2310`) and `postgres` (`GraphEventStoreClientPostgres.ts:3622`) | No: two different functions with one name |

No name is shared between `graph-eventstore` and `graph-eventstore/projector`. The `projector` entry reuses the type name `FreshnessRequirement` for two different things (`Freshness.ts` alias at `projector/index.ts:48` and the `ReadFreshness` one re-exported as `ReadRequirement` at :71).

### Source modules reachable from no entry point

Of 76 non-entry source modules:

- `projector/internal/ModelTable.ts` (227 lines): imported only by `test/projector/Combine.test.ts:15` and `test/projector/Emit.pg.test.ts` (the in-memory reference model of the intent algebra). Reachable from no entry point, even through types.
- `FineGrainedContext.ts` (36 lines): reached only by `import type` edges (from `ContextReads.ts`, `GraphEventStoreClient.ts` and the four stores). It ships only as types erased from the runtime bundles.

Modules reachable but with not one exported symbol on any entry point (used internally only): `Commutativity.ts`, `ContextReads.ts`, `DdlHash.ts`, `EventDeletion.ts`, `LiveEventNodeBuilder.ts`, `PostgresLiveDelivery.ts`, `Uuid7.ts` (plus the two above). `EventDeletion.ts` documents `deleteEvents` rules referred to by `deleteContract.ts:11`, but a consumer reaches it only through `EventStore.deleteEvents`.

### What each entry loads (value imports, followed through the import graph)

Runtime closure: type-only imports (`import type`, and `export type`) are cut. "Modules" is the number of source files in the closure.

| Entry | Modules | External packages loaded |
|---|---|---|
| `graph-eventstore` | 50 | `effect` (core, `/Array`, `/Order`, `/Schema`, `/rpc`, `/sql/SqlClient`, `/sql/SqlError`), `@noble/hashes/sha2.js`, `effect-wide-event`, `json-logic-js`, `pgsql-parser` |
| `memory` | 22 | `effect`, `effect/Schema`, `@noble/hashes/sha2.js`, `json-logic-js` |
| `sqlite` | 23 | `effect`, `effect/Schema`, `effect/sql/SqlClient`, `@noble/hashes/sha2.js`, `json-logic-js`, `json-logic-effect` |
| `postgres` | 20 | `effect` (+`/Array`, `/Clock`, `/Schema`, `/sql/SqlClient`, `/sql/SqlError`), `@effect/sql-pg`, `pg`, `@noble/hashes/sha2.js`, `json-logic-js`, `json-logic-effect` |
| `kv` | 24 | `effect`, `effect/Schema`, `@noble/hashes/sha2.js`, `json-logic-js` |
| `display-alias` | 2 | none |
| `projector` | 37 | `effect` (+`/Array`, `/Order`, `/sql/SqlClient`, `/sql/SqlError`), `@noble/hashes/sha2.js`, `effect-wide-event`, `pgsql-parser` |
| `projector/testing` | 46 | everything in `projector`, plus `@effect/sql-pg`, `effect/Schema`, `json-logic-js` (through the memory store) |

(Module counts follow value imports only; they come from a regex pass over the import statements, so treat them as approximate. The `postgres` entry reaches fewer modules (20) than `memory` (22) in this count; the reason was not investigated.)

What the root pulls that a memory-only consumer does not need (path found by following the graph):

- `pgsql-parser` (libpg_query compiled to WASM, loaded by `projector/Parse.ts:16`): `index.ts` -> `RelationalProjector.ts` -> `projector/Emit.ts` -> `projector/Declaration.ts` -> `projector/Parse.ts`.
- `effect-wide-event`: `index.ts` -> `RelationalProjector.ts`.
- `effect/rpc`: `index.ts` -> `SyncRpc.ts`, `SyncRpcMiddleware.ts`.
- `effect/sql` (`SqlClient`, `SqlError`): `index.ts` -> `ProjectorLease.ts`, `LeaseSession.ts`, `ProjectorSetup.ts`, `RelationalProjector.ts`, `PostgresUtils.ts`.
- 50 of the 76 source modules, including the whole classic projector stack, the sync server, the sync worker and the replication stack.
- The root does not reach `@effect/sql-pg`, `pg`, or `json-logic-effect` at runtime (`LineageEventFilter.ts:5` is `import type`), and does not reach any store implementation. The root's `.d.ts` does mention `json-logic-effect` types (`TypedRulesLogic`, `LineageEventFilter.ts:88,160`).
- Because `tsup` runs with `splitting: false` (`tsup.config.ts:16`) every entry is a self-contained bundle: the 22 to 50 modules each entry reaches are copied into that entry's output. Not verified by building.

### Dependencies in `package.json` and who loads them

| Dependency (section) | Imported (value) by | Loaded by entries |
|---|---|---|
| `effect` (peer `^4.0.0`; dev `4.1.1`) | 80+ modules, subpaths `effect`, `effect/Array`, `/Order`, `/Schema`, `/Clock`, `/rpc`, `/sql/SqlClient`, `/sql/SqlError`, `/sql/Statement` (type only, `projector/Intent.ts`) | all but `display-alias` |
| `@effect/sql-pg` (dependency, exact `4.1.1`) | `GraphEventStoreClientPostgres.ts`, `projector/testing.ts` (value); `PostgresLiveDelivery.ts` (type only) | `postgres`, `projector/testing` |
| `pg` (dependency `^8.16.3`) | `PostgresLiveDelivery.ts:49` (`import * as Pg from "pg"`) | `postgres` |
| `@noble/hashes` (dependency `^2.2.0`) | `EventHash.ts`, `DdlHash.ts` (`@noble/hashes/sha2.js`) | all but `display-alias` |
| `effect-wide-event` (dependency `^0.3.0`) | `RelationalProjector.ts`, `projector/Runtime.ts` | root, `projector`, `projector/testing` |
| `json-logic-effect` (dependency and devDependency, both `workspace:*`) | `GraphEventStoreClientPostgres.ts:38`, `GraphEventStoreClientSqlite.ts:23` (value); `LineageEventFilter.ts:5` (type) | `sqlite`, `postgres` (types in every `.d.ts` that mentions `LineageEventFilter`) |
| `json-logic-js` (dependency `^2.0.5`; `@types/json-logic-js` dev) | `FilterMatch.ts:4` | root, `memory`, `sqlite`, `postgres`, `kv`, `projector/testing` |
| `pgsql-parser` (dependency `^18.2.8`) | `projector/Parse.ts:16` | root, `projector`, `projector/testing` |
| `@effect/sql-sqlite-node` (dev `4.1.1`) | tests only: `backlinkTag.test.ts`, `unionCommutativity.test.ts`, `SqliteGraphEventStore.test.ts`, `registry-evolution.test.ts`, `projector/BackfillFailure.test.ts` | none (the SQLite store takes any `SqlClient`; the driver is the consumer's, and `package.json` does not say so) |
| `@effect/vitest`, `vitest`, `fast-check`, `@types/pg`, `@types/node`, `tslib`, `tsup`, `typescript`, `@effect/language-service` (dev) | tooling and tests (`fast-check`: `projector/Combine.test.ts`, `Emit.pg.test.ts`, `Feed.test.ts`) | none |

An install of the package fetches `@effect/sql-pg`, `pg` and `pgsql-parser` for every consumer, including memory-only ones. `@effect/sql-pg` is exact-pinned inside `dependencies`, not a peer, so it brings its own `effect` peer into the consumer's tree.

### Leaks of internals and application concepts through entry points

- `graph-eventstore` exports Postgres-specific helpers from the root: `failureFields`, `failureMessage` (`PostgresUtils.ts`, `index.ts:50`), `LeaseSession`, `ProjectorLease*`, `ProjectorSetup`, `RelationalProjector` (all require `SqlClient`).
- Application concepts in the root surface: `CurrentUser`, `CurrentUserTag`, `SyncAuthDenied`, `SyncAuthMiddleware` (`index.ts:116`), `HistoryGrade` (`EventRegistry.ts`), `UserScopedPreconditionDescription`, `BoundUserScopedPrecondition` (`CmdRegistry.ts`).
- Internals on store entries: `toLiveEventNode` (`sqlite`, `postgres`), `decodeLiveEventNode` and `liveNodesCreatedTotal` (`postgres`), `UNLABELLED`, `resolveCallLabel` (`kv`), `toLiveEventNode` is exported twice with different bodies.
- `projector/testing` exports `layer`, a Postgres connection with a hard-coded database name, user and password (`testing.ts:24-31`), and `enabled`, which reads `process.env` at import. `projector/Runtime.ts:273` also reads `process.env["PROJECTOR_BATCH_SIZE"]` in library code.
- The `projector` entry exports 23 module namespaces wholesale (`export * as`), so every export of those modules (for example 31 in `Intent`, 25 in `Feed`) is public surface; the README says these are "present, works for us, not yet a public API promise" (`README.md`, "Limits and status").

---

## Packaging

### `package.json` (`packages/graph-eventstore/package.json`, 113 lines)

| Field | Value |
|---|---|
| `name`, `version`, `private` | `graph-eventstore`, `0.1.0`, `true` (:2-4) |
| `type` | `module` |
| `license` | `MIT` |
| `repository.url`, `homepage`, `bugs` | contain the placeholder `OWNER`: `git+https://github.com/hzmmohamed/graph-eventstore.git` (:10), `https://github.com/hzmmohamed/graph-eventstore/tree/main/packages/graph-eventstore#readme` (:13), `https://github.com/hzmmohamed/graph-eventstore/issues` (:14) |
| `files` | `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` |
| `sideEffects` | `false` |
| `main`, `types` | `./dist/index.js`, `./dist/index.d.ts` |
| `exports` | eight subpaths, each `{ types: ./dist/<x>.d.ts, import: ./dist/<x>.js, require: ./dist/<x>.cjs }`; `./projector/testing` maps to `./dist/projector/testing.*`; plus `./package.json` |
| `peerDependencies` | `effect: ^4.0.0` |
| `dependencies` | `@effect/sql-pg 4.1.1`, `@noble/hashes ^2.2.0`, `effect-wide-event ^0.3.0`, `json-logic-effect workspace:*`, `json-logic-js ^2.0.5`, `pg ^8.16.3`, `pgsql-parser ^18.2.8` |
| `devDependencies` | `@effect/language-service 0.87.5`, `@effect/sql-sqlite-node 4.1.1`, `@effect/vitest 4.1.1`, `@types/json-logic-js`, `@types/pg`, `effect 4.1.1`, `fast-check`, `json-logic-effect workspace:*` (again), `tslib`, `tsup`, `typescript ^5.9.3`, `vitest ^5.0.5`, `@types/node ^24` |
| scripts | `build` `tsup`; `clean` (removes `.turbo`, `node_modules`, `dist`); `dev` `tsup --watch`; `lint` `oxlint .`; `lint:fix`; `test` `vitest run`; `test:watch`; `typecheck` `tsgo --noEmit --checkers 2 --declaration false --declarationMap false` |
| absent | `engines`, `prepublishOnly`/`prepack`, `typesVersions`, `publishConfig`, a script that checks `examples/`, a script that starts Postgres |

Repo root (`/home/hfahmi/work/oss/graph-eventstore/package.json`): `private: true`, `packageManager: pnpm@12.16.0`, scripts `build`/`test`/`typecheck` as `pnpm -r ...` and `lint` as `oxlint .`; devDependencies `@typescript/native-preview 7.0.0-dev.20260707.2` (provides `tsgo`), `oxlint`, `typescript`. `pnpm-workspace.yaml`: `packages: [packages/*]` and `allowBuilds: { esbuild: true, better-sqlite3: true }`. Root `README.md` (7 lines) names the two packages and says "Extracted from the RouteLab monorepo on 2026-12-10". There is no CI file and no `.github` directory. `.gitignore`: `node_modules`, `dist`, `build`, `.tsbuildinfo`, `*.log`, `.turbo`. The package also has `.oxlintrc.json` (not read).

`examples/library-loans.ts` (165 lines, read in full): an in-memory walkthrough of a library-loans domain: `EventRegistry` with four events, one `CommandRegistry` precondition (`Book is available`) that reads the `BookLoaned` events tracing to the book, `LoanBook` command, a `DraftEventChain` seed, one loan accepted and a second rejected, then a lineage query. It imports `../src/*.js`, not the package. The run command in its header and in `README.md` is `pnpm exec tsx examples/library-loans.ts`, but `tsx` is not in this package's dependencies (`node_modules/.bin` has no `tsx`; only `json-logic-effect` lists it). Two `as any` casts at :96. `examples.tsconfig.json` type-checks it, but no script uses that config.

### Build (`tsup.config.ts`, 20 lines)

`defineConfig` over eight entries, `format: ["cjs", "esm"]`, `dts: true`, `sourcemap: true`, `clean: true`, `splitting: false`, then `...options` (CLI flags override). Consequences:

- Output names follow `package.json` `type: module`: `.js` for ESM and `.cjs` for CJS. With several entries in two directories, tsup keeps the `src` layout, giving `dist/projector/testing.js` (as `exports` expects) and `dist/projector.js` (the `projector.ts` file). Not verified by running.
- `dts: true` emits declaration files with the TypeScript compiler (5.9), not `tsgo`. For `type: module` packages tsup writes `.d.ts` (for ESM) and `.d.cts` (for CJS); `exports` points both `import` and `require` at `.d.ts`. Not verified.
- `splitting: false`: every entry is self-contained. The `EventStore` service is `Context.Service<...>("EventStore")` (`GraphEventStoreClient.ts:556,1064`), keyed by the string `"EventStore"`, so a layer built from the `memory` bundle satisfies a `yield* EventStore` made with the root bundle. Class identity (`instanceof` on error classes, `Metric.counter` objects such as `liveNodesCreatedTotal`) is per bundle. Not verified.
- Dependencies are external (tsup default), so `dist/*.cjs` contains `require("json-logic-effect")` (value import in `sqlite` and `postgres`). `json-logic-effect/package.json` has `exports["."] = { types, import }` only, no `require` or `default` condition, so a CJS `require` of it fails with `ERR_PACKAGE_PATH_NOT_EXPORTED` even if it were published. Not verified by running.
- Source maps are written but `src` is not in `files`.

### TypeScript (`tsconfig.json`, 45 lines; `examples.tsconfig.json`, 9 lines)

`tsconfig.json` options that matter: `strict: true`, `exactOptionalPropertyTypes: false`, `noUncheckedIndexedAccess: false` (tests use `!` on array reads anyway), `noUnusedLocals`/`noUnusedParameters: false`, `noImplicitReturns: false`, `moduleResolution`/`module: NodeNext`, `target: ES2022`, `lib: ["ES2022","DOM","DOM.Iterable"]` (DOM types are in scope in a library with no DOM code), `types: ["node"]`, `isolatedModules`, `declaration` and `declarationMap` true, `incremental` with `tsBuildInfoFile .tsbuildinfo/src.tsbuildinfo`, `outDir build/src`, `rootDir src`, `emitDecoratorMetadata` and `experimentalDecorators` true (no decorator found in `src`), `skipLibCheck: true`, `noEmitOnError: false`, plugin `@effect/language-service`. `include` is `src/**/*` plus `src/test/PostgresGraphEventStore.test.ts` (redundant). So `typecheck` covers the library, all tests and the `*.test.types.ts` files, not `examples/`.
`examples.tsconfig.json` extends it with `include: [examples/**/*, src/**/*]`, `exclude` containing `src/test`, `noEmit`, `rootDir: "."`; no script runs it.

### Vitest (`vitest.config.ts`, 11 lines)

`globals: true`, `environment: "node"`, `include: ["./src/test/*.test.ts", "./src/test/projector/*.test.ts"]`, `exclude` of the two `*.test.types.ts` globs (redundant: those names do not match `*.test.ts`), `fileParallelism: false` (test files run one after another; the Postgres files share one database `routelab`). No `setupFiles`, no timeout, no coverage, no globalSetup that starts Postgres. `src/test/projector/__snapshots__/Emit.test.ts.snap` is the only snapshot.

### `CHANGELOG.md` and `LICENSE`

`CHANGELOG.md` (44 lines): one entry `[0.1.0] — Unreleased`, "Not yet published to npm", then an "Added" list of the library's parts and "Known gaps before a real release" pointing to the README (workspace-only `json-logic-effect`, licence re-check on `effect-wide-event`, no semver guarantees, "limited standalone test coverage"). `LICENSE` (21 lines): MIT, "Copyright (c) 2026 Transport for Cairo / RouteLab".

### What would break on `npm publish` today

1. `private: true` (`package.json:3`): `npm publish` and `pnpm publish` refuse.
2. `json-logic-effect: workspace:*` in both `dependencies` and `devDependencies`: the package is private, version `0.0.0`, not on npm; `pnpm publish` rewrites it to `0.0.0` and installs fail. Even built, its `exports` lack a `require` condition (see Build). `README.md` "Limits and status" and `CHANGELOG.md` list this.
3. `OWNER` placeholders in `repository.url`, `homepage`, `bugs`.
4. No `prepack` or `prepublishOnly`: `dist/` does not exist in the checkout; a publish without a prior `pnpm build` ships only README, CHANGELOG and LICENSE.
5. `exports.require.types` points at `.d.ts` while tsup, for a `type: module` package, writes `.d.cts` for the CJS build (not verified).
6. Dependency declarations: `@effect/sql-sqlite-node` (needed to use the SQLite store) is not declared even as an optional peer; `@effect/sql-pg` is exact-pinned in `dependencies`; `pg` and `pgsql-parser` are installed for memory-only consumers; `effect` is a peer `^4.0.0` while the dev copy is exactly `4.1.1`.
7. `effect-wide-event` licence unconfirmed (CHANGELOG, README), and it is a hard dependency of the root entry.
8. `README.md` instructs `pnpm exec tsx ...`; `tsx` is not installed here.
9. Tests and `projector/testing` carry the `routelab` database name and the password `password`; `README.md` "Limits and status" still describes the package as RouteLab-internal ("its test suite today runs inside RouteLab's monorepo").
10. The published name is undecided (README, last bullet of "Limits and status").
11. Sourcemaps point to unshipped `src`.

---

## Contract suites

A contract suite is an exported function `describeXContract(storeName, makeLayer, options?)` that calls `describe` and defines `it.effect`/`it.live` cases, each running `Effect.provide(makeLayer(registry))`. Each case provides a fresh layer, so every case starts on a fresh store (a new in-memory SQLite, KV or memory instance; Postgres empties its table when the layer builds). Layer factory types:

- `StoreLayerFactory = (registry: SealedEventRegistry) => Layer<EventStore, unknown>` (`queryWindowContract.ts:11`). The error channel is `unknown` so a SQLite layer can fail with `ConfigError`.
- `LocalOnlyStoreLayerFactory = (registry, options: LocalOnlyOptions) => Layer<EventStore | EventStoreReader, unknown>` (`localOnlyContract.ts:246`), also used by `deleteContract.ts`.

Each contract file defines its own small registry (`windowRegistry`, `advisoryRegistry`, `idsRegistry`, `encodedRegistry`, `localOnlyRegistry`, `subscribeRegistry`, `deleteRegistry`, `registry` in `unionCommutativityContract.ts` and `backlinkTagContract.ts`). Cases within one contract do not share state.

### `queryWindowContract.ts` (51 lines): `describeQueryWindowContract(storeName, makeLayer)`

One case: "queryStream and queryCount honour a half-open occurredAt window". Appends four `Tick` events at `T0 + n*1000` ms (n = 0..3), filter `occurredAt: { from: T0+1000, to: T0+3000 }`; expects payloads `[1, 2]` from `queryStream` and `2` from `queryCount` (the `from` bound is inclusive, `to` exclusive).

### `advisoryReadContract.ts` (141 lines): `describeAdvisoryReadContract(storeName, makeLayer)`

Registry `Account`, `Report` (backlink `account`), `Work` (backlink `assignee`). Uses `captureContext` and `append(..., { validatedAgainst: context })`.

1. "an advisory read sees the snapshot and doesn't conflict with a later match" (:77): context with an `advisory: { reason }` filter on `Report`; a report appended after the snapshot; the `Work` append succeeds.
2. "a pinned read of the same filter still conflicts" (:97): same without `advisory`; the append fails with `OptimisticLockError`.
3. "pinned and advisory together: only the pinned filter conflicts" (:112): a new report after the snapshot passes; a new `Work` after the snapshot (the pinned filter) fails with `OptimisticLockError`.

### `idsReadContract.ts` (143 lines): `describeIdsReadContract(storeName, makeLayer, options: { contexts: boolean })`

1. "reads exactly the ids, with the filter's lineage and predicate" (:77): ids `[a, c]` read exactly those with `queryStream` and `queryCount`; ids with `tracesTo` and a `==` predicate; `ids: []` reads nothing; per-filter in a two-filter read (`ids: [b]` plus a `Note` filter returns `b` and `x`).
2. Only when `options.contexts` is true (:107): "conflicts only when one of its ids is appended after the snapshot": an id known in advance through `hashEvent`; another item after the snapshot does not conflict; the listed id appended after the snapshot yields `OptimisticLockError`.

### `encodedReadContract.ts` (224 lines): `describeEncodedReadContract(storeName, makeLayer, options: { sequences: boolean })`

Registry whose `Item.count` is a string-encoded number with a decode counter (`CountedNumber`, module-level `decodes`, :21-35).

1. "returns queryStream's events, in its order, for the same filters" (:124): seven filter shapes (tag; `tracesTo`; payload predicate; `ids`; `occurredAt` window; two tags; empty ids); ids of `queryEncodedStream` equal the ids of `queryStream`, and the result sizes `[4, 3, 1, 2, 2, 5, 0]` (non-vacuous check).
2. "returns each payload as stored, with queryStream's metadata, decoding none" (:159): `encodedPayload` is `{name, count: "1"}` strings, metadata equal (id, tag, encodedBacklinks, sequenceNumber, occurredAt, persistedAt, syncedAt), and the decode counter did not move.
3. Only when `options.sequences` (:202): "honours queryStream's sequence bounds": `(max, from)` pairs `[third, undefined]`, `[undefined, second]`, `[third, second]` give equal ids and sizes `[3, 3, 2]`.

### `localOnlyContract.ts` (207 lines): `describeLocalOnlyContract(storeName, makeLayer: LocalOnlyStoreLayerFactory, options: { parking: boolean })`

Registry `Network`, `Item`, `Draft` (`Draft` is local-only). Uses an `InMemoryProjector` over `Draft` (:282).

1. "a local-only event is read, queried and folded, and never pending" (:338): `getById`, `queryStream` with `tracesTo`, the projector fold, `getPendingLocalEvents` and `getPendingChains("device-1")` list only network and item, `localStats` shows `Draft` as `{pending:0, uploaded:0, blocked:0, received:0, localOnly:1}`.
2. "marking synced ignores a local-only event" (:372).
3. "without the option the same event pends like any other" (:387).
4. Only when `options.parking` (:395): "is never parked and never counted in a scope's progress": `recordSyncFailure`, `getParkedEvents`, `scopeProgress([])` (these three exist only in the KV store).
5. "layer construction dies when an event backlinks a local-only tag" (:411): the layer exits with a defect containing `Submitted.draft -> Draft`.
6. "layer construction dies on a tag the registry does not define" (:421): defect message contains `Drafts`.

### `deleteContract.ts` (160 lines): `describeDeleteContract(storeName, makeLayer: LocalOnlyStoreLayerFactory)`

Registry `Network`, `Item`, `Fix`, `Draft` (local-only). Reason strings come from `EventDeletionRefused.refused[].reason` (`PENDING`, `HAS_DESCENDANTS`).

1. "deletes synced and local-only leaves; the rest reads as before" (:237): count 2; deleted ids not found (`EventNotFoundError`); the item's `id` and `ancestorClosure` unchanged; `localStats` adjusted; a retry with an unknown id returns 0.
2. "refuses a pending event and deletes nothing" (:269): refusal `[fix1:PENDING]`.
3. "refuses an event with a stored descendant, unless the descendant goes too" (:279): `HAS_DESCENDANTS`, transitive, then `[item, draft]` deletes 2.
4. "without the local-only option, an unsynced draft is pending" (:297).

### `subscribeContract.ts` (236 lines): `describeSubscribeContract(storeName, makeLayer)`

Registry `Login` and `Fix` (backlink `login`). All cases are `it.live` (real clock) and take with `Effect.timeout("3 seconds")`.

1. "beginning: backlog then arrivals, filtered by tag; attaches before return" (:78).
2. "the backlog puts parents first even when clocks disagree" (:91): login with an `occurredAt` a minute ahead still precedes its fix.
3. "now: arrivals only" (:103).
4. "a rewrite of an event already held is not delivered" (:116): `markEventsSynced` does not re-deliver.
5. "a filter's window applies to backlog and tail and never ends the stream" (:130).
6. "resuming from the last backlog cursor delivers only what came after" (:150).
7. "a cursor saved mid-backlog repeats, never skips" (:166): tolerated alternative, see the matrix notes.
8. "an unreadable cursor replays from the beginning" (:184).
9. "until: completes at the end of the backlog when the event is already held" (:199).
10. "until: completes when the named event arrives, even if it matches no filter" (:213).

### `unionCommutativityContract.ts` (452 lines): `describeUnionCommutativityContract(storeName, makeLayer)`

Registry built with `addBacklink` (a union `direction` and an optional `previousDirection` on `Scheduled`, with `migrate`), `addRules`, `Reassigned`, `Followed`, `Evidence` (`convergesTo`). `registry` is exported. The `run` helper provides `EventStoreReader` from `EventStore`. The header comment (`:1-7`) mentions route directions.

- union-path rules: "pass when both paths reach the same event" (:182); "fail when the paths reach different branches" (:193, exact `violations` array); "fail when the paths reach different events of one branch" (:215); "skip a rule whose optional backlink is absent, check it when present" (:228); "check a chain's own events against each other" (:245).
- union-target `addBacklink`: "old events derive the backlink on the right branch" (:268, uses `insertReplicatedEvent` of an event stored without the key and reads `immediateBacklinkIds`, `backlinks.direction.match`/`narrow`); "rules over the migrated backlink pass on the derived branch" (:296); "... fail on another branch" (:310).
- `addRules`: "checks rules over an added key on every branch" (:334).
- omitted added backlinks: "are derived for a stored event before its dependants' rules run" (:362); "are derived for an event appended in the same chain" (:386).
- `convergesTo`: "passes when both sides reach the same ancestor, by any path" (:420); "fails when the sides reach different ancestors" (:432).

13 cases. No option flags. The 13 cases include no store-specific allowance.

### `backlinkTagContract.ts` (252 lines): `describeBacklinkTagContract(storeName, makeLayer)`

Registry `Org`, `Assignment`, `Scheduled`, `Refused` (backlink `assignment: "Assignment"`), `UnionRefused` (`["Assignment","Scheduled"]`). The header comment (:1-8) tells a RouteLab incident of 2026-11-08 (`RespondentRefused.scheduledSurveyAssignment` held a `QuestionnaireSurveyScheduled` id).

- `append`: "refuses a backlink naming a real event of the wrong tag" (:302, error `InvalidBacklinkTag` with `eventTag`, `backlinkKey`, `actualTag`, `expectedTags`); "passes when the backlink names an event of the declared tag" (:327); "passes when the backlink names a union member's tag" (:342); "refuses a union backlink naming a tag outside the union" (:367); "skips a target this store doesn't have locally yet, rather than failing" (:386), a tolerated alternative (quoted in the notes).
- `insertReplicatedEvent`: "refuses a backlink naming a stored event of the wrong tag" (:418); "passes a backlink naming a stored event of the declared tag" (:438); "passes a backlink naming a union member's tag" (:454); "still refuses an absent parent as MissingCausalParent, not a tag mismatch" (:470).

9 cases.

### Fixtures

- `fixtures.ts` (69 lines): `stressRegistry` (:11, `Organization`, `Project`, `Trip`, `Survey`, `Validation`, `Post`, `Video`, `Comment` with a polymorphic parent `["Post","Video"]`), `TestSqlLayer` (:45, `PgClient.layer` to `localhost:5432`, database `routelab`, user `postgres`, password `Redacted.make("password")`, default pool size), `MainTestLayer` (:57, `PostgresStoreLayer(stressRegistry, { tableName: "test_events" })` over `TestSqlLayer`), `truncate` (:61, `DELETE FROM test_events`), `MemoryTestLayer` (:69, `() => InMemoryStoreLayer(stressRegistry)`). Importing this file imports `@effect/sql-pg` and the Postgres store module, even for the memory-only users (`CommandBuilder.test.ts`, `ContextReads.test.ts`); no connection is opened until a layer is built.
- `registryEvolutionFixtures.ts` (116 lines): `base` and `registry` (`NetworkCreated`, `RouteAdded`, `NoteWritten`, `TripObserved` gaining `network` (required, derived through the route), `originRoute` (optional, derived) and `note` (never derivable); `OldThing` deprecated for `NewThing`), `stored(tag, payload, backlinks)` that builds a stored record with the content hash, `seed` (inserts five old events with `insertReplicatedEvent`), `at` (`2026-01-01T00:00:00Z`), `brand`. Used by `registry-evolution.test.ts`, `backlinkTagContract.ts` and `unionCommutativityContract.ts`.

### Matrix: which store runs which contract

"runs (file:line)" is the registration call.

| Contract | Memory | SQLite | Postgres | KV |
|---|---|---|---|---|
| `queryWindow` (1 case) | runs (`MemoryGraphEventStore.test.ts:376`) | runs (`SqliteGraphEventStore.test.ts:51`) | runs (`PostgresGraphEventStore.test.ts:246`) | runs (`KVGraphEventStore.test.ts:1319`) |
| `subscribe` (10) | runs (`:378`) | runs (`:53`) | runs (`:248`) | runs (`:1329`) |
| `advisoryRead` (3) | runs (`:380`) | runs (`:55`) | runs (`:593`) | not run |
| `idsRead` (2) | runs, `contexts: true` (`:382`) | runs, `contexts: true` (`:57`) | runs, `contexts: true` (`:595`) | runs, `contexts: false` (`:1323`), conflict case off |
| `encodedRead` (3) | runs, `sequences: true` (`:386`) | runs, `sequences: true` (`:59`) | runs, `sequences: true` (`:599`) | runs, `sequences: false` (`:1706`), bounds case off |
| `localOnly` (6) | runs, `parking: false` (`:390`) | runs, `parking: false` (`:61`) | runs, `parking: false` (`:603`) | runs, `parking: true` (`:1712`), the only store that runs the parking case |
| `delete` (4) | runs (`:392`) | runs (`:70`) | runs (`:607`) | runs (`:1718`) |
| `unionCommutativity` (13) | runs (`unionCommutativity.test.ts:10`) | runs (`:16`) | runs twice (`PostgresGraphEventStore.test.ts:250`, and :258 on a pool of one connection) | runs (`unionCommutativity.test.ts:12`) |
| `backlinkTag` (9) | runs (`backlinkTag.test.ts:10`) | runs (`:16`) | runs (`PostgresGraphEventStore.test.ts:273`) | runs (`backlinkTag.test.ts:12`) |

Cases per store (static): Memory 1+10+3+2+3+5+4+13+9 = 50; SQLite 50; Postgres 50 + 13 for the second union run = 63; KV 1+10+0+1+2+6+4+13+9 = 46.

Per-store skips, flags and tolerated alternatives:

- KV does not run `advisoryRead` because KV's `captureContext` and `append({ validatedAgainst })` die by design: `GraphEventStoreClientKV.ts:1766` (`dieSeqUnsupported("append({ validatedAgainst })")`) and `:2162` (`captureContext: () => dieSeqUnsupported("captureContext")`). `KVGraphEventStore.test.ts:606-680` ("die surface") pins that those calls die with "does not support sequence-number semantics", plus `getLatestSequenceNumber`, `subscribeToLatestSequence`, `queryStream`/`queryCount` with sequence bounds. No contract states that "optimistic concurrency" is a store capability; the flags do.
- `idsRead` `contexts` and `encodedRead` `sequences` are `false` for KV only; the same two flags are `true` for the other three (`idsReadContract.ts:107`, `encodedReadContract.ts:202`).
- `localOnly` `parking`: `true` only for KV (`KVGraphEventStore.test.ts:1715`); Memory, SQLite and Postgres leave it `false` because `recordSyncFailure`, `getParkedEvents`, `unparkEvents` and `scopeProgress` `Effect.die` with "...is implemented only by the KV store" (`GraphEventStoreClientMemory.ts:1398-1404`, `GraphEventStoreClientSqlite.ts:1363-1370`, `GraphEventStoreClientPostgres.ts:2448-2455`). No test asserts those defects on the three stores.
- Tolerated alternatives, quoted:
  - `subscribeContract.ts:178-179`: `// Sequence stores resume at 2; the KV store may repeat 1. Never past 2.` then `expect(ns(resumed)[0]).toBeLessThanOrEqual(2)`. A store that returns 1 or 2 passes; the case cannot tell the two stores' behaviours apart.
  - `backlinkTagContract.ts:403-410`: `// Not a type mismatch to report on, and not a \`MissingCausalParent\` either ... so this either succeeds or fails for a reason that has nothing to do with the tag check.` with `if (Result.isFailure(result)) { expect(result.failure._tag).not.toBe("InvalidBacklinkTag") }` and `void ids`. The case passes on success and on any failure other than `InvalidBacklinkTag`, so it asserts nothing about whether an unseen external target is accepted.
  - `localOnlyContract.ts:411-419` and `:421-430`: assert only that the layer fails and that the defect message contains a substring (`Submitted.draft -> Draft`, `Drafts`). Message wording is part of the contract.
- Contracts compare a store with itself, not with another store: `encodedReadContract` compares `queryEncodedStream` to `queryStream` on the same store; no contract asserts that two stores return the same order or ids. The only cross-store comparison is `registry-evolution.test.ts:96` ("every store derives the same backlinks") over memory, KV and SQLite.
- Postgres never runs `registry-evolution.test.ts`; it has its own 3-case file (`PostgresRegistryEvolution.test.ts`).
- Postgres tests are not gated: they fail (connection refused) without a database. Only the `*.pg.test.ts` projector files are gated with `describe.skipIf(!enabled)`.

---

## Test files

Static case count = `it`/`it.effect`/`it.live`/`test` call sites (or the project's helper wrappers `nodeTest`, `commTest`, `storeTest`, `schedulerTest`); `describe*Contract(...)` registrations are listed separately. "Postgres: yes" means the file connects to `localhost:5432`, database `routelab`, user `postgres`, password `password` (`fixtures.ts:45-51`, `projector/testing.ts:24-31`) and is not gated; "PROJECTOR_IT" means `describe.skipIf(!enabled)` where `enabled` is `process.env["PROJECTOR_IT"] === "1"` (`projector/testing.ts:18`; `Feed.pg.test.ts:62` and `FeedLoad.pg.test.ts:59` read it directly).

### `src/test/` (36 files)

| File | Lines | Cases | Module(s) covered | Store / layers | Live Postgres | What it verifies |
|---|---|---|---|---|---|---|
| `backlinkTag.test.ts` | 18 | 0 (+3 contract registrations) | `GraphEventStoreClient{Memory,KV,Sqlite}.ts` backlink tag check | memory, KV (`makeMemoryListenableKV`), SQLite (`:memory:`) | no | Registers `describeBacklinkTagContract` for three stores (Postgres registers it in `PostgresGraphEventStore.test.ts:273`) |
| `CommandBuilder.test.ts` | 189 | 4 | `CmdRegistry.ts`, `CommandBuilder.ts` (`withUserData`, `UserDataSchema`) | `MemoryTestLayer` from `fixtures.ts` | no (imports `fixtures.ts`, which loads the Postgres module) | A command works with and without `UserDataSchema`/`withUserData`, and rejects invalid user data |
| `commutativity.test.ts` | 622 | 14 | `Commutativity.ts`, `EventRegistry.ts` path builder | `InMemoryStoreLayer(commutativityRegistry)` via `commTest` | no | Rules on `commutes` pass, fail, collect violations, narrow unions, resolve 3-hop paths, `convergesTo`, replicated parents and chain-internal violations; four type-builder checks |
| `ContextReads.test.ts` | 381 | 11 | `ContextReads.ts` (`contextReadKey`, `dedupeContextFilters`, `memoizeContextStream`, `readContext`), `CommandBuilder.ts` context reads | `MemoryTestLayer` | no | Equal filters share one read and one key; advisory vs pinned merge; the stream runs once; budget; conflicts per declarer |
| `Cursor.test.ts` | 54 | 5 | `Cursor.ts` | none | no | Cursor token round-trips for sequence and KV envelopes, unreadable decodes to None, `sequenceStart` resolves every `from` |
| `DisplayAlias.test.ts` | 83 | 7 | `DisplayAlias.ts` | none | no | Reference vectors, prefix property, length bounds 1..15, `allocateAlias` grows a collider and fails when full |
| `DistributedSync.test.ts` | 839 | 16 | `SyncServer.ts`, `SyncProtocol.ts`, `GraphEventStoreClientMemory.ts` | `Layer.fresh(SyncServerLive)` over `InMemoryStoreLayer(testRegistry)`, one node per test (`nodeTest`) | no | Fetch, replicate, bidirectional sync, batch processing, hash mismatch and duplicate-chain rejection, wrong-tag backlink refusal, idempotent replication. The comment at :61 says "fresh in-memory SQLite store"; the layer is the memory store |
| `DraftEventChain.test.ts` | 205 | 12 | `DraftEventChain.ts` (`concat`, `concatAll`, `concatAllScoped`, `compose`, `namedIdsOfChains`) | `InMemoryStoreLayer` | no | Runtime backstops of the chain composition rules, and that a `concatAll` batch yields the ids of appending separately |
| `EventHash.test.ts` | 127 | 8 | `EventHash.ts` | none | no | `canonicalStringify` (undefined omitted, null kept, key order insensitive) and `hashEvent` survives transport (optionals, nested undefined, whole-ms `occurredAt`) |
| `FailureFields.test.ts` | 94 | 3 | `PostgresUtils.ts` (`failureFields`) | none | no | Server message and SQLSTATE under a bare `SqlError`, cause chains, long statement cut, defects |
| `FilterMatch.test.ts` | 107 | 5 | `FilterMatch.ts` | none | no | Half-open windows, per-filter pairing of window and predicate, pooled lineage, `admitsWithoutPayload`, ids matching |
| `golden-hashes.test.ts` | 230 | 3 | `EventHash.ts`, `EventRegistry.ts` payload encoding, memory store | `InMemoryStoreLayer` | no | Pinned event ids "computed on Effect 3.21 (2026-10-28)" for encoded payload features; the memory store mints the same ids |
| `InMemoryProjector.test.ts` | 102 | 3 | `InMemoryProjector.ts` | `KVStoreLayer` over `makeMemoryListenableKV` | no | `execute` folds history; `executeLive` in changes mode re-projects on append and ignores sync bookkeeping |
| `KVGraphEventStore.test.ts` | 1720 | 47 (about 52 at run time: the labelled `storeTest` at :608 runs 6 times) + 6 contract registrations | `GraphEventStoreClientKV.ts` | `KVStoreLayer` over `makeMemoryListenableKV` | no | Append and `getById`, convergence of identical chains, queries and index freshness, cross-instance freshness, pending chains and scoped selection with parking and budgets, `insertReplicatedEvent` closure, `scopeProgress`, writer stamps, subscribe across runtimes, the die surface, the tag index vs a full scan. One micro-benchmark (:1627) is off unless `KV_INDEX_BENCH` is set |
| `KVStoreMetrics.test.ts` | 207 | 7 | `KVStoreMetrics.ts`, KV store `onMetric` hook | `KVStoreLayer` over memory KV | no | Label resolution (explicit label, span name, `UNLABELLED`), `scanned`/`hits`/emitted counts per operation |
| `ListenableKeyValueStore.test.ts` | 56 | 5 | `ListenableKeyValueStoreMemory.ts` | none | no | `get`/`set`/`remove`/`getAllKeys`/`listen` and two handles on one instance |
| `MemoryGraphEventStore.test.ts` | 392 | 10 + 7 contract registrations | `GraphEventStoreClientMemory.ts` | `InMemoryStoreLayer` via `storeTest` | no | Append/query/`getById`, lineage filtering and isolation, pending/synced bookkeeping, `insertReplicatedEvent`, optimistic lock conflict |
| `PostgresBatchedLookup.test.ts` | 154 | 3 | `GraphEventStoreClientPostgres.ts` batched `getById`, `projector/CatchUp.ts` `prefetchParents` | `PostgresStoreLayer(stressRegistry, {tableName: "batched_lookup_events"})` over `TestSqlLayer` | yes | Cache misses requested together are one read; a missing id fails alone |
| `PostgresGraphEventStore.test.ts` | 607 | 10 run, 1 `it.skip` (:90, "1,000 concurrent 5-level chains") + 10 contract registrations | `GraphEventStoreClientPostgres.ts` | `MainTestLayer` (table `test_events`), `postgresTestLayer(table)` per contract | yes | JSONB lineage query, polymorphic ghost traversal, advisory append lock (two appends from one context cannot both commit), the `(tag, ancestor)` lineage index and its planner use, payload field indexes, `live: false`, `readRange` per tag |
| `PostgresLiveDelivery.test.ts` | 194 | 4 | `PostgresLiveDelivery.ts` | `PostgresStoreLayer` over `TestSqlLayer`, `it.live` | yes | A lost NOTIFY is recovered by polling, out-of-order commits wait for the lower sequence number, rolled-back numbers and unfinished gaps are skipped |
| `PostgresParentCache.test.ts` | 172 | 4 | `GraphEventStoreClientPostgres.ts` parent cache | `PostgresStoreLayer` over `TestSqlLayer` | yes | External parents are read once; rows equal a cold store; rollback caches nothing; concurrent appends write the closure |
| `PostgresRegistryEvolution.test.ts` | 143 | 3 | Postgres store, `BacklinkMigration.ts` | `PostgresStoreLayer` on table `evolution_events` | yes | Added backlinks are derived and materialised; startup backfill; deprecated event refused |
| `probe.test.ts` | 40 | 1 | `EventHash.hashEvent` | none | no | Not a test: a debugging probe for one production event (`RouteDocumented` with real-looking ids) that prints hashes with `console.log` and ends with `expect(true).toBe(true)` |
| `ProjectorSetup.test.ts` | 112 | 3 | `ProjectorSetup.ts` (`runGatedSetup`, `projectorSetupHash`) | `TestSqlLayer` | yes (not gated) | DDL runs once per setup text; rollback on failure leaves no record; a blocked lock wait gives up with a transient lock timeout |
| `PushScheduler.test.ts` | 413 | 14 | `PushScheduler.ts`, `EventRegistry.tagsReaching` | `KVStoreLayer` over memory KV | no | Standing scopes, the residual, tiers, windows (`since`, `between`, `olderThan`), preemption by requests, the batch limit |
| `registry-evolution.test.ts` | 349 | 14 (22 at run time, four cases loop over 3 stores) | `BacklinkMigration.ts`, `EventRegistry.ts` (`addBacklink`, `deprecate`), `SyncServer.ts` | memory, KV, SQLite via the `stores` array (:73-77), plus `SyncServerLive` over memory | no | Added backlinks derived at read time for old events on every store, `tracesTo` through migrated keys, wrong-branch and out-of-past results fail the read, sync serves stored bytes, type-level checks, `deprecate` |
| `ReplicationStream.test.ts` | 748 | 24 | `ReplicationStream.ts`, `Replicator.ts`, `StreamState.ts` | `InMemoryStoreLayer`; a remote from `RemoteSourceFromSyncServer` | no | Stream key derivation, result-set closure, convergence, resume, idempotence, pinned `occurredAt`, stream state, probe freshness |
| `revise-payload.test.ts` | 114 | 6 | `EventRegistry.ts` `revisePayload` | `InMemoryStoreLayer`, `SyncServerLive` | no | Old-shape payloads decode through the upcast; sync serves the bytes the id hashes |
| `SqliteGraphEventStore.test.ts` | 74 | 1 + 7 contract registrations | `GraphEventStoreClientSqlite.ts` | `SqliteStoreLayerWith(registry)` over `SqliteClient.layer({ filename: ":memory:" })` | no | One smoke case ("appends and counts") and the seven contracts |
| `StreamState.test.ts` | 216 | 8 | `StreamState.ts` | `makeKVStreamStateStore` over memory KV | no | Watermark persistence, converged scopes, unparsable records treated as absent, run ring cap, `clear` |
| `SyncBatchSize.test.ts` | 209 | 9 | `SyncProtocol.ts` (`encodedChainBytes`, `splitByBytes`), `SyncServer.ts` byte cap, `SyncClient.ts` `submitWithinBytes` | `InMemoryStoreLayer` | no | UTF-8 byte sizing, batch splitting, `BatchTooLargeError`, halving on refusal, partial acks |
| `SyncProtocolJson.test.ts` | 27 | 2 | `SyncProtocol.ts` `AuthorizationError` | none | no | Plain JSON wire shape with and without metadata |
| `SyncRpc.test.ts` | 434 | 8 | `SyncRpc.ts`, `SyncRpcServer.ts`, `SyncRpcMiddleware.ts`, `SyncServer.ts` | `RpcTest` client over `EventSyncHandlers`, `SyncServerLive`, `InMemoryStoreLayer`, a test auth middleware | no | Batch accept/duplicate, fetch, processed check, gatekeeper refusals and unreadable events. Eight `@ts-expect-error` suppress a type error in the `it.layer` bodies |
| `TransientError.test.ts` | 128 | 10 | `TransientError.ts` | none | no | Transient classification and `retryTransient` |
| `unionCommutativity.test.ts` | 18 | 0 (+3 contract registrations) | store commutativity | memory, KV, SQLite | no | Registers `describeUnionCommutativityContract` (Postgres registers it in `PostgresGraphEventStore.test.ts:250,258`) |
| `Uuid7.test.ts` | 74 | 6 | `Uuid7.ts` | none | no | Version and variant bits, embedded milliseconds, ordering, seeded determinism |

### `src/test/projector/` (20 files)

| File | Lines | Cases | Module(s) covered | Layers | Live Postgres | What it verifies |
|---|---|---|---|---|---|---|
| `BackfillFailure.test.ts` | 294 | 11 | `TransientError.ts` (`isConflictError`, `retryConflicts`), `projector/Drain.ts` `runAll`, `projector/Process.ts` | SQLite store (`:memory:`), `TestClock` | no | Lost-race classification and bounded retry; `Drain.runAll` ends at the first failing unit; bounded teardown |
| `Builder.pg.test.ts` | 539 | 7 | `projector/Builder.ts`, `Catalog.ts`, `Diff.ts`, `Metadata.ts`, `Setup.ts` | `ProjectorTesting.layer`, in-memory store | PROJECTOR_IT, database `routelab` (scratch schema `zz_projtest_*`) | First start and restart, old-vs-new rows, LWW groups and batch sizes, changed declaration, `DeclarationDriftError`, `.version(2)` replay |
| `CatchUp.pg.test.ts` | 771 | 10 | `projector/CatchUp.ts`, `Drain.ts` | own `idleGuardLayer` (`CatchUp.pg.test.ts:155-163`, `idle_in_transaction_session_timeout: "1000"`), `ProjectorTesting` | PROJECTOR_IT | Step applies, bounds and `Busy`; `SetupMismatch`; old builder setup and replay generation; drain completes, fails or shrinks a step |
| `Combine.test.ts` | 274 | 9 | `projector/Combine.ts`, `internal/ModelTable.ts` | `fast-check` | no | Combine properties (sequential equivalence, idempotence, split invariance, undo) and examples |
| `Consumer.test.ts` | 153 | 6 | `projector/Consumer.ts` | `InMemoryStoreLayer`, `TestClock` | no | Linger and cap behaviour, idle advances, SLI samples |
| `Ddl.test.types.ts` | 16 | type test | `projector/Ddl.ts` | none | no | See "Type tests" |
| `Declaration.test.ts` | 717 | 17 | `projector/Declaration.ts`, `Lint.ts`, `SmartTags.ts` | none | no | Declarations parsed from DDL (`demand_periods`, `coverage_*` examples), smart tags, lint codes |
| `Diff.test.ts` | 481 | 10 | `projector/Diff.ts`, `Parse.normaliseExpression` | a fake catalog | no | One case per catalog diff row |
| `DrainConcerns.test.ts` | 97 | 6 | `projector/Drain.ts` `concernsOf` | none | no | Stalled, stuck, busy, paused, late |
| `Emit.pg.test.ts` | 481 | 5 | `projector/Emit.ts`, `Combine.ts`, `Setup.ts` | `ProjectorTesting`, `fast-check` | PROJECTOR_IT (needs PostGIS types, the test selects `ST_AsEWKT`) | A combined batch gives the rows of its intents one by one; arrays through `jsonb_to_recordset`; numbers through `unnest`; upsert miss; timing at N = 1,000 |
| `Emit.test.ts` | 153 | 3 | `projector/Emit.ts` rendering | snapshot `__snapshots__/Emit.test.ts.snap` | no | SQL rendering for insert/update forms, composite keys, delta with log and undo; refusals |
| `FeedLoad.pg.test.ts` | 430 | 1 | `projector/Feed.ts`, `Runtime.ts`, `GraphEventStoreClientPostgres.ts` | admin connection to `routelab` creating database `zz_feed_bench_<8 hex>` (:78-91) | PROJECTOR_IT and `FEED_LOAD=1` (also `FEED_LOAD_PATH`, `_EVENTS` (default 100,000), `_PROJECTORS` (35), `_BATCH_RESERVED`) | Load benchmark of the shared feed vs the old path |
| `Feed.pg.test.ts` | 813 | 8 | `projector/Feed.ts`, `Consumer.ts`, `Runtime.ts`, `LeaseSession.ts` | admin connection to `routelab`, scratch database `zz_feed_it_<8 hex>` (:63-72) | PROJECTOR_IT | Late join under concurrent appends, slow lane isolation, lease loss mid-batch, lease session reconnect, old builders on the feed, window byte estimate, freshness on the checkpoint, tier fairness |
| `Feed.test.ts` | 278 | 6 | `projector/Feed.ts` | `InMemoryStoreLayer`, `fast-check` | no | Window fill/trim/restart invariants, `takeFromWindow`, memory-store takes (window, database, empty), `startAt` |
| `Freshness.test.ts` | 115 | 6 | `projector/Freshness.ts` | none | no | Tier defaults, `Freshness.of`, record round-trip, setup hash depends on the requirement, `waited` |
| `Parse.test.ts` | 201 | 25 | `projector/Parse.ts` (`parseDeclaration`) | none (loads the WASM parser) | no | Accepted shapes (arrays, generated columns, `GEOMETRY`, partitions, EXCLUDE, partial/expression indexes, views, enums) and 14 refused constructs |
| `RelationalProjectorDateTime.pg.test.ts` | 199 | 2 | `RelationalProjector.ts` | `ProjectorTesting` | PROJECTOR_IT | Number-array binding and `DateTime.Utc` binding in old-runtime handlers |
| `Rows.test.ts` | 90 | 1 | `projector/Rows.ts` | none | no | `Rows.render` output for a toy projector |
| `Rows.test.types.ts` | 56 | type test | `projector/Builder.ts` `Projector.intents` | none | no | See "Type tests" |
| `Runtime.pg.test.ts` | 565 | 8 | `projector/Runtime.ts` | `ProjectorTesting` | PROJECTOR_IT | One-transaction commit of 300 events, combined vs one-event batches, replay idempotence, poison event isolated by bisection, sequential handlers, stale epoch rollback, live lane, ParseErrors skipped |
| `TieredSemaphore.test.ts` | 111 | 3 | `projector/TieredSemaphore.ts` | `it.live` | no | Reserved permits per tier, no cross-tier starvation, 10,000 contended acquires under interruption |
| `Undecodable.pg.test.ts` | 390 | 4 | `projector/Undecodable.ts`, Postgres store `onUndecodable`, `unregisteredTagsBetween` | `PostgresStoreLayer`, `ProjectorTesting` | PROJECTOR_IT | The store reports unreadable rows, the declared and old runtimes record, skip and advance |

### Support files in `src/test/`

`advisoryReadContract.ts` (141), `backlinkTagContract.ts` (252), `deleteContract.ts` (160), `encodedReadContract.ts` (224), `idsReadContract.ts` (143), `localOnlyContract.ts` (207), `queryWindowContract.ts` (51), `subscribeContract.ts` (236), `unionCommutativityContract.ts` (452), `fixtures.ts` (69), `registryEvolutionFixtures.ts` (116): described above. `commutativity.test.types.ts` (139) and `DraftEventChain.test.types.ts` (338): see "Type tests".

### Counts

56 test files, 439 static call sites (291 in `src/test/*.test.ts`, 148 in `src/test/projector/`), of which 1 is `it.skip` (`PostgresGraphEventStore.test.ts:90`), 1 is off unless `KV_INDEX_BENCH` is set (`KVGraphEventStore.test.ts:1627`), and the eight `*.pg.test.ts` projector files (45 call sites) are gated behind `PROJECTOR_IT=1`. Contract registrations add about 209 more cases at run time.

### Live-Postgres requirements

- Always needed (not gated): `PostgresBatchedLookup.test.ts`, `PostgresGraphEventStore.test.ts`, `PostgresLiveDelivery.test.ts`, `PostgresParentCache.test.ts`, `PostgresRegistryEvolution.test.ts`, `ProjectorSetup.test.ts`. They use `TestSqlLayer` (`fixtures.ts:45-51`: host `localhost`, port `5432`, database `routelab`, user `postgres`, password `"password"`) or a second `PgClient.layer` with the same values and `maxConnections: 1` (`PostgresGraphEventStore.test.ts:262-268`). `pnpm test` fails in these files on a machine without that database.
- Gated by `PROJECTOR_IT=1`: the eight `*.pg.test.ts` projector files, through `ProjectorTesting.layer` (`testing.ts:24-31`: same host, database, user and password, `maxConnections: 8`), `CatchUp.pg.test.ts:155-163` (own layer, `maxConnections: 4`), and `Feed.pg.test.ts:66-73` / `FeedLoad.pg.test.ts:76-85` (`connection(db, app, max)` with the same host and credentials, creating a scratch database through an admin connection to `routelab`). `Emit.pg.test.ts` needs PostGIS types in the target database (no test creates the extension; not verified how the database gets it).
- No file reads a connection string from the environment; credentials are literals.

---

## Coverage gaps

### Source modules with no test importing them (from the import graph, direct imports only)

| Module | Tested another way |
|---|---|
| `BacklinkMigration.ts` (550) | through the stores in `registry-evolution.test.ts`, `PostgresRegistryEvolution.test.ts`, `unionCommutativityContract.ts` (no test names `backlinkMigrationsOf`, `makeBacklinkMigrator`, `withMigratedBacklinks`) |
| `CommandBuilder.ts` (933) | through `CmdRegistry.ts` in `CommandBuilder.test.ts`, `ContextReads.test.ts`, `registry-evolution.test.ts` |
| `Commutativity.ts` (328) | through `append` on the stores (`commutativity.test.ts`, the union contract) |
| `DdlHash.ts` (16) | through `projectorSetupHash` in `ProjectorSetup.test.ts` |
| `DomainPrecondition.ts` (182) | through `CmdRegistry.ts` |
| `EventDeletion.ts` (102) | through `deleteContract.ts` |
| `LiveEventNodeBuilder.ts` (144) | through the stores |
| `PendingChains.ts` (83) | `selectPendingChains`, `takeWithinBudget`, `chainBounds` never named in a test; exercised by KV `getPendingChains` cases and `PushScheduler.test.ts` |
| `PostgresLiveDelivery.ts` (536) | through `PostgresLiveDelivery.test.ts` (live Postgres) |
| `ProjectorTrace.ts` (239) | no test names `trace`, `makeProjectorTraceLogger` or `renderMermaidSequenceDiagram`; not exercised by name anywhere in `src/test` |
| `projector/ReadFreshness.ts` (325) | not imported or named by any test (`ReadFreshness`: 0 hits) |
| entry files `index.ts`, `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts`, `display-alias.ts`, `projector.ts`, `projector/index.ts` | no test imports an entry file, so the `exports` map, the entry export lists and the dist output are untested |

Exported symbols no test names (grep over `src/test`): `SyncWorker`, `SyncWorkerLive`, `pushOnce`, `drainPending`, `defaultWorkerConfig`, `initialSyncHealth` (the outbound worker in `SyncClient.ts` has no test; only `submitWithinBytes` does, in `SyncBatchSize.test.ts`); `withProjectorLease`, `runWhileLeased`; `executeLiveProjection`; `projectLayer`, `makeGetByIdAndTag`; `describeSqlError`; `toLiveEventNode` and `decodeLiveEventNode` (both stores); `liveNodesCreatedTotal`; `SqliteStoreLayer` (every test uses `SqliteStoreLayerWith`, which `GraphEventStoreClientSqlite.ts:2219` documents as "Same as SqliteStoreLayer"); all of `InMemoryReaderLayer`, `InMemoryWriterLayer`, `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `PostgresReaderLayer`, `PostgresWriterLayer`, `KVReaderLayer`, `KVWriterLayer`; `resolveLocalOnlyTags` (only through the contract's "layer construction dies" cases).

The sync stack (`SyncServer`, `SyncRpc`, `Replicator`, `ReplicationStream`, `DistributedSync`) is only ever run over the memory store; `SyncServerLive` over SQLite, Postgres or KV is not tested. `StreamState` runs over memory KV only.

### Behaviours of `EventStore` (`GraphEventStoreClient.ts:556-1064`) that no contract suite checks on all four stores

| Behaviour | What is covered, where | Gap |
|---|---|---|
| `append` with `validatedAgainst` (optimistic concurrency) | Memory, SQLite, Postgres via advisory and ids contracts; also `MemoryGraphEventStore.test.ts:338`, `PostgresGraphEventStore.test.ts:203` | KV dies by design (pinned in `KVGraphEventStore.test.ts:662`), no contract says so |
| `queryStream`/`queryCount` sequence bounds, `getLatestSequenceNumber`, `subscribeToLatestSequence` | bounds: encoded contract on Memory, SQLite, Postgres; `getLatestSequenceNumber` on Memory, Postgres, KV (die) | No SQLite test calls `getLatestSequenceNumber` or `subscribeToLatestSequence`; KV dies (pinned) |
| `queryStream` result order | `KVGraphEventStore.test.ts:282` (`(occurredAt, id)` order), `queryWindowContract` asserts `[1, 2]` | No contract pins order across stores (`encodedReadContract` compares a store with itself) |
| `append` idempotence (same chain twice) and id determinism | KV (`:171`, `:221`), `golden-hashes.test.ts` (memory) | Not run on SQLite or Postgres |
| `replicateFromRemote` | KV only (`KVGraphEventStore.test.ts:547`) | Implemented in Memory (`:803`) and SQLite (`:1219`); not tested on Memory, SQLite, Postgres |
| `insertReplicatedEvent` closure derivation and missing parent | all four through `backlinkTag` (absent parent, tag) and `registry-evolution`/union (three stores); closure derivation `KVGraphEventStore.test.ts:1008`, Memory `:290` | Closure computation not checked on SQLite or Postgres directly |
| `getPendingLocalEvents`, `markEventsSynced`, `localStats` | Memory test, KV test; all four through `localOnly` and `delete` contracts (only counts of `pending`, `uploaded`, `localOnly`, `received`) | Full partition and `blocked` only on KV (`:973`) |
| `getPendingChains` (device id, chain structure) | all four only through `localOnly` (`:358`); full cases on KV (`:498-960`) | Chain ordering, budgets and scopes: KV only; `getPendingChains(scope)` dies on Memory (`GraphEventStoreClientMemory.ts:534`), not asserted |
| `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` | KV only | The other three die with "implemented only by the KV store"; no test pins that |
| `deleteEvents` | contract on all four | complete |
| `queryEncodedStream` | contract on all four (bounds off on KV) | complete except bounds |
| `subscribe` | contract on all four | Resume semantics tolerated (see matrix); `Postgres` live-delivery gap handling only in `PostgresLiveDelivery.test.ts` |
| `captureContext` filters of every shape (`tracesTo`, payload, ids, advisory, window) | `ContextReads.test.ts` (memory), advisory/ids contracts | Postgres and SQLite conflict detection for payload predicates and windows not covered |
| `readRange`, `safeFrontier`, `safeFrontierChanges`, `unregisteredTagsBetween` (optional members) | Postgres only (`PostgresGraphEventStore.test.ts:525`, `Undecodable.pg.test.ts`) | by design Postgres-only; other stores omit them, not asserted |
| Error cases `CycleDetected`, `ContentAddressMismatch`, `EventTagMismatchError`, `StoredPayloadUndecodable` | `ContentAddressMismatch` KV and `DistributedSync`; `UndecodableEvent` Postgres | `CycleDetected`: no test names it |
| JSON-logic payload predicates beyond `==` | `==` with `var` only (`idsReadContract.ts:90`, `encodedReadContract.ts:132`) | The JSON-logic-to-SQL and JS matchers' agreement on other operators is not tested in this package |
| Registry evolution | memory, KV, SQLite (14 cases) | Postgres has 3 of them (`PostgresRegistryEvolution.test.ts`): no `tracesTo` through a migrated key, no "migrate outside causal past fails", no sync-bytes case |

---

## Type tests

Four files named `*.test.types.ts` (`src/test/commutativity.test.types.ts` 139 lines, `DraftEventChain.test.types.ts` 338, `projector/Ddl.test.types.ts` 16, `projector/Rows.test.types.ts` 56). They contain no `it`/`describe`, only declarations and `// @ts-expect-error` lines.

How they run:

- Not through vitest: `vitest.config.ts` includes only `*.test.ts` and explicitly excludes `*.test.types.ts` (:6-7).
- Through `pnpm typecheck` (`tsgo --noEmit ...`): `tsconfig.json` includes `src/**/*`, so these files are compiled with the rest of the tests. A `@ts-expect-error` whose line has no error is itself an error, so the files fail the typecheck when a pinned rejection starts to compile. The `tsconfig.json` `include` repeats one test file (`src/test/PostgresGraphEventStore.test.ts`).
- `tsup` does not see them (they are not imported); `examples.tsconfig.json` excludes `src/test`.
- Several runtime test files also hold type pins: `registry-evolution.test.ts` (nine `@ts-expect-error`, inside a runtime `it` at :302 that only checks `typeof attempts`), `DraftEventChain.test.ts` (five), `projector/Freshness.test.ts:74` (one), and `SyncRpc.test.ts` (eight, used to suppress a real error, not to assert one).

What each pins:

- `projector/Ddl.test.types.ts`: `ddl` as a tagged template accepts a literal and returns `DdlText`; interpolation (`ddl\`... ${table} ...\``) is a type error; a plain string is not assignable to `DdlText`.
- `projector/Rows.test.types.ts`: with generated rows `ToyRows` (as `generate-rows.ts` writes them) and `Projector.intents<ToyRows>()`, valid `upsert`, `insert`, `delta`, `del` compile; six rejections: undeclared table, unknown column, wrong column type, wrong key, delta on a non-numeric column, unknown group.
- `commutativity.test.types.ts` (nine expect-errors): union-path rules in `commutes` (a union compares only with the same union, never with one of its members or a member with a union, nothing follows an un-narrowed union); union-target `addBacklink` flows into path builders like a union declared in `.add`; `migrate` must return an id of a member, and `Option` for optional; readers get a polymorphic ghost with `narrow`/`match`; writers may link any member and not a non-member.
- `DraftEventChain.test.types.ts` (14 expect-errors): `declare const registry` and `declare const store` mocks; a chain with unfilled input slots cannot be appended (`never`); `provide`, `compose`, reusable template chains and "honest composition" rules: duplicate node names across `compose` and `concat`, `concat` takes a fixed non-empty list (no spread array), `concatAll` accepts only anonymous chains, `addWithRef` rejects a duplicate name and still infers a fresh literal name, `compose` mapping to a node of the wrong tag or to a missing slot, a name defined in both composed chains.

Not type-tested here: `EventRegistry` event-tag typing for backlink targets, `CommandBuilder` input/emits typing, `LineageEventFilter` typing. (The `deprecate` emission rule is pinned inside `registry-evolution.test.ts:302`.)
