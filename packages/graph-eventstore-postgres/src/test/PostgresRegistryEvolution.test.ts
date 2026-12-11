import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Ref, Schedule, Stream } from "effect"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import { SyncInbox } from "../../../graph-eventstore/src/SyncPorts.js"
import {
	base,
	network,
	oldThing,
	oldTrip,
	registry,
	route,
	seed,
	stored,
} from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import type { EventIdBrand } from "../../../graph-eventstore/src/GraphNode.js"
import type { Trip } from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"
import { storedFormOf } from "../../../graph-eventstore/src/test/storedForm.js"

const table = "evolution_events"

const clean = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	// A view an older build left on the table.
	yield* sql`DROP VIEW IF EXISTS ${sql(`${table}_effective_backlinks`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_backlink_migrations`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_sync_status`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(table)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_schema_meta`)}`
}).pipe(Effect.provide(TestSqlLayer), Effect.orDie)

const storeLayer = (
	reg: SealedEventRegistry,
	options?: {
		readonly backfillBacklinkMigrations?: boolean
		readonly backlinkMigrationCacheCapacity?: number
	}
) =>
	PostgresStoreLayer(reg, { tableName: table, ...options }).pipe(Layer.provideMerge(TestSqlLayer))

const sideRows = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	return yield* sql<{ key: string; target_id: string | null }>`
		SELECT key, target_id FROM ${sql(`${table}_backlink_migrations`)}
		WHERE event_id = ${oldTrip.id}
		ORDER BY key
	`
})

describePg("Postgres: addBacklink migrations", () => {
	it.effect("derives added backlinks and materialises them beside the events", () =>
		Effect.gen(function* () {
			yield* clean
			yield* Effect.gen(function* () {
				const store = yield* seed
				// The replicate hook already materialised the old trip's rows.
				expect(yield* sideRows).toEqual([
					{ key: "network", target_id: network.id },
					{ key: "note", target_id: null },
					{ key: "originRoute", target_id: route.id },
				])

				const trip = (yield* store.getById(oldTrip.id)) as unknown as Trip
				expect(trip.parents.network).toBe(network.id)
				expect(trip.parents.originRoute).toBe(route.id)
				expect(trip.parents.note).toBeUndefined()
				expect((yield* storedFormOf(oldTrip.id)).parents).toEqual({ route: route.id })

				// The events table itself is untouched.
				const sql = yield* SqlClient.SqlClient
				const [row] = yield* sql<{ backlinks: unknown }>`
					SELECT backlinks FROM ${sql(table)} WHERE id = ${oldTrip.id}
				`
				expect(row?.backlinks).toEqual({ route: route.id })

				// No view merges them for SQL consumers any more (T06: never read).
				const [view] = yield* sql<{ view: string | null }>`
					SELECT to_regclass(${`${table}_effective_backlinks`})::text AS view
				`
				expect(view?.view).toBeNull()

				// Lineage through the migrated key: already in flat_ids.
				expect(
					yield* store.count(
						makeLineageEventFilter(registry, "TripObserved", {
							tracesTo: {
								// Reachable directly and through the route (DR-06): any role.
								NetworkCreated: {
									ids: [network.id as unknown as EventIdBrand<"NetworkCreated">],
									anyRole: true,
								},
							},
						})
					)
				).toBe(1)
			}).pipe(Effect.provide(storeLayer(registry)))
		})
	)

	it.live("the startup backfill materialises events stored before the migration", () =>
		Effect.gen(function* () {
			yield* clean
			// An older build: no migrations, so nothing is materialised.
			yield* seed.pipe(Effect.provide(storeLayer(base.seal())))
			expect(yield* sideRows.pipe(Effect.provide(TestSqlLayer))).toEqual([])

			// The new build's store backfills in the background, without a read.
			yield* Effect.gen(function* () {
				yield* EventStore
				const rows = yield* sideRows.pipe(
					Effect.filterOrFail((r) => r.length === 3),
					Effect.retry(Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(50)]))
				)
				expect(rows.map((r) => r.key)).toEqual(["network", "note", "originRoute"])
				const sql = yield* SqlClient.SqlClient
				const [watermark] = yield* sql<{ value: string }>`
					SELECT value FROM ${sql(`${table}_schema_meta`)}
					WHERE key = 'backlink_migrations:TripObserved:network,originRoute,note'
				`
				expect(Number(watermark?.value)).toBeGreaterThan(0)
			}).pipe(Effect.provide(storeLayer(registry)))
		})
	)

	it.effect("appending a deprecated event fails; stored ones still read", () =>
		Effect.gen(function* () {
			yield* clean
			yield* Effect.gen(function* () {
				const store = yield* seed
				const chain = DraftEventChain.create(base).add("old", {
					tag: "OldThing",
					payload: { name: "new" },
					backlinks: {},
				}) as unknown as DraftEventChain<typeof registry, { old: "OldThing" }>
				const failure = yield* store.append(chain).pipe(Effect.flip)
				expect(failure._tag).toBe("DeprecatedEventEmitted")
				const held = yield* store.getById(oldThing.id)
				expect(held.payload).toEqual({ name: "legacy" })
			}).pipe(Effect.provide(storeLayer(registry)))
		})
	)

	it.effect("reading 500 migrated events reads the side table in batches; results equal the unbatched path", () =>
		Effect.gen(function* () {
			yield* clean
			const trips = Arr.map(Arr.range(1, 500), (count) =>
				stored("TripObserved", { count }, { route: route.id })
			)
			// An older build stored them: nothing materialised.
			yield* Effect.gen(function* () {
				const inbox = yield* SyncInbox
				yield* Effect.forEach([network, route, ...trips], (e) => inbox.insertReplicatedEvent(e), {
					discard: true,
				})
			}).pipe(Effect.provide(storeLayer(base.seal())))

			/** Side-table reads `effect` makes, counted as its statements compile. */
			const sideTableReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
				Effect.gen(function* () {
					const reads = yield* Ref.make(0)
					const result = yield* effect.pipe(
						Effect.provideService(Statement.CurrentTransformer, (statement) =>
							Effect.as(
								Effect.sync(() => statement.compile()[0]).pipe(
									Effect.flatMap((text) =>
										/^\s*SELECT[\s\S]*_backlink_migrations/.test(text)
											? Ref.update(reads, (n) => n + 1)
											: Effect.void
									)
								),
								statement
							)
						)
					)
					return { result, reads: yield* Ref.get(reads) }
				})
			const view = (trip: Trip) => ({
				id: trip.id,
				network: trip.parents.network,
				originRoute: trip.parents.originRoute,
				note: trip.parents.note,
			})
			/** Every trip, read by `query` in a fresh store (an empty migration cache). */
			const readAll = Effect.gen(function* () {
				const store = yield* EventStore
				return yield* sideTableReads(
					Effect.flatMap(
						store.query(makeLineageEventFilter(registry, "TripObserved")),
						Stream.runCollect
					)
				)
			}).pipe(Effect.provide(storeLayer(registry, { backfillBacklinkMigrations: false })))

			// First read: nothing materialised, every trip derived and saved.
			const first = yield* readAll
			expect(first.result.length).toBe(500)
			expect(first.reads).toBeGreaterThan(0)
			expect(first.reads).toBeLessThanOrEqual(40)
			// Second read: every trip loaded from the side table.
			const second = yield* readAll
			expect(second.reads).toBeGreaterThan(0)
			expect(second.reads).toBeLessThanOrEqual(40)

			// The unbatched path: one getById after another, in a fresh store.
			const oneByOne = yield* Effect.gen(function* () {
				const store = yield* EventStore
				return yield* Effect.forEach(first.result, (trip) => store.getById(trip.id))
			}).pipe(Effect.provide(storeLayer(registry, { backfillBacklinkMigrations: false })))
			const expected = Arr.map(oneByOne, (t) => view(t as unknown as Trip))
			expect(Arr.map(first.result, (t) => view(t as unknown as Trip))).toEqual(expected)
			expect(Arr.map(second.result, (t) => view(t as unknown as Trip))).toEqual(expected)
			expect(expected[0]?.network).toBe(network.id)
			expect(expected[0]?.originRoute).toBe(route.id)

			// The migration cache: kept within a store, up to its capacity.
			const twice = (capacity?: number) =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const read = sideTableReads(
						Effect.flatMap(
							store.query(makeLineageEventFilter(registry, "TripObserved")),
							Stream.runCollect
						)
					)
					yield* read
					return (yield* read).reads
				}).pipe(
					Effect.provide(
						storeLayer(registry, {
							backfillBacklinkMigrations: false,
							...(capacity === undefined ? {} : { backlinkMigrationCacheCapacity: capacity }),
						})
					)
				)
			expect(yield* twice()).toBe(0)
			expect(yield* twice(10)).toBeGreaterThan(0)
		})
	)
})
