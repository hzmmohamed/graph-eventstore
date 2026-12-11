import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Ref } from "effect"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../../graph-eventstore/src/EventHash.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../Layers.js"
import type { EventIdBrand } from "../../../graph-eventstore/src/GraphNode.js"
import { prefetchParents } from "../../../graph-eventstore/src/projector/CatchUp.js"
import { stressRegistry } from "../../../graph-eventstore/src/test/fixtures.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import { SyncInbox } from "../../../graph-eventstore/src/SyncPorts.js"

const TABLE = "batched_lookup_events"

/** A Postgres store on its own table, emptied every time the layer builds. */
const store = PostgresStoreLayer(stressRegistry, { tableName: TABLE }).pipe(
	Layer.provideMerge(TestSqlLayer),
	Layer.tap((context) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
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
							DraftEventChain.create(stressRegistry).add("survey", {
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

/** An organization stored as a replica would store it: its id known before it is held. */
const replicatedOrg = (minute: number) => {
	const occurredAt = at(minute)
	const id = toWireEventId(hashEvent({ tag: "Organization", payload: {}, occurredAt, backlinks: {} }))
	return { id, tag: "Organization", payload: {}, backlinks: {}, occurredAt, persistedAt: occurredAt }
}

/** Why `exit` failed, as text (empty for a success). */
const failureText = (exit: Exit.Exit<unknown, unknown>) =>
	Exit.isFailure(exit) ? JSON.stringify(exit.cause) : ""

describePg("Postgres getById: transactions and the batched lookup", () => {
	it.effect("two transactions read one id at once: each on its own connection; nothing cached", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const sql = yield* SqlClient.SqlClient
			const written = yield* Deferred.make<string>()
			const ready = yield* Deferred.make<void>()
			const rollBack = <A>(effect: Effect.Effect<A, unknown>) =>
				sql
					.withTransaction(Effect.flatMap(effect, (value) => Effect.fail({ value })))
					.pipe(
						Effect.flip,
						Effect.map((e) => (e as { readonly value: A }).value)
					)
			// A appends an organization and reads it in its transaction; B, in
			// another transaction, reads the same id at the same moment. Batched
			// on A's connection B would see it; on B's or the pool's A would not.
			const writer = rollBack(
				Effect.gen(function* () {
					const { namedIds } = yield* events.append(
						DraftEventChain.create(stressRegistry).add("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
							occurredAt: at(10),
						})
					)
					yield* Deferred.succeed(written, namedIds.org)
					yield* Deferred.await(ready)
					return { id: namedIds.org, exit: yield* Effect.exit(events.getById(namedIds.org)) }
				})
			)
			const reader = rollBack(
				Effect.gen(function* () {
					// A statement first, so the transaction holds its connection.
					yield* sql`SELECT 1`
					const id = yield* Deferred.await(written)
					yield* Deferred.succeed(ready, undefined)
					return yield* Effect.exit(events.getById(id))
				})
			)
			const [a, b] = yield* Effect.all([writer, reader], { concurrency: 2 })
			expect(failureText(a.exit)).toBe("")
			expect(Exit.isSuccess(a.exit) && a.exit.value.id).toBe(a.id)
			expect(failureText(b)).toContain("EventNotFoundError")
			// Rolled back: what A read inside its transaction was not cached.
			expect(failureText(yield* Effect.exit(events.getById(a.id)))).toContain("EventNotFoundError")
		}).pipe(Effect.provide(store))
	)

	it.effect("a caller interrupted inside a transaction does not fail a caller outside it", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const sql = yield* SqlClient.SqlClient
			const { ids } = yield* trips(20)
			for (const id of ids) {
				const inside = yield* Effect.forkChild(
					sql.withTransaction(Effect.andThen(events.getById(id), Effect.never))
				)
				const outside = yield* Effect.forkChild(events.getById(id))
				yield* Effect.yieldNow
				yield* Fiber.interrupt(inside)
				const exit = yield* Fiber.await(outside)
				expect(failureText(exit)).toBe("")
				expect(Exit.isSuccess(exit) && exit.value.id).toBe(id)
			}
		}).pipe(Effect.provide(store))
	)

	it.effect("a failed lookup is not cached", () =>
		Effect.gen(function* () {
			const events = yield* EventStore
			const org = replicatedOrg(20)
			expect(failureText(yield* Effect.exit(events.getById(org.id)))).toContain(
				"EventNotFoundError"
			)
			yield* (yield* SyncInbox).insertReplicatedEvent(org)
			expect((yield* events.getById(org.id)).id).toBe(org.id)
		}).pipe(Effect.provide(store))
	)

	it.effect(
		"a store built, used and closed inside one scope, twice, leaves no cached transaction state",
		() =>
			Effect.gen(function* () {
				const org = replicatedOrg(30)
				/** One execution: its own pool and store, closed with the scope. */
				const execution = Effect.scoped(
					Effect.gen(function* () {
						const context = yield* Layer.build(store)
						return yield* Effect.gen(function* () {
							const events = yield* EventStore
							const sql = yield* SqlClient.SqlClient
							const { ids } = yield* trips(3)
							// Read inside a transaction, one caller interrupted mid-read.
							const inside = yield* sql.withTransaction(
								Effect.forEach(ids, (id) => events.getById(id), { concurrency: "unbounded" })
							)
							const interrupted = yield* Effect.forkChild(
								sql.withTransaction(Effect.andThen(events.getById(org.id), Effect.never))
							)
							yield* Effect.yieldNow
							yield* Fiber.interrupt(interrupted)
							const outside = yield* Effect.forEach(ids, (id) => events.getById(id), {
								concurrency: "unbounded",
							})
							return { inside: inside.map((n) => n.id), outside: outside.map((n) => n.id), ids }
						}).pipe(Effect.provide(context))
					})
				)
				yield* Effect.gen(function* () {
					yield* (yield* SyncInbox).insertReplicatedEvent(org)
				}).pipe(Effect.provide(store))
				for (let run = 0; run < 2; run++) {
					const { inside, outside, ids } = yield* execution
					expect(inside).toEqual(ids)
					expect(outside).toEqual(ids)
				}
			})
	)
})
