> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-03-01-sync-rpc-migration.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Sync RPC Migration Implementation Plan

**Status:** done — EventSyncRpcs/SyncRpc.ts/SyncRpcServer.ts exist

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace hand-rolled sync interfaces with `@effect/rpc` — define an RPC contract, wire server handlers, rewrite the client as an autonomous polling service, and test both ends via `RpcTest.makeClient`.

**Architecture:** The `EventSyncRpcs` RpcGroup defines three RPCs (SubmitBatch, FetchEvent, IsProcessed). Server handlers delegate to existing `SyncServer` business logic. The rewritten `SyncClient` is a long-running Effect that autonomously polls `EventStore.getPendingLocalEvents()`, submits via RPC, and calls `markEventsSynced()`. See `docs/plans/2026-03-01-graph-event-store-sync-rpc-evolution.md` for the full design.

**Tech Stack:** Effect 3.19, `@effect/rpc` 0.72, `@effect/vitest`, `@effect/sql-sqlite-node` (tests), Vitest 4

---

## Prerequisites

- `@effect/rpc` is already in `packages/graph-eventstore/package.json`
- `SyncProtocol.ts` schemas stay unchanged — RPC definitions reuse them directly
- `SyncServer.ts` business logic stays unchanged — RPC handlers delegate to it
- All work is in `packages/graph-eventstore/src/`
- Tests go in `packages/graph-eventstore/src/test/`
- Run tests: `pnpm --filter graph-eventstore test`
- Run typecheck: `pnpm --filter graph-eventstore exec tsc --noEmit`

---

## Task 1: Define RPC Contract (`SyncRpc.ts`)

**Files:**
- Create: `packages/graph-eventstore/src/SyncRpc.ts`

**Step 1: Create the RPC group definition**

```typescript
/**
 * @module SyncRpc
 *
 * Type-safe RPC contract for event synchronization.
 * Shared between client and server — import this to get typed RPC calls.
 */
import { Rpc, RpcGroup } from "@effect/rpc"
import { Schema } from "effect"
import { EventChainSchema } from "./EventChain.js"
import { PersistedStorageError } from "./GraphEventStoreClient.js"
import {
	AuthorizationError,
	EventNotFoundInRemoteError,
	FetchEventResponseSchema,
	SubmitBatchResponseSchema,
} from "./SyncProtocol.js"

export class EventSyncRpcs extends RpcGroup.make(
	Rpc.make("SubmitBatch", {
		payload: {
			chains: Schema.Array(EventChainSchema),
			deviceId: Schema.NonEmptyTrimmedString,
			authzMetadata: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.Unknown })),
			pendingEventCount: Schema.optional(Schema.Number),
			lastSyncedAt: Schema.optional(Schema.DateTimeUtc),
		},
		success: SubmitBatchResponseSchema,
		error: AuthorizationError,
	}),

	Rpc.make("FetchEvent", {
		payload: { eventId: Schema.UUID },
		success: FetchEventResponseSchema,
		error: Schema.Union(EventNotFoundInRemoteError, PersistedStorageError),
	}),

	Rpc.make("IsProcessed", {
		payload: { chainId: Schema.UUID },
		success: Schema.Struct({ processed: Schema.Boolean }),
	}),
) {}
```

**Notes:**
- `SubmitBatch` error is only `AuthorizationError` — per-chain errors are embedded in `SubmitBatchResponseSchema.results` as `ChainResult` union. This matches how `SyncServer.processBatch` works: auth fails the whole request, chain errors are per-chain.
- `FetchEvent` error is a union of `EventNotFoundInRemoteError | PersistedStorageError`.
- `IsProcessed` has no error — it always returns a boolean.
- Reuses existing schemas from `SyncProtocol.ts` and `EventChain.ts` — no new schemas needed.

**Step 2: Verify types compile**

Run: `pnpm --filter graph-eventstore exec tsc --noEmit`
Expected: No errors

**Step 3: Commit**

```
feat(graph-eventstore): define EventSyncRpcs RPC contract
```

---

## Task 2: Implement RPC Server Handlers (`SyncRpcServer.ts`)

**Files:**
- Create: `packages/graph-eventstore/src/SyncRpcServer.ts`
- Reference (read-only): `packages/graph-eventstore/src/SyncServer.ts` — `SyncServer` Context.Tag, `SyncServerLive` Layer

**Step 1: Create the handler layer**

```typescript
/**
 * @module SyncRpcServer
 *
 * Wires EventSyncRpcs handlers to SyncServer business logic.
 * Provide this layer to an RpcServer to serve the sync protocol.
 */
import { DateTime, Effect, Either, Layer } from "effect"
import { SyncServer, SyncServerLive } from "./SyncServer.js"
import { SyncProtocol } from "./SyncProtocol.js"
import { EventSyncRpcs } from "./SyncRpc.js"

export const EventSyncHandlers = EventSyncRpcs.toLayer(
	Effect.gen(function* () {
		const syncServer = yield* SyncServer

		return {
			SubmitBatch: (payload) =>
				Effect.gen(function* () {
					const results = yield* syncServer.processBatch(payload)
					return {
						results: results.map((r) =>
							Either.isRight(r)
								? SyncProtocol.ack(r.right)
								: SyncProtocol.error(r.left)
						),
						serverTime: yield* DateTime.now,
					}
				}),

			FetchEvent: ({ eventId }) => syncServer.fetchEvent({ eventId }),

			IsProcessed: ({ chainId }) =>
				syncServer
					.isProcessed(chainId)
					.pipe(Effect.map((processed) => ({ processed }))),
		}
	})
)
```

**Notes:**
- `EventSyncHandlers` is a `Layer` that provides the RPC handler context. It requires `SyncServer` in its environment.
- `SubmitBatch` maps `Either<ChainAck, SyncError>[]` to `ChainResult[]` using existing `SyncProtocol.ack/error` constructors.
- `FetchEvent` delegates directly — return type already matches `FetchEventResponseSchema`.
- `IsProcessed` wraps the boolean in the expected struct shape.
- The `SyncServer` tag is resolved lazily inside `Effect.gen`, so the layer only needs `SyncServer` provided at composition time.

**Step 2: Verify types compile**

Run: `pnpm --filter graph-eventstore exec tsc --noEmit`
Expected: No errors

**Step 3: Commit**

```
feat(graph-eventstore): implement EventSyncRpcs server handlers
```

---

## Task 3: Test RPC Contract (`SyncRpc.test.ts`)

This is the critical test task — we test the RPC round-trip using `RpcTest.makeClient`, which creates an in-memory client that calls handlers directly (no HTTP, no network).

**Files:**
- Create: `packages/graph-eventstore/src/test/SyncRpc.test.ts`
- Reference (read-only): `packages/graph-eventstore/src/test/DistributedSync.test.ts` — reuse `testRegistry`, `makeNodeLayer`, `seedProjectHierarchy` patterns

**Step 1: Write the test file with shared setup**

The test reuses the same registry and layer pattern from `DistributedSync.test.ts`. We build a layer that provides: `EventStore + SyncServer + RPC handlers`, then create an `RpcTest` client.

```typescript
import { RpcTest } from "@effect/rpc"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Either, Layer, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventChainSchema } from "../EventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { SqliteStoreLayer } from "../GraphEventStoreClientSqlite.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"
import { EventSyncRpcs } from "../SyncRpc.js"
import { EventSyncHandlers } from "../SyncRpcServer.js"

// ============================================================================
// Test Registry — same as DistributedSync.test.ts
// ============================================================================

const testRegistry = new EventRegistry()
	.defineGroups({
		Identity: { label: "Identity", description: "" },
		ProjectManagement: { label: "Project Management", description: "" },
		TrafficCounts: { label: "Traffic Counts", description: "" },
	})
	.add("UserAccountCreated_v1", {
		group: "Identity",
		payload: S.Struct({ name: S.NonEmptyString }),
		backlinks: {},
	})
	.add("OrganizationCreated_v1", {
		group: "Identity",
		payload: S.Struct({ name: S.NonEmptyString }),
		backlinks: { creator: "UserAccountCreated_v1" },
	})
	.add("ProjectCreated_v1", {
		group: "ProjectManagement",
		payload: S.Struct({ name: S.NonEmptyString }),
		backlinks: {
			organization: "OrganizationCreated_v1",
			createdBy: "UserAccountCreated_v1",
		},
	})
	.add("TrafficCountsEnabledInProject_v1", {
		group: "TrafficCounts",
		payload: S.Struct({}),
		backlinks: {
			project: "ProjectCreated_v1",
			enabledBy: "UserAccountCreated_v1",
		},
	})
	.add("TrafficCountZoneCreated_v1", {
		group: "TrafficCounts",
		payload: S.Struct({ name: S.NonEmptyString }),
		backlinks: {
			trafficCountModule: "TrafficCountsEnabledInProject_v1",
			createdBy: "UserAccountCreated_v1",
		},
	})

// ============================================================================
// Layer Factories
// ============================================================================

/**
 * Creates a layer providing EventStore + SyncServer + RPC handlers,
 * all backed by a fresh in-memory SQLite database.
 */
const makeRpcTestLayer = () => {
	const sqlLayer = SqliteClient.layer({ filename: ":memory:" })
	const eventStoreLayer = SqliteStoreLayer(testRegistry, { tableName: "events" }).pipe(
		Layer.provideMerge(sqlLayer)
	)
	const syncServerLayer = SyncServerLive.pipe(Layer.provideMerge(eventStoreLayer))
	return EventSyncHandlers.pipe(Layer.provideMerge(syncServerLayer))
}

// ============================================================================
// Helpers
// ============================================================================

const seedProjectHierarchy = Effect.gen(function* () {
	const store = yield* EventStore

	const chain = DraftEventChain.create(testRegistry)
		.addWithRef("user", {
			tag: "UserAccountCreated_v1",
			payload: { name: "Alice" },
			backlinks: {},
		})
		.addWithRef("org", (ctx) => ({
			tag: "OrganizationCreated_v1",
			payload: { name: "Transport for Cairo" },
			backlinks: { creator: ctx.refs.user },
		}))
		.addWithRef("project", (ctx) => ({
			tag: "ProjectCreated_v1",
			payload: { name: "Cairo Metro Study" },
			backlinks: {
				organization: ctx.refs.org,
				createdBy: ctx.refs.user,
			},
		}))
		.addWithRef("tcModule", (ctx) => ({
			tag: "TrafficCountsEnabledInProject_v1",
			payload: {},
			backlinks: {
				project: ctx.refs.project,
				enabledBy: ctx.refs.user,
			},
		}))

	const result = yield* store.append(chain)
	return result.namedIds
})

// ============================================================================
// Tests
// ============================================================================

describe("EventSyncRpcs — RPC contract tests", () => {
	it.layer(makeRpcTestLayer())("SubmitBatch", (it) => {
		it.effect("should accept a valid batch and return ACKs", () =>
			Effect.gen(function* () {
				// Seed prerequisite events so batch can reference them
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				// Build a wire-format chain referencing the seeded user
				const now = yield* DateTime.now
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: crypto.randomUUID(),
							tag: "OrganizationCreated_v1",
							payload: { name: "RPC Test Org" },
							backlinks: { creator: ids.user },
							flatIds: [ids.user],
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				// Call via RPC client
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.SubmitBatch({
					chains: [chain],
					deviceId: "test-device",
				})

				expect(response.results.length).toBe(1)
				const result = response.results[0]
				expect(result._tag).toBe("Ack")
				if (result._tag === "Ack") {
					expect(result.ack.eventCount).toBe(1)
					expect(result.ack.chainId).toBe(chain.chainId)
				}
			}).pipe(Effect.scoped)
		)

		it.effect("should reject duplicate chain submissions", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: crypto.randomUUID(),
							tag: "OrganizationCreated_v1",
							payload: { name: "Dupe Org" },
							backlinks: { creator: ids.user },
							flatIds: [ids.user],
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				// First submission — succeeds
				const first = yield* client.SubmitBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(first.results[0]._tag).toBe("Ack")

				// Second submission — duplicate
				const second = yield* client.SubmitBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(second.results[0]._tag).toBe("Error")
				if (second.results[0]._tag === "Error") {
					expect(second.results[0].error._tag).toBe("DuplicateChainError")
				}
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("FetchEvent", (it) => {
		it.effect("should fetch an existing event by ID", () =>
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy

				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.FetchEvent({ eventId: ids.user })

				expect(response.tag).toBe("UserAccountCreated_v1")
				expect(response.payload).toEqual({ name: "Alice" })
			}).pipe(Effect.scoped)
		)

		it.effect("should fail with EventNotFoundInRemoteError for missing event", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const result = yield* client
					.FetchEvent({ eventId: crypto.randomUUID() })
					.pipe(Effect.either)

				expect(Either.isLeft(result)).toBe(true)
				if (Either.isLeft(result)) {
					expect(result.left._tag).toBe("EventNotFoundInRemoteError")
				}
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("IsProcessed", (it) => {
		it.effect("should return false for unprocessed chain", () =>
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const result = yield* client.IsProcessed({
					chainId: crypto.randomUUID(),
				})
				expect(result.processed).toBe(false)
			}).pipe(Effect.scoped)
		)

		it.effect("should return true after chain is processed", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				const decodeChain = S.decodeSync(EventChainSchema)
				const chainId = crypto.randomUUID()
				const chain = decodeChain({
					chainId,
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: crypto.randomUUID(),
							tag: "OrganizationCreated_v1",
							payload: { name: "Check Org" },
							backlinks: { creator: ids.user },
							flatIds: [ids.user],
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				// Submit via SyncServer directly (or via RPC — same effect)
				const syncServer = yield* SyncServer
				yield* syncServer.processChain({ chain, clientSequence: 0 })

				// Now check via RPC
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const result = yield* client.IsProcessed({ chainId })
				expect(result.processed).toBe(true)
			}).pipe(Effect.scoped)
		)
	})
})
```

**Step 2: Run tests to verify they pass**

Run: `pnpm --filter graph-eventstore test`
Expected: All tests pass including new `SyncRpc.test.ts`

**Notes:**
- `RpcTest.makeClient` requires `Scope` (hence `Effect.scoped`) and the handler layer in environment
- The `it.layer(makeRpcTestLayer())` provides EventStore + SyncServer + handlers to all tests in the block
- Each test creates its own `RpcTest.makeClient` inside `Effect.scoped` so the client scope is properly managed
- We test the full round-trip: RPC client → handler → SyncServer → EventStore → response
- If `RpcTest.makeClient` needs to be outside `Effect.scoped`, adjust — the key constraint is that `Scope` must be provided

**Step 3: Commit**

```
test(graph-eventstore): add RPC contract tests via RpcTest.makeClient
```

---

## Task 4: Rewrite SyncClient as Autonomous Service

**Files:**
- Rewrite: `packages/graph-eventstore/src/SyncClient.ts`
- Reference (read-only): `packages/graph-eventstore/src/GraphEventStoreClient.ts` — `getPendingLocalEvents`, `markEventsSynced`
- Reference (read-only): `packages/graph-eventstore/src/SyncProtocol.ts` — `ChainAck`, `SyncProtocol.isRetryable`

**Step 1: Read the existing `SyncClient.ts` to understand what's there**

Read: `packages/graph-eventstore/src/SyncClient.ts`

Understand current exports: `SyncClient` (Context.Tag), `SyncClientService`, `Transport`, `SyncTransport`, `SyncClientLive`, `SyncClientConfig`, `TrackedChain`, `SyncStats`, errors.

**Step 2: Rewrite `SyncClient.ts`**

Replace the entire file. The new SyncClient:
- Polls `EventStore.getPendingLocalEvents()` on a schedule
- Converts pending events to wire-format chains
- Submits via `RpcClient` (the `@effect/rpc` typed client)
- Calls `markEventsSynced()` on success
- Tracks metrics in a `Ref<SyncMetrics>`
- Exposes `forceSync` to trigger an immediate cycle

```typescript
/**
 * @module SyncClient
 *
 * Autonomous sync service that polls the EventStore for pending events,
 * submits them to a remote SyncServer via RPC, and marks them as synced.
 *
 * This is a long-running Effect — start it as a fiber and it runs forever.
 * It does not need external triggers; it discovers work by polling the store.
 *
 * @module
 */
import {
	Context,
	Deferred,
	Duration,
	Effect,
	Layer,
	Option,
	Ref,
	Schedule,
	Scope,
	DateTime,
} from "effect"
import { RpcClient } from "@effect/rpc"
import { EventStore, PersistedStorageError } from "./GraphEventStoreClient.js"
import { EventSyncRpcs } from "./SyncRpc.js"
import { SyncProtocol, type ChainAck } from "./SyncProtocol.js"
import type { EventChain as EventChainType } from "./EventChain.js"

// ============================================================================
// Configuration
// ============================================================================

export interface SyncClientConfig {
	/** Max chains per SubmitBatch call (default: 10) */
	readonly batchSize: number
	/** How often to poll for pending events (default: 30s) */
	readonly pollInterval: Duration.DurationInput
	/** Identifies this device in batch submissions */
	readonly deviceId: string
}

export const defaultSyncClientConfig: SyncClientConfig = {
	batchSize: 10,
	pollInterval: Duration.seconds(30),
	deviceId: "unknown",
}

export class SyncClientConfigTag extends Context.Tag(
	"@graph-eventstore/SyncClientConfig"
)<SyncClientConfigTag, SyncClientConfig>() {}

// ============================================================================
// Metrics
// ============================================================================

export interface SyncMetrics {
	readonly pendingCount: number
	readonly lastSyncAt: Option.Option<DateTime.Utc>
	readonly lastErrorAt: Option.Option<DateTime.Utc>
	readonly totalSynced: number
	readonly totalFailed: number
	readonly isRunning: boolean
}

const initialMetrics: SyncMetrics = {
	pendingCount: 0,
	lastSyncAt: Option.none(),
	lastErrorAt: Option.none(),
	totalSynced: 0,
	totalFailed: 0,
	isRunning: false,
}

// ============================================================================
// Service Definition
// ============================================================================

export class SyncClient extends Context.Tag("@graph-eventstore/SyncClient")<
	SyncClient,
	{
		/** Live sync metrics */
		readonly metrics: Ref.Ref<SyncMetrics>
		/** Force an immediate sync cycle */
		readonly forceSync: Effect.Effect<void>
	}
>() {}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Chunks an array into batches of at most `size` elements.
 */
const chunk = <A>(arr: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
	const result: A[][] = []
	for (let i = 0; i < arr.length; i += size) {
		result.push(arr.slice(i, i + size) as A[])
	}
	return result
}

export const SyncClientLive = Layer.scoped(
	SyncClient,
	Effect.gen(function* () {
		const store = yield* EventStore
		const rpcClient = yield* RpcClient.make(EventSyncRpcs)
		const config = yield* Effect.serviceOption(SyncClientConfigTag).pipe(
			Effect.map(Option.getOrElse(() => defaultSyncClientConfig))
		)

		const metrics = yield* Ref.make<SyncMetrics>(initialMetrics)
		const forceTrigger = yield* Deferred.make<void>()

		// ── Single sync cycle ──────────────────────────────────────────
		const runCycle = Effect.gen(function* () {
			const pending = yield* store.getPendingLocalEvents()

			yield* Ref.update(metrics, (m) => ({
				...m,
				pendingCount: pending.length,
				isRunning: true,
			}))

			if (pending.length === 0) {
				yield* Ref.update(metrics, (m) => ({ ...m, isRunning: false }))
				return
			}

			// Group pending events into chains by their chain structure
			// For now, each pending event batch is submitted as-is
			// The EventStore tracks pending events at the event level;
			// we need to reconstruct chains or submit events individually.
			// Since getPendingLocalEvents returns LiveEventNodes, we submit
			// them as a flat batch and let the server handle ordering.

			// TODO: When the EventStore tracks pending chains (not just events),
			// use that. For now, submit all pending events in batches.
			const batches = chunk(pending, config.batchSize)
			let cycleAcked = 0
			let cycleFailed = 0

			for (const batch of batches) {
				const result = yield* rpcClient
					.SubmitBatch({
						chains: batch as any, // TODO: proper chain reconstruction
						deviceId: config.deviceId,
						pendingEventCount: pending.length,
					})
					.pipe(
						Effect.catchAll((e) => {
							// RPC-level error (auth failure, transport)
							return Effect.succeed({
								results: [] as const,
								serverTime: DateTime.unsafeMake(Date.now()),
							})
						})
					)

				// Process results
				const ackedIds: string[] = []
				for (const r of result.results) {
					if (r._tag === "Ack") {
						cycleAcked += r.ack.eventCount
						// Mark the chain's events as synced
						// TODO: map chainId back to event IDs
					} else {
						cycleFailed++
					}
				}

				if (ackedIds.length > 0) {
					yield* store.markEventsSynced(ackedIds)
				}
			}

			const now = yield* DateTime.now
			yield* Ref.update(metrics, (m) => ({
				...m,
				totalSynced: m.totalSynced + cycleAcked,
				totalFailed: m.totalFailed + cycleFailed,
				lastSyncAt: cycleAcked > 0 ? Option.some(now) : m.lastSyncAt,
				lastErrorAt: cycleFailed > 0 ? Option.some(now) : m.lastErrorAt,
				isRunning: false,
			}))
		}).pipe(
			Effect.catchAll((e) =>
				Effect.gen(function* () {
					const now = yield* DateTime.now
					yield* Ref.update(metrics, (m) => ({
						...m,
						lastErrorAt: Option.some(now),
						isRunning: false,
					}))
					yield* Effect.logWarning("Sync cycle failed").pipe(
						Effect.annotateLogs("error", String(e))
					)
				})
			),
			Effect.withSpan("sync_client.cycle")
		)

		// ── Main loop: poll on schedule, wake on force trigger ─────────
		const loop = Effect.gen(function* () {
			// Run one cycle, then wait for either the poll interval or a force trigger
			yield* runCycle

			yield* Effect.race(
				Effect.sleep(config.pollInterval),
				Deferred.await(forceTrigger)
			)

			// Reset the trigger for next iteration
			// Deferred is single-use, so we need a new mechanism
			// Use a simple sleep + interrupt pattern instead
		})

		// Fork the sync loop as a background fiber
		yield* Effect.repeat(runCycle, Schedule.spaced(config.pollInterval)).pipe(
			Effect.interruptible,
			Effect.forkScoped
		)

		return {
			metrics,
			forceSync: runCycle,
		}
	})
)
```

**Notes:**
- The implementation has several `TODO` markers. This is intentional — the chain reconstruction from `LiveEventNode[]` back to wire-format `EventChain[]` requires either:
  (a) The EventStore to track pending chains (not just events), or
  (b) A reconstruction step that groups events by their chain origin
- The core loop structure is right: poll → batch → submit → mark synced → repeat
- `forceSync` runs the cycle immediately rather than going through the worker
- `Effect.forkScoped` ties the loop fiber to the layer's scope — it's cancelled when the layer is released
- `Effect.serviceOption` for config means the client works with defaults if no config is provided

**Step 3: Verify types compile**

Run: `pnpm --filter graph-eventstore exec tsc --noEmit`
Expected: No errors (or only the expected TODO-related issues)

**Step 4: Commit**

```
feat(graph-eventstore): rewrite SyncClient as autonomous polling service
```

---

## Task 5: Test SyncClient Autonomous Loop

**Files:**
- Add to: `packages/graph-eventstore/src/test/SyncRpc.test.ts` (append a new describe block)

**Step 1: Add SyncClient tests**

These tests verify the autonomous poll → submit → markSynced cycle. We use `RpcTest.makeClient` to provide the RPC protocol, and the same SQLite layer for the EventStore.

```typescript
// Add to SyncRpc.test.ts, after the existing describe block

import { SyncClient, SyncClientLive, SyncClientConfigTag } from "../SyncClient.js"

describe("SyncClient — autonomous sync loop", () => {
	const makeSyncClientLayer = () => {
		const sqlLayer = SqliteClient.layer({ filename: ":memory:" })
		const eventStoreLayer = SqliteStoreLayer(testRegistry, {
			tableName: "events",
		}).pipe(Layer.provideMerge(sqlLayer))
		const syncServerLayer = SyncServerLive.pipe(
			Layer.provideMerge(eventStoreLayer)
		)
		const handlersLayer = EventSyncHandlers.pipe(
			Layer.provideMerge(syncServerLayer)
		)
		// SyncClientLive needs: EventStore + RpcClient protocol (via RpcTest)
		// The RpcTest protocol is provided by the handlers layer
		const configLayer = Layer.succeed(SyncClientConfigTag, {
			batchSize: 5,
			pollInterval: Duration.millis(100), // fast for tests
			deviceId: "test-device",
		})
		return SyncClientLive.pipe(
			Layer.provideMerge(handlersLayer),
			Layer.provideMerge(configLayer)
		)
	}

	it.effect("should expose initial metrics", () =>
		Effect.gen(function* () {
			const { metrics } = yield* SyncClient
			const m = yield* Ref.get(metrics)
			expect(m.pendingCount).toBe(0)
			expect(m.totalSynced).toBe(0)
			expect(m.isRunning).toBe(false)
		}).pipe(Effect.provide(makeSyncClientLayer()))
	)

	// Additional tests TBD once chain reconstruction TODO is resolved
})
```

**Notes:**
- Full sync loop testing depends on resolving the chain reconstruction TODO in Task 4
- The initial metrics test validates the SyncClient starts up and provides its service correctly
- More tests can be added once we know how `getPendingLocalEvents` → wire-format chain conversion works

**Step 2: Run tests**

Run: `pnpm --filter graph-eventstore test`
Expected: All tests pass

**Step 3: Commit**

```
test(graph-eventstore): add SyncClient service tests
```

---

## Task 6: Update Exports (`index.ts`)

**Files:**
- Modify: `packages/graph-eventstore/src/index.ts`

**Step 1: Read current exports**

Read: `packages/graph-eventstore/src/index.ts`

Current (from exploration):
```typescript
export * from "./CmdRegistry.js"
export { type CommandDefinition } from "./CommandBuilder.js"
export * from "./EventRegistry.js"
export * from "./LineageEventFilter.js"
export * from "./GraphEventStoreClient.js"
export * from "./GraphEventStoreClientPostgres.js"
export { SqliteStoreLayer, SubscribeNotSupportedError } from "./GraphEventStoreClientSqlite.js"
export { type EventIdBrand, type LiveEventNode, type LiveEventNodeSingle } from "./GraphNode.js"
export * from "./RelationalProjector.js"
export * from "./DraftEventChain.js"
export * from "./SyncProtocol.js"
export { SyncServer, SyncServerLive, SyncGatekeeper } from "./SyncServer.js"
export type { SyncServerService } from "./SyncServer.js"
```

**Step 2: Add new exports**

Add these lines after the existing sync exports:

```typescript
// RPC contract and server handlers
export * from "./SyncRpc.js"
export { EventSyncHandlers } from "./SyncRpcServer.js"

// Sync client (autonomous polling service)
export {
	SyncClient,
	SyncClientLive,
	SyncClientConfigTag,
	type SyncClientConfig,
	type SyncMetrics,
	defaultSyncClientConfig,
} from "./SyncClient.js"
```

**Step 3: Remove old SyncClient exports if any exist**

Check if there are existing `SyncClient` exports from the old implementation. If the old `SyncClient.ts` was not previously exported from `index.ts`, nothing to remove. (From the exploration, `SyncClient` was NOT exported — only `SyncServer`, `SyncServerLive`, `SyncGatekeeper`, `SyncServerService`.)

**Step 4: Verify types compile and tests pass**

Run: `pnpm --filter graph-eventstore exec tsc --noEmit && pnpm --filter graph-eventstore test`
Expected: All pass

**Step 5: Commit**

```
feat(graph-eventstore): export SyncRpc, SyncRpcServer, and rewritten SyncClient
```

---

## Task 7: Clean Up Old Code

**Files:**
- Modify: `packages/graph-eventstore/src/SyncClient.ts` — already rewritten in Task 4
- Check: No other files import the old `Transport`, `SyncTransport`, `TrackedChain` types

**Step 1: Search for old SyncClient imports**

Search the codebase for imports of old types:
```
grep -r "TrackedChain\|SyncTransport\|Transport.*SyncClient" packages/ apps/
```

**Step 2: Remove or update any stale references**

If any consumers import old types, update them to use the new API.

**Step 3: Commit**

```
refactor(graph-eventstore): remove old Transport/TrackedChain abstractions
```

---

## Verification Checklist

After all tasks:

1. `pnpm --filter graph-eventstore exec tsc --noEmit` — no type errors
2. `pnpm --filter graph-eventstore test` — all tests pass
3. New files exist:
   - `packages/graph-eventstore/src/SyncRpc.ts`
   - `packages/graph-eventstore/src/SyncRpcServer.ts`
   - `packages/graph-eventstore/src/test/SyncRpc.test.ts`
4. Rewritten: `packages/graph-eventstore/src/SyncClient.ts`
5. Updated: `packages/graph-eventstore/src/index.ts`
6. Existing `DistributedSync.test.ts` still green (untouched)

---

## Open Questions (for future tasks)

1. **Chain reconstruction**: `EventStore.getPendingLocalEvents()` returns `LiveEventNode[]`, but `SubmitBatch` expects `EventChain[]`. How do we group events back into chains? Options:
   - Add `getPendingChains()` to EventStore that returns wire-format chains
   - Track chain membership at the event level (add `chain_id` column)
   - Reconstruct chains from event backlinks

2. **Retry strategy**: The current SyncClient catches all errors and logs. A proper retry strategy (exponential backoff, per-chain tracking) needs the chain reconstruction resolved first.

3. **Worker execution**: The SyncClient is a plain Effect — running it in a worker is an app-level concern. A future `@routelab/sync-worker-web` package can provide the Web Worker wrapper.
