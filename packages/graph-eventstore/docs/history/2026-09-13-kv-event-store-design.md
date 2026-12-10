> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-13-kv-event-store-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# KV-Backed Graph Event Store (MMKV) — Design

**Date**: 2026-09-13
**Status:** done — MMKV store live across observer/core
**Scope**: `packages/graph-eventstore` — a fourth `EventStore` implementation backed by a
listenable key-value store, targeting MMKV on mobile.

## Motivation

The mobile app currently uses the SQLite event store, which forces an awkward split for
background location collection: Expo's headless location task must write fast and terminate,
so location batches go into an MMKV-backed persisted queue, and a worker in the main app
replicates them into SQLite in batched transactions. That queue + worker + replication
machinery exists only because opening/closing SQLite transactions in a short-lived headless
runtime is too costly.

If the event store itself is backed by MMKV, the headless task appends events directly and
the queue, the worker, and the replication step all disappear. MMKV is synchronous,
process-safe for individual writes, and provides a value-changed listener that can power
cross-runtime reactivity (something the SQLite store never had — it lacks subscribe and the
app polls via atoms).

## Constraints and decisions

### No pruning assumption

Survey data (onboard, frequency, traffic counts, GPS traces) stays on the device so FRs can
review previous surveys. Pruning strategy is an open product question and is **out of scope**;
the `EventStore` API has no prune method today. Consequence: the store must tolerate months
of accumulated events, so the design must **not** hold all payloads in JS memory.

Note MMKV's own reality: it mmaps the entire file into native RAM. It is inherently the wrong
backend for truly unbounded growth — this design keeps the *JS-side* cost bounded to compact
metadata, and pruning remains a separate future concern.

### No sequence numbers

The store-wide `sequenceNumber` is the only piece of state that requires cross-writer
coordination (content-addressed IDs need none). MMKV has atomic single-key writes but no
compare-and-swap, and the main app and the headless task are **separate JS runtimes** — so
neither STM nor a value-changed-listener "optimistic check" can close the read-modify-write
race on a shared counter (the listener narrows the window; a narrower race is still a race,
and a duplicated sequence number corrupts projector checkpoints silently).

Instead of guarding the counter (per-writer lanes + a main-app sequencer were considered),
we **abolish sequence numbers from this implementation entirely**:

- Verified mobile usage: the observer app calls `queryStream(filters)` with no sequence
  bounds, `queryCount`, `getById`, `append`, and the sync surface. Zero uses of
  `subscribe`, `captureContext`/`validatedAgainst` (OCC), `subscribeToLatestSequence`,
  or seq-bounded queries.
- With no shared counter, **there is no cross-runtime coordination problem at all**.
  Content-addressed appends are idempotent and conflict-free; concurrent runtimes simply
  both land their events.

**Ordering contract**: `queryStream` results are ordered by deterministic
`(occurredAt, id)` instead of sequence order. For single-device survey data occurredAt is
effectively monotonic, and it is a more meaningful order for fold-style consumers than
arrival order. `sequenceNumber` on returned nodes and `AppendResult.lastSequenceNumber`
are reported as `0`.

**Die surface**: methods and arguments that are inherently sequence-based fail with
`Effect.die` carrying a clear defect message
(`"KV event store does not support sequence-number semantics: <method>"`):

- `subscribe`
- `captureContext`
- `subscribeToLatestSequence`
- `getLatestSequenceNumber`
- `queryStream` / `queryCount` when `maxSequenceNumber` or `fromSequenceNumber` is passed
- `append` when `options.validatedAgainst` is passed

Known landmine, accepted: shared code that runs fine against Postgres/SQLite will die at
runtime if it reaches these methods over the KV store. The explicit defect message is the
mitigation.

## Architecture

### Service abstraction: `ListenableKeyValueStore`

The event store package must not depend on MMKV. A small Effect service models exactly the
MMKV capability surface we use:

```typescript
// ListenableKeyValueStore.ts
class ListenableKeyValueStore extends Context.Tag("ListenableKeyValueStore")<
  ListenableKeyValueStore,
  {
    readonly getString: (key: string) => Option.Option<string>
    readonly set: (key: string, value: string) => void
    readonly remove: (key: string) => boolean
    readonly contains: (key: string) => boolean
    readonly getAllKeys: () => ReadonlyArray<string>
    readonly listen: (cb: (changedKey: string) => void) => { remove: () => void }
  }
>() {}
```

Operations are plain synchronous functions (mirroring MMKV's synchronous JSI reality),
wrapped in `Effect.sync` at the store's edges. `@effect/platform` KeyValueStore is not
reused: it is async-shaped and has no listener.

Implementations:
- `ListenableKeyValueStoreMemory.ts` — `Map` + listener set; used by tests, usable anywhere.
- MMKV adapter — lives in the observer app (~10 lines wrapping `createMMKV()`, same shape as
  `core/location/persistent-queue/storage.ts`). Out of scope for the package.

### Files

- `packages/graph-eventstore/src/ListenableKeyValueStore.ts` — service tag
- `packages/graph-eventstore/src/ListenableKeyValueStoreMemory.ts` — memory impl
- `packages/graph-eventstore/src/GraphEventStoreClientKV.ts` — store implementation:
  `make(registry)` requiring `ListenableKeyValueStore`; `KVStoreLayer` / `KVReaderLayer` /
  `KVWriterLayer` factories mirroring the memory impl's layer trio
- `packages/graph-eventstore/src/kv.ts` — export entry (convention of `memory.ts`/`sqlite.ts`)

### Key layout

Two keys per event under a store prefix:

- **`ges:e:<id>`** — payload record: `{ tag, payload, backlinks, occurredAt }` in canonical
  wire encoding. This is exactly the content that hashes to `<id>`, so content-address
  verification (`replicateFromRemote`) and wire-format assembly (`getPendingChains`) read
  it directly.
- **`ges:m:<id>`** — compact metadata:
  `{ tag, occurredAt, flatIds, backlinkPaths, backlinks, isReplicated, isSynced, persistedAt, syncedAt }`.
  The index scans only this; sync bookkeeping mutates only this. Payloads are immutable
  after write. `backlinkPaths` is included because append reads it from external parents
  to compute children's paths and enforce commutativity rules.

### Write path (append)

Chain resolution reuses the memory implementation's logic nearly verbatim: backlink
resolution (NodeRef / input-slot / literal id), canonical payload encoding via the
registry schema, `hashEvent` content addressing, flatIds and backlinkPaths computation,
and commutativity-rule enforcement.

1. Resolve the chain topologically, computing content-addressed IDs.
2. For each **external** parent, read `ges:m:<parentId>`; missing → `MissingCausalParent`.
   Parent flatIds feed children's flatIds. This is the entire headless-writer cost: a
   handful of small key reads plus the event writes — no store load, no index build.
3. For each event: if `contains(ges:m:<id>)`, skip (convergence — same id is the same
   content by construction). Otherwise write **`e:` first, then `m:` last**. The metadata
   key is the commit record: readers and the index trust only `m:`, so a crash between the
   two writes leaves an invisible orphan `e:` that an idempotent retry simply overwrites.
4. Return `ids` / `namedIds` / `insertedIds` as usual; `lastSequenceNumber: 0`.

### Sync surface

- `markEventsSynced` — rewrite the named `m:` keys with `isSynced: true`. Per-event-key
  read-modify-write is uncontended: only the main app touches sync flags, and content vs.
  flags never race across runtimes.
- `insertReplicatedEvent` / `replicateFromRemote` — as in the memory impl; replicated
  events written with `isReplicated: true, isSynced: true`. `replicateFromRemote` re-hashes
  fetched content and rejects on `ContentAddressMismatch` before storing.
- `getPendingLocalEvents` / `getPendingChains` — index scan for
  `!isReplicated && !isSynced`, ordered `(occurredAt, id)`; root-finding and Kahn
  topological sort reused from the memory impl.

### Read path and index

**Per-runtime, in-memory, derived index** — never persisted, never coordinated. Derived
state rebuilt from events is always safe under concurrent writers; each runtime maintains
its own.

Built lazily on first read: scan `getAllKeys()` for `ges:m:*`, parse each metadata record
into:

- `byId: HashMap<id, Meta>`
- `ordered` — entries sorted by `(occurredAt, id)` (the canonical order)
- `byTag: HashMap<tag, entries>`

The KV `listen` callback keeps it fresh: any `ges:m:` change (headless writes landing,
sync-flag updates) re-reads that single key and upserts the index entry. The listener is
attached when the index is built and removed when the layer scope closes. A runtime that
only appends (the headless task) never builds the index.

**Warm-up option**: the layer factories accept `{ warmIndex?: boolean }` (default `false`).
When `true`, layer construction forks the index build in the background so the first query
doesn't pay the cold-start scan. The main app passes `warmIndex: true`; the headless
runtime uses the default and stays scan-free. Laziness + memoization is unchanged — the
flag only moves *when* the one-time cost is paid.

Memory bound: metadata only — dominated by `flatIds`, never payloads.

Queries:

- `getById` — direct `m:` + `e:` reads for one id (no index); `LiveEventNode` construction
  with ghost backlinks and Option-wrapped optional backlinks, as in the memory impl's
  `toLiveEventNode`.
- `queryStream(filters)` — index: tag filter → lineage filter (`flatIds` containment) →
  parse only surviving events' `e:` payloads → jsonLogic payload predicates → emit in
  `(occurredAt, id)` order.
- `queryCount` — same pipeline; skips payload parsing when no filter has a payload
  predicate.

## Testing

A test file over the memory KV implementation covering:

- append happy path, chain resolution errors, unsatisfied input slots
- convergence idempotence (re-append → empty `insertedIds`)
- `MissingCausalParent`, commutativity violations
- lineage (`tracesTo`) queries, tag queries, payload predicates, `(occurredAt, id)` ordering
- pending events / pending chains topology, `markEventsSynced`
- `replicateFromRemote` content verification (`ContentAddressMismatch`)
- cross-runtime simulation: two store instances over one shared KV — writes by one become
  visible to the other's index via the listener
- die-surface assertions for every seq-dependent method/argument

## Out of scope (this design)

- The MMKV adapter in the observer app and the migration of the mobile app off SQLite
  (including migrating existing SQLite data and retiring the location persisted queue).
- Pruning/compaction strategy (product design pending; API has no prune method).
- A listener-powered `subscribe` implementation (feasible later without sequence numbers —
  emit events by id as `m:` keys change — but deliberately excluded to keep the die
  surface honest until a consumer needs it).
