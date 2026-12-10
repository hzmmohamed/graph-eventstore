import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, Layer, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventChainSchema } from "../EventChain.js"
import { hashCanonical, hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"
import { SyncProtocol } from "../SyncProtocol.js"

import type { FetchEventResponse } from "../SyncProtocol.js"

// ============================================================================
// Test Registry — subset of RouteLab domain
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
// Layer Factories — each call creates a fresh in-memory SQLite store
// ============================================================================

/**
 * Creates a layer providing both EventStore and SyncServer backed by a fresh
 * in-memory store. Each call yields an isolated store — cross-store tests call
 * this once per node to get independent "devices". The tableName argument is
 * retained only to label a node; the memory store needs no table.
 *
 * SyncServerLive is provided the same eventStoreLayer instance so the test and
 * the SyncServer share the exact same store.
 */
const makeNodeLayer = (_node: string = "events") => {
	const eventStoreLayer = InMemoryStoreLayer(testRegistry)
	// `fresh`: v4 memoizes a layer already built by an enclosing provide, and
	// `SyncServerLive` is one module-level value; each node must get its own
	// server over its own store.
	return Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(eventStoreLayer))
}

/**
 * Runs a test against a FRESH node (EventStore + SyncServer), isolated from
 * every other test. Content-addressed IDs converge across identical seeds, so a
 * shared store would silently dedup — each test gets its own store instead.
 */
const nodeTest = (name: string, self: Effect.Effect<void, unknown, EventStore | SyncServer>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeNodeLayer())))

// ============================================================================
// Helpers
// ============================================================================

/**
 * Seeds a store with a base project hierarchy:
 * User → Organization → Project → TrafficCountModule
 *
 * Returns the named IDs for referencing in subsequent chains.
 */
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

//============================================================================
// Tests
// ============================================================================

describe("Distributed Sync — In-Memory Stores", () => {
	// ─── Basic Store Operations ───────────────────────────────────────

	describe("single store basics", () => {
		nodeTest(
			"should append and query events",
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const store = yield* EventStore

				const filter = makeLineageEventFilter(testRegistry, "ProjectCreated", {
					tracesTo: { OrganizationCreated: [ids.org] },
				})
				const stream = yield* store.queryStream([filter])
				const results = yield* stream.pipe(Stream.runCollect)
				expect(results.length).toBe(1)
			})
		)

		nodeTest(
			"should track pending local events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* store.getPendingLocalEvents()
				yield* seedProjectHierarchy

				const pendingAfter = yield* store.getPendingLocalEvents()
				// seedProjectHierarchy adds 4 events, all should be pending
				expect(pendingAfter.length - pendingBefore.length).toBe(4)
			})
		)

		nodeTest(
			"should mark events as synced",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* store.getPendingLocalEvents()
				const ids = yield* seedProjectHierarchy

				yield* store.markEventsSynced([ids.user, ids.org])

				const pendingAfter = yield* store.getPendingLocalEvents()
				// 4 new events minus 2 synced = net +2 pending
				expect(pendingAfter.length - pendingBefore.length).toBe(2)
			})
		)
	})

	// ─── SyncServer — FetchEvent ──────────────────────────────────────

	describe("SyncServer fetchEvent", () => {
		nodeTest(
			"should fetch an existing event",
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const syncServer = yield* SyncServer

				const response = yield* syncServer.fetchEvent({
					eventId: toWireEventId(ids.project),
				})

				expect(response.id).toBe(ids.project)
				expect(response.tag).toBe("ProjectCreated")
				expect(response.payload).toEqual({ name: "Cairo Metro Study" })
				expect(response.backlinks).toHaveProperty("organization")
				expect(response.backlinks).toHaveProperty("createdBy")
			})
		)

		nodeTest(
			"should fail with EventNotFoundInRemoteError for missing event",
			Effect.gen(function* () {
				const syncServer = yield* SyncServer

				// A validly-shaped content address that was never appended.
				const missingId = toWireEventId(
					hashEvent({
						tag: "UserAccountCreated",
						payload: { name: "Nonexistent" },
						occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
						backlinks: {},
					})
				)
				const result = yield* syncServer.fetchEvent({ eventId: missingId }).pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("EventNotFoundInRemoteError")
				}
			})
		)
	})

	// ─── Replication: Store A → Store B ───────────────────────────────

	describe("cross-store replication", () => {
		// We need two isolated stores. Since it.layer scopes one layer,
		// we manually provide layers within each test.

		nodeTest(
			"should replicate events from store A to store B via SyncServer",
			Effect.gen(function* () {
				// ── Store A: create events ──
				const storeALayer = makeNodeLayer("store_a")

				const idsAndResponses = yield* Effect.gen(function* () {
					const ids = yield* seedProjectHierarchy
					const syncServer = yield* SyncServer

					// Fetch all events as wire-format responses
					const userResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.user),
					})
					const orgResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.org),
					})
					const projectResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.project),
					})

					return { ids, responses: [userResp, orgResp, projectResp] }
				}).pipe(Effect.provide(storeALayer))

				// ── Store B: replicate events ──
				const storeBLayer = makeNodeLayer("store_b")

				yield* Effect.gen(function* () {
					const store = yield* EventStore

					// Insert replicated events in dependency order
					for (const resp of idsAndResponses.responses) {
						yield* store.insertReplicatedEvent(resp)
					}

					// Verify: store B can now retrieve these events
					const projectNode = yield* store.getById(idsAndResponses.ids.project)
					expect(projectNode.tag).toBe("ProjectCreated")
					expect(projectNode.payload).toEqual({
						name: "Cairo Metro Study",
					})

					// Verify: replicated events are NOT in pending
					const pending = yield* store.getPendingLocalEvents()
					expect(pending.length).toBe(0)
				}).pipe(Effect.provide(storeBLayer))
			})
		)

		nodeTest(
			"should allow store B to create local events referencing replicated events from store A",
			Effect.gen(function* () {
				// ── Store A: seed hierarchy ──
				const storeALayer = makeNodeLayer("store_a")

				const remoteResponses = yield* Effect.gen(function* () {
					const ids = yield* seedProjectHierarchy
					const syncServer = yield* SyncServer

					// Fetch the events store B will need as parents
					const userResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.user),
					})
					const orgResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.org),
					})
					const projectResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.project),
					})
					const tcModuleResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.tcModule),
					})

					return {
						ids,
						responses: [userResp, orgResp, projectResp, tcModuleResp],
					}
				}).pipe(Effect.provide(storeALayer))

				// ── Store B: replicate parents, then create local zone ──
				const storeBLayer = makeNodeLayer("store_b")

				yield* Effect.gen(function* () {
					const store = yield* EventStore

					// Replicate parent events from store A
					for (const resp of remoteResponses.responses) {
						yield* store.insertReplicatedEvent(resp)
					}

					// Create a local zone referencing the replicated tcModule and user
					const zoneChain = DraftEventChain.create(testRegistry)
						.addWithRef("zone", (ctx) => ({
							tag: "TrafficCountZoneCreated",
							payload: { name: "Downtown Zone" },
							backlinks: {
								trafficCountModule: ctx.input("tcModule", "TrafficCountsEnabledInProject"),
								createdBy: ctx.input("user", "UserAccountCreated"),
							},
						}))
						.provide({
							tcModule: remoteResponses.ids.tcModule as any,
							user: remoteResponses.ids.user as any,
						})

					const result = yield* store.append(zoneChain)
					expect(result.namedIds.zone).toBeDefined()

					// The zone should be in pending (local, unsynced)
					const pending = yield* store.getPendingLocalEvents()
					expect(pending.length).toBe(1)
					expect(pending[0].tag).toBe("TrafficCountZoneCreated")

					// Verify lineage: zone traces to tcModule
					const filter = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
						tracesTo: {
							TrafficCountsEnabledInProject: [remoteResponses.ids.tcModule],
						},
					})
					const stream = yield* store.queryStream([filter])
					const results = yield* stream.pipe(Stream.runCollect)
					expect(results.length).toBe(1)
				}).pipe(Effect.provide(storeBLayer))
			})
		)

		nodeTest(
			"should support bidirectional sync between two stores",
			Effect.gen(function* () {
				// Build the layers once so the same in-memory DB persists across provide calls
				const storeALayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("store_a")))
				const storeBLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("store_b")))

				// ── Step 1: Store A creates user + org ──
				const storeAIds = yield* Effect.gen(function* () {
					const store = yield* EventStore

					const chain = DraftEventChain.create(testRegistry)
						.addWithRef("user", {
							tag: "UserAccountCreated",
							payload: { name: "Alice" },
							backlinks: {},
						})
						.addWithRef("org", (ctx) => ({
							tag: "OrganizationCreated",
							payload: { name: "TfC" },
							backlinks: { creator: ctx.refs.user },
						}))

					const result = yield* store.append(chain)
					return result.namedIds
				}).pipe(Effect.provide(storeALayer))

				// ── Step 2: Replicate store A → store B ──
				const storeAResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const userResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeAIds.user),
					})
					const orgResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeAIds.org),
					})
					return [userResp, orgResp]
				}).pipe(Effect.provide(storeALayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					for (const resp of storeAResponses) {
						yield* store.insertReplicatedEvent(resp)
					}
				}).pipe(Effect.provide(storeBLayer))

				// ── Step 3: Store B creates a project referencing replicated org ──
				const storeBProjectId = yield* Effect.gen(function* () {
					const store = yield* EventStore

					const chain = DraftEventChain.create(testRegistry)
						.addWithRef("project", (ctx) => ({
							tag: "ProjectCreated",
							payload: { name: "Alexandria Study" },
							backlinks: {
								organization: ctx.input("org", "OrganizationCreated"),
								createdBy: ctx.input("user", "UserAccountCreated"),
							},
						}))
						.provide({
							org: storeAIds.org as any,
							user: storeAIds.user as any,
						})

					const result = yield* store.append(chain)
					return result.namedIds.project
				}).pipe(Effect.provide(storeBLayer))

				// ── Step 4: Replicate store B project → store A ──
				const storeBProjectResp = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					return yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeBProjectId),
					})
				}).pipe(Effect.provide(storeBLayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					yield* store.insertReplicatedEvent(storeBProjectResp)

					// Store A should now see the project from store B
					const projectNode = yield* store.getById(storeBProjectId)
					expect(projectNode.tag).toBe("ProjectCreated")
					expect(projectNode.payload).toEqual({
						name: "Alexandria Study",
					})

					// Verify lineage works across stores:
					// project traces to org (local in store A)
					const filter = makeLineageEventFilter(testRegistry, "ProjectCreated", {
						tracesTo: {
							OrganizationCreated: [storeAIds.org],
						},
					})
					const stream = yield* store.queryStream([filter])
					const results = yield* stream.pipe(Stream.runCollect)
					expect(results.length).toBe(1)
				}).pipe(Effect.provide(storeALayer))
			}).pipe(Effect.scoped)
		)
	})

	// ─── SyncServer — Batch Processing via EventChain ─────────────────

	describe("SyncServer batch processing", () => {
		nodeTest(
			"should process a batch of chains via SyncServer.processBatch",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				// First create a user so chains can reference it
				const userChain = DraftEventChain.create(testRegistry).addWithRef("user", {
					tag: "UserAccountCreated",
					payload: { name: "Bob" },
					backlinks: {},
				})
				const userResult = yield* store.append(userChain)
				const userId = userResult.namedIds.user

				// Submit a batch: org chain that references the user
				const now = yield* DateTime.now

				const orgEventId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "Batch Org" },
						occurredAt: now,
						backlinks: { creator: userId },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const orgChain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: orgEventId,
							tag: "OrganizationCreated",
							payload: { name: "Batch Org" },
							backlinks: { creator: userId },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const results = yield* syncServer.processBatch({
					chains: [orgChain],
					deviceId: "test-device",
				})

				expect(results.length).toBe(1)
				const result = results[0]
				expect(Result.isSuccess(result)).toBe(true)
				if (Result.isSuccess(result)) {
					expect(result.success.eventCount).toBe(1)
				}
			})
		)

		nodeTest(
			"should reject an event whose id is not the hash of what was sent",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				const userResult = yield* store.append(
					DraftEventChain.create(testRegistry).addWithRef("user", {
						tag: "UserAccountCreated",
						payload: { name: "Dana" },
						backlinks: {},
					})
				)
				const userId = userResult.namedIds.user

				// The production shape: hashed over an x.5 ms instant, sent as the
				// whole ms the wire carries. Built the old way (fraction included) so
				// the id is what a pre-fix device minted.
				const base = Date.UTC(2026, 9, 5, 9, 24, 42, 824)
				const legacyId = hashCanonical({
					tag: "OrganizationCreated",
					payload: { name: "Forged Org" },
					occurredAt: base + 0.5,
					backlinks: { creator: userId },
				})

				const chain = S.decodeSync(EventChainSchema)({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: new Date(base).toISOString(),
					events: [
						{
							id: legacyId,
							tag: "OrganizationCreated",
							payload: { name: "Forged Org" },
							backlinks: { creator: userId },
							occurredAt: new Date(base).toISOString(),
						},
					],
				})

				const [result] = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})

				expect(Result.isFailure(result!)).toBe(true)
				if (Result.isFailure(result!)) {
					expect(result.failure._tag).toBe("ChainValidationError")
				}
				// …and nothing was stored.
				const stored = yield* store.getById(legacyId as never).pipe(Effect.option)
				expect(stored._tag).toBe("None")
			})
		)

		nodeTest(
			"should reject duplicate chain submissions",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				const userChain = DraftEventChain.create(testRegistry).addWithRef("user", {
					tag: "UserAccountCreated",
					payload: { name: "Carol" },
					backlinks: {},
				})
				const userResult = yield* store.append(userChain)
				const userId = userResult.namedIds.user

				const now = yield* DateTime.now

				const chainId = crypto.randomUUID()
				const dupEventId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "Dup Org" },
						occurredAt: now,
						backlinks: { creator: userId },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId,
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: dupEventId,
							tag: "OrganizationCreated",
							payload: { name: "Dup Org" },
							backlinks: { creator: userId },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				// First submission succeeds
				const first = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(Result.isSuccess(first[0])).toBe(true)

				// Second submission with same chainId should be rejected
				const result = yield* syncServer
					.processChain({
						chain,
						clientSequence: 0,
					})
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("DuplicateChainError")
				}
			})
		)

		nodeTest(
			"rejects a backlink naming a real event of the wrong tag — final, not retryable (2026-11-08 incident)",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer
				const ids = yield* seedProjectHierarchy

				const now = yield* DateTime.now
				// `trafficCountModule` declares target `TrafficCountsEnabledInProject`;
				// this wire event points it at `ids.project` instead — a real id
				// (`ProjectCreated`), the wrong tag. Content-addressed, so it is a
				// valid id for SOME event; the registry says not for this backlink.
				const zoneEventId = toWireEventId(
					hashEvent({
						tag: "TrafficCountZoneCreated",
						payload: { name: "Wrong Module" },
						occurredAt: now,
						backlinks: { trafficCountModule: ids.project, createdBy: ids.user },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: zoneEventId,
							tag: "TrafficCountZoneCreated",
							payload: { name: "Wrong Module" },
							backlinks: { trafficCountModule: ids.project, createdBy: ids.user },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const [result] = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})

				expect(Result.isFailure(result!)).toBe(true)
				if (Result.isFailure(result!)) {
					expect(result.failure._tag).toBe("BacklinkTagMismatchError")
					if (result.failure._tag === "BacklinkTagMismatchError") {
						expect(result.failure.backlinkKey).toBe("trafficCountModule")
						expect(result.failure.actualTag).toBe("ProjectCreated")
						expect(result.failure.expectedTags).toEqual(["TrafficCountsEnabledInProject"])
					}
					// Final like ChainValidationError/MissingParentError — retrying
					// this chain forever would be the exact bug class 2026-11-08 was.
					expect(SyncProtocol.isRetryable(result.failure)).toBe(false)
				}
				// …and nothing was stored.
				const stored = yield* store.getById(zoneEventId as never).pipe(Effect.option)
				expect(stored._tag).toBe("None")
			})
		)
	})

	// ─── QueryCount ───────────────────────────────────────────────────

	describe("queryCount", () => {
		nodeTest(
			"should count events matching filters",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				const filter = makeLineageEventFilter(testRegistry, "TrafficCountsEnabledInProject", {
					tracesTo: { ProjectCreated: [ids.project] },
				})
				const count = yield* store.queryCount([filter])
				expect(count).toBe(1)
			})
		)

		nodeTest(
			"should return 0 for no matches",
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* seedProjectHierarchy

				const filter = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: {},
				})
				const count = yield* store.queryCount([filter])
				expect(count).toBe(0)
			})
		)
	})

	// ─── Multi-Store Full Sync Scenario ───────────────────────────────

	describe("full sync scenario: edge → central → edge", () => {
		nodeTest(
			"edge store creates events, syncs to central, second edge replicates from central",
			Effect.gen(function* () {
				// Build the layers once so the same in-memory DB persists across provide calls
				const edgeALayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("edge_a")))
				const centralLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("central")))
				const edgeBLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("edge_b")))

				// ── Edge A: field researcher creates survey data ──
				const edgeAIds = yield* Effect.gen(function* () {
					return yield* seedProjectHierarchy
				}).pipe(Effect.provide(edgeALayer))

				// ── Edge A → Central: replicate all events ──
				const edgeAResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const responses: FetchEventResponse[] = []
					for (const id of [edgeAIds.user, edgeAIds.org, edgeAIds.project, edgeAIds.tcModule]) {
						responses.push(yield* syncServer.fetchEvent({ eventId: toWireEventId(id) }))
					}
					return responses
				}).pipe(Effect.provide(edgeALayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					for (const resp of edgeAResponses) {
						yield* store.insertReplicatedEvent(resp)
					}

					// Central now has all 4 events
					const seqNum = yield* store.getLatestSequenceNumber
					expect(seqNum).toBe(4)
				}).pipe(Effect.provide(centralLayer))

				// ── Central → Edge B: replicate subset (user + org only) ──
				const centralResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const userResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(edgeAIds.user),
					})
					const orgResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(edgeAIds.org),
					})
					return [userResp, orgResp]
				}).pipe(Effect.provide(centralLayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore

					for (const resp of centralResponses) {
						yield* store.insertReplicatedEvent(resp)
					}

					// Edge B has 2 replicated events
					const seqNum = yield* store.getLatestSequenceNumber
					expect(seqNum).toBe(2)

					// Edge B can query the org
					const orgNode = yield* store.getById(edgeAIds.org)
					expect(orgNode.tag).toBe("OrganizationCreated")
					expect(orgNode.payload).toEqual({
						name: "Transport for Cairo",
					})

					// Edge B has no pending local events
					const pending = yield* store.getPendingLocalEvents()
					expect(pending.length).toBe(0)
				}).pipe(Effect.provide(edgeBLayer))
			}).pipe(Effect.scoped)
		)
	})

	// ─── Idempotent Replication ───────────────────────────────────────

	describe("idempotent replication", () => {
		nodeTest(
			"should not duplicate events when replicated twice",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				const ids = yield* seedProjectHierarchy
				const response = yield* syncServer.fetchEvent({
					eventId: toWireEventId(ids.user),
				})

				// Simulate replicating to self (INSERT OR IGNORE)
				yield* store.insertReplicatedEvent(response)
				yield* store.insertReplicatedEvent(response)

				// Should still have original 4 + 1 replicated = 5
				// (the replicated one has same ID, so INSERT OR IGNORE
				// means it was inserted once or ignored)
				const filter = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })
				const count = yield* store.queryCount([filter])
				// Original user + replicated attempt (same ID → still 1)
				expect(count).toBe(1)
			})
		)
	})
})
