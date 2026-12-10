import { describe, expect, it } from "@effect/vitest"
import {
	Cause,
	Chunk,
	DateTime,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Schema as S,
	Scope,
	Stream,
} from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { filterMatcher } from "../FilterMatch.js"
import { KVStoreLayer } from "../GraphEventStoreClientKV.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { ListenableKeyValueStore } from "../ListenableKeyValueStore.js"
import { makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"

import { Fetcher } from "../SyncClient.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"

import type { make as makeKVEventStore } from "../GraphEventStoreClientKV.js"
import type { LineageEventFilter } from "../LineageEventFilter.js"
import type { ListenableKV } from "../ListenableKeyValueStore.js"
import type { FetchEventResponse } from "../SyncProtocol.js"

// ============================================================================
// Test Registry — mirrors MemoryGraphEventStore.test.ts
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
// Layer factory — fresh KV per test unless a shared one is passed
// ============================================================================

const makeKVLayer = (kv?: ListenableKV) =>
	KVStoreLayer(testRegistry, { kv: kv ?? makeMemoryListenableKV() })
		.pipe
		// PseudoRandom mirrors React Native: Hermes has no `global.crypto`.
		()

const storeTest = (name: string, self: Effect.Effect<void, unknown, EventStore>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeKVLayer())))

// ============================================================================
// Helpers
// ============================================================================

const projectHierarchyChain = () =>
	DraftEventChain.create(testRegistry)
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

const seedProjectHierarchy = Effect.gen(function* () {
	const store = yield* EventStore
	const result = yield* store.append(projectHierarchyChain())
	return result.namedIds
})

// ============================================================================
// Write path
// ============================================================================

describe("KV Graph Event Store", () => {
	describe("append & getById", () => {
		storeTest(
			"appends a chain and getById returns decoded nodes",
			Effect.gen(function* () {
				const ids = yield* seedProjectHierarchy
				const store = yield* EventStore

				const org = yield* store.getById(ids.org)
				expect(org.tag).toBe("OrganizationCreated")
				expect(org.payload).toEqual({ name: "Transport for Cairo" })
				expect(org.immediateBacklinkIds).toEqual({ creator: ids.user })
				expect(org.ancestorClosure).toContain(ids.user)

				const tcModule = yield* store.getById(ids.tcModule)
				// flat ancestors are transitive: module → project → org → user
				expect(tcModule.ancestorClosure).toEqual(
					expect.arrayContaining([ids.project, ids.org, ids.user])
				)
			})
		)

		storeTest(
			"getById fails with EventNotFoundError for an unknown id",
			Effect.gen(function* () {
				const store = yield* EventStore
				const result = yield* store.getById("bunknownid").pipe(Effect.flip)
				expect(result._tag).toBe("EventNotFoundError")
			})
		)

		storeTest(
			"re-appending an identical chain converges: same ids, nothing inserted",
			Effect.gen(function* () {
				const store = yield* EventStore
				const at = DateTime.makeUnsafe(Date.UTC(2026, 0, 1))

				const pinned = () =>
					DraftEventChain.create(testRegistry)
						.addWithRef("user", {
							tag: "UserAccountCreated",
							payload: { name: "Pinned" },
							backlinks: {},
							occurredAt: at,
						})
						.addWithRef("org", (ctx) => ({
							tag: "OrganizationCreated",
							payload: { name: "Pinned Org" },
							backlinks: { creator: ctx.refs.user },
							occurredAt: at,
						}))

				const first = yield* store.append(pinned())
				expect(first.insertedIds).toHaveLength(2)

				const second = yield* store.append(pinned())
				expect(second.ids).toEqual(first.ids)
				expect(second.namedIds).toEqual(first.namedIds)
				expect(second.insertedIds).toHaveLength(0)
			})
		)

		storeTest(
			"append fails with MissingCausalParent for an absent external parent",
			Effect.gen(function* () {
				const store = yield* EventStore
				const chain = DraftEventChain.create(testRegistry)
					.addWithRef("org", (ctx) => ({
						tag: "OrganizationCreated",
						payload: { name: "Orphan Org" },
						backlinks: { creator: ctx.input("user", "UserAccountCreated") },
					}))
					.provide({
						user: "bnonexistentparentid" as never,
					})

				const result = yield* store.append(chain).pipe(Effect.flip)
				expect(result._tag).toBe("MissingCausalParent")
			})
		)

		it.effect("derives identical ids across two independent stores and persists both keys", () =>
			Effect.gen(function* () {
				const run = (kv: ListenableKV) =>
					Effect.gen(function* () {
						const store = yield* EventStore
						const chain = DraftEventChain.create(testRegistry).addWithRef("user", {
							tag: "UserAccountCreated",
							payload: { name: "Determinism" },
							backlinks: {},
							occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 5, 15)),
						})
						return yield* store.append(chain)
					}).pipe(Effect.provide(makeKVLayer(kv)))

				const kvA = makeMemoryListenableKV()
				const kvB = makeMemoryListenableKV()
				const a = yield* run(kvA)
				const b = yield* run(kvB)

				expect(String(a.ids[0])).toBe(String(b.ids[0]))
				expect(Option.isSome(kvA.getString(`ges:m:${a.ids[0]}`))).toBe(true)
				expect(Option.isSome(kvA.getString(`ges:e:${a.ids[0]}`))).toBe(true)
			})
		)
	})

	// ==========================================================================
	// Read path — queryStream / queryCount over the derived index
	// ==========================================================================

	describe("queries", () => {
		const seedZones = Effect.gen(function* () {
			const ids = yield* seedProjectHierarchy
			const store = yield* EventStore

			// Appended out of chronological order on purpose: Zone B (later
			// occurredAt) first, Zone A (earlier) second.
			const zoneChain = DraftEventChain.create(testRegistry)
				.addWithRef("zoneB", {
					tag: "TrafficCountZoneCreated",
					payload: { name: "Zone B" },
					backlinks: {
						trafficCountModule: ids.tcModule,
						createdBy: ids.user,
					},
					occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 2, 2)),
				})
				.addWithRef("zoneA", {
					tag: "TrafficCountZoneCreated",
					payload: { name: "Zone A" },
					backlinks: {
						trafficCountModule: ids.tcModule,
						createdBy: ids.user,
					},
					occurredAt: DateTime.makeUnsafe(Date.UTC(2026, 1, 1)),
				})

			const result = yield* store.append(zoneChain)
			return { ...ids, ...result.namedIds }
		})

		storeTest(
			"queryStream filters by tag and returns (occurredAt, id) order",
			Effect.gen(function* () {
				const ids = yield* seedZones
				const store = yield* EventStore

				const filter = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: {},
				})
				const stream = yield* store.queryStream([filter])
				const results = Array.from(yield* stream.pipe(Stream.runCollect))

				expect(results.map((r) => r.id)).toEqual([ids.zoneA, ids.zoneB])
				expect(results.map((r) => r.tag)).toEqual([
					"TrafficCountZoneCreated",
					"TrafficCountZoneCreated",
				])
			})
		)

		storeTest(
			"queryStream applies lineage (tracesTo) filters",
			Effect.gen(function* () {
				const ids = yield* seedZones
				const store = yield* EventStore

				// Zones tracing to THIS module: both
				const inModule = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: { TrafficCountsEnabledInProject: [ids.tcModule] },
				})
				const hits = yield* (yield* store.queryStream([inModule])).pipe(Stream.runCollect)
				expect(hits.length).toBe(2)

				// Zones tracing to an unrelated ancestor id: none
				const elsewhere = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: { TrafficCountsEnabledInProject: [ids.zoneA as never] },
				})
				const misses = yield* (yield* store.queryStream([elsewhere])).pipe(Stream.runCollect)
				expect(misses.length).toBe(0)
			})
		)

		storeTest(
			"queryStream applies payload predicates",
			Effect.gen(function* () {
				yield* seedZones
				const store = yield* EventStore

				const named = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					payload: { "==": [{ var: "name" }, "Zone A"] } as never,
				})
				const results = yield* (yield* store.queryStream([named])).pipe(Stream.runCollect)
				expect(results).toHaveLength(1)
				expect(results[0].payload).toEqual({ name: "Zone A" })
			})
		)

		storeTest(
			"queryCount matches queryStream cardinality",
			Effect.gen(function* () {
				yield* seedZones
				const store = yield* EventStore

				const zones = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: {},
				})
				const users = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })
				expect(yield* store.queryCount([zones])).toBe(2)
				expect(yield* store.queryCount([users])).toBe(1)
				expect(yield* store.queryCount([zones, users])).toBe(3)
			})
		)

		storeTest(
			"index stays fresh: events appended after the first query are visible",
			Effect.gen(function* () {
				const ids = yield* seedZones
				const store = yield* EventStore

				const zones = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: {},
				})
				expect(yield* store.queryCount([zones])).toBe(2)

				const chain = DraftEventChain.create(testRegistry).addWithRef("zoneC", {
					tag: "TrafficCountZoneCreated",
					payload: { name: "Zone C" },
					backlinks: {
						trafficCountModule: ids.tcModule,
						createdBy: ids.user,
					},
				})
				yield* store.append(chain)
				expect(yield* store.queryCount([zones])).toBe(3)
			})
		)
	})

	// ==========================================================================
	// Cross-runtime: two store instances over one shared KV
	// ==========================================================================

	describe("cross-instance freshness", () => {
		it.effect("a store's index sees events appended through another store on the same KV", () =>
			Effect.gen(function* () {
				const kv = makeMemoryListenableKV()
				const users = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })

				const appendUser = (name: string) =>
					Effect.gen(function* () {
						const store = yield* EventStore
						yield* store.append(
							DraftEventChain.create(testRegistry).addWithRef("user", {
								tag: "UserAccountCreated",
								payload: { name },
								backlinks: {},
							})
						)
					}).pipe(Effect.provide(makeKVLayer(kv)))

				// Reader store: build its index first (count = 0), keep it alive.
				yield* Effect.gen(function* () {
					const reader = yield* EventStore
					expect(yield* reader.queryCount([users])).toBe(0)

					// "Other runtime" (a separate store instance) writes.
					yield* appendUser("From Elsewhere")

					// The reader's already-built index picked it up via the
					// KV listener — no rebuild, no re-append.
					expect(yield* reader.queryCount([users])).toBe(1)
				}).pipe(Effect.provide(makeKVLayer(kv)))
			})
		)

		it.effect("warmIndex builds the index (and attaches the listener) at construction", () =>
			Effect.gen(function* () {
				const inner = makeMemoryListenableKV()
				// The index build is the only thing that enumerates keys, so a
				// getAllKeys spy isolates it.
				let scanCalls = 0
				const spyKV: ListenableKV = {
					...inner,
					getAllKeys: () => {
						scanCalls++
						return inner.getAllKeys()
					},
				}

				// Cold layer: constructing without warmIndex scans nothing.
				yield* Effect.gen(function* () {
					yield* EventStore
					expect(scanCalls).toBe(0)
				}).pipe(Effect.provide(makeKVLayer(spyKV)))

				// Warm layer: construction itself builds the index.
				yield* Effect.gen(function* () {
					yield* EventStore
					expect(scanCalls).toBe(1)
				}).pipe(
					Effect.provide(
						KVStoreLayer(testRegistry, {
							kv: spyKV,
							warmIndex: true,
						})
					)
				)
			})
		)
	})

	// ==========================================================================
	// Distributed sync surface
	// ==========================================================================

	describe("distributed sync", () => {
		// Chain ids for the sync wire format are UUIDv7s minted from the fiber's
		// Clock and Random. React Native runs on Hermes, which has no
		// `global.crypto`, so the store must not require it: its only
		// requirements are the KV and a Scope. Checked at the type level by
		// `pnpm run typecheck`.
		type StoreRequirements = Effect.Services<
			ReturnType<typeof makeKVEventStore<typeof testRegistry>>
		>
		const _onlyKvAndScopeAreRequired: [StoreRequirements] extends [
			ListenableKeyValueStore | Scope.Scope,
		]
			? true
			: never = true

		it.effect("getPendingChains mints chain ids from the fiber's Clock and Random", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* seedProjectHierarchy
				const chains = yield* store.getPendingChains("device-1")
				expect(chains).toHaveLength(1)
				expect(typeof chains[0].chainId).toBe("string")
			}).pipe(Effect.provide(makeKVLayer()))
		)

		storeTest(
			"tracks pending local events and clears them via markEventsSynced",
			Effect.gen(function* () {
				const store = yield* EventStore
				expect(yield* store.getPendingLocalEvents()).toHaveLength(0)

				const ids = yield* seedProjectHierarchy
				expect(yield* store.getPendingLocalEvents()).toHaveLength(4)

				yield* store.markEventsSynced([ids.user, ids.org])
				const pending = yield* store.getPendingLocalEvents()
				expect(pending).toHaveLength(2)
				expect(pending.map((e) => e.id).sort()).toEqual([ids.project, ids.tcModule].sort())
			})
		)

		storeTest(
			"getPendingChains returns topologically ordered chains from unsynced roots",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy
				yield* store.markEventsSynced([ids.user, ids.org])

				const chains = yield* store.getPendingChains("device-1")
				expect(chains).toHaveLength(1)
				const events = chains[0].events
				expect(events.map((e) => e.id)).toEqual([ids.project, ids.tcModule])
				expect(chains[0].deviceId).toBe("device-1")
			})
		)

		storeTest(
			"insertReplicatedEvent stores the event as replicated (never pending)",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy
				yield* store.markEventsSynced([ids.user, ids.org, ids.project, ids.tcModule])

				const occurredAt = DateTime.makeUnsafe(Date.UTC(2026, 3, 4))
				const payload = { name: "Replicated Org" }
				const backlinks = { creator: ids.user }
				const replicated: FetchEventResponse = {
					id: toWireEventId(
						hashEvent({
							tag: "OrganizationCreated",
							payload,
							occurredAt,
							backlinks,
						})
					),
					tag: "OrganizationCreated",
					payload,
					occurredAt,
					persistedAt: occurredAt,
					backlinks: backlinks as never,
				}

				yield* store.insertReplicatedEvent(replicated)

				const node = yield* store.getById(replicated.id)
				expect(node.tag).toBe("OrganizationCreated")
				expect(yield* store.getPendingLocalEvents()).toHaveLength(0)
			})
		)

		storeTest(
			"replicateFromRemote verifies content addresses and dedups local events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedProjectHierarchy

				const occurredAt = DateTime.makeUnsafe(Date.UTC(2026, 4, 5))
				const payload = { name: "Fetched Org" }
				const backlinks = { creator: ids.user }
				const goodId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload,
						occurredAt,
						backlinks,
					})
				)
				const response = (id: string): FetchEventResponse => ({
					id: id as never,
					tag: "OrganizationCreated",
					payload,
					occurredAt,
					persistedAt: occurredAt,
					backlinks: backlinks as never,
				})
				const fetcher = Layer.succeed(Fetcher, {
					fetchEvent: (eventId: string) => Effect.succeed(response(eventId)),
				})

				// Honest content → Fetched and stored
				const fetched = yield* store.replicateFromRemote(goodId).pipe(Effect.provide(fetcher))
				expect(fetched._tag).toBe("Fetched")
				expect((yield* store.getById(goodId)).tag).toBe("OrganizationCreated")

				// Second call → AlreadyExists, no fetch needed
				const again = yield* store.replicateFromRemote(goodId).pipe(Effect.provide(fetcher))
				expect(again._tag).toBe("AlreadyExists")

				// Tampered content (id doesn't hash from content) → rejected
				const badId = toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload: { name: "Something Else" },
						occurredAt,
						backlinks,
					})
				)
				const mismatch = yield* store
					.replicateFromRemote(badId)
					.pipe(Effect.provide(fetcher), Effect.flip)
				expect(mismatch._tag).toBe("ContentAddressMismatch")
			})
		)
	})

	// ==========================================================================
	// Die surface — sequence-number semantics are deliberately unsupported
	// ==========================================================================

	describe("die surface", () => {
		const expectSeqDie = (label: string, effect: Effect.Effect<unknown, unknown, EventStore>) =>
			storeTest(
				`${label} dies with a sequence-semantics defect`,
				Effect.gen(function* () {
					const exit = yield* effect.pipe(Effect.exit)
					expect(Exit.isFailure(exit)).toBe(true)
					if (Exit.isFailure(exit)) {
						expect(Cause.hasDies(exit.cause)).toBe(true)
						expect(Cause.pretty(exit.cause)).toContain("does not support sequence-number semantics")
					}
				})
			)

		const anyFilter = () =>
			makeLineageEventFilter(testRegistry, "UserAccountCreated", {
				tracesTo: {},
			})

		expectSeqDie(
			"getLatestSequenceNumber",
			Effect.flatMap(EventStore, (s) => s.getLatestSequenceNumber)
		)
		expectSeqDie(
			"subscribeToLatestSequence",
			Effect.flatMap(EventStore, (s) => s.subscribeToLatestSequence)
		)
		expectSeqDie(
			"captureContext",
			Effect.flatMap(EventStore, (s) => s.captureContext({ users: anyFilter() }))
		)
		expectSeqDie(
			"queryStream with sequence bounds",
			Effect.flatMap(EventStore, (s) => s.queryStream([anyFilter()], 100))
		)
		expectSeqDie(
			"queryCount with sequence bounds",
			Effect.flatMap(EventStore, (s) => s.queryCount([anyFilter()], undefined, 1))
		)
		storeTest(
			"a zero lower bound is the identity bound, not a sequence query",
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* seedProjectHierarchy

				// Sequence numbers start at 1 everywhere, so 0 means "from the
				// beginning" — it must behave exactly like omitting the bound.
				// InMemoryProjector passes 0 by default on every execute.
				const stream = yield* store.queryStream([anyFilter()], undefined, 0)
				const collected = yield* Stream.runCollect(stream)
				expect(collected.length).toBe(1)
				expect(yield* store.queryCount([anyFilter()], undefined, 0)).toBe(1)
			})
		)

		expectSeqDie(
			"append with validatedAgainst",
			Effect.flatMap(EventStore, (s) =>
				s.append(
					DraftEventChain.create(testRegistry).addWithRef("user", {
						tag: "UserAccountCreated",
						payload: { name: "OCC" },
						backlinks: {},
					}),
					{ validatedAgainst: {} as never }
				)
			)
		)
	})
})

// ============================================================================
// Scoped pending selection — the push side's correctness condition
// ============================================================================

describe("getPendingChains(scope)", () => {
	/** user → org → project → module → zone, all unsynced. */
	const seedPending = Effect.gen(function* () {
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
			.addWithRef("project", (ctx) => ({
				tag: "ProjectCreated",
				payload: { name: "Cairo" },
				backlinks: { organization: ctx.refs.org, createdBy: ctx.refs.user },
			}))
			.addWithRef("module", (ctx) => ({
				tag: "TrafficCountsEnabledInProject",
				payload: {},
				backlinks: { project: ctx.refs.project, enabledBy: ctx.refs.user },
			}))
			.addWithRef("zone", (ctx) => ({
				tag: "TrafficCountZoneCreated",
				payload: { name: "Zone A" },
				backlinks: {
					trafficCountModule: ctx.refs.module,
					createdBy: ctx.refs.user,
				},
			}))
		const result = yield* store.append(chain)
		return result.namedIds
	})

	const idsIn = (chains: ReadonlyArray<{ events: ReadonlyArray<{ id: string }> }>) =>
		new Set(chains.flatMap((c) => c.events.map((e) => String(e.id))))

	storeTest(
		"carries every still-unsynced ancestor of a selected event",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			// The zone is the only event in scope. Its ancestors — module,
			// project, org, user — are NOT, and pushing the zone without them
			// earns a MissingParentError forever.
			const chains = yield* store.getPendingChains("device-1", [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated"),
			])

			const ids = idsIn(chains)
			expect(ids.has(String(seeded.zone))).toBe(true)
			expect(ids.has(String(seeded.module))).toBe(true)
			expect(ids.has(String(seeded.project))).toBe(true)
			expect(ids.has(String(seeded.org))).toBe(true)
			expect(ids.has(String(seeded.user))).toBe(true)
		})
	)

	storeTest(
		"still orders parents before children within a chain",
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* seedPending

			const chains = yield* store.getPendingChains("device-1", [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated"),
			])

			// The closure widened the selection, so the topological guarantee has
			// to survive the widening — that is the whole point of doing it here
			// rather than filtering the result.
			for (const chain of chains) {
				const seen = new Set<string>()
				for (const event of chain.events) {
					for (const parent of Object.values(event.backlinks)) {
						const known = chain.events.some((e) => String(e.id) === String(parent))
						if (known) expect(seen.has(String(parent))).toBe(true)
					}
					seen.add(String(event.id))
				}
			}
		})
	)

	storeTest(
		"excludes pending work outside the scope and its closure",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			// A second, causally-unrelated zone under the same module.
			const other = yield* store.append(
				DraftEventChain.create(testRegistry).addWithRef("zone2", () => ({
					tag: "TrafficCountZoneCreated" as const,
					payload: { name: "Zone B" },
					backlinks: {
						trafficCountModule: seeded.module,
						createdBy: seeded.user,
					},
				}))
			)

			// Scope to the MODULE only: zones are descendants, not ancestors, so
			// neither should be carried. If they were, "select the active survey"
			// would drag the whole backlog along with it.
			const chains = yield* store.getPendingChains("device-1", [
				makeLineageEventFilter(testRegistry, "TrafficCountsEnabledInProject"),
			])

			const ids = idsIn(chains)
			expect(ids.has(String(seeded.module))).toBe(true)
			expect(ids.has(String(seeded.zone))).toBe(false)
			expect(ids.has(String(other.namedIds.zone2))).toBe(false)
		})
	)

	storeTest(
		"seeds union rather than intersect",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			// Two seeds with DIFFERENT lineage. Nothing descends from both, so
			// pooling the tags and the ancestors before testing would select
			// nothing — the scope would silently go dark rather than fail.
			const chains = yield* store.getPendingChains("device-1", [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: { TrafficCountsEnabledInProject: [seeded.module] },
				}),
				makeLineageEventFilter(testRegistry, "OrganizationCreated", {
					tracesTo: { UserAccountCreated: [seeded.user] },
				}),
			])

			const ids = idsIn(chains)
			expect(ids.has(String(seeded.zone))).toBe(true)
			expect(ids.has(String(seeded.org))).toBe(true)
		})
	)

	storeTest(
		"a parked event is skipped, and so are its unsynced descendants",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			// Fail the project past the threshold. Everything below it —
			// module, zone — is unsendable while it is stuck, because the hub
			// would answer MissingParentError forever.
			yield* store.recordSyncFailure([String(seeded.project)], "boom", 1)

			const ids = idsIn(yield* store.getPendingChains("device-1"))
			expect(ids.has(String(seeded.project))).toBe(false)
			expect(ids.has(String(seeded.module))).toBe(false)
			expect(ids.has(String(seeded.zone))).toBe(false)
			// Its ancestors are unaffected: they are sendable on their own and
			// sending them is progress.
			expect(ids.has(String(seeded.user))).toBe(true)
			expect(ids.has(String(seeded.org))).toBe(true)
		})
	)

	storeTest(
		"parking propagates but does not spread",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			yield* store.recordSyncFailure([String(seeded.project)], "boom", 1)

			// Only the project is AT FAULT. The descendants are blocked, not
			// blamed — they carry no attempt count and unblock the moment the
			// project does. Reporting them as parked would turn one broken event
			// into a screen full of them.
			const parked = yield* store.getParkedEvents()
			expect(parked.map((p) => p.id)).toEqual([String(seeded.project)])
			expect(parked[0]?.lastError).toBe("boom")
			expect(parked[0]?.attempts).toBe(1)
		})
	)

	storeTest(
		"attempts below the threshold do not park",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			yield* store.recordSyncFailure([String(seeded.project)], "flake", 3)
			yield* store.recordSyncFailure([String(seeded.project)], "flake", 3)

			expect((yield* store.getParkedEvents()).length).toBe(0)
			expect(idsIn(yield* store.getPendingChains("device-1")).size).toBe(5)
		})
	)

	storeTest(
		"unparking restores the whole blocked subtree",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			yield* store.recordSyncFailure([String(seeded.project)], "boom", 1)
			yield* store.unparkEvents([String(seeded.project)])

			expect((yield* store.getParkedEvents()).length).toBe(0)
			// The descendants come back with it — they were never parked, only
			// held behind it.
			expect(idsIn(yield* store.getPendingChains("device-1")).size).toBe(5)
		})
	)

	storeTest(
		"a scoped selection obeys parking too",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			yield* store.recordSyncFailure([String(seeded.module)], "boom", 1)

			// "Sync this zone now" must not hand the worker a batch it is
			// guaranteed to fail on: the zone needs the parked module.
			const chains = yield* store.getPendingChains("device-1", [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated"),
			])
			expect(idsIn(chains).has(String(seeded.zone))).toBe(false)
		})
	)

	storeTest(
		"a budget bounds the selection but never refuses the first chain",
		Effect.gen(function* () {
			const store = yield* EventStore
			// Four independent roots: four one-event chains, the shape of a
			// GPS backlog.
			yield* store.append(
				DraftEventChain.create(testRegistry)
					.addWithRef("a", {
						tag: "UserAccountCreated",
						payload: { name: "A" },
						backlinks: {},
					})
					.addWithRef("b", {
						tag: "UserAccountCreated",
						payload: { name: "B" },
						backlinks: {},
					})
					.addWithRef("c", {
						tag: "UserAccountCreated",
						payload: { name: "C" },
						backlinks: {},
					})
					.addWithRef("d", {
						tag: "UserAccountCreated",
						payload: { name: "D" },
						backlinks: {},
					})
			)

			expect((yield* store.getPendingChains("device-1")).length).toBe(4)
			expect((yield* store.getPendingChains("device-1", undefined, { maxChains: 3 })).length).toBe(
				3
			)
			expect((yield* store.getPendingChains("device-1", undefined, { maxEvents: 2 })).length).toBe(
				2
			)
			expect(
				yield* store.getPendingChains("device-1", undefined, {
					admit: () => false,
				})
			).toEqual([])
		})
	)

	storeTest(
		"a chain larger than the event budget is still sent whole",
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* seedPending

			// A chain cannot be split; refusing it would stall the queue.
			const chains = yield* store.getPendingChains("device-1", undefined, {
				maxEvents: 2,
			})
			expect(chains.length).toBe(1)
			expect(chains[0]?.events.length).toBe(5)
		})
	)

	storeTest(
		"localStats partitions every event into one sync state",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedPending

			yield* store.markEventsSynced([String(seeded.user)])
			// Parking the project blocks it and everything below it.
			yield* store.recordSyncFailure([String(seeded.project)], "boom", 1)

			const byTag = new Map((yield* store.localStats()).map((s) => [s.tag, s] as const))
			expect(byTag.get("UserAccountCreated")).toMatchObject({ uploaded: 1 })
			expect(byTag.get("OrganizationCreated")).toMatchObject({ pending: 1 })
			expect(byTag.get("ProjectCreated")).toMatchObject({ blocked: 1 })
			expect(byTag.get("TrafficCountsEnabledInProject")).toMatchObject({
				blocked: 1,
			})
			expect(byTag.get("TrafficCountZoneCreated")).toMatchObject({ blocked: 1 })
		})
	)

	storeTest(
		"an absent or empty scope still returns everything",
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* seedPending

			const all = yield* store.getPendingChains("device-1")
			const empty = yield* store.getPendingChains("device-1", [])
			expect(idsIn(all).size).toBe(5)
			expect(idsIn(empty).size).toBe(5)
		})
	)
})

describe("insertReplicatedEvent derives the closure", () => {
	storeTest(
		"computes the closure from the parents it holds",
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* seedProjectHierarchy

			const occurredAt = DateTime.makeUnsafe(Date.UTC(2026, 3, 4))
			const payload = { name: "Zone from remote" }
			const backlinks = {
				trafficCountModule: ids.tcModule,
				createdBy: ids.user,
			}
			const replicated: FetchEventResponse = {
				id: toWireEventId(
					hashEvent({
						tag: "TrafficCountZoneCreated",
						payload,
						occurredAt,
						backlinks,
					})
				),
				tag: "TrafficCountZoneCreated",
				payload,
				occurredAt,
				persistedAt: occurredAt,
				backlinks: backlinks as never,
				// Note what is NOT here: a closure. The wire no longer carries one,
				// so a sender cannot even state a claim about reachability — the
				// earlier version of this test fed a deliberate lie and asserted it
				// was ignored, and that lie is now unrepresentable. Better than
				// ignored.
			}

			yield* store.insertReplicatedEvent(replicated)

			// Queryable by an ancestor it was never told about: the closure was
			// derived from the parents, so lineage is a fact about the local graph
			// rather than a restatement of something a peer said.
			const byTruth = yield* store
				.queryStream([
					makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
						tracesTo: { UserAccountCreated: [ids.user as never] },
					}),
				])
				.pipe(Effect.flatMap(Stream.runCollect))
			expect(byTruth.length).toBe(1)
		})
	)

	storeTest(
		"refuses an event whose parent is not local",
		Effect.gen(function* () {
			const store = yield* EventStore

			const occurredAt = DateTime.makeUnsafe(Date.UTC(2026, 3, 4))
			const payload = { name: "Orphan" }
			const backlinks = { creator: "missing-parent" }
			const orphan: FetchEventResponse = {
				id: toWireEventId(
					hashEvent({
						tag: "OrganizationCreated",
						payload,
						occurredAt,
						backlinks,
					})
				),
				tag: "OrganizationCreated",
				payload,
				occurredAt,
				persistedAt: occurredAt,
				backlinks: backlinks as never,
			}

			// Deriving needs the parents present, so absence is a typed refusal
			// rather than a silently wrong closure. This is closure-soundness as an
			// invariant instead of a hope — the backstop for the replication
			// closure step, which is correct today with nothing catching it if it
			// stops being.
			const exit = yield* Effect.exit(store.insertReplicatedEvent(orphan))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				const error = Cause.findErrorOption(exit.cause)
				expect(Option.isSome(error)).toBe(true)
				if (Option.isSome(error)) {
					expect(error.value._tag).toBe("MissingCausalParent")
				}
			}

			// Nothing stored — a refused insert must not leave a fragment.
			const exists = yield* Effect.exit(store.getById(orphan.id))
			expect(Exit.isFailure(exists)).toBe(true)
		})
	)
})

describe("scopeProgress", () => {
	/**
	 * Two zones under one module, at different times, so a span can separate
	 * them and a lineage scope can pick one out.
	 */
	const seedTwoZones = Effect.gen(function* () {
		const store = yield* EventStore
		const now = yield* DateTime.now
		const early = DateTime.subtractDuration(now, Duration.hours(6))
		const late = DateTime.subtractDuration(now, Duration.hours(1))

		const base = yield* store.append(
			DraftEventChain.create(testRegistry)
				.addWithRef("user", {
					tag: "UserAccountCreated",
					payload: { name: "Alice" },
					backlinks: {},
					occurredAt: early,
				})
				.addWithRef("org", (ctx) => ({
					tag: "OrganizationCreated" as const,
					payload: { name: "TfC" },
					backlinks: { creator: ctx.refs.user },
					occurredAt: early,
				}))
				.addWithRef("project", (ctx) => ({
					tag: "ProjectCreated" as const,
					payload: { name: "Cairo" },
					backlinks: { organization: ctx.refs.org, createdBy: ctx.refs.user },
					occurredAt: early,
				}))
				.addWithRef("module", (ctx) => ({
					tag: "TrafficCountsEnabledInProject" as const,
					payload: {},
					backlinks: { project: ctx.refs.project, enabledBy: ctx.refs.user },
					occurredAt: early,
				}))
				.addWithRef("zoneEarly", (ctx) => ({
					tag: "TrafficCountZoneCreated" as const,
					payload: { name: "Zone A" },
					backlinks: {
						trafficCountModule: ctx.refs.module,
						createdBy: ctx.refs.user,
					},
					occurredAt: early,
				}))
		)

		const later = yield* store.append(
			DraftEventChain.create(testRegistry).addWithRef("zoneLate", () => ({
				tag: "TrafficCountZoneCreated" as const,
				payload: { name: "Zone B" },
				backlinks: {
					trafficCountModule: base.namedIds.module,
					createdBy: base.namedIds.user,
				},
				occurredAt: late,
			}))
		)

		return { ...base.namedIds, ...later.namedIds, now, early, late }
	})

	const zoneScope = [makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated")]

	storeTest(
		"the buckets and the residual partition every local event",
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* seedTwoZones

			const result = yield* store.scopeProgress([
				{ key: "zones", selectors: [{ scope: zoneScope }] },
			])

			// THE property. If a bucket and the residual ever fail to add up,
			// work is pending and shown nowhere — invisible in the surfaces built
			// to make it visible, which is worse than having built none.
			const zones = result.buckets.get("zones")
			const total = (zones?.total ?? 0) + result.unmatched.total
			const pending = (zones?.pending ?? 0) + result.unmatched.pending
			expect(total).toBe(6)
			expect(pending).toBe(6)
			expect(zones?.total).toBe(2)
			expect(result.unmatched.total).toBe(4)
		})
	)

	storeTest(
		"a span narrows a lineage scope",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedTwoZones

			// Both zones match the lineage; only the late one is in the window.
			// This is the survey-trail case in miniature: lineage alone cannot
			// separate them, and time can.
			const result = yield* store.scopeProgress([
				{
					key: "recent",
					selectors: [
						{
							scope: zoneScope,
							from: DateTime.toEpochMillis(seeded.late) - 1,
						},
					],
				},
			])

			expect(result.buckets.get("recent")?.total).toBe(1)
		})
	)

	storeTest(
		"an empty scope with a span selects on time alone",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedTwoZones

			// No lineage restriction at all — the shape a GPS trail takes, since
			// a fix reaches its survey by nothing but when it happened.
			const result = yield* store.scopeProgress([
				{
					key: "window",
					selectors: [{ scope: [], from: DateTime.toEpochMillis(seeded.late) - 1 }],
				},
			])

			expect(result.buckets.get("window")?.total).toBe(1)
			expect(result.unmatched.total).toBe(5)
		})
	)

	storeTest(
		"sent and pending split on sync state",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedTwoZones

			yield* store.markEventsSynced([String(seeded.zoneEarly)])

			const result = yield* store.scopeProgress([
				{ key: "zones", selectors: [{ scope: zoneScope }] },
			])

			const zones = result.buckets.get("zones")
			expect(zones?.total).toBe(2)
			expect(zones?.sent).toBe(1)
			expect(zones?.pending).toBe(1)
		})
	)

	storeTest(
		"blocked counts the parked and everything held behind them",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedTwoZones

			yield* store.recordSyncFailure([String(seeded.module)], "boom", 1)

			const result = yield* store.scopeProgress([
				{ key: "zones", selectors: [{ scope: zoneScope }] },
			])

			// Neither zone is parked; both are unsendable behind the module, and
			// a row that called that "syncing" would sit at the same percentage
			// forever with no explanation.
			expect(result.buckets.get("zones")?.blocked).toBe(2)
			// The module itself is at fault and lands in the residual here.
			expect(result.unmatched.blocked).toBe(1)
		})
	)

	storeTest(
		"replicated events count for nobody",
		Effect.gen(function* () {
			const store = yield* EventStore
			const seeded = yield* seedTwoZones

			// A zone that arrived FROM the hub. It matches the lineage scope
			// exactly like the local ones, so only the replication flag keeps it
			// out — and if it did not, every bar would drift toward 100% for
			// reasons having nothing to do with this device's uploads.
			const payload = { name: "Zone C" }
			const backlinks = {
				trafficCountModule: seeded.module,
				createdBy: seeded.user,
			}
			const occurredAt = seeded.late
			const replicated: FetchEventResponse = {
				id: toWireEventId(
					hashEvent({
						tag: "TrafficCountZoneCreated",
						payload,
						occurredAt,
						backlinks,
					})
				),
				tag: "TrafficCountZoneCreated",
				payload,
				occurredAt,
				persistedAt: occurredAt,
				backlinks: backlinks as never,
			}
			yield* store.insertReplicatedEvent(replicated)

			const result = yield* store.scopeProgress([
				{ key: "zones", selectors: [{ scope: zoneScope }] },
			])
			expect(result.buckets.get("zones")?.total).toBe(2)
			expect(result.unmatched.total).toBe(4)
		})
	)
})

describeQueryWindowContract("KV store", (registry) =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV() })
)

describeIdsReadContract(
	"KV store",
	(registry) => KVStoreLayer(registry, { kv: makeMemoryListenableKV() }),
	{ contexts: false }
)

describeSubscribeContract("KV store", (registry) =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV() })
)

describe("KV writer stamps", () => {
	const layerOn = (kv: ListenableKV, writer?: string) =>
		KVStoreLayer(testRegistry, writer === undefined ? { kv } : { kv, writer })
	const appendAs = (kv: ListenableKV, writer: string, name: string) =>
		Effect.flatMap(EventStore, (s) =>
			s.append(
				DraftEventChain.create(testRegistry).addWithRef("u", {
					tag: "UserAccountCreated",
					payload: { name },
					backlinks: {},
				})
			)
		).pipe(Effect.provide(layerOn(kv, writer)))

	it.effect("each writer role numbers its own events 1, 2, 3 in one shared KV", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			yield* appendAs(kv, "main", "a")
			yield* appendAs(kv, "headless", "b")
			yield* appendAs(kv, "main", "c")
			const stamps = kv
				.getAllKeys()
				.filter((k) => k.startsWith("ges:m:"))
				.map(
					(k) =>
						JSON.parse(Option.getOrThrow(kv.getString(k))) as {
							writer: string
							n: number
						}
				)
				.map((m) => `${m.writer}#${m.n}`)
				.sort()
			expect(stamps).toEqual(["headless#1", "main#1", "main#2"])
		})
	)

	it.effect("the instance id is minted once and shared by every layer on the KV", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			yield* Effect.provide(EventStore, layerOn(kv))
			const first = kv.getString("ges:instance")
			yield* Effect.provide(EventStore, layerOn(kv))
			expect(Option.isSome(first)).toBe(true)
			expect(kv.getString("ges:instance")).toEqual(first)
		})
	)
})

describe("KV subscribe across runtimes", () => {
	it.live("delivers what another runtime writes, and resumes across writer roles", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			const layerAs = (writer: string) => KVStoreLayer(testRegistry, { kv, writer })
			const users = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })
			const appendAs = (writer: string, name: string) =>
				Effect.flatMap(EventStore, (s) =>
					s.append(
						DraftEventChain.create(testRegistry).addWithRef("u", {
							tag: "UserAccountCreated",
							payload: { name },
							backlinks: {},
						})
					)
				).pipe(Effect.provide(layerAs(writer)))

			const cursor = yield* Effect.gen(function* () {
				const reader = yield* EventStore
				const stream = yield* reader.subscribe([users], { from: "now" })
				yield* appendAs("headless", "from headless")
				const got = yield* Stream.runCollect(Stream.take(stream, 1)).pipe(
					Effect.timeout("3 seconds")
				)
				const delivered = got[0]
				expect(delivered.event.payload.name).toBe("from headless")
				return delivered.cursor
			}).pipe(Effect.provide(layerAs("main")))

			yield* appendAs("main", "while away")
			const resumed = yield* Effect.flatMap(EventStore, (reader) =>
				reader.subscribe([users], { from: cursor }).pipe(
					Effect.flatMap((s) => Stream.runCollect(Stream.take(s, 1))),
					Effect.timeout("3 seconds")
				)
			).pipe(Effect.provide(layerAs("main")))
			expect(resumed[0].event.payload.name).toBe("while away")
		})
	)
})

// ============================================================================
// Tag index — queries visit only their tags' entries, results unchanged
// ============================================================================

describe("KV tag index", () => {
	/** The pre-index algorithm, over the raw KV: every `m:` record, exact match, canonical sort. */
	const fullScan = (
		kv: ListenableKV,
		filters: ReadonlyArray<LineageEventFilter<typeof testRegistry>>
	) => {
		const matcher = filterMatcher(filters)
		return kv
			.getAllKeys()
			.filter((key) => key.startsWith("ges:m:"))
			.map((key) => {
				const id = key.slice("ges:m:".length)
				const meta = JSON.parse(Option.getOrThrow(kv.getString(key))) as {
					tag: string
					occurredAt: number
					flatIds: ReadonlyArray<string>
				}
				const event = JSON.parse(Option.getOrThrow(kv.getString(`ges:e:${id}`))) as {
					payload: unknown
				}
				return {
					id,
					tag: meta.tag,
					occurredAt: meta.occurredAt,
					payload: event.payload,
					ancestors: meta.flatIds,
				}
			})
			.filter(matcher)
			.sort((a, b) => a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.map(({ id, tag, payload }) => ({ id, tag, payload }))
	}

	/** Every query shape: one tag, several, a tag twice, lineage, payload, window, ids, none. */
	const shapes = (ids: { tcModule: string; zones: ReadonlyArray<string> }) => {
		const users = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })
		const zones = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", { tracesTo: {} })
		return {
			"one tag": [users],
			"two tags": [zones, users],
			"three tags": [
				users,
				zones,
				makeLineageEventFilter(testRegistry, "OrganizationCreated", { tracesTo: {} }),
			],
			"one tag twice, different predicates": [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					payload: { "==": [{ var: "name" }, "zone 1"] } as never,
				}),
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					payload: { "==": [{ var: "name" }, "zone 4"] } as never,
				}),
			],
			lineage: [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: { TrafficCountsEnabledInProject: [ids.tcModule as never] },
				}),
			],
			"lineage that excludes": [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					tracesTo: { TrafficCountsEnabledInProject: [ids.zones[0] as never] },
				}),
			],
			window: [
				makeLineageEventFilter(testRegistry, "UserAccountCreated", {
					occurredAt: {
						from: DateTime.makeUnsafe(Date.UTC(2026, 0, 2)),
						to: DateTime.makeUnsafe(Date.UTC(2026, 0, 4)),
					},
				}),
			],
			ids: [
				makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
					ids: [ids.zones[2], ids.zones[0]] as never,
				}),
			],
			none: [],
		} satisfies Record<string, ReadonlyArray<LineageEventFilter<typeof testRegistry>>>
	}

	const queryShape = (filters: ReadonlyArray<LineageEventFilter<typeof testRegistry>>) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const stream = yield* store.queryStream(filters)
			const nodes = Array.from(yield* Stream.runCollect(stream))
			const count = yield* store.queryCount(filters)
			return {
				nodes: nodes.map((n) => ({ id: String(n.id), tag: n.tag, payload: n.payload })),
				count,
			}
		})

	const expectAllShapesMatchFullScan = (kv: ListenableKV, ids: Parameters<typeof shapes>[0]) =>
		Effect.forEach(Object.entries(shapes(ids)), ([name, filters]) =>
			Effect.map(queryShape(filters), ({ nodes, count }) => {
				const expected = fullScan(kv, filters)
				expect(nodes, name).toEqual(expected)
				expect(count, name).toBe(expected.length)
			})
		)

	const day = (d: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, d))

	/** Users and zones with repeated timestamps, appended out of order, so ties break by id. */
	const seedMixed = (offset: number) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const ids = yield* seedProjectHierarchy
			yield* Effect.forEach([5, 1, 3, 3, 2, 5, 1, 4], (d, i) =>
				store.append(
					DraftEventChain.create(testRegistry).addWithRef("user", {
						tag: "UserAccountCreated",
						payload: { name: `user ${offset + i}` },
						backlinks: {},
						occurredAt: day(d),
					})
				)
			)
			const zones = yield* Effect.forEach([4, 2, 2, 6, 1], (d, i) =>
				Effect.map(
					store.append(
						DraftEventChain.create(testRegistry).addWithRef("zone", {
							tag: "TrafficCountZoneCreated",
							payload: { name: `zone ${offset + i}` },
							backlinks: { trafficCountModule: ids.tcModule, createdBy: ids.user },
							occurredAt: day(d),
						})
					),
					(r) => String(r.namedIds.zone)
				)
			)
			return { ...ids, tcModule: String(ids.tcModule), zones }
		})

	it.effect("every query shape returns what a full scan returns", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			yield* Effect.gen(function* () {
				const ids = yield* seedMixed(0)
				yield* expectAllShapesMatchFullScan(kv, ids)
			}).pipe(Effect.provide(makeKVLayer(kv)))
		})
	)

	it.effect("results are unchanged after sync marking and after a reload from KV", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			const ids = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedMixed(0)
				// Build the index first, so marking rewrites entries it already holds.
				yield* expectAllShapesMatchFullScan(kv, ids)
				yield* store.markEventsSynced([ids.user, ...ids.zones.slice(0, 3)].map(String))
				yield* expectAllShapesMatchFullScan(kv, ids)
				// A rewrite replaces its entry: nothing duplicated, pending shrinks.
				expect((yield* store.getPendingLocalEvents()).length).toBe(4 + 8 + 5 - 4)
				return ids
			}).pipe(Effect.provide(makeKVLayer(kv)))

			// A fresh runtime rebuilds both maps from the KV.
			yield* expectAllShapesMatchFullScan(kv, ids).pipe(Effect.provide(makeKVLayer(kv)))
		})
	)

	it.effect("the index follows append, update, removal and reload", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			const zones = makeLineageEventFilter(testRegistry, "TrafficCountZoneCreated", {
				tracesTo: {},
			})
			const ids = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const first = yield* seedMixed(0)
				expect(yield* store.queryCount([zones])).toBe(5)

				// Append after the index is built: the listener adds to the bucket.
				const second = yield* seedMixed(100)
				expect(yield* store.queryCount([zones])).toBe(10)
				yield* expectAllShapesMatchFullScan(kv, second)

				// Update: rewriting `m:` keeps one entry per id.
				yield* store.markEventsSynced([...first.zones, ...second.zones])
				expect(yield* store.queryCount([zones])).toBe(10)
				yield* expectAllShapesMatchFullScan(kv, first)

				// Removal: a deleted `m:` record leaves the bucket.
				kv.remove(`ges:m:${first.zones[0]}`)
				expect(yield* store.queryCount([zones])).toBe(9)
				yield* expectAllShapesMatchFullScan(kv, first)
				return second
			}).pipe(Effect.provide(makeKVLayer(kv)))

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				expect(yield* store.queryCount([zones])).toBe(9)
				yield* expectAllShapesMatchFullScan(kv, ids)
			}).pipe(Effect.provide(makeKVLayer(kv)))
		})
	)

	// Micro-benchmark, off by default: KV_INDEX_BENCH=1 pnpm --filter graph-eventstore test KVGraphEventStore
	it.effect.skipIf(process.env.KV_INDEX_BENCH === undefined)(
		"bench: a 500-event tag in a 150,000-event store",
		() =>
			Effect.gen(function* () {
				const kv = makeMemoryListenableKV()
				const total = 150_000
				const rare = 500
				// Raw records, as the store writes them: appending 150,000 events
				// through the chain builder would dominate the run.
				Array.from({ length: total }, (_, i) => i).forEach((i) => {
					const id = `bench-${String(i).padStart(6, "0")}`
					const tag = i % (total / rare) === 0 ? "OrganizationCreated" : "UserAccountCreated"
					const occurredAt = Date.UTC(2026, 0, 1) + i * 10_000
					kv.set(
						`ges:e:${id}`,
						JSON.stringify({ tag, payload: { name: id }, backlinks: {}, occurredAt })
					)
					kv.set(
						`ges:m:${id}`,
						JSON.stringify({
							tag,
							occurredAt,
							flatIds: [],
							backlinkPaths: {},
							backlinks: {},
							isReplicated: true,
							isSynced: true,
							persistedAt: occurredAt,
							syncedAt: occurredAt,
							writer: "main",
							n: i + 1,
						})
					)
				})
				const orgs = [makeLineageEventFilter(testRegistry, "OrganizationCreated", { tracesTo: {} })]
				yield* Effect.gen(function* () {
					const store = yield* EventStore
					expect(yield* store.queryCount(orgs)).toBe(rare) // builds the index
					const runs = 50
					const timed = (f: () => unknown) => {
						const t0 = performance.now()
						Array.from({ length: runs }).forEach(f)
						return (performance.now() - t0) / runs
					}
					const indexed = yield* Effect.sync(() =>
						timed(() => Effect.runSync(store.queryCount(orgs)))
					)
					// The old filterIndex over the same in-memory entries: copy all, filter, sort.
					const all = new Map(
						kv
							.getAllKeys()
							.filter((key) => key.startsWith("ges:m:"))
							.map((key) => {
								const meta = JSON.parse(Option.getOrThrow(kv.getString(key))) as {
									tag: string
									occurredAt: number
									flatIds: ReadonlyArray<string>
								}
								const id = key.slice("ges:m:".length)
								return [
									id,
									{ id, tag: meta.tag, occurredAt: meta.occurredAt, ancestors: meta.flatIds },
								]
							})
					)
					const matcher = filterMatcher(orgs)
					const scanned = timed(() =>
						[...all.values()]
							.filter((e) => matcher.admitsWithoutPayload(e))
							.sort((a, b) => a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : 1))
					)
					console.log(
						`tag index: ${indexed.toFixed(3)} ms/query; full scan (old filterIndex): ${scanned.toFixed(3)} ms/query`
					)
				}).pipe(Effect.provide(makeKVLayer(kv)))
			})
	)
})

describeEncodedReadContract(
	"KV store",
	(registry) => KVStoreLayer(registry, { kv: makeMemoryListenableKV() }),
	{ sequences: false }
)

describeLocalOnlyContract(
	"KV store",
	(registry, options) => KVStoreLayer(registry, { kv: makeMemoryListenableKV(), ...options }),
	{ parking: true }
)

describeDeleteContract("KV store", (registry, options) =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV(), ...options })
)
