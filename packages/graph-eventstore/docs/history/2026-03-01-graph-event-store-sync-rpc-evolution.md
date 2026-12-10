> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-03-01-graph-event-store-sync-rpc-evolution.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Plan: Migrate Sync to @effect/rpc

**Status:** done — EventSyncRpcs/SyncRpc.ts/SyncRpcServer.ts exist

## Context

The sync layer (`SyncServer`, `SyncClient`, `SyncProtocol`) in `packages/graph-eventstore` currently uses hand-rolled interfaces and a manual `Transport` abstraction. We want to migrate to `@effect/rpc` for:

- Type-safe RPC contract shared between client and server
- Automatic serialization/deserialization via Effect Schema
- Protocol-agnostic transport (HTTP, WebSocket, Worker)
- Testability via `RpcTest.makeClient`

## Key Design Principles

1. **EventStore is a client, not a service** — it's a plain interface with methods, not a long-running Effect. Both SyncServer and SyncClient depend on it.

2. **SyncClient is autonomous** — it's a long-running service that probes the EventStore for pending events on its own schedule. No `enqueue()` API. App code writes events to the EventStore normally; the SyncClient picks them up via `getPendingLocalEvents()` and syncs them.

3. **ACKs stored in EventStore** — when sync succeeds, the SyncClient calls `markEventsSynced()` on the EventStore. The EventStore is the source of truth for sync state.

4. **Stats from EventStore** — other app code that needs sync status reads it from the EventStore directly. The SyncClient may expose a `Ref<SyncMetrics>` or stream for live metrics (in-flight count, last sync time, error rate) but the durable state is in the store.

5. **Worker is the execution environment** — the SyncClient runs inside a worker (Web Worker, React Native worklet, or direct for Node/test). The worker backend is a provided service. The SyncClient doesn't know or care about the worker boundary — it just runs as a long-lived Effect.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                    Main Thread                                │
│                                                              │
│  App Code ──append()──► EventStore (local SQLite)            │
│       │                    ▲                                 │
│       │                    │ getPendingLocalEvents()         │
│       │                    │ markEventsSynced()              │
│       │                    │                                 │
│  ┌────┴────────────────────┴──────────────────────────┐      │
│  │              Worker (SyncWorkerBackend)             │      │
│  │                                                    │      │
│  │  SyncClient (long-running Effect)                  │      │
│  │    ├── polls EventStore for pending events         │      │
│  │    ├── batches chains                              │      │
│  │    ├── submits via RpcClient → Remote SyncServer   │      │
│  │    ├── marks events synced on success              │      │
│  │    ├── retries with exponential backoff            │      │
│  │    └── exposes Ref<SyncMetrics> for live stats     │      │
│  └────────────────────────────────────────────────────┘      │
│                                                              │
│  App Code can read sync status from EventStore               │
│  or subscribe to SyncClient.metrics Ref                      │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│                    Server Side                                │
│                                                              │
│  SyncServer (long-running Effect)                            │
│    ├── RPC handlers (SubmitBatch, FetchEvent, IsProcessed)   │
│    ├── validates chains, resolves dependencies               │
│    ├── persists via EventStore                               │
│    └── returns ACKs with server sequence numbers             │
└──────────────────────────────────────────────────────────────┘
```

## File Structure (all inside `packages/graph-eventstore/src/`)

```
SyncRpc.ts           — RpcGroup + Rpc definitions (the contract)
SyncRpcServer.ts     — RpcGroup.toHandlers (wraps existing SyncServer logic)
SyncClient.ts        — Rewritten: autonomous long-running sync service
```

Existing files retained:
- `SyncProtocol.ts` — Keep error types, schemas (reused by Rpc definitions)
- `SyncServer.ts` — Keep business logic (validateExternalBacklinks, persistChain, dependency graph)
- `EventChain.ts` — Keep as-is (wire format)

## Tasks

### Task 1: Define RPC contract (`SyncRpc.ts`)

Create `EventSyncRpcs` using `RpcGroup.make` with these RPCs:

```typescript
import { Rpc, RpcGroup } from "@effect/rpc"
import { Schema } from "effect"

export class EventSyncRpcs extends RpcGroup.make(
  // Submit a batch of chains — primary sync operation
  Rpc.make("SubmitBatch", {
    payload: {
      chains: Schema.Array(EventChainSchema),
      deviceId: Schema.NonEmptyTrimmedString,
      pendingEventCount: Schema.optional(Schema.Number),
      lastSyncedAt: Schema.optional(Schema.DateTimeUtc),
    },
    success: SubmitBatchResponseSchema,
    error: AuthorizationError,
  }),

  // Fetch a single event by ID (for replication)
  Rpc.make("FetchEvent", {
    payload: { eventId: Schema.UUID },
    success: FetchEventResponseSchema,
    error: Schema.Union(EventNotFoundInRemoteError, PersistedStorageError),
  }),

  // Check chain processing status (idempotency check)
  Rpc.make("IsProcessed", {
    payload: { chainId: Schema.UUID },
    success: Schema.Struct({ processed: Schema.Boolean }),
  }),
) {}
```

**Note**: `SubmitBatch` returns `SubmitBatchResponse` with per-chain `ChainResult` (embedded errors). Only authorization failure is an RPC-level error.

**Files**: `SyncRpc.ts` (new)
**Depends on**: `SyncProtocol.ts` (schemas), `EventChain.ts` (EventChainSchema)

### Task 2: Implement RPC server handlers (`SyncRpcServer.ts`)

Wire the `EventSyncRpcs` handlers to existing `SyncServer` business logic:

```typescript
export const EventSyncHandlers = EventSyncRpcs.toHandlers({
  SubmitBatch: (payload) =>
    Effect.gen(function* () {
      const syncServer = yield* SyncServer
      const results = yield* syncServer.processBatch(payload)
      return {
        results: results.map(r =>
          Either.isRight(r)
            ? SyncProtocol.ack(r.right)
            : SyncProtocol.error(r.left)
        ),
        serverTime: yield* DateTime.now,
      }
    }),
  FetchEvent: ({ eventId }) =>
    Effect.gen(function* () {
      const syncServer = yield* SyncServer
      return yield* syncServer.fetchEvent({ eventId })
    }),
  IsProcessed: ({ chainId }) =>
    Effect.gen(function* () {
      const syncServer = yield* SyncServer
      const processed = yield* syncServer.isProcessed(chainId)
      return { processed }
    }),
})
```

**Files**: `SyncRpcServer.ts` (new)
**Depends on**: `SyncServer.ts` (business logic), `SyncRpc.ts` (group definition)

### Task 3: Rewrite SyncClient as autonomous service

Replace the current `SyncClient.ts` (enqueue-based, Transport abstraction) with an autonomous long-running service that:

1. **Polls** `EventStore.getPendingLocalEvents()` on a configurable interval
2. **Groups** pending events into chains (they're already stored as chains in the wire format)
3. **Batches** chains up to `batchSize` for submission
4. **Submits** via `RpcClient` to the remote SyncServer
5. **On success**: calls `EventStore.markEventsSynced(eventIds)` for acknowledged chains
6. **On failure**: retries with exponential backoff (per-chain, respecting `SyncProtocol.isRetryable`)
7. **Exposes** `Ref<SyncMetrics>` for live stats (pending count, last sync time, error count)

```typescript
export interface SyncClientConfig {
  readonly batchSize: number           // max chains per batch (default: 10)
  readonly pollInterval: Duration      // how often to check for pending events (default: 30s)
  readonly maxRetries: number          // per-chain retries (default: 5)
  readonly baseRetryDelay: Duration    // backoff base (default: 1s)
  readonly maxRetryDelay: Duration     // backoff cap (default: 30s)
  readonly deviceId: string            // identifies this device
}

export interface SyncMetrics {
  readonly pendingCount: number
  readonly lastSyncAt: Option<DateTime.Utc>
  readonly lastErrorAt: Option<DateTime.Utc>
  readonly totalSynced: number
  readonly totalFailed: number
  readonly isRunning: boolean
}

export class SyncClient extends Context.Tag("@graph-eventstore/SyncClient")<
  SyncClient,
  {
    /** Live sync metrics — poll or subscribe */
    readonly metrics: Ref.Ref<SyncMetrics>
    /** Force an immediate sync cycle (skip waiting for poll interval) */
    readonly forceSync: Effect.Effect<void>
  }
>() {}
```

The SyncClient's main loop (simplified):

```typescript
// Main sync loop — runs as long-lived fiber
const syncLoop = Effect.gen(function* () {
  const store = yield* EventStore
  const rpcClient = yield* RpcClient.make(EventSyncRpcs)
  const config = yield* SyncClientConfig
  const metrics = yield* Ref.make<SyncMetrics>(initialMetrics)
  const trigger = yield* Deferred.make<void>()

  const runCycle = Effect.gen(function* () {
    const pending = yield* store.getPendingLocalEvents()
    if (pending.length === 0) return

    // Group into chains, batch, submit via RPC
    const batches = chunkArray(pending, config.batchSize)
    for (const batch of batches) {
      const result = yield* rpcClient.SubmitBatch({
        chains: batch,
        deviceId: config.deviceId,
      })
      // Process results: mark synced, update metrics, track failures
      const ackedIds = getAckedEventIds(result)
      yield* store.markEventsSynced(ackedIds)
      yield* Ref.update(metrics, updateWithResults(result))
    }
  })

  // Run cycle on interval OR when force-triggered
  yield* Effect.race(
    Effect.schedule(runCycle, Schedule.spaced(config.pollInterval)),
    Deferred.await(trigger).pipe(Effect.flatMap(() => runCycle))
  ).pipe(Effect.forever)
})
```

**Files**: `SyncClient.ts` (rewritten)
**Depends on**: `SyncRpc.ts` (RPC client), `GraphEventStoreClient.ts` (EventStore)

### Task 4: Defer auth middleware

The `SyncGatekeeper` already works inside `SyncServer.processBatch`. RPC middleware can be added later when we need client-side auth header injection.

**Status**: Deferred — no file needed now.

### Task 5: Update tests

- **Keep** existing `DistributedSync.test.ts` cross-store replication tests (they test EventStore directly)
- **Migrate** batch processing tests to use `RpcTest.makeClient(EventSyncRpcs)` for testing the RPC contract
- **Add** `SyncRpc.test.ts` for RPC-specific round-trip tests
- **Add** SyncClient autonomous loop tests (mock EventStore + mock RPC server, verify poll→submit→markSynced cycle)

### Task 6: Update exports (`index.ts`)

Export new modules:
```typescript
export * from "./SyncRpc.js"
export { EventSyncHandlers } from "./SyncRpcServer.js"
export { SyncClient, type SyncClientConfig, type SyncMetrics } from "./SyncClient.js"
```

Keep existing SyncServer, SyncProtocol, EventChain exports.

## Implementation Order

1. **Task 1** — `SyncRpc.ts` (contract, no deps on new code)
2. **Task 2** — `SyncRpcServer.ts` (handlers, depends on Task 1)
3. **Task 5 partial** — Test RPC contract with `RpcTest.makeClient`
4. **Task 3** — Rewrite `SyncClient.ts` (autonomous service)
5. **Task 5 complete** — SyncClient loop tests
6. **Task 6** — Update exports

## Verification

1. `pnpm --filter graph-eventstore test` — all existing tests pass
2. `pnpm --filter graph-eventstore typecheck` — no type errors
3. New `SyncRpc.test.ts` tests pass using `RpcTest.makeClient`
4. Existing `DistributedSync.test.ts` tests remain green

## Dependencies

- `@effect/rpc` — must be added to `packages/graph-eventstore/package.json`
- No new external packages beyond `@effect/rpc`

## What stays unchanged

- `SyncProtocol.ts` — error types and schemas (reused by RPC definitions)
- `SyncServer.ts` — all business logic (validation, persistence, dependency graph)
- `EventChain.ts` — wire format and utilities
- `SyncGatekeeper` — auth hook (remains a Context.Tag, used by SyncServer internally)
- `GraphEventStoreClient.ts` — EventStore interface (already has `getPendingLocalEvents`, `markEventsSynced`)

## What about workers?

The SyncClient is a plain long-running Effect. It doesn't know about workers. To run it in a worker:

- The **platform** provides a worker backend (Web Worker, worklet, or direct)
- The worker runs the SyncClient Effect with an EventStore and RpcClient layer
- The main thread communicates with the worker via whatever mechanism the platform provides

This is an application-level concern, not a library concern. The `graph-eventstore` package only provides the SyncClient service and its dependencies. How to run it in a worker is up to the consuming app.

If we later want a convenience layer for worker communication, it can be a separate package (e.g., `@routelab/sync-worker-web`, `@routelab/sync-worker-rn`).
