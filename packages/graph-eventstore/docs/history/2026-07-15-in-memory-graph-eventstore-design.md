> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-15-in-memory-graph-eventstore-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# In-Memory Graph Event Store — Design

**Status:** done — GraphEventStoreClientMemory.ts + memory.ts exist with tests

## Goal

A full drop-in replacement for the Postgres and SQLite `EventStore` implementations, backed entirely by Effect's `Graph` module and STM-based concurrency primitives. No external dependencies (no database, no native modules). Implements the complete `EventStore` interface including distributed sync capabilities.

## Data Model

### Core State

```typescript
interface EventNode {
  id: string
  tag: string
  payload: unknown
  backlinks: Record<string, string>        // key -> parent event ID
  flatIds: ReadonlyArray<string>           // precomputed transitive ancestor IDs
  backlinkPaths: Record<string, unknown>   // for commutativity checks
  sequenceNumber: number
  occurredAt: DateTime.Utc
  syncedAt: DateTime.Utc
  isReplicated: boolean
  isSynced: boolean
}

interface StoreState {
  graph: Graph.DirectedGraph<EventNode, string>  // edge data = backlink key name
  idToIndex: HashMap.HashMap<string, Graph.NodeIndex>
  nextSequence: number
}
```

### Why Effect's Graph Module

- `Graph.directed<EventNode, string>()` naturally represents the event DAG
- Immutable snapshots via `beginMutation` / `endMutation` — readers never block writers
- Built-in traversal (`dfs`, `bfs`, `neighbors`) for reachability checks
- `findNodes` for filtered iteration

### Why HashMap/HashSet Over Native Map/Set

- Structural equality — Effect's `HashMap` uses `Equal` protocol, aligning with branded `EventIdBrand` types
- Consistency with the rest of the Effect codebase
- Immutable by default — pairs naturally with `TRef` snapshots

## Concurrency Model

### STM-Based Transactional Consistency

The in-memory store uses STM (`TRef` + `TPubSub`) instead of `Ref` + `Semaphore`:

- **`TRef<StoreState>`** — holds the graph + indices. STM's optimistic retry serializes concurrent mutations without an explicit lock.
- **`TPubSub.unbounded<NotifyPayload>()`** — append publishes `{ id, sequence_number }` in the same STM transaction that updates state. Subscribers never see a notification for an uncommitted event.
- **`TQueue`** per subscriber — created via `TPubSub.subscribe`. Each subscriber gets backpressure-aware delivery.

This eliminates the race between "state updated" and "notification published" that exists in the Postgres/SQLite stores (where the database and PubSub are separate systems).

### Read Path

Lock-free. Reads snapshot the `TRef` and operate on the immutable `Graph`. Multiple readers proceed concurrently without contention.

### Write Path

All mutations (append, insertReplicatedEvent, markEventsSynced) run inside `STM.commit`. STM handles serialization via optimistic retry — no semaphore needed.

## Method Implementations

### Write Methods

**`append(chain, options?)`**
Port from Postgres implementation. The logic is identical but operates on the in-memory graph:
1. Conflict check: compare `context.atSequence` against current `nextSequence - 1`
2. Generate UUIDs via `makeUuid7`
3. Resolve DraftEventChain NodeRefs/InputSlots
4. Compute `flatIds` — in-chain parents use just-computed arrays, external parents looked up from graph
5. Compute `backlinkPaths` and enforce commutativity rules
6. Encode payloads via `Schema.encode`
7. `STM.commit`: insert nodes + edges into mutable graph, update indices, publish to TPubSub
8. Return `AppendResult`

**`insertReplicatedEvent(event)`**
Insert with `isReplicated: true`, skip backlink validation. Same STM transaction pattern.

**`markEventsSynced(eventIds)`**
Update matching nodes: set `isSynced = true` via `Graph.updateNode` inside STM.

### Read Methods

**`queryStream(filters, maxSeq?, minSeq?)`**
1. Snapshot `TRef`
2. Iterate graph nodes via `Graph.nodes(graph)`
3. Apply four-layer filter: tag match, sequence bounds, lineage (`flatIds` superset check), payload predicate (`matchesPayload` via json-logic)
4. Sort by sequence number ascending
5. Return `Stream.fromIterable`

**`queryCount(filters, maxSeq?, minSeq?)`**
Same filter pipeline, return count.

**`getById(id)`**
`HashMap.get(idToIndex, id)` -> `Graph.getNode(graph, index)` -> `toLiveEventNode`. Fail with `EventNotFoundError` if missing.

**`subscribe(fromSequence, filters)`**
History stream (`queryStream` from checkpoint) concatenated with live stream (`TPubSub` -> filter in memory). Same structure as SQLite implementation.

**`captureContext(filters)`**
Snapshot `nextSequence - 1` as `atSequence`, return queryStreams pinned to that max sequence.

**`subscribeToLatestSequence`**
Emit current sequence number, then map TPubSub notifications to their sequence numbers.

**`getLatestSequenceNumber`**
Read `nextSequence - 1` from `TRef`.

### Distributed Sync Methods

**`getPendingLocalEvents()`**
Filter graph nodes: `isReplicated === false && isSynced === false`, sorted by sequence number.

**`getPendingChains(deviceId)`**
Same DAG forward-traversal logic as Postgres — build parent->child adjacency from unsynced nodes, BFS from roots, topological sort each component.

**`replicateFromRemote(eventId)`**
Uses `Fetcher` from context, same as Postgres. Inserts via `insertReplicatedEvent`.

## Code Sharing Strategy

Both Postgres and SQLite have their own copies of `toLiveEventNode`, `matchesPayload`, and commutativity helpers. These are pure domain functions with zero SQL coupling — the only difference is the input type.

**Pragmatic approach:** The memory store gets its own local copies of these functions, adapted to use `EventNode` directly with camelCase field names (no snake_case adapter needed). This keeps the blast radius to the new file only. The three stores can be consolidated into shared functions in a later refactor.

Functions that get local copies:
- `toLiveEventNode` — converts `EventNode` to `LiveEventNode` with ghost backlinks
- `matchesPayload` — json-logic evaluation
- `resolveCommutativityPath` / `formatCommutativityPath` — commutativity rule helpers

Functions imported directly (already store-agnostic):
- `makeGhost` from `GraphNode.ts`
- `isNodeRef`, `isInputSlot` from `DraftEventChain.ts`
- `isOptionalBacklink` from `EventRegistry.ts`

## Layer Factories

```typescript
export const InMemoryStoreLayer = (
  registry: SealedEventRegistry
) => Layer<EventStore & EventStoreReader & EventStoreWriter>
```

No options needed (no table name, no connection cycling). Mirrors `PostgresStoreLayer` / `SqliteStoreLayer` structure with the same three-tag merge pattern.

## File Structure

```
packages/graph-eventstore/src/
  GraphEventStoreClientMemory.ts   — implementation + layer factories
  memory.ts                        — re-export entry point (like postgres.ts / sqlite.ts)
```

Update `index.ts` to export the memory module.

## Testing

Add tests in `packages/graph-eventstore/src/test/MemoryGraphEventStore.test.ts`:
- Port relevant tests from `DistributedSync.test.ts` (swap SQLite layer for InMemory layer)
- Port `commutativity.test.ts` patterns
- Verify subscribe delivers history + live events
- Verify optimistic lock conflict detection
- Verify distributed sync methods (pending events, chains, replication)
