# Store contract, memory store, key-value store

`GraphEventStoreClient.ts` defines the store contract: the `EventStore` service (25 members) and two narrower views over it, `EventStoreReader` and `EventStoreWriter`, plus every store error and result type.
`GraphEventStoreClientMemory.ts` implements the whole contract over an Effect `Graph` held in a `TxRef`, with sequence numbers, and dies on parking, `scopeProgress` and scoped `getPendingChains`.
`GraphEventStoreClientKV.ts` implements it over a synchronous listenable key-value store (MMKV on the phone), with no sequence numbers: every sequence-based member dies, and it is the only store with parking, `scopeProgress` and scoped pending chains.

Small helpers mapped here: `ListenableKeyValueStore.ts`, `ListenableKeyValueStoreMemory.ts`, `KVStoreMetrics.ts`, `EventDeletion.ts`, `PendingChains.ts`, `FineGrainedContext.ts`, `LocalOnly.ts`, and the entry files `memory.ts` and `kv.ts`.

---

## `GraphEventStoreClient.ts` (1332 lines)

**Purpose.** The store contract every backend implements (Postgres, SQLite, KV, memory). It declares the three `Context.Service` keys (`EventStore`, `EventStoreReader`, `EventStoreWriter`), the error classes the stores and the command layer raise, the result and option shapes of reads, appends, sync bookkeeping and deletion, and two helpers: `projectLayer` (derive one service from another a layer provides) and `makeGetByIdAndTag` (a tag-checked `getById`). It holds no implementation of storage.

**Entry points.** Package root `index.ts` re-exports everything (`export * from "./GraphEventStoreClient.js"`, `index.ts:33`). Not re-exported from `memory.ts` or `kv.ts`.

**Imports.** Internal, all type-only: `Cursor.ts` (`Delivered`, `SubscribeOptions`), `DraftEventChain.ts` (`ChainExecutionError`, `DraftEventChain`), `EventChain.ts` (`EventChain`), `PendingChains.ts` (`PendingChainsOptions`), `EventRegistry.ts` (`SealedEventRegistry`, `WritePayloadEncoded`), `FineGrainedContext.ts`, `GraphNode.ts` (`EventIdBrand`, `LiveEventNode`, `LiveEventNodeSingle`), `LineageEventFilter.ts` (`LineageEventFilter`, `TagsFromFilters`), `SyncClient.ts` (`Fetcher`), `SyncProtocol.ts` (`FetchEventResponse`). External: `effect` (`Context`, `Data`, `Effect`, `Layer`, `Schema`; types `DateTime`, `Scope`, `Stream`).
**Imported by.** Source: `BacklinkMigration.ts`, `CmdRegistry.ts` [type], `CommandBuilder.ts`, `Commutativity.ts`, `ContextReads.ts` [type], `Cursor.ts` [type], `DomainPrecondition.ts` [type], `EventDeletion.ts`, `EventRegistry.ts`, all four `GraphEventStoreClient*.ts` stores, `GraphNode.ts`, `InMemoryProjector.ts`, `LiveEventNodeBuilder.ts` [type], `PushScheduler.ts`, `RelationalProjector.ts`, `Replicator.ts`, `SyncClient.ts`, `SyncRpc.ts`, `SyncServer.ts`, `index.ts`, `projector/Builder.ts` [type], `projector/CatchUp.ts`, `projector/Consumer.ts` [type], `projector/Drain.ts`, `projector/Feed.ts`, `projector/Lookup.ts`, `projector/ReadFreshness.ts`, `projector/Runtime.ts`, `projector/Undecodable.ts` [type], `projector/testing.ts`. Tests: 40 files under `src/test/` (every store test, every `*Contract.ts`, projector tests, sync tests, `golden-hashes.test.ts`, `registry-evolution.test.ts`, `revise-payload.test.ts`, and others; full list in the import graph).

### Exports

**Value and type: sequence numbers and append result**

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `SequenceNumberSchema` | const (Schema) | `Schema.Int` checked `>= 0`, branded `"SequenceNumber"` (`:16`) | Schema for the branded sequence number. Only its type is used anywhere (see Notes). |
| `SequenceNumber` | type | `number & Brand<"SequenceNumber">` (`:19`) | Brand on `AppendResult.lastSequenceNumber`. |
| `AppendResult<Reg, Defined>` | type | `{ ids, namedIds, insertedIds, lastSequenceNumber }` (`:44`) | Result of `append`. `ids` = every chain id in topological order whether written or not; `namedIds` = ids of `addWithRef` nodes; `insertedIds` = subset written by this call; `lastSequenceNumber` = max sequence across the whole chain (inserted and pre-existing). Doc states the determinism and idempotence contracts (`:27-43`). |
| `DraftRegistryEventUnionWithNow<Reg, Tag>` | type | union over tags of `{ tag, payload: WritePayloadEncoded, occurredAt: DateTime.Utc, backlinks }` (`:71`) | Unused in `src`, `examples` and tests (grep). Note the backlinks mapped type indexes `Reg["events"][Tag]` with the outer `Tag`, not the per-member `K` (`:80-83`). |
| `AnyEmittableEvent<Reg>` | type | union over tags of `{ tag, payload: Type, backlinks? }` (`:518`) | Unused anywhere (grep). |

**Errors** (Schema = `Schema.TaggedError`, serialisable; Data = `Data.TaggedError`/`TaggedClass`, not a schema)

| Symbol | Kind | Fields | Raised by / meaning |
|---|---|---|---|
| `MissingCausalParent` | Schema error (`:88`) | `id` | A backlink's parent is not in the store. KV `append` (`GraphEventStoreClientKV.ts:1884`), both stores' `insertReplicatedEvent`. Memory `append` never raises it. |
| `InvalidBacklinkTag` | Schema error (`:106`) | `eventTag, backlinkKey, targetId, actualTag, expectedTags` | Backlink target exists but has an undeclared tag. `message` getter (`:116`). Doc cites the 2026-11-08 incident with RouteLab tags. |
| `CycleDetected` | Schema error (`:121`) | `eventTags` | No store raises it (grep: only `CommandBuilder.ts:38,86,895` names it, to die on it). In `GraphStoreError`. |
| `PersistedStorageError` | Schema error (`:125`) | `message?`, `cause?` | Generic storage failure; wraps everything unexpected. |
| `DeletionRefusalReason` | Schema literal + type (`:143`) | `"HAS_DESCENDANTS" \| "PENDING"` | Why `deleteEvents` refused an id. |
| `EventDeletionRefused` | Schema error (`:150`) | `refused: Array<{ id, reason }>` | `deleteEvents` refused; nothing deleted. `message` lists the first five. Built by `EventDeletion.refusalOf`. |
| `OptimisticLockError` | Data error (`:257`) | `expectedSequence, actualSequence` | Conflict check in `append({ validatedAgainst })` failed. Doc example uses `try/catch` and `instanceof` (stale for Effect). |
| `EventStoreSchemaPendingError` | Data error (`:270`) | `table, expectedHash` | Postgres with `migrate: false`; not used by memory or KV. |
| `EventNotFoundError` | Data error (`:280`) | `id` | `getById` miss. |
| `EventTagMismatchError` | Data error (`:284`) | `id, expectedTag, actualTag` | `makeGetByIdAndTag`; also `GraphNode.ts`, `CommandBuilder.ts`. |
| `StoredPayloadUndecodable` | Schema error (`:299`) | `eventId, tag, detail` | A stored payload no longer decodes; raised as a defect. KV raises it by name (`GraphEventStoreClientKV.ts:204-210`); memory throws a raw schema error instead (`GraphEventStoreClientMemory.ts:133`). |
| `UndecodableReason` | type (`:319`) | `"UNKNOWN_TAG" \| "PAYLOAD" \| "READ"` | Reason on `UndecodableEvent`. |
| `UndecodableEvent` | Data `TaggedClass` (`:332`) | `sequenceNumber, eventId, tag, reason, detail`; method `toDefect(): StoredPayloadUndecodable` | Per-row report to `onUndecodable` callbacks. Postgres and the projector runtime only. |
| `ContentAddressMismatch` | Schema error (`:433`) | `requested, computed` | `replicateFromRemote`: fetched content does not hash to the requested id. |
| `CommutativityViolationError` | Data error (`:445`) | `violations: Array<{ eventTag, pathA, pathB, resolvedA, resolvedB }>` | Raised by `Commutativity.enforceCommutativity` during append. |
| `DeprecatedEventEmitted` | Schema error (`:470`) | `tag, reason, supersededBy` | `EventRegistry.ensureEmittable` at the start of append. |
| `BacklinkMigrationError` | Schema error (`:491`) | `eventId, tag, key, detail` | Added-backlink derivation failed at read time; surfaced as the `cause` of a `PersistedStorageError` (`BacklinkMigration.ts` `toStorageError`). |
| `GraphStoreError` | type union (`:533`) | `MissingCausalParent \| InvalidBacklinkTag \| CycleDetected \| PersistedStorageError \| EventNotFoundError \| CommutativityViolationError \| DeprecatedEventEmitted` | `append`'s error channel, with `OptimisticLockError \| ChainExecutionError`. |

**Read shapes**

| Symbol | Kind | Fields | Notes |
|---|---|---|---|
| `OnUndecodable` | type (`:354`) | `(event: UndecodableEvent) => Effect<void>` | Callback type. |
| `ReadOptions` | interface (`:357`) | `onUndecodable?` | 4th argument of `queryStream`. Doc: "Postgres only: the other stores ignore it." Memory and KV do not even declare the parameter. |
| `EncodedEventNode<Tag>` | interface (`:372`) | `id, tag, encodedPayload, encodedBacklinks, sequenceNumber, occurredAt, persistedAt, syncedAt` | Element of `queryEncodedStream`. No ghosts, no decode, no added-backlink derivation, no upcast. `sequenceNumber` doc: "0 in the KV store". |
| `RangeItem` | interface (`:388`) | `item: LiveEventNode \| UndecodableEvent`, `storedBytes` | `readRange` element. |
| `RangeRead` | interface (`:395`) | `items`, `complete` | `readRange` result. |
| `RangeReadOptions` | interface (`:406`) | `after, upTo, tags?, limit` | `readRange` input. |
| `UnregisteredTagCount` | interface (`:415`) | `tag, count, lastSequenceNumber` | `unregisteredTagsBetween` element. |
| `ReplicationResult` | type (`:509`) | `{ _tag: "Fetched" \| "AlreadyExists", event: FetchEventResponse }` | `replicateFromRemote` result. |

**Sync-screen shapes** (used only by the KV store's parking and progress members)

| Symbol | Kind | Fields |
|---|---|---|
| `ParkedEvent` | interface (`:174`) | `id, tag, occurredAt (ms), attempts, lastError, parkedAt (ms)` |
| `ScopeSelector` | interface (`:193`) | `scope: LineageEventFilter[]`, `from?`, `to?` (epoch ms, inclusive) |
| `ScopeProgressRequest` | interface (`:202`) | `key`, `selectors` |
| `ScopeProgress` | interface (`:207`) | `total, sent, pending, blocked, oldestPendingAt: number \| null` |
| `ScopeProgressResult` | interface (`:225`) | `buckets: ReadonlyMap<string, ScopeProgress>`, `unmatched: ScopeProgress` |
| `LocalTagStats` | interface (`:1070`) | `tag, uploaded, pending, blocked, received, localOnly` (the five counts partition a tag's events) |

**Helpers**

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `projectLayer` | function (`:547`) | `(self: Layer<A,E,R>, from: Key<I,S>, to: Key<I2,S2>, f: (S) => S2) => Layer<I2,E,R>` | `Layer.flatMap(self, ctx => Layer.succeed(to, f(Context.get(ctx, from))))`. Every store uses it to expose Reader/Writer views. Calling it on a fresh `Layer.effect(...)` builds a fresh store instance (relevant to the standalone Reader/Writer layers). |
| `makeGetByIdAndTag` | function (`:1300`) | `(registry) => (id, tag) => Effect<LiveEventNodeSingle<Reg,T>, EventNotFoundError \| EventTagMismatchError \| PersistedStorageError, EventStoreReader>` | Calls `EventStoreReader.getById`, compares `node.tag`, fails `EventTagMismatchError`; span `graph_eventstore.getByIdAndTag`. Used by `CommandBuilder.ts`. Example names `routeLabEventsRegistry` and `UserAccountCreated`. |

**Service `EventStore`** (`:556`, key `"EventStore"`). Every member:

| # | Member | Line | Signature (brief) | Contract in one line |
|---|---|---|---|---|
| 1 | `registry` | 560 | `SealedEventRegistry` | The registry the store was built with. |
| 2 | `getLatestSequenceNumber` | 562 | `Effect<number, PersistedStorageError>` (a value, not a function) | Highest sequence number held. |
| 3 | `safeFrontier?` | 570 | `Effect<number, PersistedStorageError>` | Optional; Postgres only. Memory and KV omit it. |
| 4 | `unregisteredTagsBetween?` | 577 | `(after, upTo) => Effect<ReadonlyArray<UnregisteredTagCount>, PSE>` | Optional; Postgres only. |
| 5 | `safeFrontierChanges?` | 587 | `Stream<number>` | Optional; Postgres only. |
| 6 | `readRange?` | 595 | `(RangeReadOptions) => Effect<RangeRead, PSE>` | Optional; Postgres only. |
| 7 | `append` | 612 | `(chain: DraftEventChain<Reg,Defined,Required>, options?: { validatedAgainst?: FineGrainedContext<Reg> }) => keyof Required extends never ? Effect<AppendResult<Reg,Defined>, OptimisticLockError \| GraphStoreError \| ChainExecutionError> : never` | Append a fully satisfied chain; content-addressed, idempotent. |
| 8 | `subscribe` | 637 | `(filters, options?: SubscribeOptions) => Effect<Stream<Delivered<LiveEventNode<Reg, TagsFromFilters>>, PSE>, PSE, Scope>` | Backlog then arrivals; attaches before returning; new events only; backlog parents-first. |
| 9 | `getById` | 657 | `<Reg, T>(id) => Effect<LiveEventNode<Reg,T>, EventNotFoundError \| PSE>` | One node, decoded, added backlinks migrated. |
| 10 | `captureContext` | 700 | `(filters: Record<string, LineageEventFilter>) => Effect<FineGrainedContext<Reg,F>, PSE>` | Snapshot of named filtered streams pinned at the latest sequence, for the conflict check. |
| 11 | `queryStream` | 756 | `(filters, maxSequenceNumber?, fromSequenceNumber?, readOptions?: ReadOptions) => Effect<Stream<LiveEventNode<…>, PSE>, PSE>` | Filtered decoded nodes; doc says ascending sequence order; both bounds inclusive. |
| 12 | `queryEncodedStream` | 782 | `(filters, max?, from?) => Effect<Stream<EncodedEventNode<…>, PSE>, PSE>` | `queryStream` without decoding. |
| 13 | `queryCount` | 852 | `(filters, max?, from?) => Effect<number, PSE>` | Count of what `queryStream` would return. |
| 14 | `subscribeToLatestSequence` | 870 | `Effect<Stream<number, PSE>, PSE>` | Current head, then each appended sequence. |
| 15 | `replicateFromRemote` | 893 | `(eventId) => Effect<ReplicationResult, PSE \| ContentAddressMismatch \| MissingCausalParent \| InvalidBacklinkTag, Fetcher>` | Fetch from remote, verify hash, insert (ancestors first). |
| 16 | `insertReplicatedEvent` | 920 | `(event: FetchEventResponse) => Effect<void, PSE \| MissingCausalParent \| InvalidBacklinkTag>` | Insert a remote event; closure derived locally. Carries two JSDoc blocks, the first `@deprecated` (`:901-907`). |
| 17 | `getPendingLocalEvents` | 929 | `<Reg>() => Effect<ReadonlyArray<LiveEventNode<Reg>>, PSE>` | Locally authored, unsynced events, doc says sequence order. No caller outside the stores (grep). |
| 18 | `markEventsSynced` | 938 | `(ids) => Effect<void, PSE>` | Mark as synced. |
| 19 | `recordSyncFailure` | 956 | `(ids, error, parkAfter?) => Effect<void, PSE>` | Count a refusal; park after `parkAfter`. Caller: `SyncClient.ts:492`. |
| 20 | `getParkedEvents` | 966 | `() => Effect<ReadonlyArray<ParkedEvent>, PSE>` | "the input to the sync screen's `blocked` row". No library caller. |
| 21 | `unparkEvents` | 973 | `(ids) => Effect<void, PSE>` | Manual retry. No library caller. |
| 22 | `scopeProgress` | 991 | `(requests) => Effect<ScopeProgressResult, PSE>` | Partition local events into buckets. No library caller. |
| 23 | `localStats` | 1000 | `() => Effect<ReadonlyArray<LocalTagStats>, PSE>` | Per-tag sync-state counts. No library caller. |
| 24 | `deleteEvents` | 1020 | `(ids) => Effect<number, EventDeletionRefused \| PSE>` | All-or-none deletion with refusal rules. No library caller. |
| 25 | `getPendingChains` | 1058 | `(deviceId, scope?: LineageEventFilter[], options?: PendingChainsOptions) => Effect<ReadonlyArray<EventChain>, PSE>` | Group unsynced local events into topologically sorted chains; `scope` is a prioritisation selector widened by unsynced ancestors. Callers: `PushScheduler.ts:312`, `SyncClient.ts`, `SyncServer.ts`. |

**Service `EventStoreReader`** (`:1091`, key `"EventStoreReader"`). Members, compared with `EventStore`:

| Member | Same as `EventStore`? |
|---|---|
| `registry` | identical |
| `getLatestSequenceNumber` | identical |
| `safeFrontier?`, `unregisteredTagsBetween?`, `safeFrontierChanges?`, `readRange?` | identical (optional, same signatures and doc text duplicated) |
| `subscribe` | identical |
| `getById` | identical |
| `captureContext` | identical (a write-side concern: only `append` consumes the context) |
| `queryStream` | identical, including `readOptions` |
| `queryEncodedStream` | identical |
| `queryCount` | identical |
| `subscribeToLatestSequence` | identical |
| `getPendingLocalEvents` | identical |
| `getPendingChains` | **differs**: `(deviceId: string) => Effect<ReadonlyArray<EventChain>, PSE>` (`:1226`). No `scope`, no `options`. The stores pass their three-argument function into this slot, which type-checks, but a caller holding only the Reader cannot pass a scope or a budget. |

Not in the Reader: `append`, `replicateFromRemote`, `insertReplicatedEvent`, `markEventsSynced`, `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress`, `localStats`, `deleteEvents`. Three of those are reads (`getParkedEvents`, `scopeProgress`, `localStats`) yet are absent from the read view; two Reader members are push-side sync concerns (`getPendingLocalEvents`, `getPendingChains`).

**Service `EventStoreWriter`** (`:1236`, key `"EventStoreWriter"`). Members: `registry`, `append`, `replicateFromRemote`, `insertReplicatedEvent`, `markEventsSynced`. All five signatures are identical to `EventStore`'s. The Writer's `insertReplicatedEvent` carries only the non-deprecated doc block (`:1263-1273`). Not in the Writer: `recordSyncFailure`, `unparkEvents`, `deleteEvents` (all mutations) and every read.

### Internal (non-exported) functions and state

None. The file is declarations only.

### Logic

- There is no runtime logic beyond `projectLayer` (one `Layer.flatMap`) and `makeGetByIdAndTag` (one `getById` plus a tag comparison inside `Effect.gen`, with a span carrying `eventstore.event_id` and `eventstore.expected_tag`).
- `append`'s conditional return type (`keyof Required extends never ? … : never`) is what makes an unsatisfied chain uncompilable. Every implementation returns `as any` for this reason (memory `:1315`, KV `:2050`).
- `queryStream` and `queryEncodedStream` infer `Reg` from the filters with an `infer R` conditional default (`:758-763`, `:784-789`), with an eslint disable for the `any`.
- Error-class split: `Schema.TaggedError` for the errors that cross the sync wire or are constructed in schemas; `Data.TaggedError` for `OptimisticLockError`, `EventStoreSchemaPendingError`, `EventNotFoundError`, `EventTagMismatchError`, `CommutativityViolationError`. The doc does not state why.

### Tests

No test targets this file directly; it is exercised through every store test. `test/subscribeContract.ts`, `deleteContract.ts`, `localOnlyContract.ts`, `encodedReadContract.ts`, `idsReadContract.ts`, `queryWindowContract.ts`, `advisoryReadContract.ts`, `backlinkTagContract.ts`, `unionCommutativityContract.ts` are the shared contract suites run against several stores. `makeGetByIdAndTag` is covered indirectly by `CommandBuilder.test.ts` (not verified line by line). `projectLayer` has no dedicated test.

### Notes

- Postgres specifics in the general contract: `queryStream` doc (`:714-754`: "single SQL query", "JSONB @> operator", "GIN index on `flat_ids`"), `queryCount` doc (`:802-850`: "`SELECT COUNT(*)`", "index-only scans"), `captureContext` doc (`:694`: "Postgres JSONB operators"), `subscribeToLatestSequence` doc (`:864`: "uses PG NOTIFY").
- RouteLab leftovers in docs: `TripCreated`, `networkModel` (`:682`, `:738-748`, `:833-844`); `UserLoggedInOnDevice`, `userLogin`, "survey observation" (`:1037-1052`); "the Observer prunes synced location fixes and the drafts of closed interviews" (`:1004`); "invisible to the FR" (`:948`); "the sync screen's `blocked` row" (`:964`); "The caller is a dated list of surveys" (`:981`); "settings screen" (`:998`); "a published questionnaire version decodes by compiling its XLSForm" (`:779`); `RespondentRefused`, `ScheduledSurveyAssignedToFR`, `QuestionnaireSurveyScheduled` (`:99-104`); "owner's decision (a), projector runtime plan, 2026-10-15" (`:323`); `routeLabEventsRegistry`, `UserAccountCreated` (`:1294-1296`).
- Stale comments: `// Declaring a tag for the Config service` above `EventStore` (`:555`); `// We define a specialized error for the cache/lookup` (`:279`); `OptimisticLockError`'s `try/catch` example (`:248-256`); `captureContext` says "creates a separate queryStream up to that sequence" which is true for memory but KV dies.
- `insertReplicatedEvent` has two consecutive JSDoc blocks (`:901-919`); the first marks it `@deprecated` in favour of `replicateFromRemote`, but `SyncServer.ts` and `SyncClient.ts` call it and the Writer's copy is not deprecated. Whether TypeScript applies the `@deprecated` tag from the earlier block is not verified.
- `getPendingChains` and `PendingChainsOptions` docs explain push batching for a phone backlog; the contract carries sync-queue mechanics (`deviceId`) for every backend.

---

## `GraphEventStoreClientMemory.ts` (1510 lines)

**Purpose.** An ephemeral `EventStore` over an Effect `Graph.DirectedGraph` held in one `TxRef`, with a `TxPubSub` for arrivals. It is the store the test suite, `projector/testing.ts` and (per its comment at `:648-651`) "training mode" run on. It has sequence numbers, so it supports `captureContext`, `subscribeToLatestSequence` and the optimistic lock; it does not implement parking, `scopeProgress` or scoped `getPendingChains` (those die).

**Entry points.** `memory.ts` exports `InMemoryStoreLayer`, `InMemoryReaderLayer`, `InMemoryWriterLayer` (plus `sequenceCursor` from `Cursor.ts`). `make` is exported from the module but from no entry point; `projector/testing.ts` imports `InMemoryStoreLayer` directly.

**Imports.** Internal: `GraphEventStoreClient.ts` (errors, services, `projectLayer`; types `AppendResult`, `EncodedEventNode`, `EventDeletionRefused`, `GraphStoreError`, `ReplicationResult`, `SequenceNumber`, `LocalTagStats`), `PendingChains.ts` (`selectPendingChains`; type `PendingChainsOptions`), `LocalOnly.ts` (`resolveLocalOnlyTags`; type), `EventDeletion.ts` (`refusalOf`), `Cursor.ts` (`seqCursorFor`, `sequenceStart`; type `SubscribeOptions`), `FilterMatch.ts` (`filterMatcher`, `matchesPayload`), `DraftEventChain.ts` (`ChainExecutionError`, `isInputSlot`, `isNodeRef`; type), `BacklinkMigration.ts` (`makeBacklinkMigrator`), `Commutativity.ts` (`backlinkPathEntry`, `enforceBacklinkTags`, `enforceCommutativity`, `presentBacklinks`; type `CommutativityReader`), `EventRegistry.ts` (`backlinkTagMismatch`, `ensureEmittable`; type), `EventHash.ts` (`hashEvent`, `toWireBacklinks`, `toWireEventId`), `LiveEventNodeBuilder.ts` (`buildEncodedEventNode`, `buildLiveEventNode`), `Uuid7.ts` (`makeUuid7s`), `LineageEventFilter.ts` (`pinnedFilters`; types), `SyncClient.ts` (`Fetcher`). Type-only: `EventChain.ts`, `FineGrainedContext.ts`, `GraphNode.ts`, `SyncProtocol.ts`. External: `effect` (`Filter`, `DateTime`, `Effect`, `Result`, `Graph`, `HashMap`, `Layer`, `Option`, `Schema`, `Stream`, `TxPubSub`, `TxQueue`, `TxRef`; types `Scope`, `Context`).
**Imported by.** Source: `memory.ts`, `projector/testing.ts`. Tests: `DistributedSync.test.ts`, `DraftEventChain.test.ts`, `MemoryGraphEventStore.test.ts`, `ReplicationStream.test.ts`, `SyncBatchSize.test.ts`, `SyncRpc.test.ts`, `backlinkTag.test.ts`, `commutativity.test.ts`, `fixtures.ts`, `golden-hashes.test.ts`, `projector/Consumer.test.ts`, `projector/Feed.test.ts`, `registry-evolution.test.ts`, `revise-payload.test.ts`, `unionCommutativity.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `make` | function (`:195`) | `<Reg>(eventRegistry: Reg, options?: LocalOnlyOptions) => Effect<Context.Service.Shape<typeof EventStore>, never, never>` | Builds one store instance (fresh state, fresh pubsub, fresh instance id). Dies at construction if `localOnlyTags` is invalid (`resolveLocalOnlyTags`). |
| `InMemoryStoreLayer` | function (`:1444`) | `(registry, options?: LocalOnlyOptions) => Layer<EventStore \| EventStoreReader \| EventStoreWriter>` | One `Layer.effect(EventStore, make(...))` and two `projectLayer` views over it, merged. Layers memoise, so the three services share one instance. |
| `InMemoryReaderLayer` | function (`:1475`) | `(registry, options?) => Layer<EventStoreReader>` | A separate store instance exposed only as a Reader. |
| `InMemoryWriterLayer` | function (`:1498`) | `(registry, options?) => Layer<EventStoreWriter>` | A separate store instance exposed only as a Writer. Two standalone layers built separately do not share state. |

### Internal (non-exported) functions and state

- `EventNode` (`:84`): stored record. `id, tag, payload` (encoded, canonical), `backlinks: Record<string,string>`, `flatIds` (ancestor closure), `backlinkPaths` (materialised commutativity paths), `sequenceNumber`, `occurredAt`, `persistedAt`, `syncedAt` (all `DateTime.Utc`), `isReplicated`, `isSynced`.
- `StoreState` (`:99`): `{ graph: Graph.DirectedGraph<EventNode, string>, idToIndex: HashMap<string, NodeIndex>, nextSequence: number }`. Edge data is the backlink key.
- `NotifyPayload` (`:105`): `{ id, sequence_number }`, the pubsub message.
- `toLiveEventNode` (`:125`): `Schema.decodeUnknownSync(definition.payload)(node.payload)` then `LiveEventNodeBuilder.buildLiveEventNode` with `sequenceNumber`, the three timestamps and `ancestorClosure: node.flatIds ?? []`. A decode failure throws (a defect with a raw schema error, not `StoredPayloadUndecodable`). An unknown tag makes `definition` undefined and throws a `TypeError`.
- `filterEvents` (`:156`): one pass over every graph node: sequence bounds (`from` inclusive, `max` inclusive), then `filterMatcher(filters)` on `{ id, tag, occurredAt ms, payload, ancestors: flatIds }`; collects and sorts by `sequenceNumber` ascending. O(N) per query, plus a sort.
- Inside `make`: `localOnly` (`:201`), `stateRef` (`:204`, starts `nextSequence: 1`), `pubsub` (`:211`, `TxPubSub.unbounded<NotifyPayload>`), `generateIds = makeUuid7s` (`:215`), `instanceId` (`:218`, one UUIDv7 per instance: a cursor from a previous instance replays).
- `getByIdRaw` (`:229`): `HashMap.get(idToIndex)` then `Graph.getNode`; `EventNotFoundError` on miss; builds the node without migration. Cast `eventRegistry as never` with a TS-limitation comment.
- `migrator` (`:262`): `makeBacklinkMigrator(eventRegistry, { fetchRaw: getByIdRaw })`, no materialisation option (cache only).
- `getById` (`:266`): `getByIdRaw` then `migrator.apply`.
- `commutativityReader` (`:272`): `node(id)` returns `{ id, tag, backlinks: presentBacklinks(node.immediateBacklinkIds), backlinkPaths (from the stored node, `{}` if absent), ancestorClosure }`; `withTag(ids, tag)` filters ids by stored tag.
- `allPendingChains` (`:525`): the chain builder (see Logic).
- `ParentProblem` (`:654`): internal `Missing | Mismatch` union kept inside the pure `Effect.tx` of `insertReplicatedEvent`. A JSDoc for `insertReplicatedEvent` sits above it (`:644-652`), so it documents the type rather than the function.
- `checkConflicts` (`:884`): the optimistic-lock scan (see Logic).

### Logic

**Storage layout.** One immutable `StoreState` in a `TxRef`. Nodes are keyed by graph index; `idToIndex` maps event id to index. Edges parent→child carry the backlink key and are added only by `append` (not by `insertReplicatedEvent`); no read uses the edges (reads use `flatIds`, and `deleteEvents` says so at `:1323-1325`). `nextSequence` is the next sequence number to assign; `getLatestSequenceNumber` is `max(0, nextSequence - 1)` (`:224`).

**`append`** (`:933`), in order:
1. `ensureEmittable(eventRegistry, tags)` — deprecated-tag check, fails `DeprecatedEventEmitted` (`:949`).
2. `now = DateTime.now`; `occurredAts[i] = node.occurredAt ?? now` (`:962-963`).
3. Each payload encoded with `Schema.encodeEffect(registry.events[tag].payload)`; failure becomes `ChainExecutionError` (`:967-979`).
4. One pass in chain order (`:993-1057`): resolve each backlink. A `NodeRef` must name an earlier node (`ChainExecutionError` otherwise); an `InputSlot` fails `ChainExecutionError` ("Unsatisfied input slot"); `null`/`undefined` fails `ChainExecutionError`; otherwise the value is taken as an id string. Then `hashEvent({ tag, payload: encoded, occurredAt, backlinks: resolved })` gives the id; named nodes go to `nameToId`/`namedIds`.
5. Read `currentState` once (`:1060`).
6. Optimistic lock: if `validatedAgainst` is given, `checkConflicts(context, currentState, inChainIds)` (`:1065-1071`).
7. Ancestor closure and `backlinkPaths` per node (`:1077-1156`). External parents are looked up in `currentState`; **a missing external parent is not an error**: its closure contribution is `[]` and its path entry gets `parentTag ""` (`:1122`, `:1143-1146`). In-chain parents use the earlier node's computed closure. Closure = parents ∪ each parent's closure, deduplicated with a `Set`. Path entry = `backlinkPathEntry(definition, parentId, parentTag, parentPaths)`.
8. `migrator.derivePending(...)` gives each node's effective backlinks (written plus derived added keys) (`:1160`).
9. `enforceBacklinkTags` (`:1179`): a target of the wrong tag fails `InvalidBacklinkTag`; a target not found is skipped (that is `Commutativity.ts`'s rule).
10. `enforceCommutativity` (`:1181`): fails `CommutativityViolationError`.
11. No cycle check. Ids are hashes over resolved backlinks and `NodeRef`s must point backward, so a cycle cannot be formed; `CycleDetected` is never raised.
12. One `Effect.tx` (`:1192-1289`): for each node, if `idToIndex` already has the id, record its existing sequence number and skip (idempotent; no sequence consumed, no notification). Otherwise add the node with `sequenceNumber = seqNum++`, `persistedAt = syncedAt = now`, `isReplicated = isSynced = false`, and add an edge from each parent present (in-chain via `indexById`, external via `state.idToIndex`). Then `TxRef.set` the new state and `TxPubSub.publish` one `NotifyPayload` per inserted event, inside the same transaction. `lastSeq` = max over existing and inserted chain sequences, or the current head if the chain is empty.
13. Return `{ ids, namedIds, insertedIds, lastSequenceNumber }` with brand casts.

The conflict check (step 6) reads `currentState` outside the write transaction (step 12), so a concurrent append landing between them is not seen by the check. The comment at `:1187-1191` claims atomicity only for the existence check and the write, which is accurate. Local-only tags need no special handling at append.

**`checkConflicts`** (`:884`): takes `pinnedFilters(context.filters)` (advisory filters excluded; `Option.none` when every filter is advisory, treated as `[]`). Scans every node with `sequenceNumber > context.atSequence` whose id is not in the chain being appended, and matches it per filter: `tag === filter.eventTag`, `filter.ids` membership, every ancestor of that filter's `tracesTo` present in `flatIds`, and `matchesPayload(payload, filter.payloadPredicate)`. Any match fails `OptimisticLockError({ expectedSequence: atSequence, actualSequence: max matching seq })`. It does **not** apply the filter's `occurredAt` window, and its lineage test is per filter, while reads (`filterMatcher`) pool lineage across all filters.

**Filters.** `filterEvents` uses `FilterMatch.filterMatcher`: tag in any filter's tag; every ancestor named by any filter present (pooled); window, `ids` and payload predicate evaluated per filter. Payload predicates run on the stored encoded payload via json-logic.

**Reads.**
- `queryStream` (`:302`): reads the state once when the effect runs, filters and sorts eagerly, returns `Stream.fromIterable` mapped through `toLiveEventNode` and `migrator.apply`. No 4th `readOptions` parameter.
- `queryEncodedStream` (`:328`): same selection, `buildEncodedEventNode` over the stored payload; no decode, no migration.
- `queryCount` (`:356`): `filterEvents(...).length`.
- `getPendingLocalEvents` (`:491`): every node with `!isReplicated && !isSynced && !localOnly.has(tag)`, sorted by sequence, built and migrated.

**Payload decode and backlink migration on read.** Decode with the registry's current payload schema; a `revisePayload` registry's schema decodes old shapes through its upcast member (`EventRegistry.ts:790-830`), so upcasting is implicit in the decode. Added backlinks (`addBacklink`) are derived by `migrator.apply` on every node returned by `getById`, `queryStream`, `subscribe` and `getPendingLocalEvents`; not by `queryEncodedStream`.

**`subscribe`** (`:408`):
1. `TxPubSub.subscribe(pubsub)` (scoped) — attach first.
2. `cutoff = getLatestSequenceNumber`.
3. `start = sequenceStart(options.from, instanceId, cutoff)`: `beginning`/absent → 0; `now` → cutoff; a token → its `seq` when `kind: "seq"` and the instance matches or is absent (a `sequenceCursor` token), else 0.
4. Backlog: `queryStream(filters, cutoff, start + 1)` (empty when `start >= cutoff`), unwrapped lazily; sequence order, which puts parents first because a parent always gets a lower sequence than its child.
5. Tail: `TxQueue.take` repeated, keep `sequence_number > cutoff` (the seam: at or below the cutoff comes from the backlog, above from the queue; no gap, no overlap), optional `takeUntil(id === until)`, look up the node in the current state, drop it if gone, apply `matcher`, build, migrate.
6. `until`: if the `until` id is already held at subscribe time (`untilHeld`, `:425`), the tail is empty and the stream ends after the backlog; otherwise the tail ends when the `until` id arrives (whether or not it matches).
7. Every element is `{ event, cursor: seqCursorFor(instanceId)(event.sequenceNumber) }`.
8. `onUndecodable` is ignored; an undecodable row is a defect.
Rewrites are never delivered because nothing republishes on `markEventsSynced`.

**`subscribeToLatestSequence`** (`:373`): `TxPubSub.acquireSubscriber` first, then reads the head; returns `Stream.make(head)` then each published `sequence_number`; releases the subscriber in `Stream.ensuring`. The comment notes attach-then-read can repeat one number.

**`captureContext`** (`:470`): `maxSeq = getLatestSequenceNumber`; for each named filter `queryStream([filter], maxSeq, 0)` run immediately (`Effect.all`), so each stream is a list materialised at capture; returns `{ streams, atSequence: maxSeq, filters }`. `@ts-expect-error` because the stream record type is not inferred (and the streams carry `PersistedStorageError` while `FineGrainedContext` declares `never`).

**Sync surface.**
- `markEventsSynced` (`:770`): one transaction; for every node (full scan) whose id is in the set and whose tag is not local-only, set `isSynced: true`. `syncedAt` is not updated. No notification.
- `getPendingChains` (`:516`): `allPendingChains(deviceId, scope)` then `selectPendingChains(chains, options)` (budget and window applied after building every chain). A non-empty `scope` dies: "getPendingChains(scope) is implemented only by the KV store" (`:534`).
- `allPendingChains` (`:525-638`): collect unsynced, non-replicated, non-local-only nodes in graph order; build parent→child adjacency among them from direct `backlinks`; roots = nodes with no unsynced parent; BFS forward from each unvisited root to collect a component; Kahn's topological sort within the component; each non-empty sort becomes an `EventChain` `{ chainId (UUIDv7), events: PersistedEvent[], createdAt: now, deviceId }` with `toWireEventId`/`toWireBacklinks`. One `generateIds(1)` per chain.
- `insertReplicatedEvent` (`:664`): in one pure `Effect.tx`, for each backlink: parent missing → `Missing`; `backlinkTagMismatch(registry, event.tag, key, parent.tag)` → `Mismatch`; else add the parent's `flatIds` to the closure (closure starts as the parent ids). Failures become `MissingCausalParent` or `InvalidBacklinkTag`. Then a second `Effect.tx`: skip if the id exists; else add a node with `flatIds = closure`, `backlinkPaths: {}`, `sequenceNumber = nextSequence`, `persistedAt = event.persistedAt ?? now`, `syncedAt = now`, `isReplicated = isSynced = true`, no edges, and publish. Parent checks run before the existence check, so re-inserting a held event whose parent was since deleted fails.
- `replicateFromRemote` (`:803`): if held, return `AlreadyExists` with the stored encoded fields; else `Fetcher.fetchEvent`, recompute `hashEvent` and fail `ContentAddressMismatch` on mismatch, recurse into every backlink sequentially (parents first), then `insertReplicatedEvent`, return `Fetched`. Nine remote error tags are wrapped as `PersistedStorageError` (`:867-877`).
- `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` (`:1398-1404`): `Effect.die(new Error("… is implemented only by the KV store"))`.
- `localStats` (`:1406`): per tag, `received` if replicated, else `localOnly` if the tag is local-only, else `uploaded` if synced, else `pending`. `blocked` is always 0.

**`deleteEvents`** (`:1327`): one transaction. `found` = requested ids present. `withDescendants` = every requested id that appears in the `flatIds` of any node not being deleted (full scan). `refusalOf` with `pending = !isReplicated && !isSynced && !localOnly.has(tag)`. Refusal fails `EventDeletionRefused`; nothing found returns 0; else `Graph.removeNodes` and remove ids from `idToIndex`; returns the count. Absent ids are ignored.

**Concurrency.** All state changes go through `Effect.tx` over `TxRef`/`TxPubSub`. Append validation reads a snapshot, then writes in a separate transaction (see above).

**Errors.** Unexpected failures in reads are mapped to `PersistedStorageError`; decode failures are defects thrown inside `Stream.map` or `Effect.flatMap`.

**Observability.** None (no spans, no metrics, no logs).

**Limits.** Every query, conflict check, `markEventsSynced`, pending scan and deletion is a full scan of the graph. Stated bound at `:1325`: "this store holds tests and the training world only".

### Tests

- `test/MemoryGraphEventStore.test.ts`: append and query, sequence tracking, `getById` hit and miss, lineage `tracesTo`, isolation of unrelated trees, pending events, `markEventsSynced`, `insertReplicatedEvent`, optimistic-lock conflict; plus the shared contracts: query window, subscribe, advisory reads, ids reads (with contexts), encoded reads, local-only (`parking: false`), delete.
- `test/backlinkTag.test.ts` (`backlinkTagContract.ts`), `test/unionCommutativity.test.ts`, `test/commutativity.test.ts`, `test/registry-evolution.test.ts`, `test/revise-payload.test.ts`, `test/golden-hashes.test.ts`: rule checks, registry evolution and hashing on this store.
- Sync: `DistributedSync.test.ts`, `ReplicationStream.test.ts`, `SyncBatchSize.test.ts`, `SyncRpc.test.ts` use it as hub and client.
- Not tested: `append` with an absent external parent (the backlink-tag contract tolerates success, `backlinkTagContract.ts:150-177`); `checkConflicts` ignoring windows; the conflict-check race; `deleteEvents` of a replicated event's parent; decode failure behaviour.

### Notes

- Two doc comments stacked above `toLiveEventNode` (`:114-124`); the first ("Convert an EventNode to a LiveEventNode with ghost backlinks") is a leftover.
- Orphan `/* eslint-enable @typescript-eslint/no-explicit-any */` at `:151` with no matching disable.
- Casts: `eventRegistry as never` at `:252` and `:508` (comments: TS cannot narrow `Reg` to the caller's `R`); `as any` on `append` (`:1315`); `@ts-expect-error` on `captureContext` (`:473`); brand casts on the result (`:1298-1307`); `as FetchEventResponse` (`:828`, `:835`).
- "Same rule as the KV store, and it matters that the two agree: this is the store the tests and training mode run on" (`:648-651`) — yet the two stores disagree on missing parents at append (see conformance table).
- The `Graph` structure is used as an indexed node list; its edges are written but never read.

---

## `GraphEventStoreClientKV.ts` (2264 lines)

**Purpose.** An `EventStore` over a synchronous `ListenableKV` (the phone's MMKV through an adapter). It abolishes sequence numbers so that two JavaScript runtimes on one storage file (the app and an Expo headless task) never coordinate a counter. Reads go through a per-runtime in-memory index built lazily from the `ges:m:` records and kept fresh by the KV's change listener. Ordering is by `(occurredAt, id)`; cursors are per-writer vectors. It is the only store that implements parking, `scopeProgress`, scoped `getPendingChains`, and store-call metrics.

**Entry points.** `kv.ts` exports `KVStoreLayer`, `KVReaderLayer`, `KVWriterLayer`, and `make` as `makeKVEventStore`. `KVStoreOptions` and `KVStoreLayerOptions` are not re-exported from any entry point (types reachable only through the function signatures).

**Imports.** Internal: `DraftEventChain.ts` (`ChainExecutionError`, `isInputSlot`, `isNodeRef`; type), `EventHash.ts` (`hashEvent`, `toWireBacklinks`, `toWireEventId`), `BacklinkMigration.ts` (`makeBacklinkMigrator`), `Commutativity.ts` (`backlinkPathEntry`, `enforceBacklinkTags`, `enforceCommutativity`, `presentBacklinks`; type), `EventRegistry.ts` (`backlinkTagMismatch`, `ensureEmittable`; type), `Cursor.ts` (`decodeCursor`, `encodeCursor`; types `CursorToken`, `SubscribeFrom`, `SubscribeOptions`), `FilterMatch.ts` (`filterMatcher`; type `FilterMatcher`), `GraphEventStoreClient.ts` (errors, services, `projectLayer`, `StoredPayloadUndecodable`; types), `Uuid7.ts`, `LiveEventNodeBuilder.ts`, `ListenableKeyValueStore.ts` (service; type `ListenableKV`), `ListenableKeyValueStoreMemory.ts` (`ListenableKVLayerFrom`), `SyncClient.ts` (`Fetcher`), `PendingChains.ts` (`takeWithinBudget`; type), `LocalOnly.ts`, `EventDeletion.ts` (`childTagsByParent`, `descendantsFirst`, `refusalOf`), `KVStoreMetrics.ts` (`elapsedMs`, `resolveCallLabel`; types). Type-only: `EventChain.ts`, `FineGrainedContext.ts`, `GraphNode.ts`, `LineageEventFilter.ts`, `SyncProtocol.ts`. External: `effect` (`Clock`, `Filter`, `DateTime`, `Effect`, `Result`, `Layer`, `Option`, `SchemaIssue`, `PubSub`, `Schema`, `Stream`; types `Context`, `Scope`).
**Imported by.** Source: `kv.ts`. Tests: `InMemoryProjector.test.ts`, `KVGraphEventStore.test.ts`, `KVStoreMetrics.test.ts`, `PushScheduler.test.ts`, `backlinkTag.test.ts`, `registry-evolution.test.ts`, `unionCommutativity.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `KVStoreOptions` | interface (`:234`) | extends `LocalOnlyOptions`; `warmIndex?: boolean`, `writer?: string` (default `"main"`), `onUndecodablePayload?: (StoredPayloadUndecodable) => void`, `onMetric?: (KVStoreMetric) => void` | Store options. `writer` is a role: one persisted counter per role; two live instances must not share one. |
| `make` | function (`:264`) | `<Reg>(eventRegistry, options?: KVStoreOptions) => Effect<Context.Service.Shape<typeof EventStore>, never, ListenableKeyValueStore \| Scope>` | Builds the store; registers a finalizer that removes the listener, drops the index and shuts the arrivals pubsub. |
| `KVStoreLayerOptions` | interface (`:2182`) | `KVStoreOptions & { kv: ListenableKV }` | Layer options. |
| `KVStoreLayer` | function (`:2191`) | `(registry, options: KVStoreLayerOptions) => Layer<EventStore \| EventStoreReader \| EventStoreWriter>` | One store over `options.kv` plus Reader and Writer views (shared instance). |
| `KVReaderLayer` | function (`:2224`) | same options → `Layer<EventStoreReader>` | Separate store instance as a Reader. State is in the KV, so it sees writes by any other instance on the same KV. |
| `KVWriterLayer` | function (`:2250`) | same options → `Layer<EventStoreWriter>` | Separate store instance as a Writer; "the shape the headless runtime uses: append-only, never builds the read index". |

### Internal (non-exported) functions and state

Module level:
- `formatIssue` (`:81`): `SchemaIssue.makeFormatterDefault()`, for `StoredPayloadUndecodable.detail`.
- Key constants (`:95-103`): `EVENT_KEY_PREFIX = "ges:e:"`, `META_KEY_PREFIX = "ges:m:"`, `WRITER_COUNTER_PREFIX = "ges:w:"`, `INSTANCE_KEY = "ges:instance"`, `LEGACY_WRITER = "legacy"`; `eventKey(id)`, `metaKey(id)` (`:105-106`).
- `StoredEvent` (`:113`), `StoredMeta` (`:121`): see Logic.
- `readJson(kv, key)` (`:151`): `Option.map(kv.getString(key), JSON.parse)`. A malformed JSON value throws.
- `dieSeqUnsupported(method)` (`:162`): `Effect.die(new Error("KV event store does not support sequence-number semantics: <method>"))`.
- `hasSequenceBound(max?, from?)` (`:172`): true when `max` is set or `from > 0`. A lower bound of 0 is the identity bound (InMemoryProjector passes 0).
- `toLiveEventNode(registry, id, event, meta, onUndecodable?)` (`:189`): `Schema.decodeUnknownResult`; on failure builds `StoredPayloadUndecodable` with `formatIssue`, calls the callback, then `throw`s (a defect). Builds with `sequenceNumber: 0`, `occurredAt/persistedAt/syncedAt` from epoch ms, `ancestorClosure: meta.flatIds`. Section header says "Helpers shared with the memory implementation" (`:176`) but nothing in it is shared.

Inside `make`:
- `kv`, `onUndecodablePayload`, `onMetric`, `clock` (`:273-279`); `generateIds = makeUuid7s`; `writer = options.writer ?? "main"` (`:286`); `localOnly` (`:289`).
- `instanceId` (`:295`): read `ges:instance`; if absent, mint a UUIDv7, `kv.set`, and read back (last writer wins if two runtimes race).
- `nextWriterSeq()` (`:311`): read `ges:w:<writer>`, add 1 (start 1), write it back, return. Written before the event, so a crash leaves a gap, never a reuse. Not atomic across two instances sharing a role.
- `IndexEntry` (`:335`): `{ id, tag, occurredAt, flatIds, isReplicated, isSynced, isParked, writer, n }`.
- `arrivals` (`:352`): `PubSub.unbounded<IndexEntry>`, new events only.
- `subscribers` (`:355`), `published` (`:361`), `keysReadByBuild` (`:460`): mutable counters for metrics.
- `ReadIndex` (`:377`): `{ byId: Map<id, IndexEntry>, byTag: Map<tag, Map<id, IndexEntry>> }`; `index` and `indexListener` (`:382-383`), mutable, null until built.
- `toIndexEntry` (`:385`): `isParked = syncParkedAt !== undefined`, `writer = meta.writer ?? "legacy"`, `n = meta.n ?? 0`.
- `upsertIndexEntry(idx, key)` (`:397`): re-read `m:` for the key; remove from the old tag bucket if the entry is gone or the tag changed; delete from `byId` if gone; else set in `byId` and its tag bucket (in-place replace keeps insertion position). The only writer of the index.
- `ensureReadIndex()` (`:421`): builds once. Attaches `kv.listen` first: for a changed `ges:m:` key, `isNew = !byId.has(id)` before upserting; after the upsert, a new entry is published to `arrivals` with `Effect.runSync(PubSub.publish(...))` (timed into `published` when metrics are on). Then scans `kv.getAllKeys()` and upserts every `ges:m:` key.
- `report(...)` (`:463`): emits one `KVStoreMetric` with `elapsedMs(start, Clock.currentTimeNanos)`.
- `readyIndex` (`:482`): the index as an effect; when `onMetric` is set it times the build and emits `INDEX_BUILD` (`scanned` = keys read, `hits` = entries).
- `ensureIndex()` (`:500`): `ensureReadIndex().byId`.
- `candidatesFor(filters)` (`:507`): union of the tag buckets of the filters' distinct tags.
- `byOccurredAtThenId` (`:526`): canonical comparator.
- `causalTimeOrder(entries)` (`:537`): DFS in `(occurredAt, id)` order that emits each entry's in-set ancestors (from `flatIds`, sorted the same way) before it.
- `Heads`, `headsOf(entries)` (`:557-563`): per-writer max `n`.
- `kvCursor(heads)` (`:565`): `encodeCursor({ v: 1, kind: "kv", instance: instanceId, heads })`.
- `resolveStart(from, snapshotHeads)` (`:578`): `beginning`/absent → all unseen, start heads `{}`; `now` → none unseen, start heads = snapshot; a readable `kv` token of this instance → unseen iff `e.n > heads[e.writer] ?? 0`; anything else replays from the beginning.
- `filterIndex(filters, matcher)` (`:605`): candidates admitted by `matcher.admitsWithoutPayload` (tag, pooled lineage, per-filter window and ids), sorted by `(occurredAt, id)`; returns `visited` count too.
- `measuredQuery(build)` (`:630`), `measuredCount(run)` (`:885`): wrap a query in `Effect.try`; with metrics, ensure the index, resolve the call label, and emit `QUERY_STREAM` at stream end (`hits` = emitted) or `QUERY_COUNT`.
- `readStored(id)` (`:659`): both records or null. `materializeIfMatching(entry, matcher)` (`:667`): `readStored`, then the exact `matcher` with the payload.
- `getByIdRaw` (`:689`), `migrator` (`:716`), `getById` (`:720`), `readMeta` (`:725`), `commutativityReader` (`:732`): as in memory, reading `m:` for `backlinkPaths` and tags.
- `pendingEntries()` (`:1015`): index entries `!isReplicated && !isSynced && !localOnly`, sorted `(occurredAt, id)`.
- `sendableEntries()` (`:1040`): pending minus parked entries and minus any entry whose `flatIds` include a parked id.
- `DEFAULT_PARK_AFTER = 5` (`:1080`).
- `CompiledSelector`, `compileSelector`, `selectorMatches` (`:1159-1190`): per-tag lists of ancestor sets plus an inclusive span; an empty scope selects on time alone.
- `pendingInScope(scope)` (`:1304`): seeds indexed by tag (each seed's own `tracesTo`, so seeds union); sendable entries matching a seed are selected together with every sendable entry in their `flatIds`; sorted `(occurredAt, id)`.
- `pendingComponents(entries)` (`:1371`): union-find over `flatIds` restricted to the given entries, with path compression; components in first-member order.
- `boundedEntries(entries, options)` (`:1408`): components filtered by `options.admit({ first, last })` (a fold, not `Math.min(...)`), then `takeWithinBudget(components, size, options)` flattened.
- `childTags` (`:2057`): `childTagsByParent(eventRegistry)`, once per store.

### Logic

**Storage layout.** Two JSON records per event:

```
ges:e:<id>  StoredEvent  { tag, payload (canonical encoded), backlinks: {key: id}, occurredAt: epoch ms }   immutable; hashes to <id>
ges:m:<id>  StoredMeta   { tag, occurredAt, flatIds, backlinkPaths, backlinks, isReplicated, isSynced,
                           persistedAt, syncedAt (ms), syncAttempts?, syncLastError?, syncParkedAt?,
                           writer?, n? }                                                          mutable bookkeeping
ges:w:<writer>   last-used per-role counter (decimal string)
ges:instance     store identity (UUIDv7), shared by every runtime on the KV
```

`m:` is written last and is the commit record: readers and the index trust only `m:`; a crash between the writes leaves an invisible `e:` orphan that a retry overwrites (`:87-93`). `backlinks` is stored in both records. Parking fields and `writer`/`n` are optional so older records read as "never attempted" and `writer: "legacy", n: 0`.

**Read index.** Per runtime, in memory, compact metadata only (no payloads). Built lazily by the first call that needs it (`ensureReadIndex`), or eagerly with `warmIndex` (`:2138-2141`). The listener is attached before the initial scan, so writes landing mid-scan are seen by the scan or the listener; upserts are idempotent. Every `m:` change from any runtime updates it. `deleteEvents` also upserts directly in case a delete is not notified (`:2114-2116`).

**`append`** (`:1754`), in order:
1. `validatedAgainst` present → `dieSeqUnsupported("append({ validatedAgainst })")` (`:1765`). The optimistic lock is not supported.
2. Metrics start time if `onMetric`.
3. `ensureEmittable` — deprecated-tag check (`:1771`).
4. `now`; `occurredAts`; payloads encoded with the registry schema, failure → `ChainExecutionError` (`:1778-1795`).
5. Resolve backlinks and hash ids in one pass, identical rules to memory (`:1808-1867`).
6. External parents must exist: each distinct external parent's `m:` is read; absent → `MissingCausalParent` (`:1874-1888`). This is the whole read cost of an append (no index needed).
7. Closure and `backlinkPaths` per node from in-chain results and external parents' `m:` (`:1891-1935`); same derivation as memory.
8. `migrator.derivePending` (`:1939`).
9. `enforceBacklinkTags` (`:1960`). An external parent is known to exist by step 6, so in practice nothing is skipped here.
10. `enforceCommutativity` (`:1962`).
11. No cycle check (same reasoning as memory).
12. Write phase, fully synchronous inside one `Effect.try` (`:1976-2010`): for each node, skip if `kv.contains(ges:m:<id>)` (idempotent); else `n = nextWriterSeq()`, write `e:` then `m:` with `isReplicated = isSynced = false`, `persistedAt = syncedAt = now`, `writer`, `n`. Each `m:` write fires the index listener synchronously (if this runtime's index is built), which publishes the arrival before `kv.set` returns.
13. Metrics: `APPEND` (`hits` = inserted) and, if any arrival was published, `PUBLISH` (`scanned` = live subscribers, `hits` = arrivals, `ms` = summed publish time).
14. Return `{ ids, namedIds, insertedIds, lastSequenceNumber: 0 }`.

Atomicity: none across a chain. A throw in the middle of step 12 leaves the earlier events committed (topological order, so never a child without its parent) and fails with `PersistedStorageError`; a retry converges. Within one runtime, the synchronous write phase cannot interleave with another append; across runtimes, identical ids are identical content and distinct ids write distinct keys (`:1964-1969`). Local-only tags are written like any other.

**Filters.** `filterMatcher` as in memory, applied in two steps: `admitsWithoutPayload` on index entries (tag bucket, pooled lineage, per-filter window and ids), then the exact match with the payload after reading `e:` (`materializeIfMatching`). Only the filters' tag buckets are visited.

**Reads.**
- `queryStream` (`:756`): `hasSequenceBound` → die. Otherwise the candidate list is fixed and sorted when the effect runs; each element's `e:` and `m:` are read when the stream is pulled (an event deleted in between is skipped), matched, decoded with `onUndecodablePayload`, and migrated. Order `(occurredAt, id)`, not sequence. `readOptions` is not declared.
- `queryEncodedStream` (`:814`): same walk, `buildEncodedEventNode` with `sequenceNumber: 0`.
- `queryCount` (`:858`): same walk; if every filter's `payloadPredicate === true` the count is the index entry count (no payload reads); else entries surviving `materializeIfMatching`.
- `getById` (`:720`): `m:` and `e:` direct reads, no index; decode without the `onUndecodablePayload` callback; migrate.
- `getPendingLocalEvents` (`:1050`): `pendingEntries()` (includes parked events), read, decode (no callback), migrate. Order `(occurredAt, id)`.

**Payload decode and backlink migration on read.** Same as memory: decode with the current registry schema (upcast implicit); `migrator.apply` on `getById`, `queryStream`, `subscribe`, `getPendingLocalEvents`; never on `queryEncodedStream`. The migrator caches per event for the runtime's life (no materialisation to the KV).

**`subscribe`** (`:903`):
1. Ensure the index (measured when metrics on).
2. `PubSub.subscribe(arrivals)` — attach first (scoped); count `subscribers` with `acquireRelease`.
3. `snapshot = [...idx.values()]`, `snapshotHeads = headsOf(snapshot)`, `resolveStart(from, snapshotHeads)`.
4. `inSnapshot` = every held id. `untilHeld = inSnapshot.has(until)`.
5. Backlog = `candidatesFor(filters)` that are `unseen` and pass `admitsWithoutPayload`, put in `causalTimeOrder` (time order, ancestors pulled forward), materialised and exactly matched, decoded, migrated. Cursor: every backlog element carries `kvCursor(startHeads)` except the last delivered one, which carries `kvCursor(snapshotHeads)` (`Stream.zipWithNext`). A mid-backlog cursor therefore resumes at the start (repeat, never skip).
6. Tail = `Stream.fromSubscription(tail)`, optional `takeUntil(id === until)`, drop ids in `inSnapshot` (the seam: an arrival between attach and snapshot is in both and dropped from the tail by id), `admitsWithoutPayload`, materialise and match, migrate; `mapAccum` from `snapshotHeads`, setting `heads[entry.writer] = entry.n` per delivered event, and the element's cursor is `kvCursor(nextHeads)`.
7. `untilHeld` → tail empty.
8. Metric `SUBSCRIBE` (`scanned` = snapshot size, `hits` = backlog entries).
9. `onUndecodable` ignored; `onUndecodablePayload` called and then a defect.
Rewrites (sync bookkeeping on `m:`) are not new in the listener and are never published.

**`captureContext`** (`:2162`): `() => dieSeqUnsupported("captureContext")`. `getLatestSequenceNumber` (`:2145`) and `subscribeToLatestSequence` (`:2159`) are dying effect values.

**Sync surface.**
- `markEventsSynced` (`:1065`): per id, rewrite `m:` with `isSynced: true` unless absent or local-only. Parking fields and `syncedAt` are left as they were.
- `recordSyncFailure(ids, error, parkAfter = 5)` (`:1082`): per id (skip absent or local-only), `syncAttempts += 1`, `syncLastError = error`, `syncParkedAt` kept if set, else `Date.now()` once attempts reach `parkAfter`. Uses `Date.now()`, not the Effect `Clock`.
- `getParkedEvents` (`:1110`): pending entries with `isParked`, each with `attempts`, `lastError` (default `"unknown"`), `parkedAt` (default 0) from `m:`.
- `unparkEvents` (`:1132`): drop `syncParkedAt` and `syncAttempts` (keeps `syncLastError`).
- `localStats` (`:1197`): `received` / `localOnly` / `uploaded` / `blocked` (parked, or a parked id in `flatIds`) / `pending`, from the index only.
- `scopeProgress` (`:1230`): one pass over the index; skip replicated and local-only; first request whose any selector matches gets the event, else `unmatched`; `total += 1`; synced → `sent`; else `pending`, and `blocked` if parked or behind a parked ancestor. `oldestPendingAt` is initialised to `null` and never assigned (`:1254-1284`).
- `getPendingChains(deviceId, scope?, options?)` (`:1436`): entries = `sendableEntries()` (no or empty scope) or `pendingInScope(scope)`; `boundedEntries(entries, options)` applies the window and budget on causal components before reading any payload; read `e:` per entry; then the same adjacency, roots, BFS and Kahn sort as memory over direct `backlinks`; chain ids minted in one `generateIds(n)` call.
- `insertReplicatedEvent` (`:1566`): return if `m:` exists (before any parent check); read every parent's `m:`; first absent → `MissingCausalParent`; first key whose parent tag fails `backlinkTagMismatch` → `InvalidBacklinkTag` (with `!` assertions, `:1606`, `:1612`); closure = parent ids ∪ parents' `flatIds`; `n = nextWriterSeq()`; write `e:` then `m:` with `backlinkPaths: {}`, `isReplicated = isSynced = true`, `persistedAt = event.persistedAt ?? now`, `syncedAt = now`, `writer`, `n`.
- `replicateFromRemote` (`:1678`): identical algorithm to memory's (held → `AlreadyExists`; fetch; hash check; parents first, sequential; insert; same nine error tags wrapped).

**`deleteEvents`** (`:2074`): ensure the index; `entries` = requested ids in the index; descendant check visits only the tag buckets of tags that may backlink a candidate's tag (`childTags`) plus buckets of tags the registry does not know; `withDescendants` and `refusalOf` as in memory. On success, in `descendantsFirst` order: remove `m:` (the commit), remove `e:`, upsert the index. Then remove `e:` for requested ids not in the index (orphans of an interrupted earlier deletion). Metric `DELETE` (`scanned` = entries visited, `hits` = deleted). Stated cost: ~50 ms for 500 events on a Nokia 3.1 (`:2071-2072`).

**Concurrency.** No locks. Single-runtime safety comes from synchronous write phases; cross-runtime safety from content addressing and per-role counters. The arrivals publish runs inside the KV listener via `Effect.runSync`.

**Errors.** KV calls are wrapped in `Effect.try` → `PersistedStorageError`. Unsupported members die. Undecodable payloads are named defects. Remote errors in `replicateFromRemote` become `PersistedStorageError`.

**Observability.** `onMetric` with ops `INDEX_BUILD`, `QUERY_STREAM`, `QUERY_COUNT`, `SUBSCRIBE`, `PUBLISH`, `APPEND`, `DELETE`; labels from `resolveCallLabel` (explicit `StoreCallLabel` or the current span name). No spans or logs of its own.

**Limits and magic numbers.** `DEFAULT_PARK_AFTER = 5`. Index memory bounded by metadata ("dominated by flatIds"). Comments cite location fixes every 10–30 s and a 150,000-event store (`:367-371`, test bench at `KVGraphEventStore.test.ts:1628`).

### Tests

- `test/KVGraphEventStore.test.ts`: append and `getById`; convergence on re-append; identical ids across two stores; `MissingCausalParent` on an absent parent; queries (tag, `(occurredAt, id)` order, lineage, payload predicate, count cardinality, index freshness); cross-instance freshness and `warmIndex`; pending events and `markEventsSynced`; topological chains; replicated events never pending; `replicateFromRemote` hash check and dedup; chain ids from Clock/Random; the die surface (`getLatestSequenceNumber`, `subscribeToLatestSequence`, `captureContext`, sequence bounds, `validatedAgainst`) and the zero lower bound; scoped `getPendingChains` (ancestor closure, ordering, exclusion, seed union, parking, propagation without spreading, threshold, unpark, budget, oversize first chain, `localStats`, empty scope); closure derivation and orphan refusal in `insertReplicatedEvent`; `scopeProgress` (partition, span, time-only scope, sent/pending, blocked, replicated excluded); writer stamps and the shared instance id; subscribe across runtimes; tag index equivalence with a full scan, survival across sync marking and reload, a 500-in-150,000 bench; contracts: query window, ids reads (no contexts), subscribe, encoded reads, local-only (with parking), delete.
- `test/KVStoreMetrics.test.ts`: label resolution; per-op metric contents; no calls when `onMetric` is absent.
- `test/backlinkTag.test.ts`, `test/unionCommutativity.test.ts`, `test/registry-evolution.test.ts`, `test/InMemoryProjector.test.ts`, `test/PushScheduler.test.ts`: run against this store.
- Not tested: `oldestPendingAt` (no test or source reads it, grep); mid-chain write failure; malformed JSON in a record; `recordSyncFailure` timing under `TestClock`.

### Notes

- `// Assemble — remaining methods land in subsequent TDD cycles` (`:2135`) is stale: every member is assembled.
- `queryStream`'s long cast comment (`:794-805`) records a past `TagsFromFilters<R, never>` bug that was fixed.
- `compileSelector` (`:1165-1178`) and `pendingInScope`'s seed index (`:1327-1338`) are the same code written twice in one file.
- RouteLab and phone specifics: "Expo headless task" (`:244-246`, `:160`), "tells the FR it needs support" (`:252`), "Nokia 3.1" (`:2072`), "location fix", "draft", "GPS fixes" (`:367-369`, `:1325`), "survey" (`:1322`), "routes under terminal A … agencies under network N" (`:1316-1317`), docs plan paths (`:185`), the 2026-11-08 incident (`:1956`).
- Casts: `eventRegistry as never` (`:704`, `:1060`), `as any` on `queryStream` (`:807`), `append` (`:2050`), `subscribe` (`:2158`), each with a TS-limitation comment.

---

## `ListenableKeyValueStore.ts` (36 lines)

**Purpose.** The storage capability the KV store needs, modelled on react-native-mmkv: synchronous get/set/remove/contains/list plus a change listener that fires for writes from any runtime on the same file.

**Entry points.** `kv.ts` (`ListenableKeyValueStore`, `type ListenableKV`).

**Imports.** None internal. External: `effect` (`Context`; type `Option`).
**Imported by.** `GraphEventStoreClientKV.ts`, `ListenableKeyValueStoreMemory.ts`, `StreamState.ts` [type], `kv.ts`. Tests: `KVGraphEventStore.test.ts`, `StreamState.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `ListenableKV` | interface (`:20`) | `getString(key): Option<string>`, `set(key, value): void`, `remove(key): boolean` (whether it existed), `contains(key): boolean`, `getAllKeys(): ReadonlyArray<string>`, `listen(cb: (changedKey) => void): { remove(): void }` | The synchronous surface. |
| `ListenableKeyValueStore` | `Context.Service` (`:33`) | key `"ListenableKeyValueStore"`, shape `ListenableKV` | Service tag. |

### Internal (non-exported) functions and state

None.

### Logic

Declarations only. The doc (`:9-13`) says the store wraps calls in `Effect.sync`; the KV store actually uses `Effect.try` and also calls the KV directly inside plain functions (`nextWriterSeq`, the listener).

### Tests

Exercised through `ListenableKeyValueStore.test.ts` (memory implementation) and the KV store tests.

### Notes

MMKV and Expo are named in the doc; the interface itself is generic. Also used by `StreamState.ts`, so it is not KV-store-private.

---

## `ListenableKeyValueStoreMemory.ts` (47 lines)

**Purpose.** An in-memory `ListenableKV` (a `Map` plus a listener `Set`) for tests and non-persistent use. Sharing one instance between two store layers simulates two runtimes on one MMKV file.

**Entry points.** `kv.ts` (`makeMemoryListenableKV`, `MemoryListenableKVLayer`, `ListenableKVLayerFrom`).

**Imports.** Internal: `ListenableKeyValueStore.ts` (service; type). External: `effect` (`Layer`, `Option`).
**Imported by.** `GraphEventStoreClientKV.ts` (`ListenableKVLayerFrom`), `kv.ts`. Tests: `InMemoryProjector.test.ts`, `KVGraphEventStore.test.ts`, `KVStoreMetrics.test.ts`, `ListenableKeyValueStore.test.ts`, `PushScheduler.test.ts`, `StreamState.test.ts`, `backlinkTag.test.ts`, `registry-evolution.test.ts`, `unionCommutativity.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `makeMemoryListenableKV` | function (`:14`) | `() => ListenableKV` | Map-backed KV; `set` always notifies; `remove` notifies only when the key existed. |
| `MemoryListenableKVLayer` | Layer (`:43`) | `Layer.sync(ListenableKeyValueStore, makeMemoryListenableKV)` | Fresh KV per layer build. No caller in `src` besides `kv.ts` (grep). |
| `ListenableKVLayerFrom` | function (`:46`) | `(kv) => Layer.succeed(ListenableKeyValueStore, kv)` | Wrap an existing instance. Used by every KV layer. |

### Internal (non-exported) functions and state

`data: Map<string,string>`, `listeners: Set<cb>`, `notify(key)` iterating listeners synchronously (`:15-20`).

### Logic

Listeners are called synchronously inside `set`/`remove`, in registration order. A listener that throws aborts the `set` after the data was written (no isolation).

### Tests

`test/ListenableKeyValueStore.test.ts`: get none/some, remove with existence result, `getAllKeys`, listen fires for set and remove until removed, two handles observe each other.

### Notes

None.

---

## `KVStoreMetrics.ts` (65 lines)

**Purpose.** Metric types and call-label resolution for the KV store's optional `onMetric` hook: what one store call cost and how much of the index it visited.

**Entry points.** `kv.ts` (`StoreCallLabel`, `UNLABELLED`, `resolveCallLabel`, `withStoreCallLabel`, types `KVStoreMetric`, `KVStoreOp`). `elapsedMs` is not re-exported.

**Imports.** None internal. External: `effect` (`Context`, `Effect`, `Option`).
**Imported by.** `GraphEventStoreClientKV.ts`, `kv.ts`. Tests: `KVStoreMetrics.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `KVStoreOp` | type (`:21`) | `"INDEX_BUILD" \| "QUERY_STREAM" \| "QUERY_COUNT" \| "SUBSCRIBE" \| "PUBLISH" \| "APPEND" \| "DELETE"` | Operation kind. |
| `KVStoreMetric` | interface (`:30`) | `op, label, ms, scanned, hits` | One measurement; per-op meaning of `scanned`/`hits` in the module doc (`:7-17`). |
| `UNLABELLED` | const (`:39`) | `"UNLABELLED"` | Default label. |
| `StoreCallLabel` | `Context.Reference<string>` (`:42`) | key `"graph-eventstore/StoreCallLabel"`, default `UNLABELLED` | Explicit label for calls under it. |
| `withStoreCallLabel` | function (`:46`) | `(label) => (self: Effect<A,E,R>) => Effect<A,E,R>` | `Effect.provideService(self, StoreCallLabel, label)`. |
| `resolveCallLabel` | `Effect<string>` (`:56`) | — | Explicit label, else current span name, else `UNLABELLED`. |
| `elapsedMs` | function (`:64`) | `(startNanos: bigint, endNanos: bigint) => number` | Nanoseconds to milliseconds. |

### Internal (non-exported) functions and state

None.

### Logic

Pure helpers. The label is resolved at the call site so the caller's span is current.

### Tests

`test/KVStoreMetrics.test.ts`: explicit label beats span name; span name used; default `UNLABELLED`; per-op metrics from the KV store; no calls without `onMetric`.

### Notes

Module doc cites "the Observer" and `docs/plans/2026-11-29-observer-device-performance-plan.md` (`:3-5`). Nothing here is KV-specific except the op names; it could serve any store.

---

## `EventDeletion.ts` (102 lines)

**Purpose.** What all four stores share for `deleteEvents`: which tags can hold a given tag's children, the refusal rules, and the descendants-first write order for stores without transactions.

**Entry points.** Internal only (not re-exported).

**Imports.** Internal: `BacklinkMigration.ts` (`backlinkMigrationsOf`), `EventRegistry.ts` (`backlinkTargets`; type `SealedEventRegistry`), `GraphEventStoreClient.ts` (`EventDeletionRefused`; type `DeletionRefusalReason`). External: `effect` (`Array`, `Order`).
**Imported by.** All four stores. Tests: none directly (exercised by `test/deleteContract.ts`).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `childTagsByParent` | function (`:38`) | `(registry) => ReadonlyMap<string, ReadonlySet<string>>` | For each parent tag, the tags that may backlink it, from declared backlinks plus `addBacklink` migrations. Only caller: KV (`GraphEventStoreClientKV.ts:2057`); memory scans every node instead. |
| `DeletionCandidate` | interface (`:55`) | `id, tag, pending` | Input to the rules. |
| `refusalsOf` | function (`:71`) | `(candidates, withDescendants) => ReadonlyArray<{ id, reason }>` | `PENDING` first, else `HAS_DESCENDANTS`. Only caller: `refusalOf` (grep). |
| `refusalOf` | function (`:85`) | `(candidates, withDescendants) => EventDeletionRefused \| null` | Wraps a non-empty result. |
| `descendantsFirst` | function (`:99`) | `<A extends { flatIds }>(entries) => ReadonlyArray<A>` | Sort by `flatIds.length` descending. Only caller: KV (`GraphEventStoreClientKV.ts:2111`). |

### Internal (non-exported) functions and state

`Refusal` interface (`:62`).

### Logic

`descendantsFirst` relies on a descendant's ancestor set strictly containing its ancestor's, so it is strictly larger. A candidate that is both pending and has descendants is reported only as `PENDING`. The rule set is in the module doc (`:6-17`).

### Tests

Via `deleteContract.ts` for memory and KV (and other stores): deletes synced and local-only leaves; refuses a pending event; refuses an event with a stored descendant unless the descendant goes too; without the local-only option an unsynced draft is pending.

### Notes

`childTagsByParent` doc cites "~260 tags", RouteLab's registry size (`:36`).

---

## `PendingChains.ts` (83 lines)

**Purpose.** Bounding a `getPendingChains` selection: an event-time admit window and chain/event budgets, so a push worker does not materialise the whole backlog each cycle.

**Entry points.** Package root (`export * from "./PendingChains.js"`, `index.ts:34`).

**Imports.** Internal: `EventChain.ts` [type]. External: `effect` (`DateTime`).
**Imported by.** `GraphEventStoreClient.ts` [type], all four stores, `PushScheduler.ts` [type], `index.ts`. Tests: none directly.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `ChainBounds` | interface (`:15`) | `first, last` (epoch ms) | A chain's event-time span. |
| `PendingChainsOptions` | interface (`:20`) | `admit?: (ChainBounds) => boolean`, `maxChains?`, `maxEvents?` | Admit is applied before the budget; the first chain is always taken whatever its size. |
| `takeWithinBudget` | function (`:45`) | `<A>(items, size, options) => A[]` | Take in order until `maxChains` reached or the next item would push past `maxEvents` (never refusing the first). Used by `selectPendingChains` and KV `boundedEntries`. |
| `chainBounds` | function (`:65`) | `(chain: EventChain) => ChainBounds` | Fold over events' `occurredAt`. Only caller: `selectPendingChains` (grep). |
| `selectPendingChains` | function (`:75`) | `(chains, options) => ReadonlyArray<EventChain>` | Post-hoc filter + budget for stores that build every chain. Memory, Postgres, SQLite. |

### Internal (non-exported) functions and state

None.

### Logic

`maxChains`/`maxEvents` default to `+Infinity`. In KV the budget counts causal components of index entries (built from transitive `flatIds`), which are then turned into chains by a direct-backlink walk; in the other stores it counts built chains. See findings for when those differ.

### Tests

Exercised via KV `getPendingChains(scope)` tests ("a budget bounds the selection but never refuses the first chain", "a chain larger than the event budget is still sent whole") and `PushScheduler.test.ts`. `MemoryGraphEventStore.test.ts` never calls `getPendingChains`; whether other tests reach `selectPendingChains` through memory with options is not verified.

### Notes

Module doc is about a phone backlog of GPS fixes and a stuttering JS thread (`:4-9`).

---

## `FineGrainedContext.ts` (36 lines)

**Purpose.** The type of the snapshot `captureContext` returns and `append({ validatedAgainst })` consumes: named streams, the sequence at capture, and the filters for the conflict check.

**Entry points.** Not re-exported from any entry point (not in `index.ts`; grep for `FineGrainedContext` in `index.ts` finds nothing). Consumers outside the package reach it only through `EventStore` signatures.

**Imports.** All type-only: `EventRegistry.ts`, `GraphNode.ts`, `LineageEventFilter.ts`; `effect` (`Stream`).
**Imported by.** `ContextReads.ts` [type], `GraphEventStoreClient.ts` [type], all four stores [type]. Tests: `ContextReads.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `FineGrainedContext<Reg, F>` | interface (`:11`) | `streams: { [K in keyof F]: Stream<LiveEventNode<Reg, Tag>, never, never> }`, `atSequence: number`, `filters: F` | The snapshot. Stream error channel is `never`, which the stores' streams (`PersistedStorageError`) do not satisfy (memory uses `@ts-expect-error`). |

### Internal (non-exported) functions and state

None.

### Logic

Types only. `atSequence` is a global sequence number, so the type itself assumes a sequence store; KV cannot produce one.

### Tests

`test/ContextReads.test.ts` (via `ContextReads.ts`).

### Notes

Doc compares it to "MaterializedContext" (`:17`), a type that lives in the command layer (`CommandBuilder.ts`, `CmdRegistry.ts`, `DomainPrecondition.ts` mention it).

---

## `LocalOnly.ts` (62 lines)

**Purpose.** Validates and resolves the store's local-only tag set: events kept on the device and never sent.

**Entry points.** Package root: `resolveLocalOnlyTags`, `type LocalOnlyOptions` (`index.ts:35`).

**Imports.** Internal: `EventRegistry.ts` (`backlinkTargets`; type). External: `effect` (`Effect`).
**Imported by.** All four stores, `index.ts`. Tests: `localOnlyContract.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `LocalOnlyOptions` | interface (`:21`) | `localOnlyTags?: ReadonlyArray<string>` | Store option. |
| `resolveLocalOnlyTags` | function (`:34`) | `(registry, options) => Effect<ReadonlySet<string>>` | Empty set if none. Dies when a tag is not in the registry, or when any registry backlink targets a local-only tag (a pushed child would reference a parent the hub never gets). |

### Internal (non-exported) functions and state

None.

### Logic

Checked once at store construction. The backlink check uses declared backlinks only, not `addBacklink` migrations (compare `EventDeletion.childTagsByParent`, which includes them). Not verified whether an added backlink can target a local-only tag.

### Tests

`localOnlyContract.ts` (memory with `parking: false`, KV with parking): local-only event read, queried, folded, never pending; `markEventsSynced` ignores it; without the option it pends; never parked or counted in progress (KV only); construction dies on a backlinking registry and on an unknown tag.

### Notes

Doc cites "an interview draft", "two today", "a 150k-event phone store" (`:14-19`).

---

## `memory.ts` (7 lines)

**Purpose.** The `graph-eventstore/memory` entry point.

**Entry points.** Itself (tsup entry `./src/memory.ts`).

**Imports.** `GraphEventStoreClientMemory.ts`, `Cursor.ts`. **Imported by.** None.

### Exports

`InMemoryStoreLayer`, `InMemoryReaderLayer`, `InMemoryWriterLayer` (re-exports), `sequenceCursor` (from `Cursor.ts`: build a sequence-store token after `seq`).

### Internal (non-exported) functions and state

None.

### Logic

Re-exports only. `make` is not exported here.

### Tests

None directly.

### Notes

None.

---

## `kv.ts` (20 lines)

**Purpose.** The `graph-eventstore/kv` entry point.

**Entry points.** Itself (tsup entry `./src/kv.ts`).

**Imports.** `GraphEventStoreClientKV.ts`, `ListenableKeyValueStore.ts`, `ListenableKeyValueStoreMemory.ts`, `KVStoreMetrics.ts`. **Imported by.** None.

### Exports

`KVStoreLayer`, `KVReaderLayer`, `KVWriterLayer`, `makeKVEventStore` (= `make`); `ListenableKeyValueStore`, `type ListenableKV`; `makeMemoryListenableKV`, `MemoryListenableKVLayer`, `ListenableKVLayerFrom`; `StoreCallLabel`, `UNLABELLED`, `resolveCallLabel`, `withStoreCallLabel`, `type KVStoreMetric`, `type KVStoreOp`.

### Internal (non-exported) functions and state

None.

### Logic

Re-exports only. `KVStoreOptions`/`KVStoreLayerOptions` and `elapsedMs` are not exported. Unlike `memory.ts`, it does not export `sequenceCursor` (correct: KV tokens are `kind: "kv"`).

### Tests

None directly.

### Notes

None.

---

## Contract conformance: memory and KV

| Contract item | Memory | KV |
|---|---|---|
| `registry` | The registry passed to `make` (`GraphEventStoreClientMemory.ts:1380`). | The registry passed to `make` (`GraphEventStoreClientKV.ts:2144`). |
| `getLatestSequenceNumber` | `max(0, nextSequence - 1)` from the `TxRef` (`Memory:224`). | Not supported: a dying effect value, "KV event store does not support sequence-number semantics" (`KV:2145`). |
| `safeFrontier` | Not supported: member omitted (`Memory:1379-1433`). | Not supported: member omitted (`KV:2143-2175`). |
| `safeFrontierChanges` | Not supported: omitted. | Not supported: omitted. |
| `unregisteredTagsBetween` | Not supported: omitted. | Not supported: omitted. |
| `readRange` | Not supported: omitted. | Not supported: omitted. |
| `append: deprecated-tag check` | First step, `ensureEmittable` → `DeprecatedEventEmitted` (`Memory:949`). | Third step, after the `validatedAgainst` die and metric start (`KV:1771`). |
| `append: missing parent` | Not checked: an absent external parent contributes an empty closure and `parentTag ""`, and the append succeeds (`Memory:1094-1106`, `:1122`, `:1143-1146`). | `MissingCausalParent` for any absent external parent, read from `ges:m:` (`KV:1874-1888`). Tested (`KVGraphEventStore.test.ts:202`). |
| `append: backlink tag check` | `enforceBacklinkTags` after closure and `derivePending`; absent targets skipped (`Memory:1179`). | Same call (`KV:1960`); absent targets cannot occur because step 6 already failed. |
| `append: cycle check` | None; `CycleDetected` never raised (hash-over-resolved-backlinks plus backward `NodeRef`s make cycles impossible). | None; same. |
| `append: commutativity check` | `enforceCommutativity` after the tag check (`Memory:1181`). | Same (`KV:1962`). |
| `append: optimistic lock (validatedAgainst)` | `checkConflicts` over nodes with `sequenceNumber > atSequence`, excluding the chain's own ids, pinned filters only; per-filter tag, ids, lineage, payload; ignores `occurredAt` windows; read outside the write transaction (`Memory:884-931`, `:1065-1071`). | Not supported: dies `"append({ validatedAgainst })"` (`KV:1765`). Tested (`KVGraphEventStore.test.ts:662`). |
| `append: idempotent skip / insertedIds` | Inside the write `Effect.tx`, existing id → skipped, no sequence, no publish; `insertedIds` = written ids (`Memory:1207-1215`, `:1283`). | `kv.contains(ges:m:<id>)` → skipped inside the synchronous write phase; `insertedIds` = written ids (`KV:1981`, `:2005`). |
| `append: lastSequenceNumber meaning` | Max sequence over inserted and pre-existing chain events; head if the chain is empty (`Memory:1255-1263`). | Always `0` (`KV:2041`). |
| `append: atomicity of a multi-event chain` | Atomic: one `Effect.tx` writes all nodes and publishes (`Memory:1192`). Validation reads a separate earlier snapshot. | Not atomic: per event `e:` then `m:`; a failure mid-chain leaves the committed prefix (topologically ordered) and fails `PersistedStorageError` (`KV:1976-2010`). |
| `append: local-only tags` | Written like any other; exclusion happens in the sync reads (`Memory:499`, `:540`, `:784`). | Written like any other; excluded in `pendingEntries`, `markEventsSynced`, `recordSyncFailure`, `scopeProgress` (`KV:1019`, `:1073`, `:1092`, `:1266`). |
| `subscribe: backlog order` | Ascending sequence via `queryStream(filters, cutoff, start + 1)` (`Memory:429`); parents first because parents get lower sequences. | `causalTimeOrder`: `(occurredAt, id)` with in-set ancestors pulled forward (`KV:537-555`, `:969`). |
| `subscribe: from / cursor` | `sequenceStart`: beginning → 0, now → cutoff, token `kind: "seq"` of this instance (or instance-less) → its seq, else 0. Cursor `seqCursorFor(instanceId)(event.sequenceNumber)` per event (`Memory:421-422`, `:462-467`). Instance id is fresh per store, so a token from an earlier instance replays. | `resolveStart` over per-writer heads; cursor `kind: "kv"` with `instance` (persisted in `ges:instance`) and `heads`. Backlog elements carry the start heads except the last, which carries the snapshot heads; tail elements carry heads advanced per writer (`KV:578-597`, `:961-1006`). |
| `subscribe: until` | Held at subscribe time → tail empty, stream ends after the backlog; else ends when that id is published, filter or not (`Memory:423-438`). | Held in the snapshot → tail empty; else `takeUntil` on arrivals (`KV:943-985`). |
| `subscribe: onUndecodable` | Ignored argument; a bad row is a defect (raw schema error) (`Memory:133`, `:457`). | Ignored argument; `KVStoreOptions.onUndecodablePayload` is called, then a `StoredPayloadUndecodable` defect (`KV:189-211`, `:946-955`). |
| `subscribe: attach-before-return / seam` | `TxPubSub.subscribe` then read the cutoff; tail keeps only `sequence_number > cutoff` (`Memory:419-433`). | `PubSub.subscribe(arrivals)` then snapshot; tail drops ids in the snapshot (`KV:919`, `:931`, `:987`). Arrivals exist only once this runtime's index is built (`KV:428-447`). |
| `getById` | `idToIndex` lookup, decode, `migrator.apply` (`Memory:229-269`). | Direct `m:`/`e:` reads, no index, decode without the `onUndecodablePayload` callback, `migrator.apply` (`KV:689-723`). |
| `captureContext` | Head as `atSequence`; each filter's `queryStream([f], maxSeq, 0)` materialised at capture (`Memory:470-489`). | Not supported: dies (`KV:2162`). `CommandBuilder.ts:700` calls it. |
| `queryStream: tag / payload predicate / tracesTo / occurredAt window / ids / advisory` | `filterMatcher` on every node: tag, pooled lineage, per-filter window, ids, payload (`Memory:156-189`). `advisory` has no effect on reads. | Same matcher in two steps: `admitsWithoutPayload` over the filters' tag buckets, then the exact match after reading `e:` (`KV:605-623`, `:667-682`). `advisory` has no effect on reads. |
| `queryStream: maxSequenceNumber / fromSequenceNumber` | Both honoured, inclusive (`Memory:168-169`). | Not supported: any `max`, or `from > 0`, dies; `from` 0 or absent is accepted (`KV:172-173`, `:767-768`). |
| `queryStream: ordering` | Ascending sequence (`Memory:187`). | `(occurredAt, id)` (`KV:526-527`, `:621`). |
| `queryStream: payload decode + revisePayload upcast` | `Schema.decodeUnknownSync` with the current schema, which carries the upcast (`Memory:133`); failure is a raw defect. | `Schema.decodeUnknownResult` with the current schema (`KV:202`); failure → `onUndecodablePayload` then `StoredPayloadUndecodable` defect. |
| `queryStream: addBacklink migration` | `migrator.apply` per node (`Memory:321`). | `migrator.apply` per node (`KV:791`). |
| `queryStream: readOptions.onUndecodable` | Ignored argument (parameter not declared, `Memory:302-310`). | Ignored argument (not declared, `KV:756-763`). |
| `queryEncodedStream` | Same selection and order; stored payload, real `sequenceNumber` (`Memory:328-354`). | Same walk; `sequenceNumber: 0`; sequence bounds die (`KV:814-856`). |
| `queryCount` | `filterEvents(...).length` (`Memory:356-371`). | Index count when every predicate is `true`, else count after reading payloads; sequence bounds die (`KV:858-882`). |
| `subscribeToLatestSequence` | Head then every published sequence; attach before reading the head (`Memory:373-406`). | Not supported: dying effect value (`KV:2159`). |
| `replicateFromRemote` | Held → `AlreadyExists`; fetch; hash check → `ContentAddressMismatch`; ancestors first, sequential; insert; nine remote tags wrapped (`Memory:803-878`). | Identical algorithm (`KV:1678-1748`). |
| `insertReplicatedEvent (closure derivation, tag check)` | Parents checked first (missing → `MissingCausalParent`, wrong tag → `InvalidBacklinkTag`), closure = parents ∪ their `flatIds`; then skip if held; new sequence; `backlinkPaths: {}`; no graph edges; publishes (`Memory:664-768`). | Skip if `m:` held first; then parents (missing, wrong tag), same closure; `writer`/`n` stamped; `backlinkPaths: {}` (`KV:1566-1660`). |
| `getPendingLocalEvents` | Unsynced, non-replicated, non-local-only; sequence order (`Memory:491-512`). | Same set from the index, including parked events; `(occurredAt, id)` order (`KV:1015-1063`). |
| `markEventsSynced` | Sets `isSynced` on matching non-local-only nodes in one tx; full scan (`Memory:770-800`). | Rewrites `m:` with `isSynced: true` per id, skipping absent and local-only (`KV:1065-1078`). |
| `recordSyncFailure` | Not supported: dies "implemented only by the KV store" (`Memory:1398`). | Increments attempts, stores the error, parks at `parkAfter` (default 5) with `Date.now()` (`KV:1082-1108`). |
| `getParkedEvents` | Not supported: dies (`Memory:1400`). | Pending entries with `syncParkedAt` (`KV:1110-1130`). |
| `unparkEvents` | Not supported: dies (`Memory:1402`). | Drops `syncParkedAt` and `syncAttempts` (`KV:1132-1150`). |
| `scopeProgress` | Not supported: dies (`Memory:1403`). | One pass, first-match buckets, residual `unmatched`; `oldestPendingAt` always `null` (never assigned) (`KV:1230-1289`). |
| `localStats` | Per tag: received / localOnly / uploaded / pending; `blocked` always 0 (`Memory:1406-1430`). | Per tag: received / localOnly / uploaded / blocked (parked or behind parked) / pending (`KV:1197-1228`). |
| `deleteEvents` | One tx; descendant check scans every node's `flatIds`; `refusalOf`; `Graph.removeNodes` (`Memory:1327-1373`). | Descendant check over child-tag buckets plus unknown-tag buckets; `refusalOf`; descendants first, `m:` then `e:`; orphan `e:` cleanup; `DELETE` metric (`KV:2074-2132`). |
| `getPendingChains (deviceId, scope, options)` | `deviceId` stamped on each chain; non-empty `scope` dies "implemented only by the KV store"; `options` applied after building every chain (`selectPendingChains`) (`Memory:516-638`). | `deviceId` stamped; `scope` → `pendingInScope` (seed union, widened by sendable unsynced ancestors); parked and behind-parked excluded; `options` applied to causal components before reading payloads (`KV:1304-1547`). |
| `Reader layer members` | `registry, getLatestSequenceNumber, getById, queryStream, queryEncodedStream, queryCount, subscribe, subscribeToLatestSequence, captureContext, getPendingLocalEvents, getPendingChains`; the four optional Postgres members omitted (`Memory:1446-1458`, `:1480-1492`). | Same eleven members (`KV:2197-2209`, `:2231-2243`); three of them die (`getLatestSequenceNumber`, `subscribeToLatestSequence`, `captureContext`). |
| `Writer layer members` | `registry, append, replicateFromRemote, insertReplicatedEvent, markEventsSynced` (`Memory:1462-1468`, `:1503-1509`). | Same five (`KV:2210-2216`, `:2257-2263`). |
| `node fields (sequenceNumber, persistedAt, syncedAt, flat ids/closure)` | `sequenceNumber` real (1-based); `persistedAt` = append time (replicated: sender's `persistedAt ?? now`); `syncedAt` = append time for local events and never updated by `markEventsSynced`, insert time for replicated; `ancestorClosure` = stored `flatIds` (`Memory:1217-1230`, `:733-746`, `:770-800`). | `sequenceNumber` always 0; `persistedAt` and `syncedAt` as in memory, stored as epoch ms (millisecond precision); `syncedAt` never updated on sync; `ancestorClosure` = `meta.flatIds` (`KV:1990-2002`, `:1642-1654`, `:219-223`). |
