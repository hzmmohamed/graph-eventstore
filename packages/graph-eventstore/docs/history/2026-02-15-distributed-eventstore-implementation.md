> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-02-15-distributed-eventstore-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Distributed Event Store - Implementation Plan

**Status:** superseded by [2026-08-03-p2p-replication-streams-design.md](2026-08-03-p2p-replication-streams-design.md) — replication approach redesigned later

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement distributed event store capability enabling any store instance to accept replicated events and sync with other stores

**Architecture:** Entity-less event sourcing with distributed DAG. All stores can accept replicated events (trusted roots) and sync events to/from other stores. Topology (central/edge/peer) is configuration, not implementation. Server validates DAG integrity, schema, and authorization before accepting events.

**Tech Stack:** Effect-TS, @effect/rpc, @effect/sql, SQLite or Postgres (storage backend), Effect Schema

---

## Overview

This implementation builds distributed event store capability where:
- **All stores** can accept replicated events as trusted roots
- **All stores** can sync events to other stores (configurable)
- **Topology is configuration**: central, edge, peer-to-peer - just different sync configs
- **One pattern, multiple backends**: Postgres and SQLite implement the same distributed capabilities

The work is divided into 5 major tasks:

1. **Extend SyncProtocol** - Add FetchEvent RPC and authorization hooks
2. **Extend SyncServer** - Add FetchEvent handler and authorization
3. **Implement PostgresDistributedEventStore** - Add replication to Postgres store
4. **Implement SqliteDistributedEventStore** - Complete SQLite with replication
5. **Add Authorization & Documentation** - Hooks, examples, and comprehensive docs

**Key Architectural Insight:** Every store is potentially a node in a distributed DAG. "Central" vs "edge" is just about sync topology (who syncs to whom), not about fundamentally different store implementations.

---

## Task 1: Extend SyncProtocol

**Files:**
- Modify: `packages/graph-eventstore/src/SyncProtocol.ts:1-336`

**Goal:** Add `FetchEvent` RPC operation and authorization metadata hooks to the sync protocol

### Step 1: Add FetchEvent request/response schemas

**Location:** After `SubmitBatchResponseSchema` (around line 203)

```typescript
// ============================================================================
// FetchEvent Schemas
// ============================================================================

/**
 * Request to fetch a single event by ID from a remote store.
 */
export const FetchEventRequestSchema = S.Struct({
  eventId: S.UUID,
}).annotations({
  identifier: "FetchEventRequest",
  title: "Fetch Event Request",
  description: "Request to fetch a single event from a remote store",
})

export type FetchEventRequest = typeof FetchEventRequestSchema.Type

/**
 * Response containing a single event's full data.
 */
export const FetchEventResponseSchema = S.Struct({
  id: S.UUID,
  tag: S.NonEmptyTrimmedString,
  payload: S.Unknown,
  occurredAt: S.DateTimeUtc,
  backlinks: S.Record({ key: S.String, value: S.UUID }),
  flatIds: S.Array(S.UUID),
}).annotations({
  identifier: "FetchEventResponse",
  title: "Fetch Event Response",
  description: "Full event data from remote store",
})

export type FetchEventResponse = typeof FetchEventResponseSchema.Type

/**
 * Error when requested event doesn't exist in remote store.
 */
export class EventNotFoundInRemoteError extends S.TaggedError<EventNotFoundInRemoteError>()(
  "EventNotFoundInRemoteError",
  {
    eventId: S.UUID,
  }
) {}
```

### Step 2: Add authorization metadata schemas

**Location:** After the FetchEvent schemas

```typescript
// ============================================================================
// Authorization Metadata
// ============================================================================

/**
 * Authorization metadata attached to sync requests.
 *
 * This is an opaque bag at the protocol level - the application
 * defines the concrete schema and uses it in both client enricher
 * and server gatekeeper.
 */
export const AuthzMetadataSchema = S.Record({
  key: S.String,
  value: S.Unknown,
}).annotations({
  identifier: "AuthzMetadata",
  title: "Authorization Metadata",
  description: "Opaque authorization metadata attached by client, validated by server",
})

export type AuthzMetadata = typeof AuthzMetadataSchema.Type

/**
 * Authorization error when gatekeeper rejects a request.
 */
export class AuthorizationError extends S.TaggedError<AuthorizationError>()(
  "AuthorizationError",
  {
    reason: S.String,
    metadata: S.optional(S.Record({ key: S.String, value: S.Unknown })),
  }
) {}
```

### Step 3: Add operational metadata to SubmitBatchRequest

**Location:** Modify `SubmitBatchRequestSchema` (around line 139)

```typescript
/**
 * Request to submit multiple chains as a batch.
 *
 * Batch submission allows the server to handle cross-chain dependencies
 * within the batch by processing chains in topological order.
 */
export const SubmitBatchRequestSchema = S.Struct({
  chains: S.Array(EventChainSchema),
  deviceId: S.NonEmptyTrimmedString,
  // NEW: Authorization metadata (opaque at protocol level)
  authzMetadata: S.optional(AuthzMetadataSchema),
  // NEW: Operational visibility
  pendingEventCount: S.optional(S.Number),
  lastSyncedAt: S.optional(S.DateTimeUtc),
}).annotations({
  identifier: "SubmitBatchRequest",
  title: "Submit Batch Request",
  description: "Request to synchronize multiple event chains to a remote store",
})
```

### Step 4: Update SyncError union

**Location:** Modify `SyncErrorSchema` (around line 107)

```typescript
/**
 * Union of all sync error types.
 */
export type SyncError =
  | ChainValidationError
  | MissingParentError
  | PendingDependencyError
  | DuplicateChainError
  | SyncPersistenceError
  | AuthorizationError  // NEW
  | EventNotFoundInRemoteError  // NEW

/**
 * Schema for decoding any SyncError from wire format.
 */
export const SyncErrorSchema = S.Union(
  ChainValidationError,
  MissingParentError,
  PendingDependencyError,
  DuplicateChainError,
  SyncPersistenceError,
  AuthorizationError,  // NEW
  EventNotFoundInRemoteError  // NEW
)
```

### Step 5: Commit

```bash
git add packages/graph-eventstore/src/SyncProtocol.ts
git commit -m "feat(graph-eventstore): extend SyncProtocol with FetchEvent and authz metadata

- Add FetchEventRequest/Response schemas for fetching events from remote stores
- Add AuthzMetadata opaque bag for application-level authorization
- Add AuthorizationError and EventNotFoundInRemoteError
- Add operational metadata to SubmitBatchRequest (pendingEventCount, lastSyncedAt)
- Update SyncError union with new error types

Part of distributed event store implementation.
All stores can now fetch/sync with any other store.

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Task 2: Extend SyncServer with FetchEvent

**Files:**
- Modify: `packages/graph-eventstore/src/SyncServer.ts:1-521`

**Goal:** Add FetchEvent handler and authorization gatekeeper to SyncServer

### Step 1: Define authorization hook types

**Location:** Top of file, after imports (around line 24)

```typescript
// ============================================================================
// Authorization Hooks
// ============================================================================

/**
 * Client-side hook: attaches authorization metadata to outgoing requests.
 *
 * This is injected by the application layer and has access to local
 * storage, device state, etc. to construct the metadata bag.
 */
export class SyncAuthzEnricher extends Context.Tag("@graph-eventstore/SyncAuthzEnricher")<
  SyncAuthzEnricher,
  (request: SubmitBatchRequest) => Effect.Effect<SubmitBatchRequest>
>() {}

/**
 * Server-side hook: validates incoming requests based on authz metadata.
 *
 * This is injected by the application layer and can project events,
 * check permissions, validate team membership, etc.
 */
export class SyncGatekeeper extends Context.Tag("@graph-eventstore/SyncGatekeeper")<
  SyncGatekeeper,
  (request: SubmitBatchRequest) => Effect.Effect<void, AuthorizationError>
>() {}
```

### Step 2: Add FetchEvent to service interface

**Location:** Modify `SyncServerService` interface (around line 47)

```typescript
export interface SyncServerService {
  /**
   * Process a single chain submission.
   * Validates external backlinks, persists events, returns ACK.
   */
  readonly processChain: (
    request: SubmitChainRequest
  ) => Effect.Effect<ChainAck, SyncError>

  /**
   * Process multiple chains, handling cross-chain dependencies.
   * Chains are processed in topological order based on dependencies.
   */
  readonly processBatch: (
    request: SubmitBatchRequest  // Changed: now takes full request
  ) => Effect.Effect<readonly (ChainAck | SyncError)[]>

  /**
   * Check if a chain has already been processed.
   */
  readonly isProcessed: (chainId: string) => Effect.Effect<boolean>

  /**
   * Get the timestamp when a chain was processed, if any.
   */
  readonly getProcessedTime: (
    chainId: string
  ) => Effect.Effect<DateTime.Utc | undefined>

  // NEW: Fetch a single event by ID
  readonly fetchEvent: (
    request: FetchEventRequest
  ) => Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError>
}
```

### Step 3: Implement fetchEvent handler

**Location:** Inside `make` function, after `processBatch` (around line 440)

```typescript
/**
 * Fetch a single event by ID from this store.
 * Used by other stores to replicate events.
 */
const fetchEvent = (
  request: FetchEventRequest
): Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError> =>
  Effect.gen(function* () {
    const node = yield* eventStore.getById<any, any>(request.eventId).pipe(
      Effect.mapError((e) => {
        if (e._tag === "EventNotFoundError") {
          return new EventNotFoundInRemoteError({ eventId: request.eventId })
        }
        return e  // PersistedStorageError
      })
    )

    return {
      id: node.id,
      tag: node.tag,
      payload: node.payload,
      occurredAt: node.occurredAt,
      backlinks: node.backlinks as Record<string, string>,
      flatIds: node.flatIds as string[],
    } satisfies FetchEventResponse
  }).pipe(
    Effect.withSpan("sync_server.fetch_event", {
      attributes: {
        "event.id": request.eventId,
      },
    })
  )
```

### Step 4: Add gatekeeper to processBatch

**Location:** Modify `processBatch` function (around line 359)

```typescript
/**
 * Process a batch of chains with dependency handling and authorization.
 */
const processBatch = (
  request: SubmitBatchRequest
): Effect.Effect<readonly (ChainAck | SyncError)[]> =>
  Effect.gen(function* () {
    const { chains } = request

    if (chains.length === 0) {
      return []
    }

    // NEW: Authorization gate - fail fast if request is rejected
    const gatekeeper = yield* Effect.serviceOption(SyncGatekeeper)
    if (gatekeeper._tag === "Some") {
      const authResult = yield* gatekeeper.value(request).pipe(Effect.either)
      if (authResult._tag === "Left") {
        // Return authorization error for all chains in batch
        return chains.map(() => authResult.left)
      }
    }

    // ... rest of existing implementation (topological sort, etc.)
  }).pipe(
    Effect.withSpan("sync_server.process_batch", {
      attributes: {
        "batch.chain_count": request.chains.length,
        "batch.has_authz_metadata": !!request.authzMetadata,
        "batch.pending_count": request.pendingEventCount ?? 0,
      },
    })
  )
```

### Step 5: Update service return and Layer

**Location:** End of `make` function and Layer (around line 442-455)

```typescript
return {
  processChain,
  processBatch,
  isProcessed: (chainId: string) =>
    Ref.get(processedRef).pipe(Effect.map((m) => m.has(chainId))),
  getProcessedTime: (chainId: string) =>
    Ref.get(processedRef).pipe(Effect.map((m) => m.get(chainId))),
  fetchEvent,  // NEW
} satisfies SyncServerService

// ... later ...

/**
 * Layer that provides the SyncServer service.
 *
 * SyncGatekeeper is optional - if not provided, all requests are accepted.
 */
export const SyncServerLive: Layer.Layer<
  SyncServer,
  never,
  EventStore | SyncGatekeeper  // SyncGatekeeper is optional
> = Layer.effect(SyncServer, make)
```

### Step 6: Write test

**File:** `packages/graph-eventstore/src/test/SyncServer.test.ts`

```typescript
import { DateTime, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { MemoryGraphEventStore } from "../MemoryGraphEventStore.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"
import * as S from "effect/Schema"

const createTestRegistry = () =>
  new EventRegistry()
    .defineGroups({})
    .add("TripCreated_v1", {
      group: "Trips",
      payload: S.Struct({ name: S.NonEmptyString }),
      backlinks: {},
    })

describe("SyncServer - FetchEvent", () => {
  it("should fetch an existing event from the store", () =>
    Effect.gen(function* () {
      const registry = createTestRegistry()
      const store = yield* MemoryGraphEventStore.make(registry)
      const syncServer = yield* SyncServer

      // Create an event
      const chain = DraftEventChain.create(registry)
        .addWithRef("trip", {
          tag: "TripCreated_v1",
          payload: { name: "Trip A" },
          backlinks: {},
        })

      const result = yield* store.append(chain)
      const tripId = result.namedIds.trip

      // Fetch via SyncServer
      const response = yield* syncServer.fetchEvent({ eventId: tripId })

      expect(response.id).toBe(tripId)
      expect(response.tag).toBe("TripCreated_v1")
      expect(response.payload).toEqual({ name: "Trip A" })
    }).pipe(
      Effect.provide(SyncServerLive),
      Effect.provide(Layer.succeed(EventStore, store)),
      Effect.runPromise
    )
  )

  it("should fail with EventNotFoundInRemoteError for non-existent event", () =>
    Effect.gen(function* () {
      const syncServer = yield* SyncServer
      const fakeId = crypto.randomUUID()

      const result = yield* syncServer.fetchEvent({ eventId: fakeId }).pipe(Effect.either)

      expect(result._tag).toBe("Left")
      if (result._tag === "Left") {
        expect(result.left._tag).toBe("EventNotFoundInRemoteError")
      }
    }).pipe(
      Effect.provide(SyncServerLive),
      Effect.provide(MemoryGraphEventStore.layerTest(createTestRegistry())),
      Effect.runPromise
    )
  )
})
```

### Step 7: Run tests

```bash
pnpm --filter graph-eventstore test src/test/SyncServer.test.ts
```

**Expected:** PASS

### Step 8: Commit

```bash
git add packages/graph-eventstore/src/SyncServer.ts packages/graph-eventstore/src/test/SyncServer.test.ts
git commit -m "feat(graph-eventstore): add FetchEvent and authorization to SyncServer

- Add SyncAuthzEnricher and SyncGatekeeper Context.Tag types
- Implement fetchEvent handler for stores to fetch events from remotes
- Add gatekeeper hook to processBatch for authorization
- Update processBatch to take full SubmitBatchRequest
- Add optional SyncGatekeeper dependency to SyncServerLive layer
- Add operational metadata to span attributes
- Add tests for FetchEvent success and error cases

Enables any store to fetch events from any other store.

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Task 3: Implement PostgresDistributedEventStore

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts:1-end`

**Goal:** Add replication awareness to Postgres store (is_replicated, is_synced columns)

### Step 1: Update Postgres schema with replication columns

**Location:** Find the events table definition or migration (typically in a separate SQL file or initialization code)

Add columns:
```sql
ALTER TABLE events ADD COLUMN IF NOT EXISTS is_replicated BOOLEAN DEFAULT FALSE;
ALTER TABLE events ADD COLUMN IF NOT EXISTS is_synced BOOLEAN DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_events_is_replicated ON events(is_replicated);
CREATE INDEX IF NOT EXISTS idx_events_is_synced ON events(is_synced);
```

### Step 2: Update EntrySql schema

**Location:** `GraphEventStoreClientPostgres.ts` around line 47

```typescript
const EntrySql = Schema.Struct({
  id: Schema.UUID,
  tag: EventTagSchema,
  payload: Schema.Any,
  backlinks: Schema.Record({ key: Schema.String, value: Schema.UUID }),
  flat_ids: Schema.Array(Schema.UUID),
  occurred_at: Schema.Union(Schema.DateTimeUtc, Schema.DateTimeUtcFromDate),
  synced_at: Schema.Union(Schema.DateTimeUtc, Schema.DateTimeUtcFromDate),
  sequence_number: Schema.Union(Schema.NumberFromString, Schema.Number),
  is_replicated: Schema.Boolean,  // NEW
  is_synced: Schema.Boolean,  // NEW
})
```

### Step 3: Update append to mark local events

**Location:** Find the INSERT statement in append implementation

Update to set `is_replicated = FALSE, is_synced = FALSE`:
```typescript
yield* sql`
  INSERT INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, synced_at, sequence_number, is_replicated, is_synced)
  VALUES (${id}, ${tag}, ${payload}, ${backlinks}, ${flatIds}, ${occurredAt}, ${syncedAt}, ${seq}, FALSE, FALSE)
`
```

### Step 4: Add distributed methods to implementation

**Location:** Inside the `make` function, add new methods

```typescript
/**
 * Insert a replicated event (from another store).
 * Marked with is_replicated=TRUE, backlinks not validated.
 */
const insertReplicatedEvent = (
  event: FetchEventResponse
): Effect.Effect<void, PersistedStorageError> =>
  Effect.gen(function* () {
    const now = yield* DateTime.now

    yield* sql`
      INSERT INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, synced_at, sequence_number, is_replicated, is_synced)
      VALUES (
        ${event.id},
        ${event.tag},
        ${event.payload},
        ${event.backlinks},
        ${event.flatIds},
        ${event.occurredAt},
        ${now},
        (SELECT COALESCE(MAX(sequence_number), 0) + 1 FROM events),
        TRUE,
        TRUE
      )
      ON CONFLICT (id) DO NOTHING
    `.pipe(
      Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
    )
  }).pipe(
    Effect.withSpan("postgres_eventstore.insert_replicated_event", {
      attributes: { "event.id": event.id },
    })
  )

/**
 * Get all local events not yet synced to remotes.
 */
const getPendingLocalEvents = (): Effect.Effect<
  ReadonlyArray<LiveEventNode<any, any>>,
  PersistedStorageError
> =>
  Effect.gen(function* () {
    const rows = yield* sql`
      SELECT id, tag, payload, backlinks, flat_ids, occurred_at, synced_at, sequence_number, is_replicated, is_synced
      FROM events
      WHERE is_replicated = FALSE AND is_synced = FALSE
      ORDER BY sequence_number ASC
    `.pipe(
      Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
    )

    return yield* Effect.all(
      rows.map((row) =>
        Effect.gen(function* () {
          const entry = yield* decodeEntry(row)
          return {
            id: entry.id as EventIdBrand<any>,
            tag: entry.tag,
            payload: entry.payload,
            backlinks: entry.backlinks as any,
            flatIds: entry.flat_ids as any,
            occurredAt: entry.occurred_at,
            syncedAt: entry.synced_at,
            sequenceNumber: Number(entry.sequence_number),
            parentNodes: () => loadParentNodes(entry.backlinks),
          } satisfies LiveEventNode<any, any>
        })
      )
    )
  })

/**
 * Mark events as synced to remotes.
 */
const markEventsSynced = (
  eventIds: ReadonlyArray<string>
): Effect.Effect<void, PersistedStorageError> =>
  Effect.gen(function* () {
    if (eventIds.length === 0) return

    yield* sql`
      UPDATE events
      SET is_synced = TRUE
      WHERE id = ANY(${eventIds})
    `.pipe(
      Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
    )
  })
```

### Step 5: Update flat_ids computation to stop at replicated events

**Location:** Find the flat_ids computation in append

```typescript
// When computing flat_ids for new events:
for (const [key, parentId] of Object.entries(backlinks)) {
  flatIds.add(parentId)

  // Check if parent is replicated
  const parentRow = yield* sql`
    SELECT is_replicated, flat_ids FROM events WHERE id = ${parentId}
  `

  if (parentRow[0]) {
    if (parentRow[0].is_replicated) {
      // Replicated event - use its flat_ids but don't chase further
      for (const ancestorId of parentRow[0].flat_ids) {
        flatIds.add(ancestorId)
      }
    } else {
      // Local event - add its flat_ids (full transitive closure)
      const parent = yield* getById(parentId)
      for (const ancestorId of parent.flatIds) {
        flatIds.add(ancestorId as string)
      }
    }
  }
}
```

### Step 6: Export distributed methods from return object

**Location:** End of `make` function

```typescript
return {
  // Existing EventStore methods
  getLatestSequenceNumber,
  append,
  subscribe,
  getById,
  captureContext,
  queryStream,
  queryCount,
  subscribeToLatestSequence,

  // NEW: Distributed capabilities
  insertReplicatedEvent,
  getPendingLocalEvents,
  markEventsSynced,
}
```

### Step 7: Write test

**File:** `packages/graph-eventstore/src/test/PostgresDistributed.test.ts`

```typescript
import { DateTime, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { PostgresGraphEventStore } from "../GraphEventStoreClientPostgres.js"
import * as S from "effect/Schema"

const createTestRegistry = () =>
  new EventRegistry()
    .defineGroups({})
    .add("TripCreated_v1", {
      group: "Trips",
      payload: S.Struct({ name: S.NonEmptyString }),
      backlinks: {},
    })
    .add("StopAdded_v1", {
      group: "Trips",
      payload: S.Struct({ name: S.NonEmptyString }),
      backlinks: { trip: "TripCreated_v1" },
    })

describe("PostgresDistributedEventStore", () => {
  it("should insert replicated event with is_replicated=TRUE", () =>
    Effect.gen(function* () {
      const registry = createTestRegistry()
      const store = yield* PostgresGraphEventStore.make(registry)

      const replicatedEvent = {
        id: crypto.randomUUID(),
        tag: "TripCreated_v1",
        payload: { name: "Replicated Trip" },
        backlinks: {},
        flatIds: [],
        occurredAt: yield* DateTime.now,
      }

      yield* store.insertReplicatedEvent(replicatedEvent)

      const retrieved = yield* store.getById(replicatedEvent.id)
      expect(retrieved.payload).toEqual({ name: "Replicated Trip" })
    }).pipe(
      Effect.provide(TestPostgresLayer),
      Effect.runPromise
    )
  )

  it("should mark local events as is_replicated=FALSE, is_synced=FALSE", () =>
    Effect.gen(function* () {
      const registry = createTestRegistry()
      const store = yield* PostgresGraphEventStore.make(registry)

      const chain = DraftEventChain.create(registry)
        .addWithRef("trip", {
          tag: "TripCreated_v1",
          payload: { name: "Local Trip" },
          backlinks: {},
        })

      const result = yield* store.append(chain)

      // Should be in pending (unsynced) events
      const pending = yield* store.getPendingLocalEvents()
      expect(pending).toHaveLength(1)
      expect(pending[0].id).toBe(result.namedIds.trip)
    }).pipe(
      Effect.provide(TestPostgresLayer),
      Effect.runPromise
    )
  )

  it("should allow local events to reference replicated events", () =>
    Effect.gen(function* () {
      const registry = createTestRegistry()
      const store = yield* PostgresGraphEventStore.make(registry)

      // Insert replicated trip
      const replicatedTrip = {
        id: crypto.randomUUID(),
        tag: "TripCreated_v1",
        payload: { name: "Replicated Trip" },
        backlinks: {},
        flatIds: [],
        occurredAt: yield* DateTime.now,
      }
      yield* store.insertReplicatedEvent(replicatedTrip)

      // Create local stop referencing replicated trip
      const chain = DraftEventChain.create(registry)
        .addWithRef("stop", {
          tag: "StopAdded_v1",
          payload: { name: "Local Stop" },
          backlinks: { trip: replicatedTrip.id as any },
        })

      const result = yield* store.append(chain)
      expect(result.namedIds.stop).toBeDefined()
    }).pipe(
      Effect.provide(TestPostgresLayer),
      Effect.runPromise
    )
  )

  it("should track sync state", () =>
    Effect.gen(function* () {
      const registry = createTestRegistry()
      const store = yield* PostgresGraphEventStore.make(registry)

      const chain = DraftEventChain.create(registry)
        .addWithRef("trip", {
          tag: "TripCreated_v1",
          payload: { name: "Trip" },
          backlinks: {},
        })

      const result = yield* store.append(chain)
      const tripId = result.namedIds.trip

      // Initially unsynced
      const pendingBefore = yield* store.getPendingLocalEvents()
      expect(pendingBefore).toHaveLength(1)

      // Mark as synced
      yield* store.markEventsSynced([tripId])

      // No longer pending
      const pendingAfter = yield* store.getPendingLocalEvents()
      expect(pendingAfter).toHaveLength(0)
    }).pipe(
      Effect.provide(TestPostgresLayer),
      Effect.runPromise
    )
  )
})
```

### Step 8: Run tests

```bash
pnpm --filter graph-eventstore test src/test/PostgresDistributed.test.ts
```

**Expected:** PASS

### Step 9: Commit

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts packages/graph-eventstore/src/test/PostgresDistributed.test.ts
git commit -m "feat(graph-eventstore): add distributed capabilities to PostgresGraphEventStore

- Add is_replicated and is_synced columns to events table
- Implement insertReplicatedEvent for events from other stores
- Implement getPendingLocalEvents for sync queue
- Implement markEventsSynced for ACK tracking
- Update flat_ids computation to stop at replicated events (trusted roots)
- Add comprehensive tests for replication and sync state

PostgresGraphEventStore can now participate in distributed DAG:
- Accept replicated events as trusted roots
- Track local vs replicated events
- Sync local events to other stores

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Task 4: Implement SqliteDistributedEventStore

**Files:**
- Create: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` (rewrite with distributed capabilities)
- Create: `packages/graph-eventstore/src/test/SqliteDistributed.test.ts`

**Goal:** Complete SQLite implementation with built-in replication awareness (same pattern as Postgres)

### Step 1: Implement SqliteDistributedEventStore

**File:** `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts`

```typescript
/**
 * SqliteDistributedEventStore Module
 *
 * SQLite implementation of EventStore with distributed capabilities.
 * Can accept replicated events (from other stores) as trusted roots
 * and sync local events to other stores.
 *
 * @module
 */
import { SqlClient } from "@effect/sql"
import { DateTimes, GetRandomValues, makeUuid7, Uuid7State } from "@typed/id"
import {
  Cache,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Metric,
  Stream,
} from "effect"
import * as Schema from "effect/Schema"

import { DraftEventChain, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import { EventRegistry, EventTagSchema } from "./EventRegistry.js"
import { FineGrainedContext } from "./FineGrainedContext.js"
import {
  AppendResult,
  EventNotFoundError,
  EventStore,
  GraphStoreError,
  OptimisticLockError,
  PersistedStorageError,
  SequenceNumber,
} from "./GraphEventStoreClient.js"
import { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import { LineageEventFilter, type TagsFromFilters } from "./LineageEventFilter.js"
import type { FetchEventResponse } from "./SyncProtocol.js"

// ============================================================================
// SQLite Schema
// ============================================================================

/**
 * CREATE TABLE events (
 *   id TEXT PRIMARY KEY,
 *   tag TEXT NOT NULL,
 *   payload TEXT NOT NULL,          -- JSON
 *   backlinks TEXT NOT NULL,         -- JSON
 *   flat_ids TEXT NOT NULL,          -- JSON array
 *   occurred_at TEXT NOT NULL,
 *   synced_at TEXT NOT NULL,
 *   sequence_number INTEGER NOT NULL,
 *   is_replicated INTEGER NOT NULL DEFAULT 0,  -- 0 = local, 1 = replicated
 *   is_synced INTEGER NOT NULL DEFAULT 0,      -- 0 = unsynced, 1 = synced
 *   UNIQUE(sequence_number)
 * );
 *
 * CREATE INDEX idx_events_is_replicated ON events(is_replicated);
 * CREATE INDEX idx_events_is_synced ON events(is_synced);
 * CREATE INDEX idx_events_tag ON events(tag);
 */

const EntrySql = Schema.Struct({
  id: Schema.UUID,
  tag: EventTagSchema,
  payload: Schema.Any,
  backlinks: Schema.Record({ key: Schema.String, value: Schema.UUID }),
  flat_ids: Schema.Array(Schema.UUID),
  occurred_at: Schema.Union(Schema.DateTimeUtc, Schema.DateTimeUtcFromDate),
  synced_at: Schema.Union(Schema.DateTimeUtc, Schema.DateTimeUtcFromDate),
  sequence_number: Schema.Union(Schema.NumberFromString, Schema.Number),
  is_replicated: Schema.Union(Schema.NumberFromString, Schema.Number),
  is_synced: Schema.Union(Schema.NumberFromString, Schema.Number),
})

const decodeEntry = Schema.decodeUnknown(EntrySql)

const parseJsonFields = (row: Record<string, unknown>): Record<string, unknown> => {
  const result = { ...row }

  if (typeof result.payload === "string") {
    result.payload = JSON.parse(result.payload)
  }
  if (typeof result.backlinks === "string") {
    result.backlinks = JSON.parse(result.backlinks)
  }
  if (typeof result.flat_ids === "string") {
    result.flat_ids = JSON.parse(result.flat_ids)
  }

  return result
}

// ============================================================================
// Implementation
// ============================================================================

export const make = <Reg extends EventRegistry>(
  registry: Reg,
  dbPath: string
): Effect.Effect<
  Context.Tag.Service<typeof EventStore> & {
    readonly insertReplicatedEvent: (event: FetchEventResponse) => Effect.Effect<void, PersistedStorageError>
    readonly getPendingLocalEvents: () => Effect.Effect<ReadonlyArray<LiveEventNode<any, any>>, PersistedStorageError>
    readonly markEventsSynced: (eventIds: ReadonlyArray<string>) => Effect.Effect<void, PersistedStorageError>
  },
  never,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Initialize schema
    yield* sql`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        tag TEXT NOT NULL,
        payload TEXT NOT NULL,
        backlinks TEXT NOT NULL,
        flat_ids TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        synced_at TEXT NOT NULL,
        sequence_number INTEGER NOT NULL,
        is_replicated INTEGER NOT NULL DEFAULT 0,
        is_synced INTEGER NOT NULL DEFAULT 0,
        UNIQUE(sequence_number)
      )
    `

    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_is_replicated ON events(is_replicated)`
    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_is_synced ON events(is_synced)`
    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_tag ON events(tag)`

    // UUID generator, cache, metrics (same as Postgres pattern)
    // ... (implementation similar to Postgres but with SQLite syntax)

    /**
     * Insert a replicated event (from another store).
     */
    const insertReplicatedEvent = (
      event: FetchEventResponse
    ): Effect.Effect<void, PersistedStorageError> =>
      Effect.gen(function* () {
        const now = yield* DateTime.now

        yield* sql`
          INSERT OR REPLACE INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, synced_at, sequence_number, is_replicated, is_synced)
          VALUES (
            ${event.id},
            ${event.tag},
            ${JSON.stringify(event.payload)},
            ${JSON.stringify(event.backlinks)},
            ${JSON.stringify(event.flatIds)},
            ${event.occurredAt},
            ${now},
            (SELECT COALESCE(MAX(sequence_number), 0) + 1 FROM events),
            1,
            1
          )
        `.pipe(
          Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
        )
      })

    /**
     * Get pending local events.
     */
    const getPendingLocalEvents = (): Effect.Effect<
      ReadonlyArray<LiveEventNode<any, any>>,
      PersistedStorageError
    > =>
      Effect.gen(function* () {
        const rows = yield* sql`
          SELECT * FROM events
          WHERE is_replicated = 0 AND is_synced = 0
          ORDER BY sequence_number ASC
        `.pipe(
          Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
        )

        // ... convert rows to LiveEventNode (same pattern as Postgres)
      })

    /**
     * Mark events as synced.
     */
    const markEventsSynced = (
      eventIds: ReadonlyArray<string>
    ): Effect.Effect<void, PersistedStorageError> =>
      Effect.gen(function* () {
        if (eventIds.length === 0) return

        yield* sql`
          UPDATE events
          SET is_synced = 1
          WHERE id IN (${sql.join(eventIds.map((id) => sql`${id}`), sql`, `)})
        `.pipe(
          Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
        )
      })

    // Implement all EventStore methods (append, getById, etc.)
    // Follow same pattern as Postgres but with SQLite syntax

    return {
      // EventStore interface
      getLatestSequenceNumber,
      append,
      subscribe: () => Effect.die("subscribe not supported on SQLite"),
      getById,
      captureContext,
      queryStream,
      queryCount,
      subscribeToLatestSequence: Effect.die("subscribeToLatestSequence not supported on SQLite"),

      // Distributed capabilities
      insertReplicatedEvent,
      getPendingLocalEvents,
      markEventsSynced,
    }
  })

export const layer = <Reg extends EventRegistry>(
  registry: Reg,
  dbPath: string
): Layer.Layer<EventStore, never, SqlClient.SqlClient> =>
  Layer.effect(EventStore, make(registry, dbPath))

export namespace SqliteGraphEventStore {
  export { make, layer }
}
```

### Step 2: Write tests (same as Postgres tests, just with SQLite)

**File:** `packages/graph-eventstore/src/test/SqliteDistributed.test.ts`

(Tests identical to PostgresDistributed.test.ts but using SqliteGraphEventStore)

### Step 3: Run tests

```bash
pnpm --filter graph-eventstore test src/test/SqliteDistributed.test.ts
```

**Expected:** PASS

### Step 4: Commit

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts packages/graph-eventstore/src/test/SqliteDistributed.test.ts
git commit -m "feat(graph-eventstore): implement SqliteGraphEventStore with distributed capabilities

- Complete SQLite implementation with replication awareness
- Same schema as Postgres: is_replicated, is_synced columns
- Implement insertReplicatedEvent, getPendingLocalEvents, markEventsSynced
- Flat_ids computation stops at replicated events (trusted roots)
- Add comprehensive tests

SqliteGraphEventStore has identical distributed capabilities to Postgres:
- Accept replicated events from other stores
- Track local vs replicated events
- Sync local events to other stores

One pattern, two backends. Topology is configuration.

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Task 5: Authorization & Documentation

**Files:**
- Create: `packages/graph-eventstore/src/SyncAuthz.ts`
- Create: `packages/graph-eventstore/DISTRIBUTED.md`
- Modify: `packages/graph-eventstore/README.md`
- Modify: `packages/graph-eventstore/src/index.ts`

**Goal:** Add authorization hooks, examples, and comprehensive documentation

### Step 1: Create SyncAuthz module

(Same as before - NoOpEnricher, NoOpGatekeeper, DeviceAuthzExample, JwtAuthzExample)

### Step 2: Write comprehensive documentation

**File:** `packages/graph-eventstore/DISTRIBUTED.md`

```markdown
# Distributed Event Store

## Overview

The Graph Event Store supports distributed deployments where **any store instance** can accept replicated events (from other stores) and sync events to other stores.

**Key insight:** All stores have the same distributed capabilities. Topology (central/edge/peer) is configuration, not implementation.

## Architecture

### Unified Store Pattern

All stores implement:
- Accept replicated events as **trusted roots** (backlinks not validated)
- Track local vs replicated events (`is_replicated` column)
- Track sync state (`is_synced` column)
- Provide events to other stores via `FetchEvent` RPC
- Accept events from other stores via `SubmitBatch` RPC

### Topology is Configuration

**Central Store** (aggregation point):
```typescript
const central = PostgresGraphEventStore.make(registry).pipe(
  // Doesn't sync anywhere (is the aggregation point)
  // Accepts events from many edge/peer stores
)
```

**Edge Store** (pushes to central):
```typescript
const edge = SqliteGraphEventStore.make(registry, "./edge.db").pipe(
  // Syncs to central store
  // Fetches from central store
)
```

**Peer Store** (multi-directional):
```typescript
const peer = SqliteGraphEventStore.make(registry, "./peer.db").pipe(
  // Syncs to central
  // Can fetch from central OR other peers
)
```

## Core Concepts

### Replicated Events

Events fetched from remote stores and stored locally:
- Marked `is_replicated=TRUE` (Postgres) or `is_replicated=1` (SQLite)
- **Trusted roots**: backlink validation stops here
- Enable local events to reference remote events without replicating entire graph

### Local Events

Events created locally:
- Marked `is_replicated=FALSE, is_synced=FALSE`
- Validated normally (backlinks must resolve locally or to replicated events)
- Pushed to remote stores during sync
- Marked `is_synced=TRUE` after ACK

### Distributed DAG

Every store maintains a subset of the global DAG:
- Local events (created here)
- Replicated events (fetched from remotes)
- Together they form a valid DAG fragment

The central store happens to aggregate all DAG fragments.

## Usage

### Store Setup

Both Postgres and SQLite have identical distributed APIs:

```typescript
import { PostgresGraphEventStore, SqliteGraphEventStore } from "graph-eventstore"

const postgresStore = yield* PostgresGraphEventStore.make(registry)
const sqliteStore = yield* SqliteGraphEventStore.make(registry, ":memory:")

// Both have the same distributed methods:
yield* store.insertReplicatedEvent(remoteEvent)
const pending = yield* store.getPendingLocalEvents()
yield* store.markEventsSynced([eventId])
```

### Fetch from Remote

```typescript
// Fetch event from remote store
const response = yield* syncServer.fetchEvent({ eventId: projectId })

// Insert as replicated event
yield* localStore.insertReplicatedEvent(response)

// Now can create events referencing it
const chain = DraftEventChain.create(registry)
  .addWithRef("trip", {
    tag: "TripCreated_v1",
    payload: { name: "Local Trip" },
    backlinks: { project: projectId },  // References replicated event
  })

yield* localStore.append(chain)
```

### Sync to Remote

```typescript
// Get unsynced local events
const pending = yield* localStore.getPendingLocalEvents()

// Convert to EventChain and submit
const chain = buildEventChain(pending)
const results = yield* syncServer.processBatch({ chains: [chain], deviceId })

// Mark as synced after ACK
const acks = results.filter(r => r._tag === "Ack")
yield* localStore.markEventsSynced(acks.map(a => a.chainId))
```

## Example Topologies

### Star (Central + Edges)

```
       Edge1 ──┐
                ├──> Central (Postgres)
       Edge2 ──┘
```

- Edges sync to central
- Edges fetch from central
- Central is aggregation point

### Mesh (Peer-to-Peer)

```
   Peer1 ←──→ Peer2
     ↑  ╲    ╱  ↑
     │   ╲  ╱   │
     ↓    ╲╱    ↓
   Central ←──→ Peer3
```

- Peers sync to central
- Peers can fetch from each other
- Enables faster local queries

### Hierarchical

```
     Central
       / \
   Region1 Region2
     / \     / \
   E1  E2  E3  E4
```

- Edges sync to regions
- Regions aggregate and sync to central
- Reduces central load

## Authorization

Authorization is **application-injected** via:

1. **`SyncAuthzEnricher`** (Client): Decorates requests with authz metadata
2. **`SyncGatekeeper`** (Server): Validates requests

```typescript
import { DeviceAuthzExample } from "graph-eventstore"

// Client
const enricher = DeviceAuthzExample.makeEnricher(() =>
  Effect.sync(() => localStorage.getItem("deviceId") ?? "")
)

// Server
const gatekeeper = DeviceAuthzExample.makeGatekeeper()
```

## Backend Comparison

| Feature | PostgresGraphEventStore | SqliteGraphEventStore |
|---------|------------------------|----------------------|
| Storage | Postgres | SQLite |
| Distributed | ✅ | ✅ |
| Replicated events | ✅ | ✅ |
| Sync tracking | ✅ | ✅ |
| Subscribe (realtime) | ✅ (PG NOTIFY) | ❌ |
| Use case | Server stores | Mobile/embedded |

Both have **identical distributed capabilities**. Choose based on deployment environment.

## Error Handling

Sync errors:
- `AuthorizationError`: Rejected by gatekeeper (not retryable)
- `MissingParentError`: External backlink doesn't exist (not retryable)
- `ChainValidationError`: Invalid structure (not retryable)
- `SyncPersistenceError`: Storage failure (retryable if flagged)
- `PendingDependencyError`: Cross-chain dependency (retryable)

`SyncClient` handles retries with exponential backoff.

## Testing

```typescript
import { MemoryGraphEventStore } from "graph-eventstore"

// In-memory store for testing (no persistence)
const testStore = yield* MemoryGraphEventStore.make(registry)

// Test sync flows without database
const testLayer = Layer.mergeAll(
  MemoryGraphEventStore.layerTest(registry),
  SyncServerLive,
  SyncClientLive(),
  NoOpGatekeeper
)
```

## References

- Design doc: `docs/plans/2026-02-14-distributed-eventstore-sync-design.md`
- Effect RPC: https://effect.website/docs/guides/rpc
```

### Step 3: Update main README

**File:** `packages/graph-eventstore/README.md`

Add:
```markdown
## Distributed Deployments

All event stores support distributed capabilities. Any store can accept replicated events and sync with other stores.

See [DISTRIBUTED.md](./DISTRIBUTED.md) for details.

**Quick start:**

```typescript
// Any store has distributed capabilities
const store = yield* PostgresGraphEventStore.make(registry)
yield* store.insertReplicatedEvent(remoteEvent)
yield* store.append(localEvents)

// Topology is configuration
const central = configureAsCentral(store)
const edge = configureAsEdge(store)
```
```

### Step 4: Export from index

**Location:** `packages/graph-eventstore/src/index.ts`

```typescript
export * from "./SyncAuthz.js"
export { SyncAuthzEnricher, SyncGatekeeper } from "./SyncServer.js"
export { SqliteGraphEventStore } from "./GraphEventStoreClientSqlite.js"
```

### Step 5: Commit all documentation

```bash
git add packages/graph-eventstore/src/SyncAuthz.ts packages/graph-eventstore/DISTRIBUTED.md packages/graph-eventstore/README.md packages/graph-eventstore/src/index.ts
git commit -m "docs(graph-eventstore): add distributed event store documentation

- Add DISTRIBUTED.md with architecture overview and usage examples
- Document unified store pattern (all stores have distributed capabilities)
- Explain topology as configuration (central/edge/peer)
- Add authorization examples (device-based, JWT)
- Add example topologies (star, mesh, hierarchical)
- Update README with distributed quick start
- Export SyncAuthz utilities from index

Key insight: Topology (central/edge/peer) is configuration, not implementation.
All stores can accept replicated events and sync with other stores.

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Final Verification

### Step 1: Run all tests

```bash
pnpm --filter graph-eventstore test
```

**Expected:** All tests pass

### Step 2: Type-check

```bash
pnpm --filter graph-eventstore typecheck
```

**Expected:** No errors

### Step 3: Lint

```bash
pnpm --filter graph-eventstore lint
```

**Expected:** No warnings

### Step 4: Build

```bash
pnpm --filter graph-eventstore build
```

**Expected:** Build succeeds

### Step 5: Final commit

```bash
git add .
git commit -m "feat(graph-eventstore): complete distributed event store implementation

Implements unified distributed architecture where all stores have
the same capabilities. Topology (central/edge/peer) is configuration.

Changes:
- Extended SyncProtocol with FetchEvent RPC and authz metadata
- Extended SyncServer with FetchEvent handler and authorization
- Added distributed capabilities to PostgresGraphEventStore
- Implemented SqliteGraphEventStore with distributed capabilities
- Both backends: is_replicated, is_synced, insertReplicatedEvent, getPendingLocalEvents, markEventsSynced
- Replicated events are trusted roots (backlink validation stops)
- Added authorization hooks (enricher, gatekeeper) with examples
- Comprehensive DISTRIBUTED.md documentation

Key architectural insight:
Every store can participate in distributed DAG. The 'central' store
just happens to be the aggregation point. Edge stores just happen to
push events elsewhere. It's topology, not implementation.

Design: docs/plans/2026-02-14-distributed-eventstore-sync-design.md

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>"
```

---

## Plan Complete

**Plan saved to: `docs/plans/2026-02-15-distributed-eventstore-implementation.md`**

**Architecture Summary:**
- **Unified pattern**: All stores have distributed capabilities
- **Two backends**: PostgresGraphEventStore, SqliteGraphEventStore
- **Same API**: insertReplicatedEvent, getPendingLocalEvents, markEventsSynced
- **Topology = configuration**: Central/edge/peer is just about sync direction
- **Distributed DAG**: Every store maintains a valid DAG fragment

**Two execution options:**

1. **Subagent-Driven (this session)** - Task-by-task with review
2. **Parallel Session (separate)** - Batch execution with checkpoints

Which approach?