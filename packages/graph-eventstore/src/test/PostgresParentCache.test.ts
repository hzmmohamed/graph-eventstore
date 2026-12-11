import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Ref } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import type { EventIdBrand } from "../GraphNode.js"
import { stressRegistry } from "./fixtures.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** A Postgres store on its own table, emptied every time the layer builds. */
const storeOn = (tableName: string) =>
	PostgresStoreLayer(stressRegistry, { tableName }).pipe(
		Layer.provideMerge(TestSqlLayer),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql(`${tableName}_sync_status`)}`
				yield* sql`DELETE FROM ${sql(tableName)}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, minute))

const orgAndProject = DraftEventChain.create(stressRegistry)
	.addWithRef("org", { tag: "Organization", payload: {}, backlinks: {}, occurredAt: at(0) })
	.addWithRef("project", (ctx) => ({
		tag: "Project",
		payload: {},
		backlinks: { org: ctx.refs.org },
		occurredAt: at(1),
	}))

const trip = (project: EventIdBrand<"Project">, minute: number) =>
	DraftEventChain.create(stressRegistry).addWithRef("trip", {
		tag: "Trip",
		payload: {},
		backlinks: { project },
		occurredAt: at(minute),
	})

/** How many external-parent reads `effect` makes. */
const parentReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const reads = yield* Ref.make(0)
		const result = yield* effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) =>
				Effect.as(
					Effect.when(
						Ref.update(reads, (n) => n + 1),
						Effect.sync(() =>
							statement.compile()[0].includes("SELECT id, tag, flat_ids, backlink_paths FROM")
						)
					),
					statement
				)
			)
		)
		return { result, reads: yield* Ref.get(reads) }
	})

const storedRow = (table: string, id: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [row] = yield* sql`
			SELECT tag, backlinks, flat_ids, backlink_paths FROM ${sql(table)} WHERE id = ${id}
		`.withoutTransform
		return row
	})

describePg("Postgres append's parent cache", () => {
	it.effect("reads an external parent once; later appends take it from the cache", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { namedIds } = yield* store.append(orgAndProject)
			// The chain's own new events are never cached: the first child reads its parent.
			const first = yield* parentReads(store.append(trip(namedIds.project, 2)))
			expect(first.reads).toBe(1)
			const second = yield* parentReads(store.append(trip(namedIds.project, 3)))
			expect(second.reads).toBe(0)
			const third = yield* parentReads(store.append(trip(namedIds.project, 4)))
			expect(third.reads).toBe(0)
		}).pipe(Effect.provide(storeOn("parent_cache_hit_events")))
	)

	it.effect("writes the rows a cold store writes", () =>
		Effect.gen(function* () {
			// Warm: the parent cached by an earlier child, then the child of interest.
			const warm = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const { namedIds } = yield* store.append(orgAndProject)
				yield* store.append(trip(namedIds.project, 2))
				const { result, reads } = yield* parentReads(store.append(trip(namedIds.project, 3)))
				return { reads, row: yield* storedRow("parent_cache_warm_events", result.ids[0]!) }
			}).pipe(Effect.provide(storeOn("parent_cache_warm_events")))
			// Cold: the same child, its parent read from the table.
			const cold = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const { namedIds } = yield* store.append(orgAndProject)
				const { result, reads } = yield* parentReads(store.append(trip(namedIds.project, 3)))
				return { reads, row: yield* storedRow("parent_cache_cold_events", result.ids[0]!) }
			}).pipe(Effect.provide(storeOn("parent_cache_cold_events")))
			expect(warm.reads).toBe(0)
			expect(cold.reads).toBe(1)
			expect(warm.row).toEqual(cold.row)
			expect((warm.row?.flat_ids as ReadonlyArray<string>).length).toBe(2)
		})
	)

	it.effect("a rolled-back transaction caches nothing it read", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const sql = yield* SqlClient.SqlClient
			const { namedIds } = yield* store.append(orgAndProject)
			// In a caller's transaction: a parent written in it, read by the next
			// append, then the whole transaction rolled back.
			const rolledBack = yield* Effect.gen(function* () {
				const { namedIds: ids } = yield* store.append(trip(namedIds.project, 2))
				yield* store.append(
					DraftEventChain.create(stressRegistry).add({
						tag: "Survey",
						payload: {},
						backlinks: { trip: ids.trip },
						occurredAt: at(3),
					})
				)
				return yield* Effect.fail({ _tag: "RollBack" as const, trip: ids.trip })
			}).pipe(
				sql.withTransaction,
				Effect.flip,
				Effect.map((e) => ("trip" in e ? e.trip : undefined))
			)
			expect(rolledBack).toBeDefined()
			// The trip is gone, and its metadata was not cached: the read happens again.
			const again = yield* parentReads(store.append(trip(namedIds.project, 2)))
			expect(again.result.ids[0]).toBe(rolledBack)
			const child = yield* parentReads(
				store.append(
					DraftEventChain.create(stressRegistry).add({
						tag: "Survey",
						payload: {},
						backlinks: { trip: again.result.ids[0] as EventIdBrand<"Trip"> },
						occurredAt: at(3),
					})
				)
			)
			expect(child.reads).toBe(1)
			expect(
				(yield* storedRow("parent_cache_rollback_events", child.result.ids[0]!))?.flat_ids
			).toHaveLength(3)
		}).pipe(Effect.provide(storeOn("parent_cache_rollback_events")))
	)

	it.effect("concurrent appends off one parent all write its closure", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { namedIds } = yield* store.append(orgAndProject)
			const results = yield* Effect.forEach(
				Array.from({ length: 12 }, (_, i) => i + 2),
				(minute) => store.append(trip(namedIds.project, minute)),
				{ concurrency: 6 }
			)
			const rows = yield* Effect.forEach(results, (r) =>
				storedRow("parent_cache_concurrent_events", r.ids[0]!)
			)
			expect(rows.map((row) => [...(row?.flat_ids as ReadonlyArray<string>)].sort())).toEqual(
				rows.map(() => [namedIds.org, namedIds.project].sort())
			)
		}).pipe(Effect.provide(storeOn("parent_cache_concurrent_events")))
	)
})
