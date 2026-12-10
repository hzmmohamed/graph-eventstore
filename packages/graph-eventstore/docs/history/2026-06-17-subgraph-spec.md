> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-06-17-subgraph-spec.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# SubgraphSpec: Declarative, Parametrized Event DAG Views

**Status:** superseded by [2026-08-07-syncgate-grammar.md](2026-08-07-syncgate-grammar.md) — SubgraphSpec not found in code; later sync design (SyncGate) covers this

## Context

Every feature module in the observer app manually constructs `makeLineageEventFilter` calls per event tag, repeating the same `tracesTo` scoping. This is boilerplate and lacks a mechanism to declare "this subgraph must be locally available."

**SubgraphSpec** is:
1. A declarative description of a subgraph in the event store (which tags, scoped how, bounded by what sequence range)
2. A sync contract — an Effect can require a SubgraphSpec to be synced locally before running (effects-as-capabilities)
3. Deterministically hashable — so sync progress can be tracked

## Design

### SubgraphSpec as a value

A SubgraphSpec is a **plain object** (not a class, not a builder result with methods). It describes:

```typescript
interface SubgraphSpec<
  Reg extends EventRegistry,
  Tags extends readonly (keyof Reg['events'] & string)[],
  P,
> {
  readonly _tag: 'SubgraphSpec';
  readonly registry: Reg;
  readonly tags: Tags;
  /** Produces scoped LineageEventFilters from runtime parameters */
  readonly filtersFrom: (params: P) => ReadonlyArray<LineageEventFilter<Reg, Tags[number]>>;
  /** Optional lower bound (exclusive) — only events after this sequence */
  readonly fromSequence?: (params: P) => number | undefined;
  /** Optional upper bound (inclusive) — only events up to this sequence */
  readonly toSequence?: (params: P) => number | undefined;
  /** Deterministic hash of spec + params for sync tracking */
  readonly hash: (params: P) => string;
}
```

### Builder API

```typescript
const terminalsForProject = SubgraphSpec.make(routeLabEventsRegistry)
  .param<{ projectId: EventIdBrand<'ProjectCreated_v1'> }>()
  .includeAll(
    ['TerminalAdded_v1', 'TerminalCorrected_v1', 'TerminalInvalidated_v1'] as const,
    (p) => ({ tracesTo: { ProjectCreated_v1: [p.projectId] } })
  )
  .include('AgencyAdded_v1', (p) => ({
    tracesTo: { ProjectCreated_v1: [p.projectId] },
  }))
  .fromSequence((p) => /* optional: e.g., last known sync point */)
  .toSequence((p) => /* optional: e.g., server sequence at assignment publish time */)
  .build();
```

### Deterministic hash

The hash identifies a "sync unit" — the combination of spec identity + runtime params. Two calls with the same params produce the same hash, so the sync engine can track "have I already fetched this?"

```typescript
// Hash = SHA-256 of canonical JSON: { tags: sorted, params: sorted }
const hash = (params: P) => {
  const canonical = JSON.stringify({
    tags: [...tags].sort(),
    params: sortKeys(params),
    from: fromSequence?.(params),
    to: toSequence?.(params),
  });
  return sha256(canonical);
};
```

### Effects-as-capabilities: requiring a synced subgraph

```typescript
// An Effect that requires the terminals subgraph to be locally available
const getTerminals = (projectId: string) =>
  Effect.gen(function* () {
    // 1. Ensure subgraph is synced (pull from server if needed)
    yield* SubgraphSync.ensure(terminalsForProject, { projectId });

    // 2. Now query locally — guaranteed to have the data
    const store = yield* EventStore;
    const filters = terminalsForProject.filtersFrom({ projectId });
    const stream = yield* store.queryStream(filters);
    return yield* Stream.runCollect(stream);
  });
```

### SubgraphSync service

```typescript
/** Persisted metadata for a synced subgraph */
interface SyncRecord {
  readonly hash: string;
  /** Server sequence number at the time ensure() completed */
  readonly syncedToSequence: number;
  /** ISO timestamp when ensure() completed */
  readonly syncedAt: string;
  /** Number of events fetched */
  readonly eventCount: number;
}

interface SubgraphSync {
  /**
   * Ensure a subgraph is locally available. Pulls from server if needed.
   *
   * - If spec has explicit toSequence: syncs up to that point. Once reached,
   *   subsequent calls are no-ops (the subgraph is a sealed snapshot).
   * - If spec has no toSequence: syncs up to the server's current sequence at
   *   call time. That server sequence becomes the effective toSequence recorded
   *   in the SyncRecord. Freshness is caller-controlled via `maxAge`.
   *
   * Returns the SyncRecord for inspection.
   */
  readonly ensure: <Reg, Tags, P>(
    spec: SubgraphSpec<Reg, Tags, P>,
    params: P,
    options?: { maxAge?: Duration }  // re-sync if last sync older than this
  ) => Effect.Effect<SyncRecord, SyncError, EventStore>;

  /** Check sync status without pulling. Returns the SyncRecord if synced. */
  readonly status: <Reg, Tags, P>(
    spec: SubgraphSpec<Reg, Tags, P>,
    params: P
  ) => Effect.Effect<Option<SyncRecord>>;

  /** Force re-sync regardless of existing SyncRecord */
  readonly refresh: <Reg, Tags, P>(
    spec: SubgraphSpec<Reg, Tags, P>,
    params: P
  ) => Effect.Effect<SyncRecord, SyncError, EventStore>;
}
```

#### Persistence of SyncRecords

SyncRecords are persisted in MMKV (keyed by hash) so they survive app restarts. The record captures:
- **`syncedToSequence`**: The server sequence number at the time of sync. Even if the spec didn't declare a `toSequence`, the actual server sequence at `ensure()` time IS the effective upper bound of what was fetched. This is critical for incremental sync — next `ensure()` can use this as `fromSequence`.
- **`syncedAt`**: ISO timestamp for freshness checks (`maxAge` option).
- **`eventCount`**: Diagnostic — how many events were pulled.

#### Sync lifecycle

```
ensure(spec, params, { maxAge: '5 minutes' })
  │
  ├─ compute hash(spec, params)
  ├─ lookup SyncRecord by hash in MMKV
  │
  ├─ IF record exists AND spec.toSequence is explicit AND record.syncedToSequence >= toSequence:
  │     → return record (snapshot is sealed, never needs re-sync)
  │
  ├─ IF record exists AND (now - record.syncedAt) < maxAge:
  │     → return record (fresh enough)
  │
  ├─ ELSE:
  │     ├─ call FetchByFilter(spec.filtersFrom(params), fromSeq: record?.syncedToSequence)
  │     ├─ insert fetched events into local EventStore
  │     ├─ write SyncRecord { hash, syncedToSequence: serverSeq, syncedAt: now, eventCount }
  │     └─ return new record
  │
```

Implementation uses `FetchByFilter` RPC (already exists in transport.ts) to pull events matching the spec's filters, then inserts them into the local store.

### Fold / Projector composition (unchanged from v1)

```typescript
// Attach fold handlers to a spec
const terminalProjector = terminalsForProject.fold(
  () => [] as Terminal[],
  {
    TerminalAdded_v1: (state, event) => Effect.succeed([...state, mapTerminal(event)]),
    TerminalCorrected_v1: (state, event) => Effect.succeed(applyCorrection(state, event)),
    TerminalInvalidated_v1: (state, event) => Effect.succeed(markInvalid(state, event)),
  }
);

// Run directly (assumes data is local)
const terminals = yield* terminalProjector.run({ projectId });

// Or get a BuiltMobileProjector for moduleQuery
const { atom } = moduleQuery({
  strategy: 'projected',
  projector: terminalProjector.projector({ projectId }),
});

// Or: ensure sync + run in one step
const terminals = yield* terminalProjector.ensureAndRun({ projectId });
```

### Sequence bounds

- **`fromSequence`** — optional lower bound (exclusive). Use case: incremental sync — "start from where I left off." The sync engine automatically uses `SyncRecord.syncedToSequence` from the previous `ensure()` as the effective `fromSequence` for subsequent syncs.
- **`toSequence`** — optional upper bound (inclusive). Use case: "The assignment was published at sequence N, I only need events up to that point." This makes the subgraph **finite and cacheable** — once synced to sequence N, it never needs re-syncing.

A spec with a fixed `toSequence` is a **snapshot** — deterministic and immutable once synced.
A spec without `toSequence` is a **live view** — but every `ensure()` records the server's current sequence as the effective `toSequence` in the SyncRecord, making the fetched data well-bounded. Re-sync behavior is controlled by `maxAge`.

## Files to create

### `apps/observer/lib/subgraph/SubgraphSpec.ts`
- SubgraphSpec type
- SubgraphSpecBuilder (functional builder)
- SubgraphProjector (spec + fold handlers)
- Hash computation

### `apps/observer/lib/subgraph/SubgraphSync.ts`
- SubgraphSync Effect service tag
- SubgraphSyncLive implementation using FetchByFilter + local store
- Sync status tracking (hash → last synced sequence)

### `apps/observer/lib/subgraph/index.ts`
- Re-exports

## Files to modify

### `apps/observer/lib/projector/index.ts`
- Add re-export of SubgraphSpec

## Key integration points

- **`transport.ts:fetchByFilter`** — already supports the same filter shape SubgraphSpec produces
- **`EventStore.replicateFromRemote`** — inserts fetched events into local store
- **`EventStore.queryStream`** — reads the synced events locally
- **`moduleQuery`** — SubgraphProjector produces BuiltMobileProjector that plugs in
- **`Atom.withReactivity(['eventStore'])`** — auto-invalidates when new events land

## Consumer example

```typescript
// Define spec once (module-level)
const assignmentSubgraph = SubgraphSpec.make(routeLabEventsRegistry)
  .param<{ assignmentId: EventIdBrand<'...'>; publishedAtSeq: number }>()
  .includeAll(
    [...ASSIGNMENT_CREATION_TAGS, 'AssignmentAssigned_v1'] as const,
    (p) => ({ tracesTo: {} })
  )
  .toSequence((p) => p.publishedAtSeq)  // snapshot: won't change after publish
  .build();

// In a command/effect:
const handleAssignment = (id: string, seq: number) =>
  Effect.gen(function* () {
    yield* SubgraphSync.ensure(assignmentSubgraph, { assignmentId: id, publishedAtSeq: seq });
    // Now safe to query locally
    const items = yield* assignmentSubgraph.fold(...).run({ assignmentId: id, publishedAtSeq: seq });
  });
```

## Verification

1. TypeScript compiles — `pnpm tsc --noEmit` in apps/observer
2. SubgraphSpec.hash produces deterministic output for same params
3. SubgraphSync.ensure fetches events via FetchByFilter and inserts locally
4. Subsequent queries against the same spec return the synced data
5. Existing moduleQuery consumers remain unchanged
