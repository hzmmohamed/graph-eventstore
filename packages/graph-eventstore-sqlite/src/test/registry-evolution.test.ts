/**
 * Registry evolution: `addBacklink` migrations (read-time, closure-only) and
 * `deprecate`.
 *
 * Old events are written with `insertReplicatedEvent` — the stored record is
 * exactly what an older build produced: no added key, and an id hashed from
 * that record. Every store must then present the added backlink, derived from
 * the event's causal past, while keeping the stored bytes for sync.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../../../graph-eventstore/src/CommandRegistry.js"
import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import * as Registry from "../../../graph-eventstore/src/Registry.js"
import { hashEvent } from "../../../graph-eventstore/src/EventHash.js"
import { EventStoreReader } from "../../../graph-eventstore/src/EventStore.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { SqliteStoreLayerWith } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { SyncServer, SyncServerLive } from "../../../graph-eventstore/src/SyncServer.js"
import {
	base,
	brand,
	network,
	oldThing,
	oldTrip,
	otherNetwork,
	registry,
	route,
	seed,
} from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import type { EventIdBrand } from "../../../graph-eventstore/src/GraphNode.js"
import type { Trip } from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"
import { withAncestors } from "../../../graph-eventstore/src/Ancestors.js"
import { storedFormOf } from "../../../graph-eventstore/src/test/storedForm.js"

// ============================================================================
// Store layers
// ============================================================================

const memoryLayer = (reg: SealedEventRegistry) => InMemoryStoreLayer(reg)
const sqliteLayer = (reg: SealedEventRegistry) =>
	SqliteStoreLayerWith(reg).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))

const stores = [
	["memory", memoryLayer],
	["SQLite", sqliteLayer],
] as const

/** What a reader sees of the old trip, in plain data for comparison. */
const readOldTrip = Effect.gen(function* () {
	const store = yield* seed
	const trip = (yield* store.getById(oldTrip.id)) as unknown as Trip
	const ghosts = withAncestors(registry, trip).backlinks
	const viaGhost = yield* ghosts.network.id
	const originRoute = yield* ghosts.originRoute
	const stored = yield* storedFormOf(oldTrip.id)
	return {
		network: trip.parents.network,
		viaGhost,
		originRoute: trip.parents.originRoute,
		originRouteGhost: Option.isSome(originRoute),
		note: trip.parents.note,
		route: trip.parents.route,
		storedBacklinks: stored.parents,
		rehash: hashEvent({
			tag: trip.tag,
			payload: stored.encodedPayload,
			occurredAt: trip.occurredAt,
			backlinks: stored.parents,
		}),
	}
})

describe("addBacklink: read-time migration", () => {
	stores.forEach(([name, layer]) =>
		it.effect(`${name}: fills the added backlinks of an old event`, () =>
			Effect.gen(function* () {
				const seen = yield* readOldTrip
				expect(seen.network).toBe(network.id)
				expect(seen.viaGhost).toBe(network.id)
				expect(seen.originRoute).toBe(route.id)
				expect(seen.originRouteGhost).toBe(true)
				expect(seen.note).toBeUndefined()
				expect(seen.route).toBe(route.id)
				// The stored record is untouched, and still hashes to the id.
				expect(seen.storedBacklinks).toEqual({ route: route.id })
				expect(seen.rehash).toBe(oldTrip.id)
			}).pipe(Effect.provide(layer(registry)))
		)
	)

	it.effect("every store derives the same backlinks", () =>
		Effect.gen(function* () {
			const results = yield* Effect.forEach(stores, ([, layer]) =>
				readOldTrip.pipe(Effect.provide(layer(registry)))
			)
			results.forEach((result) => expect(result).toEqual(results[0]))
		})
	)

	stores.forEach(([name, layer]) =>
		it.effect(`${name}: queries and subscriptions see migrated backlinks`, () =>
			Effect.gen(function* () {
				const store = yield* seed
				const filter = makeLineageEventFilter(registry, "TripObserved")
				const queried = yield* (yield* store.query(filter)).pipe(Stream.runCollect)
				const subscribed = yield* Effect.scoped(
					Effect.flatMap(
						store.subscribe(makeLineageEventFilter(registry, "TripObserved"), {
							until: oldTrip.id,
						}),
						(stream) =>
							stream.pipe(
								Stream.map(({ event }) => event),
								Stream.runCollect
							)
					)
				)
				;[...Array.from(queried), ...Array.from(subscribed)].forEach((trip) =>
					expect((trip as unknown as Trip).parents.network).toBe(network.id)
				)
				expect(queried.length).toBe(1)
			}).pipe(Effect.provide(layer(registry)))
		)
	)

	stores.forEach(([name, layer]) =>
		it.effect(`${name}: tracesTo through the migrated key finds old events`, () =>
			Effect.gen(function* () {
				const store = yield* seed
				const count = (ids: ReadonlyArray<string>) =>
					store.count(
						makeLineageEventFilter(registry, "TripObserved", {
							lineage: {
								// Reachable directly and through the route (DR-06): any role.
								NetworkCreated: {
									ids: ids as ReadonlyArray<EventIdBrand<"NetworkCreated">>,
									anyRole: true,
								},
							},
						})
					)
				// The migrated target is in the causal past by construction, so
				// the stored ancestor closure already answers the lineage query.
				expect(yield* count([network.id])).toBe(1)
				expect(yield* count([otherNetwork.id])).toBe(0)
			}).pipe(Effect.provide(layer(registry)))
		)
	)

	it.effect("a new event carrying the key is never migrated", () =>
		Effect.gen(function* () {
			const store = yield* seed
			const { namedIds } = yield* store.append(
				DraftEventChain.create(registry).add("trip", {
					tag: "TripObserved",
					payload: { count: 1 },
					backlinks: {
						route: brand<"RouteAdded">(route.id),
						network: brand<"NetworkCreated">(network.id),
					},
				})
			)
			const trip = (yield* store.getById(namedIds.trip)) as unknown as Trip
			expect(trip.parents.network).toBe(network.id)
			expect((yield* storedFormOf(namedIds.trip)).parents).toEqual({
				route: route.id,
				network: network.id,
			})
			// originRoute was omitted by the writer and is derivable: derived.
			expect(trip.parents.originRoute).toBe(route.id)
		}).pipe(Effect.provide(memoryLayer(registry)))
	)

	it.effect("sync serves the stored backlinks, so the id still verifies", () =>
		Effect.gen(function* () {
			yield* seed
			const served = yield* (yield* SyncServer).fetchEvent({
				eventId: oldTrip.id,
			})
			expect(served.backlinks).toEqual({ route: route.id })
			expect(hashEvent(served)).toBe(oldTrip.id)
		}).pipe(Effect.provide(SyncServerLive.pipe(Layer.provideMerge(memoryLayer(registry)))))
	)

	it.effect("a migrate result outside the causal past fails the read", () => {
		// Deliberately escapes the closure through a captured constant: the
		// types cannot stop this, the runtime check does.
		const sideways = base
			.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				required: true,
				migrate: () => Effect.succeed(brand<"NetworkCreated">(otherNetwork.id)),
			})
		return Effect.gen(function* () {
			const store = yield* seed
			const result = yield* store.getById(oldTrip.id).pipe(Effect.flip)
			expect(result._tag).toBe("PersistedStorageError")
			expect(String(result.message)).toContain("not in the event's causal past")
		}).pipe(Effect.provide(memoryLayer(sideways)))
	})

	it.effect("a migrate result of the wrong tag fails the read", () => {
		const wrongTag = base
			.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				required: true,
				migrate: (event) =>
					Effect.succeed(
						event.parents.route as unknown as EventIdBrand<"NetworkCreated">
					),
			})
		return Effect.gen(function* () {
			const store = yield* seed
			const result = yield* store.getById(oldTrip.id).pipe(Effect.flip)
			expect(String(result.message)).toContain("expected NetworkCreated")
		}).pipe(Effect.provide(memoryLayer(wrongTag)))
	})
})

describe("addBacklink: types", () => {
	it("required added backlinks are required, optional ones may be absent", () => {
		const check = (trip: Trip) => {
			const required: EventIdBrand<"NetworkCreated"> = trip.parents.network
			const optional: EventIdBrand<"RouteAdded"> | undefined = trip.parents.originRoute
			// @ts-expect-error -- an optional added backlink may be absent
			const notBare: EventIdBrand<"NoteWritten"> = trip.parents.note
			return [required, optional, notBare]
		}
		expect(check).toBeTypeOf("function")
	})

	it("writers must supply a required added backlink", () => {
		const chain = () =>
			DraftEventChain.create(registry).add("trip", {
				tag: "TripObserved",
				payload: { count: 1 },
				// @ts-expect-error -- `network` is required now
				backlinks: { route: brand<"RouteAdded">(route.id) },
			})
		expect(chain).toBeTypeOf("function")
	})

	it("migrate can reach only the closure", () => {
		const attempts = () => [
			base.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				required: true,
				migrate: () =>
					// @ts-expect-error -- the store is not in migrate's environment
					Effect.flatMap(EventStoreReader, (reader) =>
						reader
							.getById("x")
							.pipe(Effect.map((node) => node.id as EventIdBrand<"NetworkCreated">))
					),
			}),
			base.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				required: true,
				// @ts-expect-error -- a required migration returns the id, not an Option
				migrate: () => Effect.succeed(Option.none()),
			}),
			base.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				// @ts-expect-error -- an optional migration returns an Option
				migrate: (event) => Effect.succeed(event.parents.route),
			}),
			base.addBacklink("TripObserved", {
				key: "network",
				target: "NetworkCreated",
				required: true,
				migrate: (event) =>
					event.backlinks.route.pipe(
						Effect.map((r) => {
							// @ts-expect-error -- a closure node offers no descendants
							const children: unknown = r.children
							return children as EventIdBrand<"NetworkCreated">
						})
					),
			}),
		]
		expect(attempts).toBeTypeOf("function")
	})
})

describe("deprecate", () => {
	it("records the deprecation on the registry", () => {
		expect(registry.events.OldThing.deprecation).toEqual({
			reason: "split into finer events",
			supersededBy: ["NewThing"],
		})
	})

	it("deprecated tags cannot be emitted (types)", () => {
		const attempts = () => [
			DraftEventChain.create(registry).add("old", {
				// @ts-expect-error -- OldThing is deprecated
				tag: "OldThing",
				payload: { name: "x" },
				backlinks: {},
			}),
			DraftEventChain.create(registry).add({
				// @ts-expect-error -- OldThing is deprecated
				tag: "OldThing",
				payload: { name: "x" },
				backlinks: {},
			}),
			new CommandRegistry(registry)
				.defineCommand("EmitOld", { version: "1.0.0", summary: "" })
				.withInput(S.Struct({}))
				// @ts-expect-error -- OldThing is deprecated
				.emits(["OldThing"]),
			new CommandRegistry(registry)
				.defineCommand("EmitNew", { version: "1.0.0", summary: "" })
				.withInput(S.Struct({}))
				.emits(["NewThing"]),
		]
		expect(attempts).toBeTypeOf("function")
	})

	stores.forEach(([name, layer]) =>
		it.effect(`${name}: appending a deprecated event fails; stored ones read`, () =>
			Effect.gen(function* () {
				const store = yield* seed
				// Built around the types, as a stale caller would.
				const chain = DraftEventChain.create(base).add("old", {
					tag: "OldThing",
					payload: { name: "new" },
					backlinks: {},
				}) as unknown as DraftEventChain<typeof registry, { old: "OldThing" }>
				const failure = yield* store.append(chain).pipe(Effect.flip)
				expect(failure._tag).toBe("DeprecatedEventEmitted")
				expect(failure.message).toContain("Emit NewThing instead")

				const held = yield* store.getById(oldThing.id)
				expect(held.payload).toEqual({ name: "legacy" })
				expect(yield* store.count(makeLineageEventFilter(registry, "OldThing"))).toBe(1)
			}).pipe(Effect.provide(layer(registry)))
		)
	)
})

// ============================================================================
// Refusals, and what Registry.define returns (T11, DR-65)
// ============================================================================

const twoTags = () =>
	Registry.define({
		Test: {
			A: { payload: {}, oneFactPer: "occurrence" },
			B: { payload: {}, backlinks: { a: "A" }, oneFactPer: ["a"] },
		},
	})

const threeTags = () =>
	Registry.define({
		Test: {
			A: { payload: {}, oneFactPer: "occurrence" },
			B: { payload: {}, backlinks: { a: "A" }, oneFactPer: ["a"] },
			C: { payload: {}, oneFactPer: "occurrence" },
		},
	})

const noMigrate = () => Effect.succeed(Option.none())

describe("registry refusals", () => {
	it("define refuses a tag defined in two domains", () => {
		expect(() =>
			Registry.define({
				One: { A: { payload: {}, oneFactPer: "occurrence" } },
				Two: { A: { payload: {}, oneFactPer: "occurrence" } },
			} as never)
		).toThrow(/"A" is defined in "One" and in "Two"/)
	})

	it("addBacklink refuses a backlink from a tag to itself", () => {
		expect(() => twoTags().addBacklink("B", { key: "self", target: "B", migrate: noMigrate })).toThrow(
			/"B" cannot backlink to itself/
		)
	})

	it("addBacklink refuses a backlink that closes a cycle", () => {
		expect(() => twoTags().addBacklink("A", { key: "later", target: "B", migrate: noMigrate })).toThrow(
			/"A" cannot backlink to "B": backlink cycle A → B → A/
		)
	})

	it("addBacklink refuses a union with a member that closes a cycle", () => {
		expect(() =>
			threeTags().addBacklink("A", { key: "either", target: ["C", "B"], migrate: noMigrate })
		).toThrow(/"A" cannot backlink to "B"/)
	})

	it("addBacklink accepts a target with no path back", () => {
		const reg = threeTags().addBacklink("C", { key: "b", target: "B", migrate: noMigrate })
		expect(Object.keys(reg.events.C.backlinks)).toEqual(["b"])
	})
})

describe("a defined registry", () => {
	const sealed = twoTags()

	it("has no add and no seal at run time", () => {
		for (const method of ["add", "seal"]) {
			expect(method in sealed, method).toBe(false)
		}
	})

	it("keeps the read surface", () => {
		expect(Object.keys(sealed.events)).toEqual(["A", "B"])
		expect("groups" in sealed).toBe(false)
		// The store-backed schemas are free functions now (`StoreSchemas.ts`).
		expect("eventId" in sealed).toBe(false)
		expect("liveEventNode" in sealed).toBe(false)
	})

	it("freezes the object, its maps and its definitions", () => {
		expect(Object.isFrozen(sealed)).toBe(true)
		expect(Object.isFrozen(sealed.events)).toBe(true)
		expect(Object.isFrozen(sealed.events.B)).toBe(true)
		expect(Object.isFrozen(sealed.events.B.backlinks)).toBe(true)
		expect(() => {
			;(sealed.events as Record<string, unknown>).C = sealed.events.A
		}).toThrow(TypeError)
	})

	it("leaves the registry an evolution is called on unchanged", () => {
		const registry = twoTags()
		const deprecated = registry.deprecate("B", { reason: "gone" })
		expect((registry.events.B as { readonly deprecation?: unknown }).deprecation).toBeUndefined()
		expect(deprecated.events.B.deprecation).toEqual({ reason: "gone", supersededBy: [] })
	})
})
