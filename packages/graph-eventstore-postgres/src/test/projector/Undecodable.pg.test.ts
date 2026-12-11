/**
 * Unreadable stored rows (owner's decision (a), projector runtime plan,
 * 2026-10-15), against Postgres. Runs with `GES_PG_URL` set.
 *
 * Events are written with one registry and read with another, as a release
 * that changed a schema in place would: `Note` reads only `{ text: "ok" }`
 * now, and `Gone` is not in the reading registry at all. The store table is a
 * throwaway one (`zz_projtest_undecodable_<random>`, dropped afterwards), the
 * projectors' schemas are the harness's scratch schemas.
 *
 * - The store reports an undecodable row per event (`UndecodableEvent`) to a
 *   reader that asks, in `query` and `subscribe`, and fails with the
 *   named `StoredPayloadUndecodable` otherwise; it counts the events of tags
 *   its registry does not know.
 * - The declared runtime skips the row, records it, and continues, caught up
 *   (`runUntilCaughtUp`) and live (`execute`).
 * - The old runtime skips it too, and its gap filler advances past the event of
 *   the unknown tag at the head.
 */
import { Sequenced } from "../../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import {
	Cause,
	Context,
	DateTime,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Predicate,
	Random,
	Ref,
	Schedule,
	Schema as S,
	Stream,
} from "effect"
import * as Arr from "effect/Array"

import { or } from "../../../../graph-eventstore/src/Filter.js"
import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore, EventStoreReader } from "../../../../graph-eventstore/src/EventStore.js"
import type { UndecodableEvent } from "../../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../../Layers.js"
import { makeLineageEventFilter } from "../../../../graph-eventstore/src/LineageEventFilter.js"
import { RelationalProjector } from "../../../../graph-eventstore/src/RelationalProjector.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import { stamp, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { AnyEvent } from "../../../../graph-eventstore/src/projector/Lookup.js"
import type { RuntimeSpec } from "../../../../graph-eventstore/src/projector/Runtime.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"
import * as Undecodable from "../../../../graph-eventstore/src/projector/Undecodable.js"

const group = { U: { label: "U", description: "" } }

/** The registry the events were written with. */
const writer = new EventRegistry()
	.add("Org", { domain: "U", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Note", { domain: "U", payload: S.Struct({ text: S.String }), backlinks: { org: "Org" } })
	.add("Gone", { domain: "U", payload: S.Struct({}), backlinks: { org: "Org" } })

/** The registry they are read with: `Note` narrowed in place, `Gone` removed. */
const reader = new EventRegistry()
	.add("Org", { domain: "U", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Note", {
		domain: "U",
		payload: S.Struct({ text: S.Literal("ok") }),
		backlinks: { org: "Org" },
	})

const base = DateTime.makeUnsafe("2026-10-01T00:00:00Z")
const at = (seconds: number) => DateTime.add(base, { seconds })

/** Org, Note ok, Note bad (undecodable now), Note ok, Gone (unknown now, the head). */
const history = DraftEventChain.create(writer)
	.add("org", { tag: "Org", payload: { name: "o" }, backlinks: {}, occurredAt: at(0) })
	.add("ok1", (ctx) => ({
		tag: "Note",
		payload: { text: "ok" },
		backlinks: { org: ctx.refs.org },
		occurredAt: at(1),
	}))
	.add("bad", (ctx) => ({
		tag: "Note",
		payload: { text: "bad" },
		backlinks: { org: ctx.refs.org },
		occurredAt: at(2),
	}))
	.add("ok2", (ctx) => ({
		tag: "Note",
		payload: { text: "ok" },
		backlinks: { org: ctx.refs.org },
		occurredAt: at(3),
	}))
	.add("gone", (ctx) => ({
		tag: "Gone",
		payload: {},
		backlinks: { org: ctx.refs.org },
		occurredAt: at(4),
	}))

type StoreContext = Context.Context<ProjectorTesting.StoreContext>

interface Written {
	readonly ids: {
		readonly org: string
		readonly ok1: string
		readonly bad: string
		readonly ok2: string
		readonly gone: string
	}
	readonly seq: (id: string) => number
	readonly head: number
	/** The store over the reading registry. */
	readonly store: StoreContext
}

/**
 * A throwaway event table: the history written through the writing registry,
 * then a store over the reading registry. The table and its side tables are
 * dropped afterwards (also on failure).
 */
const withHistory = <A, E, R>(body: (written: Written) => Effect.Effect<A, E, R>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.acquireUseRelease(
			Effect.map(
				Random.nextIntBetween(0, 36 ** 6, { halfOpen: true }),
				(n) => `zz_projtest_undecodable_${n.toString(36).padStart(6, "0")}`
			),
			(table) =>
				Effect.scoped(
					Effect.gen(function* () {
						const written = yield* Layer.build(PostgresStoreLayer(writer, { tableName: table }))
						const result = yield* Effect.provide(
							Effect.flatMap(EventStore, (s) => s.append(history)),
							written
						)
						const seqs = yield* sql<{ id: string; sequence_number: string | number }>`
							SELECT id, sequence_number FROM ${sql(table)}
						`.withoutTransform
						const seq = (id: string) =>
							Number(seqs.find((r) => r.id === id)?.sequence_number ?? Number.NaN)
						const store = yield* Layer.build(PostgresStoreLayer(reader, { tableName: table }))
						const ids = result.namedIds as Written["ids"]
						return yield* body({ ids, seq, head: seq(ids.gone), store })
					})
				),
			(table) =>
				sql
					.unsafe(
						`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_schema_meta" CASCADE`
					)
					.pipe(Effect.orDie)
		)
	)

const filters = [
	makeLineageEventFilter(reader, "Org", { tracesTo: {} }),
	makeLineageEventFilter(reader, "Note", { tracesTo: {} }),
]

const collector = Effect.map(Ref.make<ReadonlyArray<UndecodableEvent>>([]), (ref) => ({
	report: (u: UndecodableEvent) => Ref.update(ref, Arr.append(u)),
	reported: Effect.map(Ref.get(ref), (us) =>
		Arr.map(us, (u) => ({
			sequenceNumber: u.sequenceNumber,
			eventId: u.eventId,
			tag: u.tag,
			reason: u.reason,
		}))
	),
}))

const badReport = (w: Written) => ({
	sequenceNumber: w.seq(w.ids.bad),
	eventId: w.ids.bad,
	tag: "Note",
	reason: "PAYLOAD",
})

// ============================================================================
// A declared projector over the reading registry
// ============================================================================

const backlink = (e: AnyEvent, key: string) => (e.parents as Readonly<Record<string, string>>)[key] ?? ""

const notes = (id: string, options: Partial<RuntimeSpec> = {}): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Notes ${id}`,
	registry: reader,
	declaration: [
		Declaration.table(
			"notes",
			ddl`CREATE TABLE notes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL)`,
			{ lww: ["row"] }
		),
	],
	handlers: {
		Org: { run: () => Effect.succeed([]) },
		Note: {
			run: (e) =>
				Effect.succeed([
					upsert("notes", { id: e.id }, { org_id: backlink(e, "org") }, stamp(e), { insert: {} }),
				]),
		},
	},
	...options,
})

const recorded = (schema: string, projectorId: string) =>
	Effect.map(Undecodable.list(schema, projectorId), (rows) =>
		Arr.map(rows, (r) => ({
			sequenceNumber: r.sequenceNumber,
			eventId: r.eventId,
			tag: r.tag,
			reason: r.reason,
		}))
	)

describePg("unreadable stored rows", () => {
	it.effect(
		"the Postgres store reports an undecodable row per event, and fails a read that did not ask with the named defect",
		() =>
			withHistory((w) =>
				Effect.gen(function* () {
					const store = Context.get(w.store, EventStoreReader)
					const sequenced = Context.get(w.store, Sequenced)

					// Not asked: the read fails, naming the row.
					const failed = yield* Effect.exit(
						Effect.flatMap(store.query(or(...filters)), Stream.runCollect)
					)
					const defect = Exit.isFailure(failed) ? Cause.squash(failed.cause) : undefined
					expect(Predicate.isTagged(defect, "StoredPayloadUndecodable")).toBe(true)
					expect(Predicate.hasProperty(defect, "eventId") && defect.eventId).toBe(w.ids.bad)

					// Asked: reported per event, left out, the read goes on.
					const query = yield* collector
					const read = yield* Effect.flatMap(
						store.query(or(...filters), {
							onUndecodable: query.report,
						}),
						Stream.runCollect
					)
					expect(Arr.map(Array.from(read), (e) => e.id)).toEqual([w.ids.org, w.ids.ok1, w.ids.ok2])
					expect(yield* query.reported).toEqual([badReport(w)])

					// The same through a subscription (its backlog, until the last note).
					const subscribed = yield* collector
					const delivered = yield* Effect.scoped(
						Effect.flatMap(
							store.subscribe(or(...filters), {
								until: w.ids.ok2,
								onUndecodable: subscribed.report,
							}),
							Stream.runCollect
						)
					)
					expect(Arr.map(Array.from(delivered), (d) => d.event.id)).toEqual([
						w.ids.org,
						w.ids.ok1,
						w.ids.ok2,
					])
					expect(yield* subscribed.reported).toEqual([badReport(w)])

					// A single read cannot report: the named defect.
					const byId = yield* Effect.exit(store.getById(w.ids.bad))
					expect(
						Predicate.isTagged(
							Exit.isFailure(byId) ? Cause.squash(byId.cause) : undefined,
							"StoredPayloadUndecodable"
						)
					).toBe(true)

					// No read delivers `Gone`; the store counts it.
					expect(yield* sequenced.unregisteredTagsBetween!(0, w.head)).toEqual([
						{ tag: "Gone", count: 1, lastSequenceNumber: w.head },
					])
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect("the declared runtime records the row, skips it and catches up to the head", () =>
		withHistory((w) =>
			ProjectorTesting.withStore(notes("undecodable_caught_up"), w.store, (h) =>
				Effect.gen(function* () {
					expect(yield* h.run).toBe(w.head)
					expect(Arr.map(yield* h.rows("notes"), (r) => r["id"]).sort()).toEqual(
						[w.ids.ok1, w.ids.ok2].sort()
					)
					expect(yield* recorded(h.schema, "undecodable_caught_up")).toEqual([badReport(w)])
					const summary = yield* Undecodable.summaryOf(h.projector)
					expect([summary.total, summary.byTag, summary.last?.eventId]).toEqual([
						1,
						{ Note: 1 },
						w.ids.bad,
					])
					// A replay from its checkpoint records nothing new.
					expect(yield* h.run).toBe(w.head)
					expect(yield* recorded(h.schema, "undecodable_caught_up")).toHaveLength(1)
				})
			)
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live(
		"the declared runtime, live: the subscription reports the row in order, the lane skips it",
		() =>
			withHistory((w) =>
				ProjectorTesting.withStore(
					notes("undecodable_live", { idleTick: "50 millis" }),
					w.store,
					(h) =>
						Effect.gen(function* () {
							const reached = yield* h.projector.checkpointStream.pipe(
								Stream.filter((cp) => cp !== null && cp >= w.head),
								Stream.take(1),
								Stream.runHead,
								Effect.timeout(Duration.seconds(20)),
								Effect.raceFirst(
									Effect.flatMap(h.withStore(h.projector.execute), () => Effect.never)
								),
								h.withStore
							)
							expect(Option.getOrNull(reached)).toBe(w.head)
							expect(yield* h.rows("notes")).toHaveLength(2)
							expect(yield* recorded(h.schema, "undecodable_live")).toEqual([badReport(w)])
						})
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"the old runtime skips and records the row, and its gap filler advances past the unknown tag at the head",
		() =>
			withHistory((w) =>
				ProjectorTesting.withScratchSchema("old_undecodable", (schema) =>
					Effect.gen(function* () {
						const projector = RelationalProjector.for(reader)
							.withId("old_undecodable")
							.withName("Notes (old)")
							.withSchema(schema)
							.events(["Note"])
							.setup((_sql, schemaSql) =>
								Effect.asVoid(
									schemaSql`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL)`
								)
							)
							.handle(
								"Note",
								(e, _sql, schemaSql) => schemaSql`
									INSERT INTO notes (id, org_id) VALUES (${e.id}, ${e.parents.org})
									ON CONFLICT (id) DO NOTHING
								`
							)
							.build()
						const checkpoint = Effect.flatMap(SqlClient.SqlClient, (sql) =>
							sql<{ present: boolean }>`
								SELECT to_regclass(format('%I.projection_checkpoints', ${schema}::text)) IS NOT NULL AS present
							`.withoutTransform.pipe(
								Effect.flatMap((rows) =>
									rows[0]?.present === true ? projector.getCheckpoint : Effect.succeed(0)
								)
							)
						)
						yield* Effect.scoped(
							Effect.gen(function* () {
								const fiber = yield* Effect.forkScoped(Effect.provide(projector.execute, w.store))
								// The head is `Gone`, which no read delivers: only the frontier step passes it.
								yield* checkpoint.pipe(
									Effect.filterOrFail((cp) => cp >= w.head),
									Effect.retry(Schedule.spaced("100 millis")),
									Effect.timeout("20 seconds")
								)
								yield* Fiber.interrupt(fiber)
							})
						)
						expect(yield* checkpoint).toBe(w.head)
						expect(
							Arr.map(yield* ProjectorTesting.rows(schema, "notes"), (r) => r["id"]).sort()
						).toEqual([w.ids.ok1, w.ids.ok2].sort())
						expect(yield* recorded(schema, "old_undecodable")).toEqual([badReport(w)])
						const summary = yield* Undecodable.summaryOf(projector)
						expect([summary.total, summary.byTag]).toEqual([1, { Note: 1 }])
					})
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})
