import { RpcTest } from "effect/rpc"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventChainSchema } from "../EventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { EventSyncRpcs } from "../SyncRpc.js"
import { AuthorizationError } from "../SyncProtocol.js"
import { CurrentUser, CurrentUserTag, SyncAuthMiddleware } from "../SyncRpcMiddleware.js"
import { EventSyncHandlers } from "../SyncRpcServer.js"
import { type SyncCallerGate, SyncGatekeeper, SyncServer, SyncServerLive } from "../SyncServer.js"

// ============================================================================
// Test Registry — same as DistributedSync.test.ts
// ============================================================================

const testRegistry = new EventRegistry()
	.defineGroups({
		Identity: { label: "Identity", description: "" },
		ProjectManagement: { label: "Project Management", description: "" },
		TrafficCounts: { label: "Traffic Counts", description: "" },
	})
	.add("UserAccountCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("OrganizationCreated", {
		group: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: { creator: "UserAccountCreated" },
	})
	.add("ProjectCreated", {
		group: "ProjectManagement",
		payload: S.Struct({ name: S.String }),
		backlinks: {
			organization: "OrganizationCreated",
			createdBy: "UserAccountCreated",
		},
	})
	.add("TrafficCountsEnabledInProject", {
		group: "TrafficCounts",
		payload: S.Struct({}),
		backlinks: {
			project: "ProjectCreated",
			enabledBy: "UserAccountCreated",
		},
	})
	.add("TrafficCountZoneCreated", {
		group: "TrafficCounts",
		payload: S.Struct({ name: S.String }),
		backlinks: {
			trafficCountModule: "TrafficCountsEnabledInProject",
			createdBy: "UserAccountCreated",
		},
	})

// ============================================================================
// Layer Factories
// ============================================================================

/**
 * Creates a layer providing EventStore + SyncServer + RPC handlers,
 * all backed by a fresh in-memory SQLite database.
 */
/**
 * Stub SyncAuthMiddleware that always returns a test user.
 * In production this extracts identity from JWT headers.
 */
const TestAuthMiddleware = Layer.succeed(SyncAuthMiddleware, (effect, _options) =>
	Effect.provideService(
		effect,
		CurrentUserTag,
		new CurrentUser({ sub: "test-user-id", email: "test@example.com" })
	)
)

const makeRpcTestLayer = () => {
	const eventStoreLayer = InMemoryStoreLayer(testRegistry)
	const syncServerLayer = SyncServerLive.pipe(Layer.provideMerge(eventStoreLayer))
	return EventSyncHandlers.pipe(
		Layer.provideMerge(syncServerLayer),
		Layer.provideMerge(TestAuthMiddleware)
	)
}

// ============================================================================
// Helpers
// ============================================================================

const seedProjectHierarchy = Effect.gen(function* () {
	const store = yield* EventStore

	const chain = DraftEventChain.create(testRegistry)
		.addWithRef("user", {
			tag: "UserAccountCreated",
			payload: { name: "Alice" },
			backlinks: {},
		})
		.addWithRef("org", (ctx) => ({
			tag: "OrganizationCreated",
			payload: { name: "Transport for Cairo" },
			backlinks: { creator: ctx.refs.user },
		}))
		.addWithRef("project", (ctx) => ({
			tag: "ProjectCreated",
			payload: { name: "Cairo Metro Study" },
			backlinks: {
				organization: ctx.refs.org,
				createdBy: ctx.refs.user,
			},
		}))
		.addWithRef("tcModule", (ctx) => ({
			tag: "TrafficCountsEnabledInProject",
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
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | AuthorizationErr...
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				const orgEventId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "RPC Test Org" },
						occurredAt: now,
						backlinks: { creator: ids.user },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: orgEventId,
							tag: "OrganizationCreated",
							payload: { name: "RPC Test Org" },
							backlinks: { creator: ids.user },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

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
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | AuthorizationErr...
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				const dupeEventId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "Dupe Org" },
						occurredAt: now,
						backlinks: { creator: ids.user },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: dupeEventId,
							tag: "OrganizationCreated",
							payload: { name: "Dupe Org" },
							backlinks: { creator: ids.user },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				// First submission succeeds
				const first = yield* client.SubmitBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(first.results[0]._tag).toBe("Ack")

				// Second submission returns duplicate error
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
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | EventNotFoundInR...
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy

				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.FetchEvent({
					eventId: toWireEventId(ids.user),
				})

				expect(response.tag).toBe("UserAccountCreated")
				expect(response.payload).toEqual({ name: "Alice" })
			}).pipe(Effect.scoped)
		)

		it.effect("should fail with EventNotFoundInRemoteError for missing event", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, never, SyncAuthMiddleware | Handler<"SubmitBatch"> | Handler<"FetchEvent"> | H...
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				// A validly-shaped content address that was never appended.
				const missingId = toWireEventId(
					hashEvent({
						tag: "UserAccountCreated",
						payload: { name: "Nonexistent" },
						occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
						backlinks: {},
					})
				)
				const result = yield* client.FetchEvent({ eventId: missingId }).pipe(Effect.result)

				expect(Result.isFailure(result)).toBe(true)
				if (Result.isFailure(result)) {
					expect(result.failure._tag).toBe("EventNotFoundInRemoteError")
				}
			}).pipe(Effect.scoped)
		)
	})

	it.layer(makeRpcTestLayer())("IsProcessed", (it) => {
		it.effect("should return false for unprocessed chain", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, never, SyncAuthMiddleware | Handler<"SubmitBatch"> | Handler<"FetchEvent"> | H...
			Effect.gen(function* () {
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const result = yield* client.IsProcessed({
					chainId: crypto.randomUUID(),
				})
				expect(result.processed).toBe(false)
			}).pipe(Effect.scoped)
		)

		it.effect("should return true after chain is processed", () =>
			// @ts-expect-error TS2322: Type 'Effect<void, OptimisticLockError | GraphStoreError | ChainExecutionError | SyncError, Event...
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				const checkEventId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "Check Org" },
						occurredAt: now,
						backlinks: { creator: ids.user },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chainId = crypto.randomUUID()
				const chain = decodeChain({
					chainId,
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: checkEventId,
							tag: "OrganizationCreated",
							payload: { name: "Check Org" },
							backlinks: { creator: ids.user },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				// Submit via SyncServer directly
				const syncServer = yield* SyncServer
				yield* syncServer.processChain({ chain, clientSequence: 0 })

				// Check via RPC
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const result = yield* client.IsProcessed({ chainId })
				expect(result.processed).toBe(true)
			}).pipe(Effect.scoped)
		)
	})
})

// ============================================================================
// Gatekeeper wiring: the handlers ask the application's SyncGatekeeper
// ============================================================================

/**
 * A stand-in for the application's policy: it refuses chains whose events are
 * named "Forbidden…", hides projects from reads, and records which caller
 * each gate was made for.
 */
const gatedCallers: Array<string> = []
const TestGatekeeper = Layer.succeed(SyncGatekeeper, {
	forCaller: (caller) =>
		Effect.sync(() => {
			gatedCallers.push(caller.sub)
			return {
				authorizeChain: (chain) =>
					chain.events.some((event) =>
						String((event.payload as { name?: unknown }).name ?? "").startsWith("Forbidden")
					)
						? Effect.fail(new AuthorizationError({ reason: "forbidden in this test" }))
						: Effect.void,
				canRead: (nodes) => Effect.succeed(nodes.map((node) => node.tag !== "ProjectCreated")),
			} satisfies SyncCallerGate
		}),
})

const makeGatedRpcTestLayer = () => {
	const eventStoreLayer = InMemoryStoreLayer(testRegistry)
	// Fresh: `it.layer` shares one memo map across the file, so the other
	// blocks already built the module-level layers, against their own store
	// and without a gate.
	const syncServerLayer = Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(eventStoreLayer))
	return Layer.fresh(EventSyncHandlers).pipe(
		Layer.provideMerge(TestGatekeeper),
		Layer.provideMerge(syncServerLayer),
		Layer.provideMerge(TestAuthMiddleware)
	)
}

const orgChain = (creator: string, name: string, now: DateTime.Utc) =>
	S.decodeSync(EventChainSchema)({
		chainId: crypto.randomUUID(),
		deviceId: "test-device",
		createdAt: DateTime.formatIso(now),
		events: [
			{
				id: toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name },
						occurredAt: now,
						backlinks: { creator },
					})
				),
				tag: "OrganizationCreated",
				payload: { name },
				backlinks: { creator },
				occurredAt: DateTime.formatIso(now),
			},
		],
	})

describe("EventSyncRpcs — with a SyncGatekeeper", () => {
	it.layer(makeGatedRpcTestLayer())("authorization", (it) => {
		it.effect("refuses the chains the gate refuses, for the authenticated caller", () =>
			// @ts-expect-error TS2322: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const now = yield* DateTime.now
				const client = yield* RpcTest.makeClient(EventSyncRpcs)
				const response = yield* client.SubmitBatch({
					chains: [
						orgChain(ids.user, "Allowed Org", now),
						orgChain(ids.user, "Forbidden Org", now),
					],
					deviceId: "test-device",
				})
				expect(response.results.map((result) => result._tag)).toEqual(["Ack", "Error"])
				const refused = response.results[1]
				if (refused?._tag === "Error") expect(refused.error._tag).toBe("AuthorizationError")
				expect(gatedCallers).toContain("test-user-id")
			}).pipe(Effect.scoped)
		)

		it.effect("answers an unreadable event as not found, and drops it from pages", () =>
			// @ts-expect-error TS2719: RpcTest's client needs ForClient<SyncAuthMiddleware>, as in the tests above
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const client = yield* RpcTest.makeClient(EventSyncRpcs)

				const user = yield* client.FetchEvent({ eventId: toWireEventId(ids.user) })
				expect(user.tag).toBe("UserAccountCreated")
				const project = yield* client
					.FetchEvent({ eventId: toWireEventId(ids.project) })
					.pipe(Effect.flip)
				expect(project._tag).toBe("EventNotFoundInRemoteError")

				const page = yield* client.FetchByFilter({
					filters: [{ eventTag: "ProjectCreated", payloadPredicate: true, tracesTo: {} }],
					limit: 10,
				})
				expect(page.events).toEqual([])
			}).pipe(Effect.scoped)
		)
	})
})
