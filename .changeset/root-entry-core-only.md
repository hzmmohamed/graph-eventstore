---
"graph-eventstore": minor
---

The published entry points export the core and the stores only (T43, DR-15). `import "graph-eventstore"` now loads no SQL driver, SQL parser, RPC or `effect-wide-event`. Sync and its ports, the replicator, the push scheduler, leases, projector setup and trace, the relational, in-memory and declarative projectors, `TransientError`'s helpers and `DisplayAlias` stay in the source tree, compiled and tested, but no entry point exports them; there are no compatibility re-exports. The `./projector`, `./projector/testing` and `./display-alias` entries are removed. `sequencePosition` moves from `./memory`, `./sqlite` and `./postgres` to the root (no symbol is exported from two entry points). The build splits shared modules into chunks in both ESM and CommonJS, so a class such as `OptimisticLockError` is one class whichever entry imports it; the CommonJS entries load again (`json-logic-effect`'s `exports` gains its `require` condition).

**Moved exports (RouteLab checkpoint D).** Removed from the root (`.`), by source module, with no replacement in 0.1:

- `DisplayAlias`: `ALIAS_DEFAULT_LENGTH`, `ALIAS_MAX_LENGTH`, `allocateAlias`, `displayAlias`, `isDisplayAlias`
- `EventChain`: `ChainId`, `EventChain`, `EventChainSchema`
- `InMemoryProjector`: `BuiltInMemoryProjector`, `InMemoryProjector`, `InMemoryProjectorBuilder`, `LiveStrategy`, `executeLiveProjection`
- `LeaseSession`: `LeaseHandle`, `LeaseSession`, `LeaseSessionOptions`, `leaseSessionLayer`
- `PostgresUtils`: `failureFields`, `failureMessage` (`describeSqlError` stays on `./postgres`)
- `ProjectorLease`: `ProjectorLeaseLostError`, `ProjectorLeaseOptions`, `runWhileLeased`, `withProjectorLease`
- `ProjectorSetup`: `GatedSetupOptions`, `GatedSetupOutcome`, `SetupRecord`, `lockForSetup`, `projectorSetupHash`, `readSetupRecord`, `recordSetup`, `runGatedSetup`
- `ProjectorTrace`: `Lane`, `ProjectorTraceLoggerResult`, `TraceEvent`, `TraceEventData`, `makeProjectorTraceLogger`, `renderMermaidSequenceDiagram`, `trace`
- `PushScheduler`: `PushBatch`, `PushScheduler`, `PushSchedulerConfig`, `PushSchedulerLive`, `PushSchedulerService`, `PushSelector`, `PushSettings`, `PushTier`, `PushWindow`, `StandingScope`, `allPending`, `allWindow`, `between`, `defaultPushSchedulerConfig`, `defaultPushSettings`, `olderThan`, `since`
- `RelationalProjector`: `BuiltRelationalProjector`, `FreeHandlerContext`, `FreeRelationalProjector`, `FreeRelationalProjectorBuilder`, `FreeStep`, `ProjectorLastError`, `RelationalProjector`, `RelationalProjectorBuilder`, `SchemaSqlClient`, `SetupIdentity`, `WideEventContextFn`, `WithSchemaTransaction`
- `ReplicationStream`: `ReplicationStreamDescriptor`, `StreamKey`, `StreamSeed`, `constantReplicationStream`, `defineReplicationStream`, `deriveSeedKey`, `deriveStreamKey`, `isUnfiltered`, `seedOf`
- `Replicator`: `FetchByFilterResult`, `RemoteCounts`, `RemoteSource`, `RemoteSourceService`, `ReplicationDenied`, `ReplicationError`, `ReplicationIntegrityError`, `ReplicationPlan`, `ReplicationStorageError`, `ReplicationUnavailable`, `ReplicationUnsupported`, `Replicator`, `ReplicatorService`, `RunStats`, `makeReplicator`
- `StreamState`: `RUN_HISTORY_LIMIT`, `RunRecord`, `RunRecordSchema`, `ScopeState`, `SeedWatermark`, `SeedWatermarkSchema`, `StreamState`, `StreamStateKV`, `StreamStateSchema`, `StreamStateStore`, `StreamStateStoreService`, `emptyStreamState`, `isCold`, `isFresh`, `makeKVStreamStateStore`, `makeMemoryStreamStateStore`, `oldestSeedConvergedAt`, `recordedCounts`, `scopeConvergedAt`, `unconfirmedSeeds`
- `SyncClient`: `DrainResult`, `DrainStop`, `PushBudget`, `PushCycle`, `RemoteEventSender`, `Sender`, `SubmitTransportError`, `SyncHealth`, `SyncTransport`, `SyncWorker`, `SyncWorkerLive`, `SyncWorkerService`, `Transport`, `WorkerConfig`, `defaultWorkerConfig`, `drainPending`, `initialSyncHealth`, `pushOnce`, `submitWithinBytes`
- `SyncPorts`: `AuthorizationError`, `BacklinkTagMismatchError`, `ChainTooLargeError`, `ChainValidationError`, `DuplicateChainError`, `EventNotFoundInRemoteError`, `FetchEventResponse`, `FetchEventResponseSchema`, `Fetcher`, `LocalTagStats`, `MissingParentError`, `ParkedEvent`, `PendingDependencyError`, `RemoteEventFetcher`, `ReplicationResult`, `ScopeProgress`, `ScopeProgressRequest`, `ScopeProgressResult`, `ScopeSelector`, `SyncError`, `SyncErrorSchema`, `SyncInbox`, `SyncOutcome`, `SyncPersistenceError`, `SyncQueue`, `SyncStatus`
- `SyncProtocol`: `AuthzMetadata`, `AuthzMetadataSchema`, `BatchTooLargeError`, `ChainAck`, `ChainAckSchema`, `ChainResult`, `ChainResultSchema`, `FetchEventRequest`, `FetchEventRequestSchema`, `SYNC_MAX_BATCH_BYTES`, `SizedChain`, `SubmitBatchRequest`, `SubmitBatchRequestSchema`, `SubmitBatchResponse`, `SubmitBatchResponseSchema`, `SubmitChainRequest`, `SubmitChainRequestSchema`, `SyncProtocol`, `chainValidationError`, `encodedBatchBytes`, `encodedChainBytes`, `missingParentError`, `splitByBytes`, `syncPersistenceError`
- `SyncRpc`: `EventSyncRpcs`, `FetchByFilterResponseSchema`, `LineageEventFilterWireSchema`, `RPC_PROTOCOL_EFFECT4`, `RPC_PROTOCOL_HEADER`
- `SyncRpcMiddleware`: `CurrentUser`, `CurrentUserTag`, `SyncAuthDenied`, `SyncAuthMiddleware`
- `SyncRpcServer`: `EventSyncHandlers`, `SyncMaxBatchBytes`
- `SyncServer`: `GateReadableNode`, `SyncCallerGate`, `SyncGatekeeper`, `SyncServer`, `SyncServerLive`, `SyncServerService`
- `TransientError`: `RetryConflictsOptions`, `RetryTransientOptions`, `conflictRetrySchedule`, `isConflictError`, `isLockTimeoutError`, `isRetriedConflict`, `isTransientCause`, `isTransientError`, `retryConflicts`, `retryTransient`, `transientCode`, `transientRetrySchedule`

Removed entry points: `./display-alias` (the `DisplayAlias` names above), `./projector` (every export of `src/projector/index.ts`: `Projector`, `ProjectorBuilder`, the `CatchUp`, `Drain`, `Process`, `Catalog`, `Checkpoint`, `Combine`, `Consumer`, `Ddl`, `Declaration`, `Diff`, `Emit`, `Feed`, `Freshness`, `Intent`, `Lint`, `Lookup`, `Metadata`, `Parse`, `ReadFreshness`, `Rows`, `Runtime`, `Setup`, `SmartTags`, `TieredSemaphore` and `Undecodable` members) and `./projector/testing` (the Postgres projector harness).

**Migrating:** `import { sequencePosition } from "graph-eventstore/memory"` (or `/sqlite`, `/postgres`) becomes `import { sequencePosition } from "graph-eventstore"`. Code that uses sync, leases or projectors keeps them by vendoring the source until 0.2 (sync) and 0.3 (projections) publish their replacements.
