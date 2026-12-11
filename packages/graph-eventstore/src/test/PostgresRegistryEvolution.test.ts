import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schedule } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import {
	base,
	network,
	oldThing,
	oldTrip,
	registry,
	route,
	seed,
} from "./registryEvolutionFixtures.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { Trip } from "./registryEvolutionFixtures.js"

const table = "evolution_events"

const clean = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DROP VIEW IF EXISTS ${sql(`${table}_effective_backlinks`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_backlink_migrations`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_sync_status`)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(table)}`
	yield* sql`DROP TABLE IF EXISTS ${sql(`${table}_schema_meta`)}`
}).pipe(Effect.provide(TestSqlLayer), Effect.orDie)

const storeLayer = (
	reg: SealedEventRegistry,
	options?: { readonly backfillBacklinkMigrations?: boolean }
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
				expect(trip.immediateBacklinkIds.network).toBe(network.id)
				expect(trip.immediateBacklinkIds.originRoute).toEqual(Option.some(route.id))
				expect(trip.immediateBacklinkIds.note).toEqual(Option.none())
				expect(trip.encodedBacklinks).toEqual({ route: route.id })

				// The events table itself is untouched.
				const sql = yield* SqlClient.SqlClient
				const [row] = yield* sql<{ backlinks: unknown }>`
					SELECT backlinks FROM ${sql(table)} WHERE id = ${oldTrip.id}
				`
				expect(row?.backlinks).toEqual({ route: route.id })

				// The view merges migrated keys for SQL consumers.
				const [effective] = yield* sql<{ backlinks: unknown }>`
					SELECT backlinks FROM ${sql(`${table}_effective_backlinks`)}
					WHERE id = ${oldTrip.id}
				`
				expect(effective?.backlinks).toEqual({
					route: route.id,
					network: network.id,
					originRoute: route.id,
				})

				// Lineage through the migrated key: already in flat_ids.
				expect(
					yield* store.queryCount(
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
})
