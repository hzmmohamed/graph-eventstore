> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-15-in-memory-graph-eventstore-plan.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# In-Memory Graph Event Store Implementation Plan

**Status:** done — MemoryGraphEventStore.test.ts exists, STM-based store built

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** A full drop-in replacement for the Postgres/SQLite `EventStore`, backed by Effect's `Graph` module with STM-based concurrency.

**Architecture:** State lives in a `TRef<StoreState>` holding an immutable `Graph.DirectedGraph<EventNode, string>` and a `HashMap<string, NodeIndex>` index. Writes use STM transactions (`Graph.beginMutation`/`endMutation` + `TPubSub.publish`). Reads snapshot the `TRef` and filter the immutable graph. Subscriptions use `TPubSub`/`TQueue` for transactional event delivery.

**Tech Stack:** Effect (`Graph`, `STM`, `TRef`, `TPubSub`, `HashMap`, `HashSet`), `json-logic-js`, `@typed/id`

**Design doc:** `docs/plans/2026-07-15-in-memory-graph-eventstore-design.md`

---

### Task 1: Scaffold File, Types, and `make` Function Shell

**Files:**
- Create: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`
- Create: `packages/graph-eventstore/src/memory.ts`
- Modify: `packages/graph-eventstore/package.json` (add `./memory` export)

**Step 1: Create the entry point `memory.ts`**

```typescript
export {
  InMemoryStoreLayer,
  InMemoryReaderLayer,
  InMemoryWriterLayer,
} from "./GraphEventStoreClientMemory.js"
```

**Step 2: Add `./memory` to `package.json` exports**

Add to the `"exports"` object:

```json
"./memory": {
  "types": "./dist/memory.d.ts",
  "import": "./dist/memory.js",
  "require": "./dist/memory.cjs"
}
```

**Step 3: Create `GraphEventStoreClientMemory.ts` with types and shell**

```typescript
import { DateTimes, GetRandomValues, makeUuid7, Uuid7State } from "@typed/id"
import {
  Chunk,
  DateTime,
  Duration,
  Effect,
  Graph,
  HashMap,
  HashSet,
  Layer,
  Metric,
  Option,
  Schema,
  STM,
  Stream,
  TRef,
  TPubSub,
} from "effect"
// CJS default-import workaround
// eslint-disable-next-line import-x/default
import jsonLogicJs from "json-logic-js"
const { apply: jsonLogicApply } = jsonLogicJs

import {
  ChainExecutionError,
  isInputSlot,
  isNodeRef,
} from "./DraftEventChain.js"
import { EventTagSchema, isOptionalBacklink } from "./EventRegistry.js"
import type { CommutativityRule, PathStep } from "./EventRegistry.js"
import {
  CommutativityViolationError,
  EventNotFoundError,
  EventStore,
  EventStoreReader,
  EventStoreWriter,
  OptimisticLockError,
  PersistedStorageError,
} from "./GraphEventStoreClient.js"
import { makeGhost } from "./GraphNode.js"
import {
  type LineageEventFilter,
  type TagsFromFilters,
} from "./LineageEventFilter.js"

import type { DraftEventChain } from "./DraftEventChain.js"
import type { EventChain, PersistedEvent } from "./EventChain.js"
import type {
  SealedEventRegistry,
  GetFlattenedTransitiveAsTuple,
} from "./EventRegistry.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type {
  AppendResult,
  GraphStoreError,
  ReplicationResult,
  SequenceNumber,
} from "./GraphEventStoreClient.js"
import type { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import type { FetchEventResponse } from "./SyncProtocol.js"
import type { Context } from "effect"
import type { Fetcher } from "./SyncClient.js"

// ────────────────────────────────────────────────────────────────────────────
// Internal types
// ────────────────────────────────────────────────────────────────────────────

/** Data stored per graph node */
interface EventNode {
  readonly id: string
  readonly tag: string
  readonly payload: unknown
  readonly backlinks: Record<string, string>
  readonly flatIds: ReadonlyArray<string>
  readonly backlinkPaths: Record<string, unknown>
  readonly sequenceNumber: number
  readonly occurredAt: DateTime.Utc
  readonly syncedAt: DateTime.Utc
  readonly isReplicated: boolean
  readonly isSynced: boolean
}

/** Immutable store state held in TRef */
interface StoreState {
  readonly graph: Graph.DirectedGraph<EventNode, string>
  readonly idToIndex: HashMap.HashMap<string, Graph.NodeIndex>
  readonly nextSequence: number
}

/** Minimal payload published via TPubSub on each append */
interface NotifyPayload {
  readonly id: string
  readonly sequence_number: number
}

// ────────────────────────────────────────────────────────────────────────────
// Shared helpers (import from Postgres module to reuse)
// ────────────────────────────────────────────────────────────────────────────

// Re-implement matchesPayload and commutativity helpers locally
// (they're small pure functions, avoids coupling to Postgres module)

export const matchesPayload = (payload: unknown, predicate: any): boolean => {
  try {
    return !!jsonLogicApply(predicate, payload)
  } catch {
    return false
  }
}

// resolveCommutativityPath and formatCommutativityPath — copy from Postgres
// (see Task 3)

// ────────────────────────────────────────────────────────────────────────────
// make
// ────────────────────────────────────────────────────────────────────────────

export const make = <Reg extends SealedEventRegistry>(
  eventRegistry: Reg
): Effect.Effect<Context.Tag.Service<EventStore>> =>
  Effect.gen(function* () {
    // Initialize STM state
    const stateRef = yield* TRef.make<StoreState>({
      graph: Graph.directed<EventNode, string>(),
      idToIndex: HashMap.empty(),
      nextSequence: 1,
    }).pipe(STM.commit)

    // Transactional PubSub for reactive subscriptions
    const notificationPubSub = yield* TPubSub.unbounded<NotifyPayload>().pipe(
      STM.commit
    )

    // ... methods implemented in subsequent tasks ...

    return {
      registry: eventRegistry,
      // placeholder methods — filled in by subsequent tasks
    } as any
  })
```

**Step 4: Commit**

```
feat: scaffold in-memory graph event store with types and make shell
```

---

### Task 2: Implement `toLiveEventNode` for the Memory Store

Both Postgres and SQLite have their own copies of `toLiveEventNode`. The function body is identical — pure domain logic (ghost building, Option wrapping, payload decoding). The only SQL coupling is the input type `typeof EntrySql.Type`.

**Approach:** Create a local `toLiveEventNode` in `GraphEventStoreClientMemory.ts` that takes `EventNode` directly, using idiomatic field names (`sequenceNumber` not `sequence_number`, `flatIds` not `flat_ids`, etc). This avoids touching Postgres/SQLite and keeps the blast radius to this new file only. The three stores can be consolidated into a shared function in a later refactor.

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement `toLiveEventNode`**

The function takes `(registry: Reg, node: EventNode)` and returns `LiveEventNode<Reg, Tag>`:

1. Look up the event definition from the registry via `registry.events[node.tag]`
2. Build `immediateBacklinkIds` — iterate `definition.backlinks`, wrap optional backlinks with `Option.some`/`Option.none()`
3. Build ghost backlinks via `makeGhost` — same logic as Postgres/SQLite, using the backlink definitions to determine monomorphic vs polymorphic vs optional
4. Decode payload via `Schema.decodeUnknownSync(registry.events[node.tag].payload)`
5. Return the full `LiveEventNode` shape with `id`, `tag`, `payload`, `sequenceNumber`, `occurredAt`, `syncedAt`, `immediateBacklinkIds`, `backlinks` (ghosts), `allAncestorsIds` (from `node.flatIds`)

Reference: `GraphEventStoreClientPostgres.ts:1845-1925` for the logic (adapt field names from snake_case to camelCase).

**Step 2: Commit**

```
feat(memory-store): add toLiveEventNode for EventNode
```

---

### Task 3: Implement `getById` and `getLatestSequenceNumber`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement `getLatestSequenceNumber`**

```typescript
const getLatestSequenceNumber = Effect.gen(function* () {
  const state = yield* TRef.get(stateRef).pipe(STM.commit)
  return state.nextSequence - 1
})
```

**Step 2: Implement `getById`**

```typescript
const getById = (id: string) =>
  Effect.gen(function* () {
    const state = yield* TRef.get(stateRef).pipe(STM.commit)
    const index = HashMap.get(state.idToIndex, id)
    if (Option.isNone(index)) {
      return yield* Effect.fail(new EventNotFoundError({ id }))
    }
    const node = Graph.getNode(state.graph, index.value)
    if (Option.isNone(node)) {
      return yield* Effect.fail(new EventNotFoundError({ id }))
    }
    return toLiveEventNode(eventRegistry, node.value)
  })
```

**Step 3: Wire into the return object of `make`**

**Step 4: Commit**

```
feat(memory-store): implement getById and getLatestSequenceNumber
```

---

### Task 4: Implement `append`

This is the largest task. Port the append logic from `GraphEventStoreClientPostgres.ts:1044-1416`.

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Copy commutativity helpers**

Copy `resolveCommutativityPath` and `formatCommutativityPath` from `GraphEventStoreClientPostgres.ts:171-194`.

**Step 2: Implement the conflict check**

When `options.validatedAgainst` is provided, compare `context.atSequence` against the current `nextSequence - 1`. If events were appended after the context was captured that match the context's filters, fail with `OptimisticLockError`.

For the filter-based conflict check: iterate graph nodes with `sequenceNumber > context.atSequence`, check if any match the context's filters (tag, lineage, payload predicate). This replaces the SQL-based conflict check.

**Step 3: Implement the main append body**

The flow mirrors Postgres exactly:
1. Generate UUIDs via `makeUuid7`
2. Resolve NodeRefs/InputSlots from `DraftEventChain`
3. Compute `flatIds` for each node:
   - In-chain parents: use just-computed arrays
   - External parents: look up from graph via `HashMap.get` + `Graph.getNode`
4. Compute `backlinkPaths` for commutativity
5. Enforce commutativity rules
6. Encode payloads via `Schema.encode`
7. STM transaction:
   - `Graph.beginMutation(graph)`
   - For each event: `Graph.addNode`, then `Graph.addEdge` for each backlink
   - `Graph.endMutation`
   - Update `HashMap` with new id→index mappings
   - Increment `nextSequence`
   - `TPubSub.publish` for each inserted event
   - `STM.commit`
8. Return `AppendResult`

**Step 4: Wire into `make` return object**

**Step 5: Commit**

```
feat(memory-store): implement append with conflict check and commutativity
```

---

### Task 5: Implement `queryStream` and `queryCount`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement shared filter logic**

Create a helper `filterEvents` that takes the current state, filters, and optional sequence bounds, and returns filtered+sorted `EventNode[]`:

```typescript
const filterEvents = (
  state: StoreState,
  filters: ReadonlyArray<LineageEventFilter<any, any>>,
  maxSequenceNumber?: number,
  fromSequenceNumber?: number
): ReadonlyArray<EventNode> => {
  const allEventTags = filters.map((f) => f.eventTag)
  const allAncestors = filters.flatMap((f) => Object.values(f.tracesTo)).flat()

  const results: EventNode[] = []
  for (const [_, node] of Graph.nodes(state.graph)) {
    // Tag filter
    if (!allEventTags.includes(node.tag)) continue
    // Sequence bounds
    if (fromSequenceNumber !== undefined && node.sequenceNumber < fromSequenceNumber) continue
    if (maxSequenceNumber !== undefined && node.sequenceNumber > maxSequenceNumber) continue
    // Lineage filter
    if (allAncestors.length > 0 && !allAncestors.every((a) => node.flatIds.includes(a as string))) continue
    // Payload predicate — check against matching filters
    const matchingFilters = filters.filter((f) => f.eventTag === node.tag)
    if (!matchingFilters.some((f) => matchesPayload(node.payload, f.payloadPredicate))) continue
    results.push(node)
  }

  return results.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
}
```

**Step 2: Implement `queryStream`**

```typescript
const queryStream = (filters, maxSequenceNumber?, fromSequenceNumber?) =>
  Effect.gen(function* () {
    const state = yield* TRef.get(stateRef).pipe(STM.commit)
    const filtered = filterEvents(state, filters, maxSequenceNumber, fromSequenceNumber)
    return Stream.fromIterable(filtered).pipe(
      Stream.map((node) => toLiveEventNode(eventRegistry, node))
    )
  })
```

**Step 3: Implement `queryCount`**

```typescript
const queryCount = (filters, maxSequenceNumber?, fromSequenceNumber?) =>
  Effect.gen(function* () {
    const state = yield* TRef.get(stateRef).pipe(STM.commit)
    return filterEvents(state, filters, maxSequenceNumber, fromSequenceNumber).length
  })
```

**Step 4: Commit**

```
feat(memory-store): implement queryStream and queryCount with shared filter
```

---

### Task 6: Implement `subscribe` and `subscribeToLatestSequence`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement `subscribe`**

Same three-phase pattern as SQLite:
1. **Backlog count**: `queryCount(filters, undefined, fromSequence)`
2. **History stream**: `queryStream(filters, undefined, fromSequence)`
3. **Live stream**: `Stream.fromTPubSub(notificationPubSub)` → filter by `sequence_number >= fromSequence` → `groupedWithin(100, 200ms)` → for each batch, snapshot state, filter matching events in the sequence range → convert to `LiveEventNode`
4. **Concatenate**: history then live, with tag + lineage + payload re-filtering

**Step 2: Implement `subscribeToLatestSequence`**

```typescript
const subscribeToLatestSequence = Effect.gen(function* () {
  const currentSeq = yield* getLatestSequenceNumber
  const liveStream = Stream.fromTPubSub(notificationPubSub).pipe(
    Stream.map((n) => n.sequence_number)
  )
  return Stream.make(currentSeq).pipe(Stream.concat(liveStream))
})
```

**Step 3: Commit**

```
feat(memory-store): implement subscribe and subscribeToLatestSequence
```

---

### Task 7: Implement `captureContext`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement `captureContext`**

```typescript
const captureContext = (filters) =>
  Effect.gen(function* () {
    const maxSeq = yield* getLatestSequenceNumber
    const streams = yield* Effect.all(
      Object.fromEntries(
        Object.entries(filters).map(([key, filter]) => [
          key,
          queryStream([filter], maxSeq, 0),
        ])
      )
    )
    return { streams, atSequence: maxSeq, filters }
  })
```

**Step 2: Commit**

```
feat(memory-store): implement captureContext for optimistic concurrency
```

---

### Task 8: Implement Distributed Sync Methods

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

**Step 1: Implement `insertReplicatedEvent`**

Insert into graph with `isReplicated: true`, `isSynced: true`. Skip backlink validation. Use STM transaction.

**Step 2: Implement `markEventsSynced`**

STM transaction: for each event ID in the list, find the node index via `HashMap`, update the node via `Graph.updateNode` setting `isSynced: true`.

**Step 3: Implement `getPendingLocalEvents`**

Filter graph nodes where `isReplicated === false && isSynced === false`, sorted by sequence number. Convert to `LiveEventNode`.

**Step 4: Implement `getPendingChains`**

Port from `GraphEventStoreClientPostgres.ts:870-949`. Same DAG traversal logic:
- Build parent→child adjacency from unsynced nodes
- Find roots (nodes whose backlinks all point to synced/external events)
- BFS forward from roots to discover connected components
- Topological sort each component via Kahn's algorithm

**Step 5: Implement `replicateFromRemote`**

```typescript
const replicateFromRemote = (eventId: string) =>
  Effect.gen(function* () {
    // Check if already exists locally
    const state = yield* TRef.get(stateRef).pipe(STM.commit)
    const existing = HashMap.get(state.idToIndex, eventId)
    if (Option.isSome(existing)) {
      const node = Graph.getNode(state.graph, existing.value)
      // ... return AlreadyExists
    }
    // Fetch from remote via Fetcher
    const fetcher = yield* Fetcher
    const event = yield* fetcher.fetchEvent(eventId)
    yield* insertReplicatedEvent(event)
    return { _tag: "Fetched", event } as const
  })
```

**Step 6: Commit**

```
feat(memory-store): implement distributed sync methods
```

---

### Task 9: Implement Layer Factories and Exports

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`
- Modify: `packages/graph-eventstore/src/memory.ts` (already created)

**Step 1: Implement `InMemoryStoreLayer`, `InMemoryReaderLayer`, `InMemoryWriterLayer`**

Follow the same pattern as `PostgresStoreLayer`:

```typescript
export const InMemoryStoreLayer = (registry: SealedEventRegistry) => {
  const base = Layer.effect(EventStore, make(registry))
  return Layer.mergeAll(
    base,
    Layer.project(base, EventStore, EventStoreReader, (store) => ({ ... })),
    Layer.project(base, EventStore, EventStoreWriter, (store) => ({ ... })),
  )
}
```

Same for `InMemoryReaderLayer` and `InMemoryWriterLayer`.

**Step 2: Commit**

```
feat(memory-store): add InMemoryStoreLayer and reader/writer layers
```

---

### Task 10: Write Tests — Core Operations

**Files:**
- Create: `packages/graph-eventstore/src/test/MemoryGraphEventStore.test.ts`

**Step 1: Set up test file with registry and layer factory**

Use the same `testRegistry` as `DistributedSync.test.ts`. Layer factory:

```typescript
const makeMemoryLayer = () => InMemoryStoreLayer(testRegistry)
```

**Step 2: Write tests for basic operations**

- `should append and query events` — append a chain, queryStream, verify results
- `should track sequence numbers` — append multiple chains, verify `getLatestSequenceNumber`
- `should getById` — append, then fetch by ID, verify payload and tag
- `should fail getById for missing event` — verify `EventNotFoundError`

**Step 3: Write tests for lineage filtering**

- `should filter by lineage tracesTo` — append hierarchy, query with ancestor filter
- `should isolate unrelated lineage trees` — two independent hierarchies, verify no cross-contamination

**Step 4: Run tests**

```bash
pnpm --filter graph-eventstore test -- --run src/test/MemoryGraphEventStore.test.ts
```

**Step 5: Commit**

```
test(memory-store): add core operation tests
```

---

### Task 11: Write Tests — Subscribe, Conflict Detection, Sync

**Files:**
- Modify: `packages/graph-eventstore/src/test/MemoryGraphEventStore.test.ts`

**Step 1: Write subscribe tests**

- `should deliver history events via subscribe` — append events, subscribe from sequence 0, collect stream, verify all events delivered
- `should deliver live events via subscribe` — subscribe first, then append in a forked fiber, verify events arrive on the stream

**Step 2: Write optimistic lock tests**

- `should detect optimistic lock conflicts` — capture context, append a conflicting event, then try to append with the stale context, verify `OptimisticLockError`

**Step 3: Write distributed sync tests**

- `should track pending local events` — append events, verify `getPendingLocalEvents` returns them
- `should mark events as synced` — append, mark synced, verify `getPendingLocalEvents` returns empty
- `should insert replicated events` — insert via `insertReplicatedEvent`, verify queryable

**Step 4: Run tests**

```bash
pnpm --filter graph-eventstore test -- --run src/test/MemoryGraphEventStore.test.ts
```

**Step 5: Commit**

```
test(memory-store): add subscribe, conflict detection, and sync tests
```

---

### Task 12: Delete Old Commented-Out File and Final Cleanup

**Files:**
- Delete: `packages/graph-eventstore/src/MemoryGraphEventStore.ts`
- Verify: `packages/graph-eventstore/src/index.ts` does not reference deleted file

**Step 1: Delete the old commented-out file**

```bash
rm packages/graph-eventstore/src/MemoryGraphEventStore.ts
```

**Step 2: Run full test suite**

```bash
pnpm --filter graph-eventstore test
```

All tests should pass.

**Step 3: Run typecheck**

```bash
pnpm --filter graph-eventstore typecheck
```

Only pre-existing errors (if any) should remain.

**Step 4: Commit**

```
chore(memory-store): remove old commented-out MemoryGraphEventStore.ts
```
