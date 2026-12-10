> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-06-24-eventstore-reader-writer-split.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# EventStore Reader/Writer Split — Implementation Plan

**Status:** done — EventStoreReader/Writer tags in GraphEventStoreClient.ts

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Split the monolithic `EventStore` service tag into `EventStoreReader` and `EventStoreWriter`, keeping `EventStore` as a backward-compatible facade.

**Architecture:** Define two new `Context.Tag`s alongside the existing `EventStore`. The Postgres/SQLite `make` functions stay untouched — new layer factories extract read/write subsets from the full service object. `EventStore` becomes a facade that requires both new tags.

**Tech Stack:** Effect `Context.Tag`, `Layer`, TypeScript

---

### Task 1: Define `EventStoreReader` and `EventStoreWriter` tags

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClient.ts`

**Step 1: Add the `EventStoreReader` tag after the existing `EventStore` tag (after line 486)**

The type shape extracts read methods + read-side sync methods from the existing `EventStore` service type:

```typescript
export class EventStoreReader extends Context.Tag("EventStoreReader")<
	EventStoreReader,
	{
		readonly registry: EventRegistry

		readonly getLatestSequenceNumber: Effect.Effect<
			number,
			PersistedStorageError
		>

		readonly subscribe: <
			Reg extends EventRegistry,
			Tag extends keyof Reg["events"] & string,
			Filters extends ReadonlyArray<LineageEventFilter<Reg, Tag>>,
		>(
			fromSequence: number,
			filters: Filters
		) => Effect.Effect<
			{
				subscriptionBacklogSize: number
				subscriptionStream: Stream.Stream<
					LiveEventNode<Reg, TagsFromFilters<Reg, Filters>>,
					PersistedStorageError
				>
			},
			PersistedStorageError
		>

		readonly getById: <
			Reg extends EventRegistry,
			T extends keyof Reg["events"] & string,
		>(
			id: string
		) => Effect.Effect<
			LiveEventNode<Reg, T>,
			EventNotFoundError | PersistedStorageError,
			never
		>

		readonly captureContext: <
			Reg extends EventRegistry,
			F extends Record<string, LineageEventFilter<Reg, any, any, any>>,
		>(
			filters: F
		) => Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never>

		readonly queryStream: <
			Reg extends EventRegistry,
			T extends keyof Reg["events"] & string,
			F extends ReadonlyArray<LineageEventFilter<Reg, T>>,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<
			Stream.Stream<
				LiveEventNode<
					Reg,
					TagsFromFilters<
						Reg,
						ReadonlyArray<
							LineageEventFilter<Reg, TagsFromFilters<Reg, typeof filters>>
						>
					>
				>,
				PersistedStorageError
			>,
			PersistedStorageError
		>

		readonly queryCount: <
			Reg extends EventRegistry,
			T extends keyof Reg["events"] & string,
			F extends ReadonlyArray<LineageEventFilter<Reg, T>>,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<number, PersistedStorageError>

		readonly subscribeToLatestSequence: Effect.Effect<
			Stream.Stream<number, PersistedStorageError>,
			PersistedStorageError
		>

		readonly getPendingLocalEvents: () => Effect.Effect<
			ReadonlyArray<LiveEventNode<any, any>>,
			PersistedStorageError
		>

		readonly getPendingChains: (
			deviceId: string
		) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
	}
>() {}
```

**Step 2: Add the `EventStoreWriter` tag after `EventStoreReader`**

```typescript
export class EventStoreWriter extends Context.Tag("EventStoreWriter")<
	EventStoreWriter,
	{
		readonly registry: EventRegistry

		readonly append: <
			Reg extends EventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<Reg, Defined, Required, any>,
			options?: { readonly validatedAgainst?: FineGrainedContext<Reg> }
		) => keyof Required extends never
			? Effect.Effect<
					AppendResult<Reg, Defined>,
					OptimisticLockError | GraphStoreError | ChainExecutionError
				>
			: never

		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<ReplicationResult, PersistedStorageError, Fetcher>

		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<void, PersistedStorageError>

		readonly markEventsSynced: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<void, PersistedStorageError>
	}
>() {}
```

Note: add `Layer` to the imports from `"effect"` (it's not currently imported in this file).

**Step 4: Run typecheck**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: PASS (new tags are defined but not used anywhere yet)

**Step 5: Commit**

```
feat(graph-eventstore): define EventStoreReader and EventStoreWriter tags
```

---

### Task 2: Add Postgres layer factories

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`
- Modify: `packages/graph-eventstore/src/postgres.ts`

**Step 1: Import the new tags in the Postgres file**

In `GraphEventStoreClientPostgres.ts`, update the import from `./GraphEventStoreClient.js` to also import `EventStoreReader` and `EventStoreWriter`.

**Step 2: Update `PostgresStoreLayer` to provide all three tags using `Layer.project`**

Replace the existing `PostgresStoreLayer` (line 1582-1587). Uses `Layer.project` to derive Reader and Writer from the same base layer. Effect's built-in layer memoization (reference equality) ensures `make` runs exactly once:

```typescript
export const PostgresStoreLayer = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		Layer.project(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		Layer.project(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})),
	)
}
```

**Step 3: Add standalone `PostgresReaderLayer` and `PostgresWriterLayer` after `PostgresStoreLayer`**

For consumers that only need one side (e.g. a projectors-only service). These call `make` independently — intentional for process-level isolation:

```typescript
/**
 * Standalone read-side layer. Creates its own event store instance.
 * Use PostgresStoreLayer instead when reads and writes coexist.
 */
export const PostgresReaderLayer = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) =>
	Layer.project(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		}),
	)

/**
 * Standalone write-side layer. Creates its own event store instance.
 * Use PostgresStoreLayer instead when reads and writes coexist.
 */
export const PostgresWriterLayer = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) =>
	Layer.project(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreWriter,
		(store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}),
	)
```

**Step 4: Update `postgres.ts` exports**

Add `PostgresReaderLayer` and `PostgresWriterLayer` to the export list.

**Step 5: Run typecheck**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: PASS

**Step 6: Commit**

```
feat(graph-eventstore): add Postgres reader/writer layer factories
```

---

### Task 3: Add SQLite layer factories

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts`
- Modify: `packages/graph-eventstore/src/sqlite.ts`

**Step 1: Import the new tags**

Import `EventStoreReader` and `EventStoreWriter` from `./GraphEventStoreClient.js`.

**Step 2: Update `SqliteStoreLayer` to provide all three tags**

Same `Layer.project` pattern as Postgres:

```typescript
export const SqliteStoreLayer = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) => {
	const base = Layer.effect(EventStore, make(registry, options)).pipe(
		Layer.provide(GetRandomValues.CryptoRandom)
	)
	return Layer.mergeAll(
		base,
		Layer.project(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		Layer.project(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})),
	)
}
```

**Step 3: Update `SqliteStoreLayerWith` similarly**

```typescript
export const SqliteStoreLayerWith = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		Layer.project(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		Layer.project(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})),
	)
}
```

**Step 4: Add standalone `SqliteReaderLayerWith` and `SqliteWriterLayerWith`**

```typescript
export const SqliteReaderLayerWith = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) =>
	Layer.project(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		}),
	)

export const SqliteWriterLayerWith = (
	registry: EventRegistry,
	options?: { readonly tableName?: string }
) =>
	Layer.project(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreWriter,
		(store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}),
	)
```

**Step 5: Update `sqlite.ts` exports**

Add `SqliteReaderLayerWith` and `SqliteWriterLayerWith` to the export list.

**Step 6: Run typecheck**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: PASS

**Step 7: Commit**

```
feat(graph-eventstore): add SQLite reader/writer layer factories
```

---

### Task 4: Update package exports

**Files:**
- Modify: `packages/graph-eventstore/src/index.ts`

**Step 1: Add new exports from `GraphEventStoreClient.ts`**

The barrel export `export * from "./GraphEventStoreClient.js"` already re-exports everything. The new `EventStoreReader` and `EventStoreWriter` are automatically exported.

Verify this is the case — if the file uses named exports instead of `*`, add them explicitly.

**Step 2: Run typecheck**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: PASS

**Step 3: Commit (if any changes were needed)**

```
feat(graph-eventstore): export EventStoreReader and EventStoreWriter from package
```

---

### Task 5: Full build verification

**Step 1: Build the package**

Run: `cd packages/graph-eventstore && pnpm build`
Expected: PASS

**Step 2: Typecheck downstream consumers**

Run: `pnpm tsc --noEmit` from repo root (or `pnpm -r run typecheck`)
Expected: PASS — no consumers changed, `EventStore` still works as before

**Step 3: Commit (if any fixes needed)**

---

## Design Decisions

### Why `Layer.project` instead of splitting `make`?

The Postgres `make` is ~1400 lines with deeply shared internal state (SQL client, cache, metrics, PubSub, table setup). Splitting it into `makeReader`/`makeWriter` would be a massive, risky refactor. Instead, we keep `make` intact and use `Layer.project` to derive narrower tags from the full service object. This is safe, minimal, and achieves the same interface-level separation.

### Why `Layer.project` instead of `Layer.effect` + `yield*`?

`Layer.project` is a direct projection — no intermediate Effect needed. It takes a source layer, source tag, target tag, and a pure mapping function. Cleaner and more declarative than wrapping in `Effect.gen`.

### Layer memoization guarantees sharing

Effect memoizes layers by **reference equality**. In `PostgresStoreLayer`, the `base` layer variable is the same reference used in all three `Layer.mergeAll` arguments, so `make` runs exactly once. The inline projection functions are pure — no allocation, just property subsetting.

### `registry` on both tags

Both carry `registry` because readers need it for schema decoding and writers for encoding. It's immutable — no duplication concern.

### Standalone vs shared layers

- `PostgresStoreLayer(registry)` — calls `make` once, provides all three tags (EventStore + Reader + Writer). Use when reads and writes coexist in the same process.
- `PostgresReaderLayer(registry)` — calls `make` independently, provides only Reader. Use when a consumer genuinely only needs reads (e.g. a standalone projector service).
- `PostgresWriterLayer(registry)` — same, only Writer.

The standalone layers create their own DB setup. This is intentional — if you only need reads, you don't want write-side infrastructure.
