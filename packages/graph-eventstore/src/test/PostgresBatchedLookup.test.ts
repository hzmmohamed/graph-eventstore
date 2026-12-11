import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer, Ref } from "effect"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import type { EventIdBrand } from "../GraphNode.js"
import { prefetchParents } from "../projector/CatchUp.js"
import { stressRegistry } from "./fixtures.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const TABLE = "batched_lookup_events"

/** A Postgres store on its own table, emptied every time the layer builds. */
const store = PostgresStoreLayer(stressRegistry, { tableName: TABLE }).pipe(
	Layer.provideMerge(TestSqlLayer),
	Layer.tap((context) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(`${TABLE}_sync_status`)}`
			yield* sql`DELETE FROM ${sql(TABLE)}`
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

/** How many single-id and batched event reads `effect` makes. */
const eventReads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const single = yield* Ref.make(0)
		const batched = yield* Ref.make(0)
		const result = yield* effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) =>
				Effect.as(
					Effect.sync(() => statement.compile()[0]).pipe(
						Effect.flatMap((text) =>
							text.includes("WHERE id = ANY(")
								? Ref.update(batched, (n) => n + 1)
								: /FROM "[a-z_]+"\s+WHERE id = \$1\s*$/.test(text)
									? Ref.update(single, (n) => n + 1)
									: Effect.void
						)
					),
					statement
				)
			)
		)
		return { result, single: yield* Ref.get(single), batched: yield* Ref.get(batched) }
	})

/** Trips appended under one project, none of them in the store's lookup cache yet. */
const trips = (n: number) =>
	Effect.gen(function* () {
		const events = yield* EventStore
		const { namedIds } = yield* events.append(orgAndProject)
		const ids = yield* Effect.forEach(Arr.range(1, n), (i) =>
			Effect.map(events.append(trip(namedIds.project, 1 + i)), (r) => r.namedIds.trip)
		)
		return { project: namedIds.project, ids }
	})

describePg("Postgres getById: cache misses batched", () => {
	it.effect("misses requested together are one read; each node is its own", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const { ids } = yield* trips(30)
			const { result, single, batched } = yield* eventReads(
				Effect.forEach(ids, (id) => events.getById(id), { concurrency: "unbounded" })
			)
			expect(batched).toBe(1)
			expect(single).toBe(0)
			expect(Arr.map(result, (n) => n.id)).toEqual(ids)
			expect(Arr.every(result, (n) => n.tag === "Trip")).toBe(true)
			// Now cached: no read at all.
			const again = yield* eventReads(
				Effect.forEach(ids, (id) => events.getById(id), { concurrency: "unbounded" })
			)
			expect(again.batched + again.single).toBe(0)
		}).pipe(Effect.provide(store))
	)

	it.effect("an id not stored fails alone; the others of its batch are read", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const { ids } = yield* trips(3)
			const missing = "bciqmissingmissingmissingmissingmissingmissingmissing"
			const exits = yield* Effect.forEach(
				[...ids, missing],
				(id) => Effect.exit(events.getById(id)),
				{
					concurrency: "unbounded",
				}
			)
			expect(Arr.map(Arr.take(exits, 3), Exit.isSuccess)).toEqual([true, true, true])
			const last = exits[3]
			expect(last !== undefined && Exit.isFailure(last)).toBe(true)
			expect(
				last !== undefined && Exit.isFailure(last) ? JSON.stringify(last.cause) : ""
			).toContain("EventNotFoundError")
		}).pipe(Effect.provide(store))
	)

	it.effect(
		"prefetchParents: the parents of a run in one read; fetching them one by one reads none",
		() =>
			Effect.gen(function* () {
				const events = yield* EventStore
				const { ids } = yield* trips(12)
				// A run of surveys, each backlinking its own trip. Appending each
				// one now also checks its trip's tag (`backlinkTagMismatch`,
				// 2026-11-08 incident) — but against `externalParents`, the batch
				// read `append` already does for `flat_ids`/`backlink_paths`
				// regardless of commutativity rules, not against the `getById`
				// cache this file tests. So it adds no read here.
				const surveys = yield* Effect.forEach(ids, (id, i) =>
					Effect.flatMap(
						events.append(
							DraftEventChain.create(stressRegistry).addWithRef("survey", {
								tag: "Survey",
								payload: {},
								backlinks: { trip: id },
								occurredAt: at(40 + i),
							})
						),
						(r) => events.getById(r.namedIds.survey)
					)
				)
				const prefetched = yield* eventReads(prefetchParents(surveys))
				expect(prefetched.batched).toBe(1)
				expect(prefetched.single).toBe(0)
				const oneByOne = yield* eventReads(Effect.forEach(ids, (id) => events.getById(id)))
				expect(oneByOne.batched + oneByOne.single).toBe(0)
			}).pipe(Effect.provide(store))
	)
})
