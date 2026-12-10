> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-02-09-eventstore-append-refactor.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# EventStore Append Refactor: DraftEventChain Integration

**Status:** done — store.append(DraftEventChain) in GraphEventStoreClientPostgres.ts

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Refactor `EventStore.append()` to accept `DraftEventChain` instead of raw event arrays, moving execution logic from `DraftEventChain.execute()` into the store and enabling bulk SQL insertion.

**Architecture:** The current layering has `DraftEventChain.execute()` calling `store.append()` for each event individually. This refactor inverts that: `store.append()` receives a `DraftEventChain`, resolves backlink references internally, generates all UUIDs upfront, and inserts all events in a single SQL statement. The return type expands from `EventIdBrand[]` to an object containing: (1) array of all generated IDs, (2) named IDs as an object, (3) last sequence number.

**Tech Stack:** Effect-TS, `@effect/sql-pg`, Postgres JSONB, branded types

---

## Summary of Changes

1. **New Return Type**: `AppendResult<Reg, Defined>` with `{ ids: EventIdBrand[], namedIds: Record<Name, EventIdBrand>, lastSequenceNumber: SequenceNumber }`
2. **New Append Overload**: Accept `DraftEventChain` as first argument (preserve backwards compatibility with array for now)
3. **Bulk SQL Insert**: Replace per-event inserts with single `INSERT ... VALUES (...), (...), ...` statement
4. **Move Resolution Logic**: Copy NodeRef/InputSlot resolution from `executeChain()` into postgres append
5. **Remove `executeChain()`**: Replace `DraftEventChain.execute()` implementation to just call `store.append(chain)`
6. **Update Interface**: `GraphEventStoreClient.ts` types

---

## Task 1: Define AppendResult Type

**Files:**
- Modify: [GraphEventStoreClient.ts](packages/graph-eventstore/src/GraphEventStoreClient.ts)

**Step 1: Add the new AppendResult type**

Add after line 11 (after `SequenceNumber` type definition):

```typescript
/**
 * Result of appending events to the store.
 *
 * @template Reg - The event registry type
 * @template Defined - The defined node names (from DraftEventChain) or never for raw arrays
 */
export type AppendResult<
	Reg extends EventRegistry,
	Defined extends Record<string, string> = Record<string, never>,
> = {
	/** All generated event IDs in insertion order */
	readonly ids: ReadonlyArray<EventIdBrand<keyof Reg["events"] & string>>
	/** Named event IDs (only populated when appending a DraftEventChain) */
	readonly namedIds: {
		readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]>
	}
	/** The sequence number of the last inserted event */
	readonly lastSequenceNumber: SequenceNumber
}
```

**Step 2: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClient.ts
git commit -m "feat(graph-eventstore): add AppendResult type for expanded return value"
```

---

## Task 2: Update EventStore Interface with Chain Overload

**Files:**
- Modify: [GraphEventStoreClient.ts](packages/graph-eventstore/src/GraphEventStoreClient.ts:117-127)

**Step 1: Import DraftEventChain types at top of file**

Add import after line 4:

```typescript
import type { DraftEventChain } from "./DraftEventChain.js"
```

**Step 2: Update the append method signature**

Replace the `append` method in the `EventStore` interface (around lines 117-127) with an overloaded signature:

```typescript
		/**
		 * Appends events to the store.
		 *
		 * Accepts either:
		 * - A DraftEventChain (preferred): Type-safe, validates backlinks at compile time
		 * - A raw event array (legacy): For backwards compatibility
		 *
		 * Returns AppendResult with all IDs, named IDs (for chains), and last sequence number.
		 */
		readonly append: {
			// Overload 1: DraftEventChain (preferred)
			<
				Reg extends EventRegistry,
				Defined extends Record<string, string>,
			>(
				chain: DraftEventChain<Reg, Defined, {}, any>,
				options?: { readonly validatedAgainst?: FineGrainedContext<Reg> }
			): Effect.Effect<
				AppendResult<Reg, Defined>,
				OptimisticLockError | GraphStoreError
			>

			// Overload 2: Raw event array (legacy, for backwards compatibility)
			<
				Reg extends EventRegistry,
				Tag extends keyof Reg["events"] & string,
			>(
				events: ReadonlyArray<DraftRegistryEventUnionWithNow<Reg, Tag>>,
				options?: { readonly validatedAgainst?: FineGrainedContext<Reg> }
			): Effect.Effect<
				AppendResult<Reg, Record<string, never>>,
				OptimisticLockError | GraphStoreError
			>
		}
```

**Step 3: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Errors in implementation files (expected - we haven't updated them yet)

**Step 4: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClient.ts
git commit -m "feat(graph-eventstore): update EventStore.append interface with chain overload"
```

---

## Task 3: Update Postgres Implementation - Part 1: Bulk ID Generation

**Files:**
- Modify: [GraphEventStoreClientPostgres.ts](packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts:553-706)

**Step 1: Add imports for DraftEventChain utilities at top**

Add after line 34:

```typescript
import {
	DraftEventChain,
	isNodeRef,
	isInputSlot,
	ChainExecutionError,
} from "./DraftEventChain.js"
```

**Step 2: Add helper function to check if input is a DraftEventChain**

Add before the `return {` statement (around line 553):

```typescript
			// Helper to detect DraftEventChain vs raw array
			const isDraftEventChain = (
				input: unknown
			): input is DraftEventChain<any, any, any, any> => {
				return (
					typeof input === "object" &&
					input !== null &&
					"registry" in input &&
					"nodes" in input &&
					Array.isArray((input as any).nodes)
				)
			}
```

**Step 3: Add bulk UUID generation helper**

Add after the `isDraftEventChain` helper:

```typescript
			// Generate multiple UUIDs in one batch
			const generateIds = (count: number) =>
				Effect.gen(function* () {
					const ids: string[] = []
					for (let i = 0; i < count; i++) {
						const id = yield* makeUuid7.pipe(
							Effect.provide(Uuid7State.Default),
							Effect.provide([
								GetRandomValues.CryptoRandom,
								DateTimes.Default,
							])
						)
						ids.push(id)
					}
					return ids
				})
```

**Step 4: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Still errors (append signature not matching yet)

**Step 5: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts
git commit -m "feat(graph-eventstore): add helpers for chain detection and bulk UUID generation"
```

---

## Task 4: Update Postgres Implementation - Part 2: Chain Resolution Logic

**Files:**
- Modify: [GraphEventStoreClientPostgres.ts](packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts)

**Step 1: Add resolveChainBacklinks helper function**

Add after the `generateIds` helper:

```typescript
			/**
			 * Resolves all backlinks in a DraftEventChain to concrete EventIdBrands.
			 * Handles NodeRef (references to earlier nodes) and validates no InputSlots remain.
			 */
			const resolveChainBacklinks = <
				Reg extends EventRegistry,
				Defined extends Record<string, string>,
			>(
				chain: DraftEventChain<Reg, Defined, {}, any>,
				generatedIds: string[]
			): Effect.Effect<
				Array<{
					name: string | null
					tag: string
					payload: any
					resolvedBacklinks: Record<string, string>
				}>,
				ChainExecutionError
			> =>
				Effect.gen(function* () {
					const resolvedNodes: Array<{
						name: string | null
						tag: string
						payload: any
						resolvedBacklinks: Record<string, string>
					}> = []

					// Build a map of node name -> generated ID
					const nameToId = new Map<string, string>()
					let idIndex = 0

					for (const node of chain.nodes) {
						const nodeId = generatedIds[idIndex]
						idIndex++

						if (node.name !== null) {
							nameToId.set(node.name, nodeId)
						}

						// Resolve backlinks
						const resolvedBacklinks: Record<string, string> = {}

						for (const [key, value] of Object.entries(node.backlinks)) {
							if (isNodeRef(value)) {
								const resolvedId = nameToId.get(value.name)
								if (!resolvedId) {
									return yield* Effect.fail(
										new ChainExecutionError({
											refName: value.name,
											message:
												`Cannot resolve reference to "${value.name}" in node "${node.name}". ` +
												`The referenced node must be defined earlier in the chain.`,
										})
									)
								}
								resolvedBacklinks[key] = resolvedId
							} else if (isInputSlot(value)) {
								return yield* Effect.fail(
									new ChainExecutionError({
										refName: value.name,
										message:
											`Unsatisfied input slot "${value.name}" in node "${node.name}". ` +
											`Use provide() or compose() to satisfy all inputs before appending.`,
									})
								)
							} else {
								// It's an existing EventIdBrand (string)
								resolvedBacklinks[key] = value as string
							}
						}

						resolvedNodes.push({
							name: node.name,
							tag: node.tag,
							payload: node.payload,
							resolvedBacklinks,
						})
					}

					return resolvedNodes
				})
```

**Step 2: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Still errors in append (expected)

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts
git commit -m "feat(graph-eventstore): add resolveChainBacklinks helper for NodeRef resolution"
```

---

## Task 5: Update Postgres Implementation - Part 3: Compute Flat IDs for Chain

**Files:**
- Modify: [GraphEventStoreClientPostgres.ts](packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts)

**Step 1: Add computeFlatIdsForChain helper**

Add after the `resolveChainBacklinks` helper:

```typescript
			/**
			 * Computes flat_ids (transitive lineage) for all events in a chain.
			 *
			 * For each event:
			 * 1. Start with its direct parent IDs (from backlinks)
			 * 2. For parents that are external (not in this chain), fetch their flat_ids from DB
			 * 3. For parents within the chain, use the already-computed flat_ids
			 * 4. Union all together
			 */
			const computeFlatIdsForChain = (
				resolvedNodes: Array<{
					tag: string
					resolvedBacklinks: Record<string, string>
				}>,
				generatedIds: string[]
			): Effect.Effect<string[][], PersistedStorageError> =>
				Effect.gen(function* () {
					const flatIdsPerNode: string[][] = []
					const inChainIds = new Set(generatedIds)

					// Collect all external parent IDs we need to look up
					const externalParentIds = new Set<string>()
					for (const node of resolvedNodes) {
						for (const parentId of Object.values(node.resolvedBacklinks)) {
							if (!inChainIds.has(parentId)) {
								externalParentIds.add(parentId)
							}
						}
					}

					// Batch fetch external parent flat_ids
					const externalFlatIds = new Map<string, string[]>()
					if (externalParentIds.size > 0) {
						const rows = yield* sql`
							SELECT id, flat_ids FROM ${sql(table)}
							WHERE id IN ${sql.in([...externalParentIds])}
						`.pipe(
							Effect.mapError((e) => new PersistedStorageError({ cause: e }))
						)
						for (const row of rows) {
							externalFlatIds.set(row.id as string, row.flat_ids as string[])
						}
					}

					// Compute flat_ids for each node in order
					for (let i = 0; i < resolvedNodes.length; i++) {
						const node = resolvedNodes[i]
						const parentIds = Object.values(node.resolvedBacklinks)

						let flatIds: string[] = [...parentIds]

						for (const parentId of parentIds) {
							if (inChainIds.has(parentId)) {
								// Parent is in this chain - find its flat_ids
								const parentIndex = generatedIds.indexOf(parentId)
								if (parentIndex >= 0 && parentIndex < i) {
									flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
								}
							} else {
								// Parent is external - use fetched flat_ids
								const parentFlat = externalFlatIds.get(parentId) ?? []
								flatIds = [...flatIds, ...parentFlat]
							}
						}

						flatIdsPerNode.push(Array.from(new Set(flatIds)))
					}

					return flatIdsPerNode
				})
```

**Step 2: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Still errors in append

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts
git commit -m "feat(graph-eventstore): add computeFlatIdsForChain for transitive lineage"
```

---

## Task 6: Update Postgres Implementation - Part 4: Bulk Insert Function

**Files:**
- Modify: [GraphEventStoreClientPostgres.ts](packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts)

**Step 1: Add bulkInsertEvents helper**

Add after `computeFlatIdsForChain`:

```typescript
			/**
			 * Performs a bulk INSERT of all events in a single SQL statement.
			 * Returns the last sequence number from the batch.
			 */
			const bulkInsertEvents = (
				rows: Array<{
					id: string
					tag: string
					payload: any
					occurredAt: DateTime.Utc
					backlinks: Record<string, string>
					flatIds: string[]
				}>
			): Effect.Effect<SequenceNumber, PersistedStorageError> =>
				Effect.gen(function* () {
					if (rows.length === 0) {
						// Return current max sequence for empty inserts
						const [{ max_seq }] =
							yield* sql`SELECT COALESCE(MAX(sequence_number), 0) as max_seq FROM ${sql(table)}`
						return max_seq as SequenceNumber
					}

					const syncedAt = yield* DateTime.now

					// Encode all payloads
					const encodedRows = yield* Effect.all(
						rows.map((row) =>
							Effect.gen(function* () {
								const encodedPayload = yield* Schema.encode(
									eventRegistry.events[row.tag].payload
								)(row.payload)
								return {
									id: row.id,
									tag: row.tag,
									payload: encodedPayload,
									occurred_at: row.occurredAt,
									synced_at: syncedAt,
									backlinks: JSON.stringify(row.backlinks),
									flat_ids: JSON.stringify(row.flatIds),
								}
							})
						)
					)

					// Bulk insert with RETURNING to get sequence numbers
					const results = yield* sql`
						INSERT INTO ${sql(table)}
						${sql.insert(encodedRows)}
						RETURNING sequence_number
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ cause: e }))
					)

					// Last sequence number is the highest one
					const lastSeq = Math.max(
						...results.map((r) => Number(r.sequence_number))
					)

					return lastSeq as SequenceNumber
				})
```

**Step 2: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Still errors in append signature

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts
git commit -m "feat(graph-eventstore): add bulkInsertEvents for single-statement batch insert"
```

---

## Task 7: Rewrite the Append Implementation

**Files:**
- Modify: [GraphEventStoreClientPostgres.ts](packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts:554-706)

**Step 1: Replace the entire append implementation**

Replace the `append` method (lines 554-706) with:

```typescript
			return {
				append: Effect.fn("graph_eventstore.append", {
					attributes: { "eventstore.table": table },
				})(
					function* <
						Reg extends EventRegistry,
						Defined extends Record<string, string>,
						Tag extends keyof Reg["events"] & string,
					>(
						eventsOrChain:
							| DraftEventChain<Reg, Defined, {}, any>
							| ReadonlyArray<DraftRegistryEventUnionWithNow<Reg, Tag>>,
						options?: {
							readonly validatedAgainst?: FineGrainedContext<Reg, any>
						}
					): Generator<any, AppendResult<Reg, Defined>, any> {
						const startTime = yield* DateTime.now
						const isChain = isDraftEventChain(eventsOrChain)

						yield* Effect.annotateCurrentSpan({
							"eventstore.operation": "append",
							"append.is_chain": isChain,
							"append.has_context": !!options?.validatedAgainst,
						})

						// 1. Perform Conflict Check if context provided
						if (options?.validatedAgainst) {
							yield* Effect.logDebug("Checking for optimistic lock conflicts", {
								expectedSequence: options.validatedAgainst.atSequence,
							})

							yield* checkConflicts(options.validatedAgainst).pipe(
								Effect.catchTag("OptimisticLockError", (error) => {
									return appendConflictsTotal(Effect.succeed(1)).pipe(
										Effect.andThen(
											Effect.annotateCurrentSpan({
												"append.conflict_detected": true,
												"append.expected_sequence": error.expectedSequence,
												"append.actual_sequence": error.actualSequence,
											})
										),
										Effect.andThen(() =>
											Effect.logWarning("Optimistic lock conflict detected", {
												expectedSequence: error.expectedSequence,
												actualSequence: error.actualSequence,
											})
										),
										Effect.andThen(() => Effect.fail(error))
									)
								})
							)
						}

						let ids: string[]
						let namedIds: Record<string, string> = {}
						let lastSequenceNumber: SequenceNumber

						if (isChain) {
							// === DraftEventChain path ===
							const chain = eventsOrChain as DraftEventChain<Reg, Defined, {}, any>

							yield* Effect.annotateCurrentSpan({
								"append.event_count": chain.nodes.length,
								"append.event_tags": chain.nodes.map((n) => n.tag).join(","),
							})

							yield* Effect.logDebug("Starting chain append operation", {
								eventCount: chain.nodes.length,
								nodeNames: chain.nodes.filter((n) => n.name).map((n) => n.name),
							})

							// Generate all UUIDs upfront
							ids = yield* generateIds(chain.nodes.length)

							// Resolve NodeRefs to actual IDs
							const resolvedNodes = yield* resolveChainBacklinks(chain, ids)

							// Compute flat_ids for all nodes
							const flatIdsPerNode = yield* computeFlatIdsForChain(
								resolvedNodes,
								ids
							)

							// Build named IDs map
							for (let i = 0; i < resolvedNodes.length; i++) {
								const node = resolvedNodes[i]
								if (node.name !== null) {
									namedIds[node.name] = ids[i]
								}
							}

							// Prepare rows for bulk insert
							const occurredAt = yield* DateTime.now
							const insertRows = resolvedNodes.map((node, i) => ({
								id: ids[i],
								tag: node.tag,
								payload: node.payload,
								occurredAt,
								backlinks: node.resolvedBacklinks,
								flatIds: flatIdsPerNode[i],
							}))

							// Bulk insert all events
							lastSequenceNumber = yield* bulkInsertEvents(insertRows)

						} else {
							// === Legacy raw array path ===
							const events = eventsOrChain as ReadonlyArray<
								DraftRegistryEventUnionWithNow<Reg, Tag>
							>

							yield* Effect.annotateCurrentSpan({
								"append.event_count": events.length,
								"append.event_tags": events.map((e) => e.tag).join(","),
							})

							yield* Effect.logDebug("Starting legacy array append", {
								eventCount: events.length,
							})

							// Generate all UUIDs upfront
							ids = yield* generateIds(events.length)

							// Compute flat_ids for each event
							const flatIdsPerEvent: string[][] = []
							const externalParentIds = new Set<string>()

							for (const evt of events) {
								for (const parentId of Object.values(evt.backlinks)) {
									if (!ids.includes(parentId as string)) {
										externalParentIds.add(parentId as string)
									}
								}
							}

							// Fetch external flat_ids
							const externalFlatIds = new Map<string, string[]>()
							if (externalParentIds.size > 0) {
								const rows = yield* sql`
									SELECT id, flat_ids FROM ${sql(table)}
									WHERE id IN ${sql.in([...externalParentIds])}
								`
								for (const row of rows) {
									externalFlatIds.set(row.id as string, row.flat_ids as string[])
								}
							}

							// Compute flat_ids for each event
							for (let i = 0; i < events.length; i++) {
								const evt = events[i]
								const parentIds = Object.values(evt.backlinks) as string[]
								let flatIds: string[] = [...parentIds]

								for (const parentId of parentIds) {
									const idx = ids.indexOf(parentId)
									if (idx >= 0 && idx < i) {
										flatIds = [...flatIds, ...flatIdsPerEvent[idx]]
									} else {
										const parentFlat = externalFlatIds.get(parentId) ?? []
										flatIds = [...flatIds, ...parentFlat]
									}
								}
								flatIdsPerEvent.push(Array.from(new Set(flatIds)))
							}

							// Prepare rows for bulk insert
							const insertRows = events.map((evt, i) => ({
								id: ids[i],
								tag: evt.tag,
								payload: evt.payload,
								occurredAt: evt.occurredAt,
								backlinks: evt.backlinks as Record<string, string>,
								flatIds: flatIdsPerEvent[i],
							}))

							// Bulk insert
							lastSequenceNumber = yield* bulkInsertEvents(insertRows)
						}

						const durationMs = DateTime.distance(startTime, yield* DateTime.now)

						yield* Effect.all([
							appendsTotal(Effect.succeed(1)),
							eventsAppendedTotal(Effect.succeed(ids.length)),
							appendLatency.pipe(Metric.update(durationMs)),
						])

						yield* Effect.annotateCurrentSpan({
							"append.duration_ms": durationMs,
							"append.success": true,
							"append.ids_generated": ids.length,
							"append.last_sequence": lastSequenceNumber,
						})

						yield* Effect.logDebug("Append operation completed", {
							eventCount: ids.length,
							durationMs,
							lastSequenceNumber,
						})

						return {
							ids: ids as ReadonlyArray<EventIdBrand<Tag>>,
							namedIds: namedIds as any,
							lastSequenceNumber,
						} as AppendResult<Reg, Defined>
					},
					(effect) =>
						effect.pipe(
							sql.withTransaction,
							Effect.tapError((e) =>
								Effect.all([
									Effect.logError("Append operation failed", {
										error: (e as any).cause,
										errorType: (e as any)._tag || "Unknown",
									}),
									Effect.annotateCurrentSpan({
										"append.success": false,
										"append.error": String(e),
										"append.error_type": (e as any)._tag || "Unknown",
									}),
								])
							),
							Effect.catchTag("SqlError", (e) =>
								Effect.fail(new PersistedStorageError({ cause: e }))
							),
							Effect.catchTag("ParseError", (e) =>
								Effect.fail(new PersistedStorageError({ cause: e }))
							)
						)
				),
```

**Step 2: Add AppendResult import at top of file**

Add to imports from GraphEventStoreClient.js:

```typescript
import {
	AppendResult,
	DraftRegistryEventUnionWithNow,
	// ... other imports
} from "./GraphEventStoreClient.js"
```

Also add SequenceNumber import:
```typescript
import {
	// ... existing imports
	SequenceNumber,
} from "./GraphEventStoreClient.js"
```

**Step 3: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: May have errors in DraftEventChain (execute still calls old append)

**Step 4: Commit**

```bash
git add packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts
git commit -m "feat(graph-eventstore): rewrite append to support DraftEventChain with bulk insert"
```

---

## Task 8: Update DraftEventChain.execute() to Use New Append

**Files:**
- Modify: [DraftEventChain.ts](packages/graph-eventstore/src/DraftEventChain.ts:700-803)

**Step 1: Simplify the execute method implementation**

Replace the `executeChain` function (lines 703-803) with:

```typescript
/**
 * Executes a draft event chain that has no unsatisfied inputs.
 * Now delegates to EventStore.append() which handles all resolution logic.
 */
const executeChain = <EReg extends EventRegistry, Defined extends DefinedNodes>(
	chain: DraftEventChain<EReg, Defined, {}>,
	context?: FineGrainedContext<EventRegistry, any>
): Effect.Effect<
	{ readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]> },
	| PersistedStorageError
	| OptimisticLockError
	| ChainExecutionError
	| MissingCausalParent
	| CycleDetected
	| EventNotFoundError,
	EventStore
> =>
	Effect.gen(function* () {
		const store = yield* EventStore

		yield* Effect.logDebug("Executing draft event chain via store.append", {
			nodeCount: chain.nodes.length,
			nodeNames: chain.nodes.filter((n) => n.name).map((n) => n.name),
		})

		// Delegate to store.append which now handles chain resolution
		const result = yield* store.append(chain as any, {
			validatedAgainst: context,
		})

		yield* Effect.logInfo("Draft event chain executed", {
			nodeCount: chain.nodes.length,
			namedIds: result.namedIds,
			lastSequenceNumber: result.lastSequenceNumber,
		})

		return result.namedIds as any
	}).pipe(
		Effect.withSpan("graph_eventstore.execute_draft_chain", {
			attributes: {
				"chain.node_count": chain.nodes.length,
			},
		})
	)
```

**Step 2: Update execute method return type to include sequence number (optional enhancement)**

For now, keep the existing return type for backwards compatibility. The full sequence number is available if users call `store.append(chain)` directly.

**Step 3: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Should compile

**Step 4: Commit**

```bash
git add packages/graph-eventstore/src/DraftEventChain.ts
git commit -m "refactor(graph-eventstore): simplify executeChain to delegate to store.append"
```

---

## Task 9: Update Existing Tests for New Return Type

**Files:**
- Modify: [PostgresGraphEventStore.test.ts](packages/graph-eventstore/src/test/PostgresGraphEventStore.test.ts)

**Step 1: Update test to use new return type**

The tests use destructuring like `const [orgId] = yield* store.append(...)`. Update to:

```typescript
// Old:
const [orgId] = yield* store.append([...])

// New:
const { ids: [orgId] } = yield* store.append([...])
```

Apply this pattern to all `store.append` calls in the test file.

**Step 2: Run the tests**

Run: `cd packages/graph-eventstore && pnpm test`
Expected: Tests should pass

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/test/PostgresGraphEventStore.test.ts
git commit -m "test(graph-eventstore): update tests for new AppendResult return type"
```

---

## Task 10: Update Other Test Files

**Files:**
- Modify: [subscriptions.ts](packages/graph-eventstore/src/test/subscriptions.ts)
- Modify: [projections.ts](packages/graph-eventstore/src/test/projections.ts)
- Modify: [CommandBuilder.test.ts](packages/graph-eventstore/src/test/CommandBuilder.test.ts)

**Step 1: Update all store.append usages**

Search and replace pattern:
```typescript
// Old pattern:
const [id] = yield* store.append([...])

// New pattern:
const { ids: [id] } = yield* store.append([...])
```

**Step 2: Run all tests**

Run: `cd packages/graph-eventstore && pnpm test`
Expected: All tests pass

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/test/
git commit -m "test(graph-eventstore): update all tests for AppendResult return type"
```

---

## Task 11: Update SyncServer to Use New Return Type

**Files:**
- Modify: [SyncServer.ts](packages/graph-eventstore/src/SyncServer.ts:239-271)

**Step 1: Update persistChain to capture lastSequenceNumber**

In the `persistChain` function, update to use the new return type:

```typescript
// Replace lines 239-263 approximately:
			// Append all events atomically
			const result = yield* eventStore.append(draftEvents as any).pipe(
				Effect.mapError(
					(e) =>
						new SyncPersistenceError({
							chainId: chain.chainId,
							message: String(e),
							retryable: e._tag === "PersistedStorageError",
						})
				)
			)

			// Record as processed
			yield* Ref.update(processedRef, (m) => {
				const updated = new Map(m)
				updated.set(chain.chainId, now)
				return updated
			})

			// Use the actual last sequence from the append result
			const serverSeq = result.lastSequenceNumber

			return {
				chainId: chain.chainId,
				serverSequence: serverSeq,
				persistedAt: now,
				eventCount: chain.events.length,
			} satisfies ChainAck
```

**Step 2: Verify types compile**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Should compile

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/SyncServer.ts
git commit -m "refactor(graph-eventstore): update SyncServer to use AppendResult.lastSequenceNumber"
```

---

## Task 12: Update Apps That Use store.append

**Files:**
- Search for all usages in apps/ directory

**Step 1: Find all usages**

Run: `grep -r "store.append\|\.append\(\[" apps/ --include="*.ts" | grep -v node_modules`

**Step 2: Update each file to use new return type**

Apply the same pattern:
```typescript
// Old:
const [id] = yield* store.append([...])

// New:
const { ids: [id] } = yield* store.append([...])
```

**Step 3: Run full build**

Run: `pnpm build`
Expected: Should succeed

**Step 4: Commit**

```bash
git add apps/
git commit -m "refactor(apps): update all store.append usages for new return type"
```

---

## Task 13: Update seed-eventstore Package

**Files:**
- Modify: [orchestrator.ts](packages/seed-eventstore/src/orchestrator.ts)

**Step 1: Note that this file uses chain.execute(), not store.append directly**

The orchestrator uses `DraftEventChain.execute()` which still returns the namedIds object. No changes needed here since execute() maintains backwards compatibility.

**Step 2: Verify**

Run: `cd packages/seed-eventstore && pnpm tsc --noEmit`
Expected: Should compile

**Step 3: Skip commit if no changes needed**

---

## Task 14: Export New Types from Package Index

**Files:**
- Modify: [index.ts](packages/graph-eventstore/src/index.ts)

**Step 1: Verify AppendResult is exported**

AppendResult is defined in GraphEventStoreClient.ts which is already `export *` from index.ts. Verify:

```typescript
// Should already be exported via:
export * from "./GraphEventStoreClient.js"
```

**Step 2: Verify ChainExecutionError is exported**

Should be exported via:
```typescript
export * from "./DraftEventChain.js"
```

**Step 3: Run type check**

Run: `cd packages/graph-eventstore && pnpm tsc --noEmit`
Expected: Should compile

**Step 4: Commit if any changes**

```bash
git add packages/graph-eventstore/src/index.ts
git commit -m "chore(graph-eventstore): verify type exports"
```

---

## Task 15: Full Integration Test

**Step 1: Run all package tests**

Run: `cd packages/graph-eventstore && pnpm test`
Expected: All tests pass

**Step 2: Run full monorepo build**

Run: `pnpm build`
Expected: Build succeeds

**Step 3: Run full monorepo type check**

Run: `pnpm typecheck`
Expected: No type errors

**Step 4: Final commit**

```bash
git add -A
git commit -m "feat(graph-eventstore): complete append refactor with DraftEventChain support

BREAKING CHANGE: store.append() now returns AppendResult object instead of array.
Migration: const [id] = yield* store.append([...]) -> const { ids: [id] } = yield* store.append([...])

Features:
- Append now accepts DraftEventChain directly
- Bulk SQL insertion (single INSERT statement)
- Returns lastSequenceNumber for read-your-writes patterns
- Returns namedIds for chain nodes
"
```

---

## Summary of Breaking Changes

1. **Return type changed**: `store.append()` now returns `AppendResult<Reg, Defined>` instead of `ReadonlyArray<EventIdBrand<Tag>>`

2. **Migration pattern**:
   ```typescript
   // Before:
   const [id1, id2] = yield* store.append([event1, event2])

   // After:
   const { ids: [id1, id2] } = yield* store.append([event1, event2])

   // Or with named access:
   const result = yield* store.append([event1, event2])
   const id1 = result.ids[0]
   const lastSeq = result.lastSequenceNumber
   ```

3. **New capability**: Can now pass `DraftEventChain` directly to append:
   ```typescript
   const chain = DraftEventChain.create(registry)
     .addWithRef("org", {...})
     .addWithRef("project", {...})

   const result = yield* store.append(chain)
   // result.namedIds.org, result.namedIds.project are typed
   // result.lastSequenceNumber for consistency tracking
   ```

---

Plan complete and saved to `docs/plans/2026-02-09-eventstore-append-refactor.md`. Two execution options:

**1. Subagent-Driven (this session)** - I dispatch fresh subagent per task, review between tasks, fast iteration

**2. Parallel Session (separate)** - Open new session with executing-plans, batch execution with checkpoints

Which approach?
