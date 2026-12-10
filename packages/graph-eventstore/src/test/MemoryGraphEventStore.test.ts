import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"

import type { FetchEventResponse } from "../SyncProtocol.js"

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
// Layer Factory
// ============================================================================

const makeMemoryLayer = () => InMemoryStoreLayer(testRegistry)

/**
 * Runs a test against a FRESH in-memory store, isolated from every other test.
 *
 * With content-addressed IDs, re-seeding identical data across tests converges
 * to the same event IDs — a shared store would silently dedup the second seed.
 * Provisioning a fresh store per test keeps each one hermetic.
 */
const storeTest = (name: string, self: Effect.Effect<void, unknown, EventStore>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeMemoryLayer())))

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
// Tests — Core Operations
// ============================================================================

describe("In-Memory Graph Event Store", () => {
	describe("core operations", () => {
		storeTest(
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

		storeTest(
			"should track sequence numbers",
			Effect.gen(function* () {
				const store = yield* EventStore

				const seqBefore = yield* store.getLatestSequenceNumber

				yield* seedProjectHierarchy // appends 4 events

				const seqAfter = yield* store.getLatestSequenceNumber
				expect(seqAfter - seqBefore).toBe(4)
			})
		)

		storeTest(
			"should getById",
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const store = yield* EventStore

				const node = yield* store.getById(ids.user)
				expect(node.tag).toBe("UserAccountCreated")
				expect(node.payload).toEqual({ name: "Alice" })
			})
		)

		storeTest(
			"should fail getById for missing event",
			Effect.gen(function* () {
				const store = yield* EventStore

				const result = yield* store
					.getById("00000000-0000-0000-0000-000000000000")
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("EventNotFoundError")
				}
			})
		)

		storeTest(
			"should filter by lineage tracesTo",
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const store = yield* EventStore

				// Query zones for a specific TC module — there are none yet
				const zoneFilter = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: {
						TrafficCountsEnabledInProject: [ids.tcModule],
					},
				})
				const zoneCount = yield* store.queryCount([zoneFilter])
				expect(zoneCount).toBe(0)

				// Add a zone
				const zoneChain = DraftEventChain.create(testRegistry).addWithRef("zone", {
					tag: "TrafficCountZoneCreated",
					payload: { name: "Zone A" },
					backlinks: {
						trafficCountModule: ids.tcModule,
						createdBy: ids.user,
					},
				})
				yield* store.append(zoneChain)

				const zoneCountAfter = yield* store.queryCount([zoneFilter])
				expect(zoneCountAfter).toBe(1)
			})
		)

		storeTest(
			"should isolate unrelated lineage trees",
			Effect.gen(function* () {
				const store = yield* EventStore

				// Create two independent hierarchies
				const chain1 = DraftEventChain.create(testRegistry)
					.addWithRef("user1", {
						tag: "UserAccountCreated",
						payload: { name: "User 1" },
						backlinks: {},
					})
					.addWithRef("org1", (ctx) => ({
						tag: "OrganizationCreated",
						payload: { name: "Org 1" },
						backlinks: { creator: ctx.refs.user1 },
					}))

				const chain2 = DraftEventChain.create(testRegistry)
					.addWithRef("user2", {
						tag: "UserAccountCreated",
						payload: { name: "User 2" },
						backlinks: {},
					})
					.addWithRef("org2", (ctx) => ({
						tag: "OrganizationCreated",
						payload: { name: "Org 2" },
						backlinks: { creator: ctx.refs.user2 },
					}))

				const ids1 = yield* store.append(chain1)
				const _ids2 = yield* store.append(chain2)

				// Query orgs that trace to user1
				const filter = makeLineageEventFilter(testRegistry, "OrganizationCreated", {
					tracesTo: {
						UserAccountCreated: [ids1.namedIds.user1],
					},
				})
				const results = yield* (yield* store.queryStream([filter])).pipe(Stream.runCollect)
				expect(results.length).toBe(1)
				expect(results[0].payload).toEqual({ name: "Org 1" })
			})
		)
	})

	// ─── Distributed Sync ──────────────────────────────────────────────

	describe("distributed sync", () => {
		storeTest(
			"should track pending local events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* store.getPendingLocalEvents()
				yield* seedProjectHierarchy

				const pendingAfter = yield* store.getPendingLocalEvents()
				expect(pendingAfter.length - pendingBefore.length).toBe(4)
			})
		)

		storeTest(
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

		storeTest(
			"should insert replicated events",
			Effect.gen(function* () {
				const store = yield* EventStore

				// First seed to get valid IDs for backlinks
				const ids = yield* seedProjectHierarchy

				// Create a replicated event with a reference to existing user
				const now = yield* Effect.map(
					Effect.sync(() => Date.now()),
					(ms) => {
						const dt = new Date(ms)
						return dt.toISOString()
					}
				)

				const replicatedPayload = { name: "Replicated Org" }
				const replicatedBacklinks = { creator: ids.user }
				// Content-addressed: the id IS the hash of the event's content.
				const replicatedEvent: FetchEventResponse = {
					id: toWireEventId(
						hashEvent({
							tag: "OrganizationCreated",
							payload: replicatedPayload,
							occurredAt: DateTime.makeUnsafe(now),
							backlinks: replicatedBacklinks,
						})
					),
					tag: "OrganizationCreated",
					payload: replicatedPayload,
					occurredAt: DateTime.makeUnsafe(now),
					persistedAt: DateTime.makeUnsafe(now),
					backlinks: replicatedBacklinks as any,
				}

				yield* store.insertReplicatedEvent(replicatedEvent)

				// Should be queryable
				const node = yield* store.getById(replicatedEvent.id)
				expect(node.tag).toBe("OrganizationCreated")
			})
		)
	})

	// ─── Optimistic Lock ───────────────────────────────────────────────

	describe("optimistic concurrency", () => {
		storeTest(
			"should detect optimistic lock conflicts",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				// Capture context
				const orgFilter = makeLineageEventFilter(testRegistry, "OrganizationCreated")
				const context = yield* store.captureContext({ orgs: orgFilter })

				// Append a conflicting event (org created after context capture)
				const conflictChain = DraftEventChain.create(testRegistry).addWithRef("newOrg", {
					tag: "OrganizationCreated",
					payload: { name: "Concurrent Org" },
					backlinks: { creator: ids.user },
				})
				yield* store.append(conflictChain)

				// Now try to append with the stale context
				const staleChain = DraftEventChain.create(testRegistry).addWithRef("anotherOrg", {
					tag: "OrganizationCreated",
					payload: { name: "Stale Org" },
					backlinks: { creator: ids.user },
				})

				const result = yield* store
					.append(staleChain, { validatedAgainst: context as any })
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("OptimisticLockError")
				}
			})
		)
	})
})

describeQueryWindowContract("in-memory store", (registry) => InMemoryStoreLayer(registry))

describeSubscribeContract("in-memory store", (registry) => InMemoryStoreLayer(registry))

describeAdvisoryReadContract("in-memory store", (registry) => InMemoryStoreLayer(registry))

describeIdsReadContract("in-memory store", (registry) => InMemoryStoreLayer(registry), {
	contexts: true,
})

describeEncodedReadContract("in-memory store", (registry) => InMemoryStoreLayer(registry), {
	sequences: true,
})

describeLocalOnlyContract("in-memory store", InMemoryStoreLayer, { parking: false })

describeDeleteContract("in-memory store", InMemoryStoreLayer)
