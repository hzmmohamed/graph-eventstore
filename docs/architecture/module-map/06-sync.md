# Sync and replication

The sync engine moves content-addressed events between two stores. Push: a device store lists its unsynced events as chains, sends them in batches over an RPC to a hub, and marks them synced on acknowledgement. Pull: a declarative scope descriptor is executed against a remote, which copies the matching events and all their ancestors into the local store.
The files are `SyncProtocol.ts` (wire schemas and errors), `SyncServer.ts` and `SyncRpc*.ts` (hub side), `SyncClient.ts` and `PushScheduler.ts` (device push), `ReplicationStream.ts`, `Replicator.ts` and `StreamState.ts` (device pull).
The library supplies no network client and no token check: the real `Sender`, the `RemoteSource` over RPC and the auth middleware implementation are the application's; the library offers ports, a server handler layer and a worker.

`EventChain.ts` and `PendingChains.ts` are mapped by another agent. What sync needs from them is summarised under "Dependencies read for this map".

---

## How the pieces fit

**Push path (device to hub).**

1. A device `EventStore` holds events with a local sync flag. Locally authored events start unsynced. `EventStore.getPendingChains(deviceId, scope?, options?)` groups them into topologically sorted `EventChain`s (`GraphEventStoreClient.ts:1058`).
2. `PushScheduler` (`PushScheduler.ts`) decides which chains go next. It builds a ladder of candidates (one-shot requests, standing scopes, the residual), calls `getPendingChains` for each with a time-window `admit` filter and a chain/event budget, and returns the first non-empty batch as a `PushBatch` (`nextBatch`).
3. `pushOnce(budget)` (`SyncClient.ts:390`) asks the scheduler for a batch, calls `Sender.submitBatch(chains)`, then calls `EventStore.markEventsSynced` for acked chains and `EventStore.recordSyncFailure` for rejected ones. It returns a `PushCycle` (`Idle`, `Sent`, `Unreachable`).
4. Two drivers run `pushOnce`: `SyncWorkerLive` (a forever fiber with idle sleep, backoff and a `SyncHealth` `SubscriptionRef`) and `drainPending` (back-to-back cycles until nothing is eligible, the hub is unreachable, or a deadline passes).
5. `Sender` is a port (`SyncClient.ts:121`). The application implements it over an RPC client for `EventSyncRpcs` (`SyncRpc.ts`). `submitWithinBytes` (`SyncClient.ts:168`) is a helper such an implementation uses to split a batch under a byte cap.
6. On the hub, `EventSyncHandlers` (`SyncRpcServer.ts`) serve `EventSyncRpcs` behind `SyncAuthMiddleware`. `SubmitBatch` is size-checked, then `SyncServer.processBatch` sorts chains by in-batch dependencies, authorizes each chain through an optional `SyncGatekeeper` gate, verifies every event id by re-hashing, checks that external parents exist, and inserts each event with `EventStore.insertReplicatedEvent` into the hub store. Each chain gets a `ChainAck` or a `SyncError`.

**Pull path (remote to device).**

1. A `ReplicationStreamDescriptor` (`ReplicationStream.ts`) is pure data: a name, a list of seed filters (`StreamSeed`: tag, JSON-logic predicate, `tracesTo` lineage), and a content-address key.
2. `Replicator` (`Replicator.ts`) executes a descriptor through a `RemoteSource` port (`fetchEvent`, `fetchByFilter`). `run` pages each seed with `fetchByFilter` (100 per page), and for each page replicates the page's `ancestorIds` first, then the page's events, each with `EventStore.replicateFromRemote(id)`. That store member fetches through the `Fetcher` port, re-hashes the content, recursively replicates parents, then calls `insertReplicatedEvent`.
3. `StreamStateStore` (`StreamState.ts`) holds per-seed watermarks (`convergedAt`, `remoteCount`), per-seed resume cursors, and per-scope run history. The Replicator reads and writes only the cursors. `probe` compares the remote's current per-seed count with recorded counts. Recording watermarks (`recordRun`, `recordConfirmed`, `recordProbe`) is not done by any library module; the calling application does it.
4. The hub end of the pull is `SyncServer.fetchEvent` and `SyncServer.fetchByFilter`, reached over the `FetchEvent` and `FetchByFilter` RPCs, or in-process through `RemoteSourceFromSyncServer` (tests only; not exported from the package root).

**Where each piece runs.** Hub only: `SyncServer`, `SyncRpcServer`, the gatekeeper. Device only: `SyncClient` worker, `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`. Both: `SyncProtocol`, `SyncRpc`, `SyncRpcMiddleware` (the client needs the middleware definition because `requiredForClient: true`), `EventChain`.

**Store capability matrix (what each store provides for sync).**

| Member | Memory | KV | SQLite | Postgres |
|---|---|---|---|---|
| `getLatestSequenceNumber` (hub ack) | yes | dies (`GraphEventStoreClientKV.ts:2145`) | yes | yes |
| `queryStream`/`queryCount` with a sequence lower bound > 0 (hub paging) | yes | dies (`:768`, `:864`) | yes (not verified) | yes |
| `insertReplicatedEvent` | yes | yes | yes | yes |
| `replicateFromRemote` | yes | yes | yes | dies (`GraphEventStoreClientPostgres.ts:2430-2434`) |
| `getPendingChains` unscoped, with `options` | yes | yes | yes | yes |
| `getPendingChains` with a non-empty `scope` | dies | yes | dies | dies |
| `markEventsSynced` | yes | yes | yes | yes (deletes from a sync-status sidecar table) |
| `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` | die | yes | die | die |
| `localStats` | dies (`GraphEventStoreClientMemory.ts:1406`, not verified further) | yes | dies (`...Sqlite.ts:1372`, not verified further) | dies (`...Postgres.ts:2460`, not verified further) |

So in practice: the hub is Postgres, SQLite or memory; the device is KV. `pushOnce` calls `recordSyncFailure`, which dies on every store but KV, and `PushScheduler` calls `getPendingChains` with a scope for its first two rungs, which dies on every store but KV.

---

## Dependencies read for this map (not mapped here)

- `EventChain.ts` (258 lines): `PersistedEventSchema` `{id: EventIdSchema, tag: Trimmed non-empty, payload: Unknown, backlinks: Record<string, EventIdSchema>, occurredAt: DateTimeUtcFromString}` and `EventChainSchema` `{chainId: UUID string, events: PersistedEvent[], createdAt: DateTimeUtcFromString, deviceId: Trimmed non-empty}`. Invariant (doc only, enforced by `validateInternal`): events topologically sorted, internal backlinks point to earlier events. The `EventChain` namespace (`getInternalIds`, `getExternalBacklinks`, `validateInternal`, `getRoots`, `getLeaves`, `getTags`, `size`, `isEmpty`, `isValid`, `empty`) is not exported from the package root (only `ChainId`, `EventChainSchema`, `type EventChain`). `SyncServer` uses three of its functions; the rest have no caller (grep).
- `PendingChains.ts` (83 lines): `PendingChainsOptions {admit?(bounds), maxChains?, maxEvents?}`, `takeWithinBudget` (always takes the first chain, then stops before a chain that would pass `maxEvents`), `chainBounds`, `selectPendingChains`. `admit` is applied before the budget. Exported through `export *` from `index.ts:34`.
- `GraphEventStoreClient.ts`: the sync members of `EventStore` are listed in each module's section below. Docs for them are at `GraphEventStoreClient.ts:876-1062`.

---

## `SyncProtocol.ts` (544 lines)

**Purpose.** The data contract between sync client and server: the error classes that cross the wire, the request and response schemas, the batch-size constants and helpers, and small result helpers. It has no behaviour beyond schema definition and byte arithmetic.

**Entry points.** Package root only, by `export * from "./SyncProtocol.js"` (`index.ts:105`). Not in `memory`, `kv`, `sqlite`, `postgres`, `projector`.

**Imports.** Internal: `EventChain.ts` (`EventChainSchema`), `EventHash.ts` (`EventIdSchema`). External: `effect` (`Schema`).
**Imported by.** Source: `GraphEventStoreClient.ts` [type], the four stores [type], `Replicator.ts` [type], `SyncClient.ts`, `SyncRpc.ts`, `SyncRpcServer.ts`, `SyncServer.ts`, `index.ts`. Tests: `DistributedSync.test.ts`, `KVGraphEventStore.test.ts`, `MemoryGraphEventStore.test.ts`, `SyncBatchSize.test.ts`, `SyncProtocolJson.test.ts`, `SyncRpc.test.ts`.

### Exports

**Error classes** (all `S.TaggedError`, so serialisable on the RPC error channel; every `chainId` is `S.String.check(S.isUUID())`).

| Symbol | Line | Fields | Meaning, as the code uses it |
|---|---|---|---|
| `ChainValidationError` | 24 | `chainId`, `message`, `eventIndex?: number`, `eventId?: EventId`, `backlinkKey?: string` | Chain is malformed: an in-chain backlink points forward, an id does not hash to its content, or a batch has a dependency cycle. Final. |
| `MissingParentError` | 42 | `chainId`, `eventId`, `backlinkKey`, `missingParentId` | A chain's external backlink target is not in the hub store. Final in the client (not retryable per `isRetryable`). |
| `BacklinkTagMismatchError` | 61 | `chainId`, `eventId`, `backlinkKey`, `targetId`, `actualTag`, `expectedTags: string[]` | Target exists but its tag is not declared for that backlink key. Final. Raised from `InvalidBacklinkTag` in `SyncServer.persistChain`. |
| `PendingDependencyError` | 79 | `chainId`, `dependsOnChainId`, `retryAfterMs: number` | Chain depends on another chain in the same batch that failed (`retryAfterMs: 0`) or was not yet persisted (`1000`). |
| `DuplicateChainError` | 94 | `chainId`, `originalAckTime: DateTimeUtcFromString` | Chain id already processed by this server instance. Doc says the client should treat it as success; the worker does not (see Notes). |
| `SyncPersistenceError` | 108 | `chainId`, `message`, `retryable: boolean` | Hub persistence failure. The client also fabricates it (retryable) for chains `submitWithinBytes` could not send. |
| `AuthorizationError` | 120 | `reason: string`, `metadata?: Record<string, Json>` | Gatekeeper refused. `metadata` is `S.Json` values, not `Unknown`, because the v4 JSON serializer refuses `Unknown` (comment at `:122-124`); `SyncProtocolJson.test.ts` pins the encoding. No `chainId`. |
| `EventNotFoundInRemoteError` | 131 | `eventId` | `FetchEvent` miss (or unreadable to the caller). |
| `BatchTooLargeError` | 144 | `bytes`, `maxBytes`, `chains` | The whole `SubmitBatch` exceeded the hub's byte cap. Nothing persisted. Not part of `SyncError`; it is an RPC-level error of `SubmitBatch`. |
| `ChainTooLargeError` | 155 | `chainId`, `bytes`, `maxBytes` | One chain alone exceeds the cap. Doc says it is the client's verdict and never sent by the server, yet it is in `SyncErrorSchema`. Final. |

**Unions.**

| Symbol | Line | Meaning |
|---|---|---|
| `SyncError` (type) | 164 | The nine classes above except `BatchTooLargeError`. |
| `SyncErrorSchema` | 178 | `S.Union` of the same nine; used inside `ChainResultSchema`. |

**Batch size.**

| Symbol | Line | Signature | What it does |
|---|---|---|---|
| `SYNC_MAX_BATCH_BYTES` | 199 | `4 * 1024 * 1024` | Default cap, "under Lambda's 6 MB request limit". |
| `encodedChainBytes` | 212 | `(chain) => number` | UTF-8 length of `JSON.stringify(S.encodeSync(EventChainSchema)(chain))`. |
| `encodedBatchBytes` | 216 | `(chains) => number` | Sum of chain bytes plus `chains.length + 1` (commas and brackets). |
| `SizedChain<C>` | 220 | `{chain, index, bytes}` | A chain with its measured size and input position. |
| `splitByBytes` | 232 | `<C>(chains, maxBytes, bytesOf) => {batches, oversized}` | Greedy in-order grouping into batches of at most `maxBytes`; a chain that alone does not fit goes to `oversized`. |

**Request and response schemas** (each with `.annotate({identifier, title, description})`; types are `typeof X.Type`).

| Symbol | Line | Shape |
|---|---|---|
| `SubmitChainRequestSchema` / `SubmitChainRequest` | 260 / 269 | `{chain: EventChain, clientSequence: number}`. Not on the RPC; used for `SyncServer.processChain`. |
| `AuthzMetadataSchema` / `AuthzMetadata` | 284 / 290 | `Record<string, unknown>`, "opaque authorization metadata". |
| `SubmitBatchRequestSchema` / `SubmitBatchRequest` | 292 / 304 | `{chains: EventChain[], deviceId: Trimmed non-empty, authzMetadata?, pendingEventCount?: number, lastSyncedAt?: DateTimeUtcFromString}`. |
| `ChainAckSchema` / `ChainAck` | 313 / 324 | `{chainId: UUID, serverSequence: number, persistedAt: DateTimeUtcFromString, eventCount: number}`. |
| `ChainResultSchema` / `ChainResult` | 329 / 344 | `{_tag: "Ack", ack} \| {_tag: "Error", error: SyncError}`. |
| `SubmitBatchResponseSchema` / `SubmitBatchResponse` | 349 / 358 | `{results: ChainResult[], serverTime: DateTimeUtcFromString}`. |
| `FetchEventRequestSchema` / `FetchEventRequest` | 367 / 375 | `{eventId: EventId}`. The schema value has no user; only the type is used. |
| `FetchEventResponseSchema` / `FetchEventResponse` | 394 / 407 | `{id: EventId, tag: Trimmed non-empty, payload: Unknown, occurredAt: DateTimeUtcFromString, persistedAt: DateTimeUtcFromString, backlinks: Record<string, EventId>}`. No ancestor closure (doc `:380-393`). |

**Helpers.**

| Symbol | Line | What it does |
|---|---|---|
| `SyncProtocol` (namespace) | 417 | `ack(ack)`, `error(error)` build `ChainResult`; `isAck`, `isError` type guards; `getAcks`, `getErrors` filter a result array; `isRetryable(error)` (true for `PendingDependencyError` and for `SyncPersistenceError` with `retryable`, false for the other seven); `getRetryDelay(error)` (`retryAfterMs` for `PendingDependencyError`, `1000` for retryable persistence errors, else `undefined`). |
| `chainValidationError`, `missingParentError`, `syncPersistenceError` | 501, 519, 535 | Convenience constructors taking plain strings and branding ids with `EventIdSchema.make`. |

### Internal (non-exported) functions and state

- `encodeChain = S.encodeSync(EventChainSchema)` (`:201`): module-level encoder used by `encodedChainBytes`.
- `utf8Length(text)` (`:204`): string length plus 1 per code unit in U+0080..U+07FF, plus 2 per unit in U+0800..U+D7FF and U+E000..U+FFFF, plus 2 per high surrogate. Counts via `String.match` regexes over the whole string; no `Buffer` (comment: Hermes has none). A lone surrogate is mis-sized (not verified against `TextEncoder`).

### Logic

- **JSON encoding of events.** Dates are ISO strings (`S.DateTimeUtcFromString`) for `occurredAt`, `persistedAt`, `createdAt`, `originalAckTime`, `persistedAt`, `serverTime`, `lastSyncedAt`. Event ids are `EventIdSchema`: a branded string matching `^b[a-z2-7]+$` (`EventHash.ts:50-60`). Payloads are `S.Unknown`: the exact encoded payload the id was hashed from travels as-is, so the receiver can re-hash it. `backlinks` is a flat `Record<key, EventId>`. No ancestor closure travels with a pushed chain or a fetched event; the receiver derives its own (`insertReplicatedEvent`).
- **Versions.** There is no protocol version field in any schema. The only version marker is `RPC_PROTOCOL_HEADER` in `SyncRpc.ts` (an Effect-3-versus-4 failure-envelope switch), and nothing in the library reads it. `contract` evolution is by adding optional fields (`authzMetadata`, `pendingEventCount`, `lastSyncedAt` are optional).
- **Retry semantics** are encoded in `isRetryable`: only `SyncPersistenceError{retryable:true}` and `PendingDependencyError` are retryable; `DuplicateChainError` is not.
- **Byte cap arithmetic.** `splitByBytes` sizes each chain as `bytesOf(chain) + 1` (its separator). A chain fits alone when `bytes + 1 <= maxBytes` (adds the brackets). The accumulator starts at 1 for the opening bracket; a chain starts a new batch when `openBytes + c.bytes > maxBytes` and the open batch is non-empty. The oversized list reports raw chain bytes (`c.bytes - 1`). Result: a batch's `encodedBatchBytes` never exceeds `maxBytes`.
- **Limits.** `SYNC_MAX_BATCH_BYTES` = 4,194,304. `splitByBytes` and `encodedBatchBytes` re-encode every chain to JSON, so measuring a 500-event chain costs a full serialisation (the server does it once per `SubmitBatch`, the client once per chain per send).

### Tests

- `SyncBatchSize.test.ts`: `encodedChainBytes` (multi-byte characters), `splitByBytes` (ordering, brackets, oversize, empty), server cap, client halving.
- `SyncProtocolJson.test.ts`: `AuthorizationError` JSON encoding with and without metadata.
- `DistributedSync.test.ts`, `SyncRpc.test.ts`: errors and acks end to end.
- Not tested: `SyncProtocol.getRetryDelay`, `getAcks`, `getErrors`, `isAck`, `isError`; the three constructor helpers; `SubmitChainRequestSchema`; `BatchTooLargeError` field encoding on the wire (covered only through the RPC test path).

### Notes

- `BacklinkTagMismatchError` carries a RouteLab incident narrative (dated 2026-11-08, tags `RespondentRefused`, `scheduledSurveyAssignment`, `QuestionnaireSurveyScheduled`, the `questionnaire_responses` projector) in its doc comment (`:49-60`).
- `ChainTooLargeError` doc says "never sent by the server", but it is a member of `SyncErrorSchema`, so a client decoding a server response accepts it.
- `DuplicateChainError` doc (`:88-93`): "The client should treat this as success." `pushOnce` does not (see `SyncClient.ts`).
- The chain id check is `S.isUUID()` (any UUID version) while `EventChain.ts` docs say UUIDv7.
- A stray orphan doc block sits above `AuthzMetadataSchema` (`:271-277`, the "Request to submit multiple chains as a batch" comment), and another above `FetchEventResponseSchema` (`:377-379`): they describe the schemas declared after the following doc block.
- Unused (grep over `src` and `examples`): `getAcks`, `getErrors`, `getRetryDelay`, `isAck`/`isError` (only used by `getAcks`/`getErrors`), `chainValidationError`, `missingParentError`, `syncPersistenceError`, `SubmitChainRequestSchema` (the type is used), `FetchEventRequestSchema` (the type is used). `SyncProtocol.ack`/`error` are used by `SyncRpcServer.ts:87`; `isRetryable` by `SyncClient.ts:447`.
- `encodedBatchBytes` is the hub's estimate from the decoded payload re-encoded as compact JSON; it is not the byte count of the received request body.

---

## `SyncServer.ts` (931 lines)

**Purpose.** The hub-side service. It validates and persists pushed chains into the hub's `EventStore`, tracks processed chain ids for in-process idempotency, and answers fetch-by-id and fetch-by-filter requests for peers that replicate. It holds no storage of its own besides one `Ref<Map>` of processed chain ids. Authorization is delegated to an application-provided `SyncGatekeeper`.

**Entry points.** Package root: `SyncGatekeeper`, `SyncServer` (tag and the `SyncServer` namespace), `SyncServerLive`, types `GateReadableNode`, `SyncCallerGate`, `SyncServerService` (`index.ts:106-107`). The `make` effect and the `DependencyGraph` type are not exported from the root.

**Imports.** Internal: `EventChain.ts` (`EventChain` namespace; type `EventChain`), `EventHash.ts` (`EventIdSchema`, `hashEvent`, `toWireBacklinks`, `toWireEventId`, `toWireEventIds`), `GraphEventStoreClient.ts` (`EventStore`, `InvalidBacklinkTag` [type use], `PersistedStorageError`), `SyncProtocol.ts` (errors, request and response types); type-only: `EventRegistry.ts` (`SealedEventRegistry`), `GraphNode.ts` (`EventIdBrand`, `LiveEventNodeSingle`), `LineageEventFilter.ts`. External: `effect` (`Context`, `DateTime`, `Effect`, `Result`, `Layer`, `Ref`, `Stream`).
**Imported by.** Source: `Replicator.ts` (`SyncServer`, for `RemoteSourceFromSyncServer`), `SyncRpcServer.ts`, `index.ts`. Tests: `DistributedSync.test.ts`, `ReplicationStream.test.ts`, `SyncBatchSize.test.ts`, `SyncRpc.test.ts`, `registry-evolution.test.ts`, `revise-payload.test.ts`.

### Exports

| Symbol | Line | Kind and signature | What it does |
|---|---|---|---|
| `GateReadableNode` | 45 | interface `{id, tag, ancestorClosure: string[]}` | What a gate sees of a stored event. |
| `SyncCallerGate` | 56 | interface: `authorizeChain(chain) => Effect<void, AuthorizationError \| SyncPersistenceError>`; `canRead(nodes, via: "FetchEvent" \| "FetchByFilter") => Effect<boolean[], PersistedStorageError>` | One caller's authorization for the length of one RPC. |
| `SyncGatekeeper` | 82 | `Context.Service`, key `"@graph-eventstore/SyncGatekeeper"`, shape `{forCaller(caller: {sub: string, email?: string}) => Effect<SyncCallerGate>}` | Application hook: turn the authenticated caller into a gate. Absent: the server authorizes nothing beyond authentication. |
| `SyncServerService` | 113 | interface | The service shape; members below. |
| `SyncServer` | 184 | `Context.Service<SyncServer, SyncServerService>`, key `"@graph-eventstore/SyncServer"` | Service tag, plus a merged namespace (below). |
| `make` | 295 | `Effect<SyncServerService, never, EventStore>` | Builds the service. Exported from the module, not from the root. |
| `SyncServerLive` | 865 | `Layer<SyncServer, never, EventStore>` | `Layer.effect(SyncServer, make)`. |
| `SyncServer.buildDependencies` | 882 | alias of private `buildDependencyGraph` | Chain dependency graph of a batch. |
| `SyncServer.sortByDependencies` | 887 | alias of private `topologicalSort` | Throws on a cycle. |
| `SyncServer.hasCycles` | 892 | `(chains) => boolean` | `try topologicalSort`. |
| `SyncServer.getRoots` | 904 | `(chains) => EventChain[]` | Chains with no in-batch dependencies. |
| `SyncServer.partitionResults` | 915 | `(results: Result<ChainAck, SyncError>[]) => {acks, errors}` | Split batch results. |

`SyncServerService` members:

| Member | Signature | Gate |
|---|---|---|
| `processChain` | `(SubmitChainRequest) => Effect<ChainAck, SyncError>` | none (the batch path authorizes before calling it) |
| `processBatch` | `(SubmitBatchRequest, gate?) => Effect<readonly Result<ChainAck, SyncError>[]>` (cannot fail) | `gate.authorizeChain` per chain |
| `isProcessed` | `(chainId) => Effect<boolean>` | none |
| `getProcessedTime` | `(chainId) => Effect<DateTime.Utc \| undefined>` | none |
| `fetchEvent` | `(FetchEventRequest, gate?) => Effect<FetchEventResponse, EventNotFoundInRemoteError \| PersistedStorageError>` | `gate.canRead([node], "FetchEvent")` |
| `fetchByFilter` | `({filters: {eventTag, payloadPredicate, tracesTo}[], limit, cursor?}, gate?) => Effect<{events, ancestorIds, totalCount, nextCursor?}, PersistedStorageError>` | `gate.canRead(matched, "FetchByFilter")` |

### Internal (non-exported) functions and state

- `DependencyGraph` (`:99`): `{eventToChain: Map<eventId, chainId>, dependencies: Map<chainId, Set<chainId>>}`.
- `buildDependencyGraph(chains)` (`:198`): pass 1 maps every event id to its chain id and gives every chain an empty dependency set; pass 2 adds chain B to chain A's set when an event of A has a backlink to an id created by B (an id in A itself is skipped).
- `topologicalSort(chains)` (`:239`): depth-first with `visited`/`visiting` sets, visiting chains in input order, dependencies first; throws a plain `Error("Cycle detected involving chain ...")`. With no cross-chain dependencies the output equals the input order.
- `ServedNode` (`:279`): `Pick` of `LiveEventNodeSingle` fields serving needs: `id, tag, encodedPayload, encodedBacklinks, occurredAt, persistedAt, immediateBacklinkIds, ancestorClosure, sequenceNumber`.
- Inside `make`: `eventStore` (the `EventStore` service), `processedRef: Ref<Map<chainId, DateTime.Utc>>` (`:299`), and closures `validateExternalBacklinks` (`:304`), `persistChain` (`:355`), `processChain` (`:449`), `processBatch` (`:525`), `fetchEvent` (`:631`), `fetchByFilter` (`:679`).

### Logic

**Operations the server offers.** Five: single-chain processing, batch processing, "is this chain id processed", fetch one event, fetch events by filter. Over RPC (`SyncRpc.ts`) four are reachable (`SubmitBatch`, `FetchEvent`, `FetchByFilter`, `IsProcessed`); `processChain` and `getProcessedTime` are in-process only.

**Validating one chain (`processChain`, `:449`), in order:**
1. Duplicate check: `processedRef` lookup of `chain.chainId`. Present: fail `DuplicateChainError{originalAckTime}`.
2. Internal structure: `EventChain.validateInternal(chain)`. Invalid: `ChainValidationError` with `reason` as message, plus `eventIndex`, `eventId`, `backlinkKey`.
3. Content address: for each event, `hashEvent({tag, payload, occurredAt, backlinks})` must equal `event.id`. The first mismatch fails `ChainValidationError("content address mismatch: <tag> <id> does not hash to its id", eventIndex, eventId)`. The comment (`:480-485`) says this is the trust boundary and records an incident (a device shipped events hashed over a sub-millisecond `occurredAt`).
4. External parents: `EventChain.getExternalBacklinks(chain)` (every backlink whose target is not an event of this chain). For each, sequentially, `eventStore.getById(targetId)`; success counts as present, `EventNotFoundError` and `PersistedStorageError` both count as absent. The first absent one fails `MissingParentError{chainId, eventId, backlinkKey, missingParentId}`. This checks existence only; it does not check the parent's tag, and it calls `getById` (full decode) once per external backlink without deduplicating by target id.
5. `persistChain` (`:355`): `DateTime.now` once for the chain; for each event in order, `eventStore.insertReplicatedEvent({id, tag, payload, backlinks, occurredAt: event.occurredAt ?? now, persistedAt: now})`. Errors map: `InvalidBacklinkTag` becomes `BacklinkTagMismatchError` (final); `MissingCausalParent` and `PersistedStorageError` become `SyncPersistenceError{retryable: true, message: String(e)}`. After the loop, the chain id and `now` are written to `processedRef` (the whole Map is copied on every update), then `eventStore.getLatestSequenceNumber` is read, and the ack is `{chainId, serverSequence: <latest sequence of the whole store>, persistedAt: now, eventCount: chain.events.length}`. `serverSequence` is the store's current head, not the chain's own last sequence, and `eventCount` counts events already present too.
   - Idempotency of the insert itself is the store's (`insertReplicatedEvent` is `ON CONFLICT DO NOTHING` in Postgres; KV returns early when the meta key exists). A chain that is replayed after a process restart is re-inserted as a no-op and acked again.
   - The in-chain parents are guaranteed present because the loop is sequential and the chain is topologically sorted (comment `:342-353`). Ancestor closures are derived by the store, not here.
   - Outer wrapper (`:358`, `:440-443`): `Effect.catchTags(..., {PersistedStorageError: () => Effect.die(new Error("TODO: catchTags() not implemented for PersistedStorageError"))})`. The inner mapping already converts insert-time `PersistedStorageError`; the only `PersistedStorageError` still reachable is from `getLatestSequenceNumber`, which therefore becomes a defect (see Notes).
6. Span `sync_server.process_chain` (attributes `chain.id`, `chain.event_count`); nested `sync_server.validate_external_backlinks` (adds `chain.external_backlink_count`) and `sync_server.persist_chain`.

**Batch (`processBatch`, `:525`):**
- Empty batch: `[]`.
- `topologicalSort`; on a throw, return a `ChainValidationError("Dependency cycle detected in batch: ...")` for every chain (in input order). Content addressing makes a real cycle impossible; the branch is defensive.
- For each chain in sorted order: if any dependency chain is in `failedChainIds`, fail with `PendingDependencyError{dependsOnChainId, retryAfterMs: 0}` and mark failed; if a dependency is neither persisted nor failed, fail `PendingDependencyError{retryAfterMs: 1000}` (not marked failed; comment "shouldn't happen with topological sort"); else `gate.authorizeChain(chain)` (or `Effect.void` with no gate) then `processChain({chain, clientSequence: 0})` under `Effect.result`. Success adds to `persistedChainIds` and pushes `Result.succeed`; failure adds to `failedChainIds` and pushes `Result.fail`.
- Chains run strictly one after another; there is no concurrency.
- Results are returned in the order the chains were processed (sorted order), not the request order. The RPC handler forwards them in that order.
- Unused request fields: `deviceId`, `authzMetadata`, `pendingEventCount`, `lastSyncedAt` are read only for span attributes (`batch.has_authz_metadata`, `batch.pending_count`). The chain's own `deviceId` is not checked against anything.
- Span `sync_server.process_batch`.

**Fetch by id (`fetchEvent`, `:631`):** `eventStore.getById(id)`; `EventNotFoundError` maps to `EventNotFoundInRemoteError`, other errors are cast to `PersistedStorageError`. With a gate, `gate.canRead([node], "FetchEvent")`; an unreadable node is answered as `EventNotFoundInRemoteError` ("whether it exists is not theirs to learn"). The response is built from `node.encodedPayload`, `toWireBacklinks(node.encodedBacklinks)`, `occurredAt`, `persistedAt` and `toWireEventId(node.id)`, never from the decoded payload or `immediateBacklinkIds` (comment `:654-659`: decoding may upcast; read-time-migrated and Option-wrapped backlinks would not re-hash). Span `sync_server.fetch_event`.

**Fetch by filter (`fetchByFilter`, `:679`):**
1. Cursor: `parseInt(cursor, 10)`; `NaN` fails `PersistedStorageError("Invalid cursor...")`. No cursor means 0. The cursor is a hub store sequence number (inclusive lower bound).
2. At least one filter is required (else `PersistedStorageError("FetchByFilter requires at least one filter")`). This is why an unfiltered scope cannot be pulled.
3. Wire filters become `{_tag: "LineageEventFilter", eventTag, payloadPredicate: f.payloadPredicate ?? true, tracesTo: f.tracesTo ?? {}}`; the typed array is cast `as unknown as AnyLineageFilters` (long TS-limitation comment at `:732-741`).
4. `eventStore.queryCount(filters, undefined, fromSeq || undefined)` gives `totalCount`: the count of matches at or above the cursor, not the scope's total (when a cursor is given). Then `eventStore.queryStream(filters, undefined, fromSeq || undefined)`; the stream is `Stream.take(request.limit)` and collected. Count and stream are two separate store calls with no shared snapshot.
5. With a gate, `gate.canRead(matched, "FetchByFilter")` returns booleans aligned with `matched`; unreadable nodes are dropped from the page. `totalCount` stays the unfiltered count ("clients use it only to notice change").
6. Each remaining node becomes a `FetchEventResponse` as in `fetchEvent`.
7. `ancestorIds` = the union of each served node's `ancestorClosure` minus the page's own ids, deduplicated, converted with `toWireEventIds`. This is the "closed under ancestors" guarantee the receiver relies on: everything a page descends from, once per page. It is built from the nodes that survived the gate, but the ids in `ancestorClosure` are not themselves checked for readability, so a hidden ancestor id can be listed.
8. `nextCursor = String(lastSeq + 1)` when `matched.length >= limit` and `lastSeq` is truthy, where `lastSeq` is the last matched (pre-gate) node's `sequenceNumber`. A page of exactly `limit` matches always yields a cursor, so the final page can be followed by one empty page. A node with `sequenceNumber` 0 or undefined (KV nodes, per `EncodedEventNode` doc) yields no cursor.
9. The whole effect is wrapped in `Effect.catchCause`: any failure or defect (including a store dying on an unsupported call) is logged and re-raised as `PersistedStorageError("fetchByFilter internal error: <cause>")`. `Effect.logInfo` is written twice per call (request and result).
10. Span `sync_server.fetch_by_filter` (`filter.count`, `filter.tags`, `request.limit`).

**Page size.** The server does not clamp `limit`; the RPC schema clamps to 1..100 at decode (`SyncRpc.ts:93-97`). `RemoteSourceFromSyncServer` passes the Replicator's 100 directly.

**What it requires of the store** (exact `EventStore` members called): `getById` (`validateExternalBacklinks`, `fetchEvent`), `insertReplicatedEvent` (`persistChain`), `getLatestSequenceNumber` (ack), `queryCount` and `queryStream` with a sequence lower bound (`fetchByFilter`). It does not call `getPendingChains` (the other map's claim of a `SyncServer` caller is a comment mention only). It reads from nodes: `encodedPayload`, `encodedBacklinks`, `occurredAt`, `persistedAt`, `ancestorClosure`, `sequenceNumber`, `tag`, `id`.

**Store assumptions only some stores meet.** Sequence numbers (cursor, `serverSequence`): KV has none. `insertReplicatedEvent` deriving closures and checking backlink tags: all four stores implement it. A KV store as hub would fail every ack with a defect (`getLatestSequenceNumber` dies) and would return no `nextCursor` (sequence 0).

**Concurrency.** `processedRef` is a `Ref`; the map is copied on each update (O(n) per processed chain). Chains inside a batch run sequentially. Two concurrent batches interleave at the store level; the store's own lock serialises inserts (Postgres uses an advisory lock in `insertReplicatedEvent`).

**Errors.** Typed failures per chain are `SyncError` members; `processBatch` itself has no failure channel. A defect anywhere in `processChain` (for example the `TODO` die) escapes `Effect.result` and kills the whole `processBatch` effect, so no result list is returned for the batch.

### Tests

- `DistributedSync.test.ts` (memory stores): fetch by id, replicate A to B through `SyncServer`, bidirectional sync, batch via `processBatch`, rejection of a forged id, duplicate chain rejection, wrong-tag backlink rejected as final `BacklinkTagMismatchError`, `queryCount`, edge-to-central-to-edge scenario, idempotent replication.
- `SyncRpc.test.ts`: the RPC surface, with and without a gatekeeper (refused chains, unreadable event answered not found, thinned pages).
- `SyncBatchSize.test.ts`: byte cap through the handlers.
- `ReplicationStream.test.ts`: `fetchByFilter` closure (`ancestorIds` once per page, page subtracted) and cursor paging through `RemoteSourceFromSyncServer`.
- Not tested (visible): the `PendingDependencyError` branches of `processBatch`, the cycle branch, `topologicalSort` reordering, `getLatestSequenceNumber` failure after persistence, `SyncServer.partitionResults`/`hasCycles`/`getRoots`/`sortByDependencies`/`buildDependencies`, invalid cursor, empty filters, `getProcessedTime`.

### Notes

- The ordering of results (`processBatch`) follows `topologicalSort`, but `pushOnce` and `submitWithinBytes` pair `results[i]` with `batch[i]`. They agree only when no chain depends on another in the batch.
- `processedRef` is in-memory per process and never pruned: it grows by one entry per chain for the life of the process, and it does not survive a restart or span instances (a serverless hub has one per instance).
- The `TODO` die at `:441-442` is a placeholder message left in shipped code.
- `event.occurredAt ?? now` (`:371`): `occurredAt` is required by the schema, so the fallback is dead.
- Comments naming RouteLab: `apps/observer/core/session/transport.ts` (`:381`), the 2026-11-08 incident (`:375-383`).
- Cast `e as PersistedStorageError` (`:643`) covers the remaining `getById` failure type; `ancestorIds as Iterable<EventIdBrand>` (`:830`) and `node.encodedBacklinks as Record<string, EventIdBrand>` (`:666`, `:803`) re-brand ids for the wire helpers.
- Gate refusal is only per chain. A gate never sees the batch as a whole and never sees `authzMetadata`.
- `validateExternalBacklinks` maps a storage error to "missing parent", which is a final verdict for the client.

---

## `SyncRpc.ts` (109 lines)

**Purpose.** The RPC group `EventSyncRpcs`: four requests with their payload, success and error schemas, behind the auth middleware. It is the contract shared by an RPC client (device) and `EventSyncHandlers` (hub).

**Entry points.** Package root by `export * from "./SyncRpc.js"` (`index.ts:110`): `RPC_PROTOCOL_HEADER`, `RPC_PROTOCOL_EFFECT4`, `LineageEventFilterWireSchema`, `FetchByFilterResponseSchema`, `EventSyncRpcs`.

**Imports.** Internal: `EventChain.ts`, `EventHash.ts`, `GraphEventStoreClient.ts` (`PersistedStorageError`), `SyncProtocol.ts`, `SyncRpcMiddleware.ts`. External: `effect/rpc` (`Rpc`, `RpcGroup`), `effect` (`Schema`, `SchemaGetter`).
**Imported by.** Source: `SyncRpcServer.ts`, `index.ts`. Tests: `SyncBatchSize.test.ts`, `SyncRpc.test.ts`.

### Exports

| Symbol | Line | Kind | What it does |
|---|---|---|---|
| `RPC_PROTOCOL_HEADER` | 29 | const `"x-routelab-rpc"` | Header name carried in the RPC envelope's `headers` tuples. |
| `RPC_PROTOCOL_EFFECT4` | 32 | const `"effect4"` | Value an Effect 4 client sends to opt into the plain v4 failure envelope. |
| `LineageEventFilterWireSchema` | 38 | Schema `{eventTag: Trimmed non-empty, payloadPredicate: Unknown, tracesTo: Record<string, EventId[]>}` | Wire form of a filter. |
| `FetchByFilterResponseSchema` | 47 | Schema `{events: FetchEventResponse[], totalCount: number, nextCursor?: string, ancestorIds: EventId[]}` | Page result; `ancestorIds` deliberately not clamped (doc `:51-67`). |
| `EventSyncRpcs` | 71 | class extending `RpcGroup.make(...).middleware(SyncAuthMiddleware)` | The four RPCs. |

The four RPCs:

| RPC | Payload | Success | Error |
|---|---|---|---|
| `SubmitBatch` | `{chains: EventChain[], deviceId: Trimmed non-empty, authzMetadata?, pendingEventCount?: number, lastSyncedAt?: DateTimeUtcFromString}` | `SubmitBatchResponseSchema` | `AuthorizationError \| BatchTooLargeError` |
| `FetchEvent` | `{eventId: EventId}` | `FetchEventResponseSchema` | `EventNotFoundInRemoteError \| PersistedStorageError` |
| `FetchByFilter` | `{filters: LineageEventFilterWire[], limit: number (decoded to clamp(1, 100)), cursor?: string}` | `FetchByFilterResponseSchema` | `PersistedStorageError` |
| `IsProcessed` | `{chainId: UUID}` | `{processed: boolean}` | none (only the middleware's `SyncAuthDenied`) |

### Internal (non-exported) functions and state
None.

### Logic
- The `limit` field is `Schema.Number.pipe(Schema.decode({decode: SchemaGetter.transform(n => Math.min(100, Math.max(1, n))), encode: SchemaGetter.passthrough()}))`: the server's decode clamps; the client's encode is unchanged. A non-integer passes through (`1.5` stays `1.5`); `NaN` stays `NaN`.
- The `SubmitBatch` payload repeats the fields of `SubmitBatchRequestSchema` field by field rather than reusing it.
- Per-chain verdicts (`SyncError`) ride inside the success value; only the batch-level `AuthorizationError` and `BatchTooLargeError` are RPC errors. In the handler, nothing raises `AuthorizationError` at the RPC level (gate refusals are per chain), so that member of the error union is declared but unused on the server side in this library.
- Serialisation (JSON, ndjson, HTTP, websocket) is chosen by the host, not here.

### Tests
`SyncRpc.test.ts` (15 tests) drives all four RPCs through an RPC test layer; `SyncBatchSize.test.ts` drives `SubmitBatch` with oversize payloads. Not tested: the `limit` clamp at the decode boundary, the `RPC_PROTOCOL_*` constants.

### Notes
- `RPC_PROTOCOL_HEADER` is `"x-routelab-rpc"` and its doc names `apps/event-sync-server/src/v3-compat-serialization.ts` and "a v3 phone". Nothing in the library reads the header (grep): it is a constant for the client and server applications.
- `LineageEventFilterWireSchema`, `StreamSeed` (`ReplicationStream.ts:58`) and the inline filter type in `SyncServerService` (`SyncServer.ts:156-160`) are three declarations of one shape.

---

## `SyncRpcMiddleware.ts` (39 lines)

**Purpose.** Defines the identity type and the auth middleware contract for the sync RPCs. It contains no token logic; the application implements the middleware (verifying a JWT, for example) and provides `CurrentUserTag`.

**Entry points.** Package root: `CurrentUser`, `CurrentUserTag`, `SyncAuthDenied`, `SyncAuthMiddleware` (`index.ts:111-116`).

**Imports.** External: `effect/rpc` (`RpcMiddleware`), `effect` (`Context`, `Schema`). No internal imports.
**Imported by.** Source: `SyncRpc.ts`, `SyncRpcServer.ts`, `index.ts`. Tests: `SyncBatchSize.test.ts`, `SyncRpc.test.ts`.

### Exports

| Symbol | Line | Kind | What it does |
|---|---|---|---|
| `CurrentUser` | 7 | `Schema.Class("CurrentUser")` `{sub: string, email?: string}` | The authenticated caller. Two fields only. |
| `CurrentUserTag` | 12 | `Context.Service<CurrentUserTag, CurrentUser>`, key `"@graph-eventstore/CurrentUser"` | Service the middleware provides to handlers. |
| `SyncAuthDenied` | 31 | `Schema.TaggedError` with no fields | Typed auth rejection (not a defect), carrying no reason by design. |
| `SyncAuthMiddleware` | 33 | `RpcMiddleware.Service<SyncAuthMiddleware, {provides: CurrentUserTag}>` with `error: SyncAuthDenied`, `requiredForClient: true`, key `"@graph-eventstore/SyncAuthMiddleware"` | Middleware tag for the group. `requiredForClient` forces the RPC client to supply a client-side middleware (for example one adding a token header). |

### Internal (non-exported) functions and state
None.

### Logic
Declarations only. The handler layer reads `CurrentUserTag` to feed `SyncGatekeeper.forCaller({sub, email})`. `SyncAuthDenied` is the one typed failure that `Replicator.transportFailure` recognises by `_tag` and turns into `ReplicationDenied` (never "offline").

### Tests
Used by the RPC test layers in `SyncRpc.test.ts` and `SyncBatchSize.test.ts` with a stub middleware; no test of denial.

### Notes
`CurrentUser` is the `sub`/`email` shape of an OIDC/JWT identity: a fixed application choice inside a library module.

---

## `SyncRpcServer.ts` (103 lines)

**Purpose.** Wires the `EventSyncRpcs` handlers to `SyncServer`. Provide `EventSyncHandlers` to an `RpcServer` to serve the sync protocol. It adds the batch byte cap and per-caller gate lookup, and annotates spans.

**Entry points.** Package root: `EventSyncHandlers`, `SyncMaxBatchBytes` (`index.ts:117`).

**Imports.** Internal: `SyncProtocol.ts` (`BatchTooLargeError`, `encodedBatchBytes`, `SYNC_MAX_BATCH_BYTES`, `SyncProtocol`), `SyncRpc.ts`, `SyncRpcMiddleware.ts` (`CurrentUserTag`), `SyncServer.ts` (`SyncGatekeeper`, `SyncServer`). External: `effect` (`Context`, `DateTime`, `Effect`, `Result`, `Option`).
**Imported by.** Source: `index.ts`. Tests: `SyncBatchSize.test.ts`, `SyncRpc.test.ts`.

### Exports

| Symbol | Line | Kind | What it does |
|---|---|---|---|
| `SyncMaxBatchBytes` | 25 | `Context.Reference<number>` key `"graph-eventstore/SyncMaxBatchBytes"`, default `SYNC_MAX_BATCH_BYTES` | Server-side cap on a `SubmitBatch`, overridable by the host. |
| `EventSyncHandlers` | 34 | `EventSyncRpcs.toLayer(Effect.gen(...))`, requires `SyncServer` (and `CurrentUserTag` at request time); optionally `SyncGatekeeper` | The handler layer. |

### Internal (non-exported) functions and state
- `callerGate` (`:45`): `Effect<SyncCallerGate | undefined, never, CurrentUserTag>`. With no gatekeeper it is `Effect.succeed(undefined)`; with one it reads `CurrentUserTag` and calls `keeper.forCaller(caller)`.

### Logic
- At layer build: reads `SyncServer`, `SyncMaxBatchBytes`, and `Effect.serviceOption(SyncGatekeeper)`; logs once whether the gatekeeper is on.
- `SubmitBatch`: computes `encodedBatchBytes(payload.chains)`; annotates the span with `routelab.sync.chains`, `routelab.sync.events`, `routelab.sync.bytes` and `enduser.id` (the caller's `sub`, if a user is present). If `bytes > maxBytes`: annotates `routelab.sync.outcome = too_large`, logs a warning, and fails `BatchTooLargeError{bytes, maxBytes, chains}` before anything is authorized or persisted. Otherwise obtains the gate, calls `syncServer.processBatch(payload, gate)`, counts failures, annotates `routelab.sync.outcome` as `ok`, `failed` (all failed) or `partial`, plus `routelab.sync.acked` and `routelab.sync.failed`, and returns `{results: results.map(ack-or-error), serverTime: DateTime.now}`.
- `FetchEvent`: `callerGate` then `syncServer.fetchEvent({eventId}, gate)`.
- `FetchByFilter`: `callerGate` then `syncServer.fetchByFilter(payload, gate)` (the payload's `ancestorIds`-bearing result is returned unchanged).
- `IsProcessed`: `syncServer.isProcessed(chainId)`; no gate.
- Handlers do not validate that a chain's `deviceId` matches the batch's or the caller's.

### Tests
`SyncRpc.test.ts` and `SyncBatchSize.test.ts` (see above). Not tested: span attributes, the gatekeeper-off log line.

### Notes
- Attribute names are `routelab.sync.*` (`:57-66`, `:80-83`).
- Per-event `"enduser.id"` is OpenTelemetry's semantic attribute; the library otherwise does not name OTel keys.
- No code path raises `AuthorizationError` at the RPC level; gate refusals come back as per-chain results.

---

## `SyncClient.ts` (685 lines)

**Purpose.** The outbound (device) side of sync: the transport ports (`Sender`, `Fetcher`), the byte-capped submit helper, one push cycle (`pushOnce`), a bounded drain (`drainPending`), and the long-running `SyncWorker` layer with health reporting. The doc header (`:1-16`) explains that an older `SyncClient` with its own queue and retry tracker was deleted because nothing enqueued into it; the store's sync flag plus `getPendingChains` is the queue.

**Entry points.** Package root (`index.ts:123-147`): values `defaultWorkerConfig`, `drainPending`, `Fetcher`, `initialSyncHealth`, `pushOnce`, `Sender`, `submitWithinBytes`, `SubmitTransportError`, `SyncWorker`, `SyncWorkerLive`, `Transport`; types `DrainResult`, `DrainStop`, `PushBudget`, `PushCycle`, `RemoteEventFetcher`, `RemoteEventSender`, `SyncHealth`, `SyncTransport`, `SyncWorkerService`, `WorkerConfig`. Not exported: `TransportNotConnectedError`.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStore`), `PushScheduler.ts` (`PushScheduler`), `SyncProtocol.ts` (`BatchTooLargeError`, `ChainTooLargeError`, `encodedChainBytes`, `splitByBytes`, `SyncPersistenceError`, `SyncProtocol`; types `SizedChain`, `ChainAck`, `EventNotFoundInRemoteError`, `FetchEventResponse`, `SubmitChainRequest`, `SyncError`); type-only: `EventChain.ts`, `PushScheduler.ts` (`PushBatch`). External: `effect` (`Cause`, `Context`, `Data`, `Duration`, `Effect`, `Fiber`, `Layer`, `Option`, `Ref`, `Schema`, `SubscriptionRef`).
**Imported by.** Source: `GraphEventStoreClient.ts` [type], the four stores (`Fetcher`), `Replicator.ts` (`Fetcher`), `index.ts`. Tests: `KVGraphEventStore.test.ts`, `SyncBatchSize.test.ts`.

### Exports

| Symbol | Line | Kind and signature | What it does |
|---|---|---|---|
| `TransportNotConnectedError` | 62 | `Data.TaggedError` `{message}` | Defined, never raised or caught (grep). |
| `SubmitTransportError` | 74 | `Data.TaggedError` `{message}` | The call produced no answer (offline, timeout, 5xx). Distinct from every `SyncError`. |
| `RemoteEventSender` | 86 | interface: `submit(SubmitChainRequest) => Effect<ChainAck, SyncError>`; `submitBatch(chains) => Effect<readonly (ChainAck \| SyncError)[], SubmitTransportError>` | Outbound port. Results are positional, one per chain. |
| `RemoteEventFetcher` | 109 | interface: `fetchEvent(eventId: string) => Effect<FetchEventResponse, EventNotFoundInRemoteError \| SyncError>` | Inbound port, used by the store's `replicateFromRemote`. |
| `Sender` | 121 | `Context.Service<Sender, RemoteEventSender>` key `"@graph-eventstore/RemoteEventSender"` | Port tag. |
| `Fetcher` | 128 | `Context.Service<Fetcher, RemoteEventFetcher>` key `"@graph-eventstore/RemoteEventFetcher"` | Port tag. |
| `SyncTransport` | 135 | `@deprecated` type alias of `RemoteEventSender` | Old name. |
| `Transport` | 139 | `@deprecated` const alias of `Sender` | Old name. |
| `submitWithinBytes` | 168 | `<E>({chains, maxBytes, send}) => Effect<readonly (ChainAck \| SyncError)[], SubmitTransportError>` | Send in byte-capped batches; see Logic. |
| `WorkerConfig` | 260 | interface `{batchSize, maxEventsPerBatch, concurrency, idleInterval: Duration}` | Worker settings. |
| `defaultWorkerConfig` | 289 | `{batchSize: 100, maxEventsPerBatch: 500, concurrency: 3, idleInterval: 5 s}` | Defaults. |
| `SyncHealth` | 304 | interface `{lastContactAt: number\|null, failingSince: number\|null, lastFailure: string\|null}` | Link health (epoch ms, wall clock). |
| `initialSyncHealth` | 313 | all `null` | Start value. |
| `SyncWorkerService` | 323 | interface `{health: SubscriptionRef<SyncHealth>, updateConfig(Partial<WorkerConfig>), getConfig()}` | Worker handle. |
| `SyncWorker` | 344 | `Context.Service`, key `"@graph-eventstore/SyncWorker"` | Tag. |
| `PushCycle` | 364 | union `Idle \| Sent{tier, chains, acked, rejectedChains} \| Unreachable{message}` | One cycle's outcome. |
| `PushBudget` | 381 | `Pick<WorkerConfig, "batchSize" \| "maxEventsPerBatch">` | One cycle's budget. |
| `pushOnce` | 390 | `(budget) => Effect<PushCycle, never, EventStore \| Sender \| PushScheduler>` | One push cycle. |
| `DrainStop` | 515 | `"DONE" \| "UNREACHABLE" \| "DEADLINE"` | Why a drain stopped. |
| `DrainResult` | 517 | `{cycles, acked, stoppedBy}` | Drain outcome. |
| `drainPending` | 531 | `(budget & {deadline: number}) => Effect<DrainResult, never, EventStore \| Sender \| PushScheduler>` | Cycles until done, unreachable or past the deadline (epoch ms). |
| `SyncWorkerLive` | 577 | `(initialConfig = defaultWorkerConfig) => Layer<SyncWorker, never, EventStore \| Sender \| PushScheduler>` | Starts the worker fiber on acquire, interrupts it on release. |

### Internal (non-exported) functions and state
- `isBatchTooLarge = Schema.is(BatchTooLargeError)` (`:145`): class guard used on a generic error value.
- `ChainOutcome` (`:148`): `{index, verdict} | {index, unsent}`.
- `CONTACT_RESOLUTION_MS = 10_000` (`:353`): minimum age before `lastContactAt` is refreshed while healthy.
- `backoffFor(failures)` (`:356`): `min(30000, 2000 * 2^min(failures-1, 4))` ms, so 2, 4, 8, 16, 30, 30... seconds.
- `idle` (`:378`): the constant `{_tag: "Idle"}`.
- Inside `submitWithinBytes`: `tooLarge`, `sendGroup`, `sendGroups`. Inside `SyncWorkerLive`: `configRef`, `health`, `transportFailures` (consecutive count), `workerFiber`.

### Logic

**`submitWithinBytes`.** `splitByBytes(chains, maxBytes, encodedChainBytes)` gives batches and oversized chains. Oversized chains get a final `ChainTooLargeError{chainId, bytes, maxBytes}` verdict and are never sent. Batches are sent one after the other (`sendGroups` reduces over groups). For each group `send(chains)` is called; its verdict array is paired with the group by position (a missing entry is `unsent: "the hub answered fewer results than chains"`). On `BatchTooLargeError` from the hub: a one-chain group becomes a `ChainTooLargeError` (using the hub's `maxBytes`); a larger group is halved (`ceil(n/2)` first) and both halves go through `sendGroups`. On any other error the group is `unsent` with `String(error)`. Once any outcome is `unsent`, the remaining groups are marked unsent `"not sent"` without sending. Final shape: if something is unsent and no chain has a verdict, fail `SubmitTransportError` with the first unsent message; otherwise return one entry per input chain in input order, using the verdict if present or a retryable `SyncPersistenceError("not sent: ...")`. So a transport failure after a partial success keeps the acks already received.

**`pushOnce(budget)`.**
1. `scheduler.nextBatch(batchSize, maxEventsPerBatch)`. A `PersistedStorageError` is logged at warning and treated as `Option.none`, so the cycle returns `Idle`.
2. `Option.none` returns `Idle`.
3. `sender.submitBatch(batch.chains)` under `Effect.result`; a failure returns `Unreachable{message}` and touches nothing in the store.
4. Verdict handling, sequential, by position `results[i]` with `batch[i]`: a result with `serverSequence` in it is an ack, so all of that chain's event ids go to the acked list; otherwise, if `SyncProtocol.isRetryable(result)`, log at debug and do nothing; otherwise record the chain's event ids and `String(result)` as a rejection and log a warning. A missing `results[i]` or `batch[i]` is skipped.
5. If any acked: `store.markEventsSynced(ackedEventIds)`; a typed failure is logged at warning and swallowed.
6. For each rejection: `store.recordSyncFailure(ids, error)` (default `parkAfter` is 5 in the KV store, `GraphEventStoreClientKV.ts:1080`); a typed failure is logged and swallowed. A defect (non-KV stores die here) is not caught.
7. Returns `Sent{tier, chains: batch.length, acked: ackedEventIds.length (events, not chains), rejectedChains}`.
- The comment at `:469-487` states the policy: a transport failure counts against no event, only an answered "no" counts; attribution is per chain, so one poison event parks its neighbours.

**`drainPending(options)`.** Loop: if `Date.now() >= deadline` stop `DEADLINE` (checked before each cycle, so it overruns by at most one submit); otherwise run `pushOnce`, add `acked`, stop `DONE` on `Idle` and `UNREACHABLE` on `Unreachable`. It uses a `while` over mutable `state`.

**`SyncWorkerLive`.** Creates `configRef`, `health`, `transportFailures`, then forks a scoped fiber running `Effect.forever`:
- read config, run `pushOnce(cfg)` (the whole `WorkerConfig` is passed as the budget);
- `Idle`: sleep `cfg.idleInterval`;
- `Unreachable`: increment `transportFailures`, set `health.failingSince` (first failure only) and `lastFailure`, log a warning, sleep `backoffFor(failures)`;
- `Sent`: reset `transportFailures`; refresh `health` (set `lastContactAt = Date.now()`, clear failure fields) only when it was failing, or had a failure message, or had no contact, or the stamp is at least 10 s old; then sleep 100 ms.
- `onExit` logs why the fiber stopped (debug for interrupt, warning for error/defect). A finalizer interrupts the fiber on layer teardown and logs at debug. `updateConfig` merges a partial config (takes effect next cycle); `getConfig` reads it.

**What it requires of the store** (exact members): `markEventsSynced`, `recordSyncFailure` (called directly). Through `PushScheduler`: `getPendingChains`. The `Fetcher` port is not used inside this module.

**Assumptions only some stores meet.** `recordSyncFailure` and parking: KV only (all others `Effect.die`). Parked and behind-a-parked events are excluded from `getPendingChains` only in KV (`GraphEventStoreClientKV.ts:1040, :1194`). With any other store, a permanently rejected chain is never parked and `pushOnce` dies at the first rejection.

### Tests
- `SyncBatchSize.test.ts` covers `submitWithinBytes` (halving, giving up on a single chain, transport error when nothing answered, keeping acks when a later batch is lost).
- `KVGraphEventStore.test.ts` imports `Fetcher` to test `replicateFromRemote`.
- Not tested (no test file references them): `pushOnce`, `drainPending`, `SyncWorkerLive`, `backoffFor`, health transitions, `updateConfig`.

### Notes
- `WorkerConfig.concurrency` is declared, defaulted to 3 and documented, but nothing reads it (the only `concurrency` uses are the literal `1` at `:456` and `:498`).
- `RemoteEventSender.submit` (single chain) is never called in the library.
- `DuplicateChainError` and `ChainTooLargeError` verdicts are non-retryable, so `pushOnce` strikes them. For `DuplicateChainError` that contradicts the protocol doc ("treat as success"): the events are never marked synced and are parked after `parkAfter` attempts.
- A cycle in which every result is retryable (hub persistence incident) returns `Sent{acked: 0}`, so the worker sleeps 100 ms and repeats with no backoff. `SyncProtocol.getRetryDelay` and `PendingDependencyError.retryAfterMs` are never consulted.
- `Date.now()` is used directly in `drainPending` (`:542`) and the worker (`:607`, `:625`) instead of the Effect clock, so a `TestClock` does not control them. Comment `:299-301` states this is deliberate ("wall-clock epoch ms").
- Stale or app-specific comments: "the post-sync pull trigger throttles to 30 s" (`:350-352`), "every runtime swap (training in or out)" (`:660-661`), "an FR offline for a day" (`:476`), "a UI can follow `changes`".
- Doc at `:6-9` refers to a deleted `SyncClient`; the module is still named `SyncClient.ts` and holds no client class.

---

## `PushScheduler.ts` (425 lines)

**Purpose.** Decides which pending chains to send next. Three tiers in priority order: one-shot requests ("sync this survey now"), standing scopes (active survey, live location), and a residual that is always present (everything still pending, optionally restricted to old work). It re-arbitrates on every call so a newly produced live event waits at most one submit.

**Entry points.** Package root (`index.ts:150-170`): values `PushScheduler`, `PushSchedulerLive`, `allPending`, `allWindow`, `between`, `defaultPushSchedulerConfig`, `defaultPushSettings`, `olderThan`, `since`; types `PushBatch`, `PushSchedulerConfig`, `PushSchedulerService`, `PushSelector`, `PushSettings`, `PushTier`, `PushWindow`, `StandingScope`. `make` is not exported from the root.

**Imports.** Internal: `GraphEventStoreClient.ts` (`EventStore`; type `PersistedStorageError`), `ReplicationStream.ts` (`* as ReplicationStream`: `constant`, `isUnfiltered`); type-only: `EventChain.ts`, `PendingChains.ts` (`ChainBounds`, `PendingChainsOptions`), `EventRegistry.ts`, `LineageEventFilter.ts`. External: `effect` (`Context`, `DateTime`, `Duration`, `Effect`, `Layer`, `Match`, `Option`, `Ref`, `Stream`).
**Imported by.** Source: `SyncClient.ts`, `index.ts`. Tests: `PushScheduler.test.ts`.

### Exports

| Symbol | Line | Kind | What it does |
|---|---|---|---|
| `PushSettings` | 71 | interface `{activeSurvey, liveLocation, backlogInBackground: boolean}` | Per-tier switches. |
| `defaultPushSettings` | 80 | all `true` | Defaults. |
| `PushSchedulerConfig` | 86 | interface `{deadline: Duration}` | Age after which pending work uploads regardless of settings. |
| `defaultPushSchedulerConfig` | 99 | `{deadline: 4 hours}` | Default. |
| `PushTier` | 108 | `"requested" \| "standing" \| "residual"` | Rung names. |
| `PushWindow` | 118 | union `all`, `since{age}`, `olderThan{age}`, `between{from, to}` | Time window applied on top of a lineage selector. |
| `allWindow` | 142 | `{_tag: "all"}` | Constant. |
| `since` | 143 | `(age) => PushWindow` | Constructor. |
| `olderThan` | 147 | `(age) => PushWindow` | Constructor. |
| `between` | 151 | `(from: DateTime.Utc, to: DateTime.Utc) => PushWindow` | Constructor; absolute, fixed at construction. |
| `PushSelector` | 164 | interface `{descriptor, window}` | Declared; no use in the module or elsewhere (grep). |
| `StandingScope` | 176 | interface `{descriptor, kind: "activeSurvey" \| "liveLocation", window?}` | A rung-2 scope, gated by the setting named by `kind`. |
| `PushBatch` | 188 | interface `{tier, source, chains}` | `source` is `descriptor.toString()` (`name@keyprefix`). |
| `PushSchedulerService` | 199 | interface | Members below. |
| `PushScheduler` | 241 | `Context.Service`, key `"@graph-eventstore/PushScheduler"` | Tag. |
| `allPending` | 254 | `ReplicationStream.constant("allPending", [])` | The residual descriptor: no seeds. |
| `make` | 301 | `(deviceId, config?) => Effect<PushSchedulerService, never, EventStore>` | Builds the service. |
| `PushSchedulerLive` | 421 | `(deviceId, config?) => Layer<PushScheduler, never, EventStore>` | Layer wrapper. |

`PushSchedulerService` members: `setStanding(scopes)` (replace rung 2), `requestSync(descriptor)` (add a one-shot request unless one with the same key is present), `updateSettings(partial)`, `getSettings` (an `Effect`), `getRequested` (an `Effect`), `nextBatch(limit, maxEvents?) => Effect<Option<PushBatch>, PersistedStorageError>`, `pendingChains(descriptor) => Effect<EventChain[], PersistedStorageError>`.

### Internal (non-exported) functions and state
- `asSelector(descriptor)` (`:267`): casts `descriptor.seeds` to `ReadonlyArray<LineageEventFilter<SealedEventRegistry>>` (`as unknown as`; wire seeds have unbranded ids).
- `inWindow(window, now, bounds)` (`:278`): `Match.value(window)` over the four window tags: `all` true; `since` is `bounds.last >= now - age`; `olderThan` is `bounds.first <= now - age`; `between` is `bounds.last >= from && bounds.first <= to`.
- `Candidate` (`:295`): `{tier, descriptor, window}`.
- In `make`: `settingsRef`, `standingRef`, `requestedRef` (all `Ref`), `select(descriptor, options?)` (`:311`), `ladder` (`:323`), `nextBatch` (`:356`).

### Logic
- **`select`**: `store.getPendingChains(deviceId, isUnfiltered(descriptor) ? undefined : asSelector(descriptor), options)`. The `deviceId` is the string passed to `make`; it is used only as the `deviceId` field of the resulting `EventChain`s.
- **`ladder`** (rebuilt on every call from the three refs): first every requested descriptor with `allWindow`; then every standing scope whose `kind` setting is on (`activeSurvey` setting for `activeSurvey`, `liveLocation` for `liveLocation`), with its own window or `allWindow`; last the residual `allPending` with `allWindow` when `backlogInBackground` is on, else `olderThan(config.deadline)`. The residual cannot be removed; turning a standing tier off demotes its events to the residual rather than dropping them.
- **`nextBatch(limit, maxEvents)`**: `Stream.fromIterable(candidates)`, `Stream.mapEffect` each to a `select` with `{admit: bounds => inWindow(window, now, bounds), maxChains: limit, maxEvents}`, `Stream.filter` non-empty batches, `Stream.runHead`. The comment says rungs below the first productive one are not queried (pull-based); that depends on `Stream.mapEffect` not prefetching in Effect 4 (not verified). A requested tier whose selection came back empty is removed from `requestedRef` (retire by key).
- **`pendingChains(descriptor)`**: `select(descriptor)` with no window and no budget: every chain the store would send for that scope, closed over unsynced ancestors by the store.
- **Time axis**: windows apply to chain bounds `[first, last]` of event `occurredAt` (epoch ms), from `chainBounds` in `PendingChains.ts`. A chain is "recent" if any event is recent and "old" if its earliest event is old.
- **Payload predicates are ignored on push.** The KV store matches tag and lineage only (`GraphEventStoreClientKV.ts:1304-1330`), so a predicate-seeded scope over-selects; the residual guarantees nothing is dropped.
- **Why windows are not part of a descriptor**: doc `:111-117`: a scope must be closed under ancestors, a time window is not; the store repairs the cut by closing the selection over unsynced ancestors.
- **Concurrency**: refs only; there is no lock. Two concurrent `nextBatch` calls may return the same chains (chains stay unsynced until acked).
- **What it requires of the store**: `getPendingChains(deviceId, scope?, options?)` only. A non-empty `scope` is implemented by KV; memory, SQLite and Postgres die on it (`GraphEventStoreClientMemory.ts:534`, `...Sqlite.ts:1093`, `...Postgres.ts:1921`). With those stores only the residual (`scope` `undefined`) works, and a `requestSync` or standing scope would kill the fiber. Parking exclusion is KV-only.
- **Limits and defaults**: deadline 4 hours; `limit` and `maxEvents` come from the caller (worker defaults 100 chains and 500 events).

### Tests
`PushScheduler.test.ts` runs the scheduler over a KV store on a memory KV: falls through to residual, standing outranks residual, turning a tier off demotes it, `since` window, deadline floor with all settings off, background off waits inside the deadline, request preempts standing, request retires itself, `between` window, batch limit, empty yields `None`, `olderThan` uses the oldest event. Two further tests cover a `tagsReaching` helper defined in the test file. Not tested: `maxEvents`, `pendingChains`, `setStanding` replacement semantics, predicate-seeded scopes, non-KV stores.

### Notes
- The doc table (`:14-18`) lists tiers numbered 2, 1, 0 with "standing" above "requested" in the table, while the code puts "requested" first in the ladder and the prose says a request "preempts the standing rungs". The table's numbering is inverted relative to the code order.
- `PushSelector` is unused. `PushSettings` field names (`activeSurvey`, `liveLocation`, `backlogInBackground`) and `StandingScope.kind` are survey-app vocabulary. The header mentions ODK, FRs, "metered phone", "NTP-derived on device".
- The comment at `:366-370` claims one store query in the common case; the test suite does not assert query counts.

---

## `ReplicationStream.ts` (202 lines)

**Purpose.** Pure data describing a replication scope: a name, a list of seed filters, and a content-address key derived from them. It knows nothing about stores or transports. The same key serves as the stream-state key and as `filterKey` for a future connection-based protocol.

**Entry points.** Package root, by name (`index.ts:53-63`): `constant` (as `constantReplicationStream`), `define` (as `defineReplicationStream`), `deriveSeedKey`, `deriveStreamKey`, `isUnfiltered`, `ReplicationStreamDescriptor`, `seedOf`, types `StreamKey`, `StreamSeed`. `PushScheduler.ts` imports the module as a namespace.

**Imports.** Internal: `EventHash.ts` (`hashCanonical`); type-only: `EventRegistry.ts` (`SealedEventRegistry`), `LineageEventFilter.ts`. External: `effect` (`Data`).
**Imported by.** Source: `PushScheduler.ts`, `Replicator.ts`, `StreamState.ts`, `index.ts`. Tests: `PushScheduler.test.ts`, `ReplicationStream.test.ts`, `StreamState.test.ts`.

### Exports

| Symbol | Line | Kind and signature | What it does |
|---|---|---|---|
| `StreamSeed` | 58 | interface `{eventTag, payloadPredicate: unknown, tracesTo: Record<string, readonly string[]>}` | Wire-shaped seed. |
| `deriveSeedKey` | 84 | `(seed) => string` | `hashCanonical(canonicalizeSeed(seed))`. One seed's content address. |
| `deriveStreamKey` | 91 | `(name, seeds) => StreamKey` | `hashCanonical({name, seeds: sorted JSON of [tag, predicate, tracesTo] per canonical seed})`. |
| `StreamKey` | 102 | branded string type | A scope's key. |
| `ReplicationStreamDescriptor` | 114 | `Data.Class<{name, seeds, key}>` with `toString()` = `name@<first 12 chars of key>` | The inert descriptor. |
| `seedOf` | 137 | `(filter: LineageEventFilter) => StreamSeed` | Typed filter to wire seed; throws (defect) if the filter has `ids`. |
| `define` | 168 | `<P>(name, build: (params: P) => LineageEventFilter[]) => (params: P) => ReplicationStreamDescriptor` | Parameterised scope. |
| `constant` | 191 | `(name, seeds) => ReplicationStreamDescriptor` | Scope without parameters: `define(name, () => seeds)(undefined)`. |
| `isUnfiltered` | 202 | `(d) => boolean` | `d.seeds.length === 0`. |

### Internal (non-exported) functions and state
- `canonicalizeSeed` (`:69`): `{eventTag, payloadPredicate: seed.payloadPredicate ?? true, tracesTo}` with each `tracesTo` id array copied and sorted. Only `tracesTo` is normalised; the predicate is hashed as given (`hashCanonical` fixes object key order but not array order inside a predicate).

### Logic
- Identity is a content hash, not structural equality, because `Data.Class` compares arrays by reference. Seed order does not matter (seed strings are sorted before hashing); `tracesTo` id order does not matter; an absent predicate equals `true`.
- The scope name is part of the stream key but not of a seed key. Seed keys therefore survive renaming a scope or adding seeds to it, which is what the per-seed watermarks in `StreamState.ts` rely on.
- `seedOf` refuses `ids` because the wire has no field for them and dropping them would widen the seed to every event of the tag under the lineage.
- The residual push stream is an ordinary descriptor with zero seeds; `isUnfiltered` is how the push path (`select`) and the pull path (`Replicator`, which refuses it with `ReplicationUnsupported`) treat it.

### Tests
`ReplicationStream.test.ts` (key stability under seed and id order, different parameters and names, absent predicate equals `true`, equal descriptors from distinct arrays, unfiltered detection, refusing `ids`); also drives the Replicator (see below).

### Notes
- The module doc example (`:10-20`) calls `ReplicationStream.define(registry, "surveyReferenceData", (p) => [seed(registry, "TerminalDocumented", ...)])`; the real `define` takes `(name, build)` with no registry and no `seed` helper exists. The second example in `define`'s doc (`:158-166`) uses the real signature with `makeLineageEventFilter`.
- Doc names `Atom.family` and "the p2p replication design" (an application and a private design doc).
- `deriveStreamKey` hashes `JSON.stringify` of an array, while `deriveSeedKey` hashes the object through `canonicalStringify`; two hashing paths in one file.
- `seedOf` casts `filter.tracesTo as Record<string, ReadonlyArray<string>>` (branded ids to plain strings).

---

## `Replicator.ts` (670 lines)

**Purpose.** Executes a `ReplicationStreamDescriptor` against a `RemoteSource`: plans what a run would transfer, probes whether the remote changed, and converges a scope into the local store (seeds plus their full ancestor closure), page by page and resumable through cursors. It never learns how bytes move; the transport is the `RemoteSource` port.

**Entry points.** Package root (`index.ts:64-80`): `makeReplicator`, `RemoteSource`, `ReplicationDenied`, `ReplicationIntegrityError`, `ReplicationStorageError`, `ReplicationUnavailable`, `ReplicationUnsupported`, `Replicator`; types `FetchByFilterResult`, `RemoteCounts`, `RemoteSourceService`, `ReplicationError`, `ReplicationPlan`, `ReplicatorService`, `RunStats`. Not exported from the root: `RemoteSourceFromSyncServer`. There is no `ReplicatorLive` layer; callers use `Layer.effect(Replicator, makeReplicator)`.

**Imports.** Internal: `EventHash.ts` (`EventIdSchema`), `GraphEventStoreClient.ts` (`EventStore`), `ReplicationStream.ts` (`deriveSeedKey`, `isUnfiltered`), `SyncClient.ts` (`Fetcher`), `StreamState.ts` (`StreamStateStore`), `SyncServer.ts` (`SyncServer`); type-only: `ReplicationStream.ts` (descriptor, `StreamKey`, `StreamSeed`), `SyncProtocol.ts` (`FetchEventResponse`). External: `effect` (`Chunk` (imported, not used in this module), `Context`, `DateTime`, `Effect`, `HashSet`, `Layer`, `Option`, `Schema`, `Stream`).
**Imported by.** Source: `StreamState.ts` [type], `index.ts`. Tests: `ReplicationStream.test.ts`, `StreamState.test.ts`.

### Exports

**Errors** (`S.TaggedError`):

| Symbol | Line | Fields | Meaning |
|---|---|---|---|
| `ReplicationUnavailable` | 58 | `streamKey`, `phase: "resolve" \| "probe" \| "fetch"`, `message` | Remote unreachable or refused. The retryable one; a UI shows "offline". |
| `ReplicationIntegrityError` | 73 | `streamKey`, `eventId`, `message` | Fetched content did not re-hash, a parent was missing after closure, or a backlink named the wrong tag. Never retried. |
| `ReplicationDenied` | 92 | `streamKey`, `phase` | The remote refused (`SyncAuthDenied`). Must not take the degraded "offline" path. |
| `ReplicationStorageError` | 98 | `streamKey`, `message` | Local store write failed. |
| `ReplicationUnsupported` | 114 | `streamKey`, `message` | A pull of an unfiltered scope. |
| `ReplicationError` | 122 | union of the five | Error type of the service. |

**Port and adapter:**

| Symbol | Line | Kind | What it does |
|---|---|---|---|
| `FetchByFilterResult` | 133 | interface `{events: FetchEventResponse[], ancestorIds: string[], totalCount, nextCursor?}` | Page shape the Replicator consumes. |
| `RemoteSourceService` | 156 | interface `{fetchEvent(id) => Effect<FetchEventResponse, unknown>, fetchByFilter(seeds, limit, cursor?) => Effect<FetchByFilterResult, unknown>}` | The transport seam. Failure type is `unknown`. |
| `RemoteSource` | 166 | `Context.Service`, key `"@graph-eventstore/RemoteSource"` | Tag. |
| `RemoteSourceFromSyncServer` | 184 | `Layer<RemoteSource, never, SyncServer>` | In-process adapter over `SyncServer.fetchEvent`/`fetchByFilter`. Used by the tests; not exported from the root. |

**Result types:** `RemoteCounts` (`:202`, `Record<seedKey, number>`), `ReplicationPlan` (`:211`, `{streamKey, seedEvents, ancestorIds, remoteCounts}`), `RunStats` (`:218`, `{streamKey, seedsSeen, ancestorsSeen, fetched, alreadyLocal, durationMs, remoteCounts, convergedAt}`).

**Service:** `ReplicatorService` (`:307`): `probe(descriptor, since: RemoteCounts | undefined) => Effect<boolean, ReplicationError>`; `resolve(descriptor) => Effect<ReplicationPlan, ReplicationError>`; `run(descriptor, options?: {fromStart?}) => Effect<RunStats, ReplicationError>`. `Replicator` (`:349`, key `"@graph-eventstore/Replicator"`). `makeReplicator` (`:353`): `Effect<ReplicatorService, never, EventStore | RemoteSource>` (and optionally `StreamStateStore`, read with `Effect.serviceOption`; the inferred requirement type is not verified).

### Internal (non-exported) functions and state
- `PAGE_SIZE = 100` (`:236`): matches the server's clamp.
- `transportFailure(streamKey, phase)(cause)` (`:245`): `ReplicationDenied` if `cause` is an object with `_tag === "SyncAuthDenied"` (structural check, no import of the class), else `ReplicationUnavailable{message: String(cause)}`.
- `drainSeed` (`:266`): pages one seed to exhaustion with `Stream.paginate`, merging events and unioning `ancestorIds`; used only by `resolve`.
- `withFetcher(streamKey, effect)` (`:376`): provides `Fetcher` backed by `source.fetchEvent` with `transportFailure(streamKey, "fetch")`; two casts (`as unknown as Context.Service.Shape<typeof Fetcher>` and the result type), reason stated in the comment at `:363-375`.
- `replicateOne(streamKey, eventId)` (`:384`): `store.replicateFromRemote(eventId)` through `withFetcher`, with error mapping below.
- `cursors = yield* Effect.serviceOption(StreamStateStore)` (`:483`): the optional state store.
- `SeedRun` (`:485`): `{seedsSeen, ancestorsSeen, fetched, alreadyLocal, remoteCount}`.
- `runSeed(descriptor, seed, fromStart, done)` (`:503`).

### Logic

**Convergence guarantee** (doc `:9-17`): every backlink of every locally present event in the scope resolves locally.

**`run(descriptor, {fromStart?})`** (`:585`):
1. An unfiltered descriptor fails `ReplicationUnsupported` (message: "FetchByFilter requires at least one filter").
2. `done = new Set()` of ids handled in this run. Seeds run with `Effect.forEach(..., {concurrency: 3})` calling `runSeed`.
3. `runSeed`: the seed key is `deriveSeedKey(seed)`; the start cursor is none if `fromStart`, else `cursors.readCursor(seedKey)` if a state store exists, else none. Pages are fetched by `Stream.paginate(resumeFrom, cursor => source.fetchByFilter([seed], 100, cursor))`, with failures mapped by `transportFailure(descriptor.key, "resolve")`. For each page:
   - `pageIds` = ids of the page's events.
   - **Ancestors first**: `replicateNew(page.ancestorIds minus pageIds)`.
   - **Then the page's events**: `replicateNew(pageIds)`. `replicateNew` filters out ids in `done`, adds the rest to `done`, and calls `replicateOne` with `concurrency: 5`.
   - If the page has a `nextCursor` and a state store exists, `writeCursor(seedKey, nextCursor)` (a position after rows now local with closure).
   - Per-page stats: events seen, ancestors seen, count of results tagged `"Fetched"` (the rest are `"AlreadyExists"`).
4. The seed's `remoteCount` (the watermark input): with no start cursor, the first page's `totalCount`; with a start cursor, one more request `fetchByFilter([seed], 1)` with no cursor and its `totalCount` (phase `"probe"`), because a cursor makes `totalCount` count only matches at or beyond it.
5. Stats are summed over seeds; `durationMs` from `DateTime.now` before and after; `remoteCounts` is `{seedKey: remoteCount}` for each seed (index-matched with `descriptor.seeds`, so two equal seeds share one key); `convergedAt` is the end time. Debug log `[Replicator] <desc> converged ...`. Span `replicator.run` (`stream.name`, `stream.key`). `Effect.onInterrupt` logs a warning that pages already inserted are kept.
6. The Replicator does not write watermarks, run history or probe times. A caller must call `StreamStateStore.recordRun(stats)` after a successful run.

**Per-event replication** is `EventStore.replicateFromRemote(id)`: if local, `AlreadyExists`; else `Fetcher.fetchEvent(id)`, re-hash `{tag, payload, occurredAt, backlinks}` and compare to `id` (`ContentAddressMismatch` on difference), recursively `replicateFromRemote` for each backlink target (concurrency 1, depth-first), then `insertReplicatedEvent`. So the Replicator's explicit "ancestors first" pass is an optimisation and an ordering guarantee; the store would walk parents anyway, one `fetchEvent` per missing ancestor.

**Error mapping in `replicateOne`** (`:386-426`): `ContentAddressMismatch` to `ReplicationIntegrityError("content address mismatch: computed ...")`; `MissingCausalParent` to `ReplicationIntegrityError("closure incomplete: parent ... is not local")`; `InvalidBacklinkTag` to `ReplicationIntegrityError` (backlink and tags in the message); `PersistedStorageError` to `ReplicationStorageError`. Transport failures were already classified in `withFetcher`. Note `replicateFromRemote` wraps `EventNotFoundInRemoteError` and sync errors from a `Fetcher` into `PersistedStorageError`, but the Fetcher given here only fails with `ReplicationUnavailable`/`ReplicationDenied`, so a remote "not found" arrives as `ReplicationUnavailable` (phase `"fetch"`), not as an integrity or storage error.

**`resolve(descriptor)`** (`:429`): unfiltered fails as above; `drainSeed` per seed (concurrency 3); `seedEvents` deduplicated by id; `ancestorIds` is the union of every page's closure minus the seeds; `remoteCounts` from each seed's `totalCount`. Writes nothing and uses no cursors. No library code calls it; `run` does not use it.

**`probe(descriptor, since)`** (`:653`): `since === undefined` returns true (stale). Otherwise, per seed (concurrency 3), `fetchByFilter([seed], 1)` and compare `totalCount !== (since[seedKey] ?? -1)`; true if any seed differs. It compares remote to remote; a seed with no recorded count always reads as changed. The doc and name say "grew"; the comparison is inequality, so a shrink also reads true.

**Resumption.** The cursor is a hub sequence number (`SyncServer.fetchByFilter` `nextCursor = lastSeq + 1`). A converged seed re-reads only its last page plus anything appended since. `fromStart: true` ignores cursors, for a remote whose visibility widened behind a cursor (doc `:339-342`). Cursors are keyed by seed key only, not by remote.

**What it requires of the store** (exact `EventStore` members): `replicateFromRemote` (and, through it, `insertReplicatedEvent` and the existence lookup). Postgres dies in `replicateFromRemote`. Sequence numbers are used only on the remote side.

**Concurrency.** Seeds 3 at a time; ids within a page 5 at a time; recursion inside `replicateFromRemote` sequential. The `done` set is shared across seeds without locking; two fibers may still race on an id that enters the set after another fiber's recursion already fetched it as a parent; inserts are idempotent.

### Tests
`ReplicationStream.test.ts`: result-set closure (`ancestorIds` once per page), full convergence of seeds and ancestors, idempotent second run, resume from cursor after an interrupted run, refusal of an unfiltered pull, interrupt warning, probe cold-start/fresh/after-local-append, and pinned-`occurredAt` convergence. Not tested: `resolve` (no caller found in tests; not verified by name), `fromStart` on a populated store beyond line 444, each `ReplicationError` mapping individually (integrity, storage), `ReplicationDenied`, the extra `totalCount` probe on resume, the `RemoteSourceFromSyncServer` adapter with a gate.

### Notes
- The module doc (`:19-22`) says the closure is cheap because `FetchByFilter` already returns each event's `flatIds`. The wire no longer carries per-event closures; it returns a page-level `ancestorIds`.
- `Chunk` is imported (`:27`) but not used (grep within the file).
- `ReplicationUnsupported` is built twice with the same message (`:433-440`, `:590-597`).
- The Replicator refers to its place in a private design ("sync design §8 Stage 2; Stage 3's visibility epoch", "the atom runtime it lives under").
- The probe watermark does not include events hidden by the remote's gate (the server's `totalCount` is the pre-gate count); a visibility change alone does not change the count, which is why `fromStart` exists.
- Every ancestor goes through its own `fetchEvent` round trip: the per-event cost of a cold scope is one RPC per ancestor, not one per page.

---

## `StreamState.ts` (513 lines)

**Purpose.** What a store remembers about replication scopes: a watermark per seed (when it last agreed with the remote and at what remote count), a resume cursor per seed, and per scope the last probe time plus a capped ring of transferring runs. It includes the pure freshness helpers, an in-memory implementation and a durable one over `ListenableKV`.

**Entry points.** Package root (`index.ts:82-102`): `emptyStreamState`, `isCold`, `isFresh`, `makeKVStreamStateStore`, `makeMemoryStreamStateStore`, `oldestSeedConvergedAt`, `recordedCounts`, `RUN_HISTORY_LIMIT`, `scopeConvergedAt`, `SeedWatermarkSchema`, `unconfirmedSeeds`, `RunRecordSchema`, `StreamStateSchema`, `StreamStateStore`; types `ScopeState`, `SeedWatermark`, `RunRecord`, `StreamState`, `StreamStateStoreService`.

**Imports.** Internal: `ReplicationStream.ts` (`deriveSeedKey`); type-only: `ListenableKeyValueStore.ts` (`ListenableKV`), `ReplicationStream.ts`, `Replicator.ts` (`RemoteCounts`, `RunStats`). External: `effect` (`Array`, `Context`, `DateTime`, `Effect`, `HashMap`, `Option`, `pipe`, `Record`, `Schema`).
**Imported by.** Source: `Replicator.ts`, `index.ts`. Tests: `ReplicationStream.test.ts`, `StreamState.test.ts`.

### Exports

| Symbol | Line | Kind and signature | What it does |
|---|---|---|---|
| `RUN_HISTORY_LIMIT` | 68 | `20` | Runs kept per scope. |
| `RunRecordSchema` / `RunRecord` | 70 / 78 | `{at, seedsSeen, ancestorsSeen, fetched, durationMs}` | One transferring run. |
| `SeedWatermarkSchema` / `SeedWatermark` | 81 / 87 | `{convergedAt: DateTimeUtcFromString, remoteCount: number}` | Per-seed watermark. |
| `StreamStateSchema` / `StreamState` | 90 / 97 | `{key: string, lastProbeAt?: DateTimeUtcFromString, runs: RunRecord[]}` | Per-scope record (observability only). |
| `emptyStreamState` | 99 | `(key) => StreamState` | `{key, runs: []}`. |
| `ScopeState` | 108 | interface `{key, lastProbeAt: Option<Utc>, runs, seedKeys: string[], converged: HashMap<seedKey, SeedWatermark>}` | A scope as the store sees it. |
| `isCold` | 128 | `(state) => boolean` | No seed has converged. |
| `unconfirmedSeeds` | 131 | `(state) => string[]` | Seed keys without a watermark. |
| `oldestSeedConvergedAt` | 140 | `(state) => Option<Utc>` | Minimum `convergedAt` among converged seeds. |
| `scopeConvergedAt` | 154 | `(state) => Option<Utc>` | The oldest seed convergence, only when every seed has one. |
| `isFresh` | 163 | `(state, now, ttlMillis) => boolean` | `now - scopeConvergedAt < ttl`; false when unconfirmed. |
| `recordedCounts` | 174 | `(state) => RemoteCounts \| undefined` | `undefined` if cold; else `{seedKey: remoteCount}` for converged seeds (the input to `Replicator.probe`). |
| `StreamStateStoreService` | 185 | interface | Members below. |
| `StreamStateStore` | 237 | `Context.Service`, key `"@graph-eventstore/StreamStateStore"` | Tag. |
| `makeMemoryStreamStateStore` | 343 | `Effect<StreamStateStoreService>` | In-memory implementation; closure-held `HashMap`s. |
| `makeKVStreamStateStore` | 481 | `(kv: ListenableKV) => Effect<StreamStateStoreService>` | Durable implementation over a synchronous KV; runs the legacy migration at construction. |

`StreamStateStoreService` members: `get(descriptor)` (never absent; a scope nothing is known about reads as cold), `recordRun(stats)`, `recordProbe(key, at)`, `recordConfirmed(descriptor, at)`, `readCursor(seedKey) => Option<string>`, `writeCursor(seedKey, cursor)`, `all` (every scope record, not the seed watermarks), `clear` (drop scopes, watermarks and cursors).

### Internal (non-exported) functions and state
- `Backend` (`:245`): `{readScope, writeScope, readSeed, writeSeed, readCursor, writeCursor, scopes, clear}`, all synchronous. Both stores are `serviceOver(backend)` so they cannot drift.
- `serviceOver(backend)` (`:256`): the shared service logic; `updateScope(key, f)` reads or creates the scope record, applies `f`, writes.
- Key prefixes (`:384-386`): `STREAM_STATE_PREFIX = "ges:ss:"`, `SEED_WATERMARK_PREFIX = "ges:sw:"`, `SEED_CURSOR_PREFIX = "ges:sc:"`; `scopeKey`, `seedKey`, `cursorKey` build keys.
- `parseAs(schema)` (`:397`): `JSON.parse` then `S.decodeUnknownOption`; any failure is `Option.none`.
- `parseScope`, `parseSeed`, `encodeScope`, `encodeSeed` (`:402-405`); `parseLegacyWatermark` (`:412`): `{lastConvergedAt, remoteCounts: Record<string, number>}`.
- `migrateScopeWatermarks(kv, backend)` (`:433`): one-time migration.

### Logic
- **`get`**: seed keys from `descriptor.seeds`; scope record from the backend; `converged` = a `HashMap` of those seed keys that have a stored watermark.
- **`recordRun(stats)`**: writes a watermark `{convergedAt: stats.convergedAt, remoteCount}` for every entry of `stats.remoteCounts`; updates the scope record with `lastProbeAt = convergedAt` and, only if `stats.fetched > 0`, prepends a `RunRecord` and takes the first 20.
- **`recordProbe`**: sets `lastProbeAt`.
- **`recordConfirmed(descriptor, at)`**: for each seed that already has a watermark, rewrites it with `convergedAt = at` and the same `remoteCount`; seeds without a watermark are not created; sets `lastProbeAt`.
- **Cursors** are plain strings under `ges:sc:<seedKey>`; they are not validated.
- **KV layout.** `ges:ss:<streamKey>` holds `JSON.stringify(encodeScope(state))`; `ges:sw:<seedKey>` holds the encoded watermark; `ges:sc:<seedKey>` holds the raw cursor. They share the `ges:` key space with events (`ges:e:`) and metadata (`ges:m:`), so clearing the store clears them (the namespacing rule, doc `:39-46`, `:374-383`). `clear` removes only keys with these three prefixes.
- **Unparseable records** read as absent; the cost is one probe.
- **Legacy migration**: scope records written before watermarks moved per seed carried `lastConvergedAt` and `remoteCounts`. At construction, every `ges:ss:` record that parses as that shape has each `remoteCounts` entry copied to a seed watermark (kept if an existing watermark is at least as recent), then the scope record is rewritten through `parseScope` (which drops the legacy fields) or removed if it no longer parses.
- **Concurrency.** Everything is synchronous (`Effect.sync`); read-modify-write of a scope record has no lock, which is safe on a single JS thread with a synchronous KV.
- **Store coupling.** `ListenableKV` members used: `getString`, `set`, `remove`, `getAllKeys`. Nothing uses `listen`.

### Tests
- `StreamState.test.ts` (8 tests over `makeKVStreamStateStore` on a memory KV): a watermark survives rebuilding the store, a seed added to a converged scope leaves the others converged, an unknown scope reads cold, an unparseable record reads as absent, legacy scope watermark migrates, ring capped and newest first, no-op run leaves no ring entry, `clear` drops stream state and nothing else.
- `ReplicationStream.test.ts` (`stream state` and `probe` groups, memory store): confirmed no-op keeps a scope fresh, confirming a never-converged seed invents nothing, a bare probe does not claim convergence, ring behaviour, `clear`, probe stale/fresh.
- Not tested: `writeCursor`/`readCursor` persistence in the KV store (indirectly in the resume test with the memory store), `all`, `oldestSeedConvergedAt` with several seeds of different ages beyond the freshness tests.

### Notes
- The legacy migration (`:407-463`) handles a format of a private application's earlier release; the library has no released prior format.
- `get` builds `seedKeys` by hashing every seed each call.
- Mentions of "myWork", "training mode", "phone", "FR" in the docs (`:25-30`, `:340-342`, `:477`).
- `makeMemoryStreamStateStore` keeps state in module-closure `let` bindings over immutable `HashMap`s, not `Ref`s.
- The type import `Replicator.ts` and the value import in the other direction make a type-only cycle (`StreamState.ts` to `Replicator.ts` [type], `Replicator.ts` to `StreamState.ts`).
