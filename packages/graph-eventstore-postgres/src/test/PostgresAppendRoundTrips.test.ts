/**
 * T18 (second half, Effect 4.2.1 note): the Postgres `append`'s round trips.
 *
 * A tracer counts the client spans of one append: every statement, `sql.batch`,
 * `BEGIN` and `COMMIT` is one span and one round trip to the server. Before
 * T18 the advisory lock, the parents read, the insert, the pending-row insert
 * and the `MAX(sequence_number)` read were each their own round trip; now the
 * lock goes with the first read, and the insert (the pending row a CTE of it)
 * with the `MAX` read, as `sql.batch`es.
 *
 * Measured on the same cases before the change (PR38): 6 round trips for a
 * chain with no external parent, 7 for a stored parent read from the table,
 * 8 for an append validated against a context. After: 3, 4 and 5.
 */
import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Option, Tracer } from "effect"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { decodePosition } from "../../../graph-eventstore/src/Position.js"
import type { EventIdBrand } from "../../../graph-eventstore/src/GraphNode.js"
import type { Position } from "../../../graph-eventstore/src/Position.js"
import { stressRegistry } from "../../../graph-eventstore/src/test/fixtures.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

/** The sequence number inside a position this store issued. */
const seqOf = (position: Position) => Option.getOrThrow(decodePosition(position)).seq

const TABLE = "append_round_trip_events"

/** A Postgres store on its own table, emptied every time the layer builds. */
const store = PostgresStoreLayer(stressRegistry, { tableName: TABLE, trackPending: true }).pipe(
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
	.add("org", { tag: "Organization", payload: {}, backlinks: {}, occurredAt: at(0) })
	.add("project", (ctx) => ({
		tag: "Project",
		payload: {},
		backlinks: { org: ctx.refs.org },
		occurredAt: at(1),
	}))

const trip = (project: EventIdBrand<"Project">, minute: number) =>
	DraftEventChain.create(stressRegistry).add("trip", {
		tag: "Trip",
		payload: {},
		backlinks: { project },
		occurredAt: at(minute),
	})

/** The round trips `effect` makes: its client spans, by name. */
const roundTrips = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const spans: Array<string> = []
		const tracer = Tracer.make({
			span(options) {
				if (options.kind === "client") spans.push(options.name)
				return new Tracer.NativeSpan(options)
			},
		})
		const result = yield* Effect.withTracer(effect, tracer)
		return { result, spans }
	})

describePg("Postgres append: round trips (T18)", () => {
	it.effect("a chain with no external parent: BEGIN, lock + insert + MAX, COMMIT", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const { spans } = yield* roundTrips(events.append(orgAndProject))
			expect(spans.length, spans.join(", ")).toBe(3)
		}).pipe(Effect.provide(store))
	)

	it.effect("a stored parent read from the table: the lock goes with that read, then insert + MAX", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const { namedIds } = yield* events.append(orgAndProject)
			const { spans } = yield* roundTrips(events.append(trip(namedIds.project, 2)))
			expect(spans.length, spans.join(", ")).toBe(4)
		}).pipe(Effect.provide(store))
	)

	it.effect("validated against a context: the lock goes with the conflict read, then the parents read", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const { namedIds } = yield* events.append(orgAndProject)
			const context = yield* events.captureContext({
				trips: tripsFilter(),
			})
			const { spans } = yield* roundTrips(
				events.append(trip(namedIds.project, 3), { validatedAgainst: context })
			)
			expect(spans.length, spans.join(", ")).toBe(5)
		}).pipe(Effect.provide(store))
	)

	it.effect("the batched append writes what it wrote before: rows, pending rows, sequence", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const sql = yield* SqlClient.SqlClient
			const first = yield* events.append(orgAndProject)
			const again = yield* events.append(orgAndProject)
			const second = yield* events.append(trip(first.namedIds.project, 4))
			const pending = yield* sql<{ n: string }>`SELECT COUNT(*) AS n FROM ${sql(`${TABLE}_sync_status`)}`
			expect({
				firstInserted: first.insertedIds.length,
				againInserted: again.insertedIds.length,
				againSequence: again.position === first.position,
				secondAfter: seqOf(second.position) > seqOf(first.position),
				pending: Number(pending[0].n),
			}).toEqual({
				firstInserted: 2,
				againInserted: 0,
				againSequence: true,
				secondAfter: true,
				pending: 3,
			})
		}).pipe(Effect.provide(store))
	)
})

const tripsFilter = () => makeLineageEventFilter(stressRegistry, "Trip")
