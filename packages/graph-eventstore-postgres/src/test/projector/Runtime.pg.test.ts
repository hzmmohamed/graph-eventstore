/**
 * The batch runtime against Postgres (projector runtime plan P0.5), on a toy
 * projector through the SQL harness (P0.6). Runs with `GES_PG_URL` set.
 *
 * The toy: things with two LWW groups, a logged counter with undo, an audit
 * whose handler is `sequential`, a summary kept by `restate`, deletes, and a
 * tag the projector does not subscribe to.
 */
import { sequenceOf } from "../../../../graph-eventstore/src/Position.js"
import { Sequenced } from "../../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Duration, Effect, Option, Ref, Schema as S, Stream } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore, EventStoreReader } from "../../../../graph-eventstore/src/EventStore.js"
import { ProjectorLeaseLostError } from "../../../../graph-eventstore/src/ProjectorLease.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import { del, delta, restate, stamp, undo, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { Intent } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { AnyEvent } from "../../../../graph-eventstore/src/projector/Lookup.js"
import type { HandlerSpec, RuntimeSpec } from "../../../../graph-eventstore/src/projector/Runtime.js"
import { ProjectorPoisonError } from "../../../../graph-eventstore/src/projector/Runtime.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"
import * as Undecodable from "../../../../graph-eventstore/src/projector/Undecodable.js"
import { withAncestors } from "../../../../graph-eventstore/src/Ancestors.js"
import type { StoredEvent } from "../../../../graph-eventstore/src/Event.js"

// ============================================================================
// The toy projector
// ============================================================================

const registry = new EventRegistry()
	.add("ThingDefined", {
		domain: "Toy",
		payload: S.Struct({ name: S.String, size: S.Number }),
		backlinks: {},
	})
	.add("ThingRenamed", {
		domain: "Toy",
		payload: S.Struct({ name: S.String }),
		backlinks: { thing: "ThingDefined" },
	})
	.add("ThingCounted", {
		domain: "Toy",
		payload: S.Struct({ n: S.Number }),
		backlinks: { thing: "ThingDefined" },
	})
	.add("CountRetracted", {
		domain: "Toy",
		payload: S.Struct({}),
		backlinks: { count: "ThingCounted" },
	})
	.add("ThingAudited", {
		domain: "Toy",
		payload: S.Struct({ note: S.String }),
		backlinks: { thing: "ThingDefined" },
	})
	.add("ThingRemoved", {
		domain: "Toy",
		payload: S.Struct({}),
		backlinks: { thing: "ThingDefined" },
	})
	.add("Unrelated", { domain: "Toy", payload: S.Struct({ x: S.Number }), backlinks: {} })

const declaration = [
	Declaration.table(
		"things",
		ddl`CREATE TABLE things (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER, created_at TIMESTAMPTZ NOT NULL)`,
		{ lww: ["name", "size"] }
	),
	Declaration.table(
		"thing_counts",
		ddl`CREATE TABLE thing_counts (thing_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)`,
		{ deltas: { undo: true } }
	),
	Declaration.table(
		"audits",
		ddl`CREATE TABLE audits (id TEXT PRIMARY KEY, thing_id TEXT NOT NULL, seen_name TEXT)`,
		{ lww: ["row"] }
	),
	Declaration.table(
		"thing_summary",
		ddl`CREATE TABLE thing_summary (id TEXT PRIMARY KEY, upper_name TEXT NOT NULL)`,
		{ lww: ["row"] }
	),
]

const backlink = (e: AnyEvent, key: string) => (e.parents as Readonly<Record<string, string>>)[key] ?? ""

const payload =
	<A, I>(schema: S.Codec<A, I>) =>
	(e: AnyEvent) =>
		S.decodeUnknownEffect(schema)(e.payload)

/** Recomputes a thing's summary from its committed row (sees the batch's writes). */
const summarise = (runs: Ref.Ref<number>) => (id: string) =>
	restate("thing_summary", { id }, ({ sql }) =>
		Effect.gen(function* () {
			yield* Ref.update(runs, (n) => n + 1)
			const rows = yield* sql<{ name: string; name_at: Date; name_event: string }>`
				SELECT name, name_at, name_event FROM things WHERE id = ${id}
			`.withoutTransform
			return Arr.map(rows, (row) =>
				upsert(
					"thing_summary",
					{ id },
					{ upper_name: row.name.toUpperCase() },
					{ at: DateTime.makeUnsafe(row.name_at), event: row.name_event },
					{ insert: {} }
				)
			)
		})
	)

const handlers = (runs: Ref.Ref<number>): Readonly<Record<string, HandlerSpec>> => ({
	ThingDefined: {
		run: (e) =>
			Effect.map(
				payload(S.Struct({ name: S.String, size: S.Number }))(e),
				(p): ReadonlyArray<Intent> => [
					upsert("things", { id: e.id }, { name: p.name }, stamp(e), {
						group: "name",
						insert: { created_at: e.occurredAt },
					}),
					upsert("things", { id: e.id }, { size: p.size }, stamp(e), { group: "size" }),
				]
			),
	},
	ThingRenamed: {
		run: (e) =>
			Effect.flatMap(payload(S.Struct({ name: S.String }))(e), (p) =>
				p.name === "poison"
					? Effect.fail(new Error(`poisoned rename ${e.id}`))
					: Effect.succeed<ReadonlyArray<Intent>>([
							upsert("things", { id: backlink(e, "thing") }, { name: p.name }, stamp(e), {
								group: "name",
							}),
							summarise(runs)(backlink(e, "thing")),
						])
			),
	},
	ThingCounted: {
		run: (e) =>
			Effect.map(
				payload(S.Struct({ n: S.Number }))(e),
				(p): ReadonlyArray<Intent> => [
					delta("thing_counts", { thing_id: backlink(e, "thing") }, { n: p.n }, e.id),
				]
			),
	},
	CountRetracted: {
		// The count's thing comes from a lookup of the count event (batched per batch).
		run: (e, ctx) =>
			Effect.map(
				ctx.lookup.event(backlink(e, "count")),
				(count): ReadonlyArray<Intent> => [
					undo("thing_counts", { thing_id: backlink(count, "thing") }, count.id),
				]
			),
	},
	ThingAudited: {
		sequential: true,
		run: (e, ctx) =>
			Effect.map(
				ctx.lookup.row("things", { id: backlink(e, "thing") }),
				(row): ReadonlyArray<Intent> => [
					upsert(
						"audits",
						{ id: e.id },
						{
							thing_id: backlink(e, "thing"),
							seen_name: Option.getOrNull(Option.map(row, (r) => r["name"])),
						},
						stamp(e),
						{ insert: {} }
					),
				]
			),
	},
	ThingRemoved: {
		run: (e) => Effect.succeed([del("things", { id: backlink(e, "thing") }, stamp(e))]),
	},
})

const toy = (
	id: string,
	runs: Ref.Ref<number>,
	options: Partial<RuntimeSpec> = {}
): Omit<RuntimeSpec, "schema"> => ({
	id,
	name: `Toy ${id}`,
	registry,
	declaration,
	handlers: handlers(runs),
	...options,
})

// ============================================================================
// Events
// ============================================================================

const base = DateTime.makeUnsafe("2026-10-01T00:00:00Z")
const at = (seconds: number) => DateTime.add(base, { seconds })

const append = (chains: ReadonlyArray<DraftEventChain<typeof registry, {}, {}, any>>) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(
			store.append(DraftEventChain.concat(chains)),
			(r) => r.ids as ReadonlyArray<string>
		)
	)

const define = (i: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingDefined",
		payload: { name: `t${i}`, size: i },
		backlinks: {},
		occurredAt: at(i),
	})

const rename = (thing: string, name: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRenamed",
		payload: { name },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const counted = (thing: string, n: number, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingCounted",
		payload: { n },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const retracted = (count: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "CountRetracted",
		payload: {},
		backlinks: { count: count as never },
		occurredAt: at(t),
	})

const audited = (thing: string, note: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingAudited",
		payload: { note },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const removed = (thing: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRemoved",
		payload: {},
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const unrelated = (x: number) =>
	DraftEventChain.create(registry).add({
		tag: "Unrelated",
		payload: { x },
		backlinks: {},
		occurredAt: at(10_000 + x),
	})

const seqOf = (id: string) =>
	Effect.flatMap(EventStoreReader, (store) =>
		Effect.map(store.getById(id), (e) => sequenceOf(e))
	)

/** A mixed history over 20 things: renames, counts, retractions, audits, removals, noise. */
const mixedHistory = Effect.gen(function* () {
	const things = yield* append(Arr.map(Arr.range(1, 20), define))
	const counts = yield* append(
		Arr.flatMap(things, (thing, i) => [counted(thing, i + 1, 100 + i), counted(thing, 2, 200 + i)])
	)
	yield* append([
		...Arr.map(things, (thing, i) => rename(thing, `r${i}`, 300 + (i % 3))),
		...Arr.map(Arr.take(counts, 10), (count, i) => retracted(count, 400 + i)),
		audited(things[0]!, "first", 500),
		...Arr.map(Arr.take(things, 5), (thing, i) => rename(thing, `late${i}`, 600 + i)),
		removed(things[19]!, 700),
		unrelated(1),
		unrelated(2),
	])
	return { things, counts }
})

const TABLES = ["things", "thing_counts", "thing_counts__applied", "audits", "thing_summary"]

const zeroDiff = (diffs: ReadonlyArray<ProjectorTesting.TableDiff>) =>
	Arr.map(diffs, (d) => [d.table, d.onlyInA, d.onlyInB])

describePg("runtime: Postgres", () => {
	it.effect("a handler receives the plain event and opts in to its ancestors with withAncestors", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			const seen: Array<AnyEvent> = []
			const audit: HandlerSpec = {
				run: (e) =>
					Effect.gen(function* () {
						seen.push(e)
						const thing = yield* withAncestors(registry, e as StoredEvent<typeof registry, "ThingAudited">)
							.backlinks.thing.fetch
						return [
							upsert(
								"audits",
								{ id: e.id },
								{ thing_id: thing.id, seen_name: thing.payload.name },
								stamp(e),
								{ insert: {} }
							),
						]
					}),
			}
			yield* ProjectorTesting.withProjector(
				toy("plain_events", runs, { handlers: { ...handlers(runs), ThingAudited: audit } }),
				(h) =>
					Effect.gen(function* () {
						const [thing] = yield* h.withStore(append([define(1)]))
						const [audited_] = yield* h.withStore(append([audited(thing!, "look", 2)]))
						yield* h.run
						expect(yield* h.rows("audits")).toMatchObject([{ id: audited_, thing_id: thing, seen_name: "t1" }])
						expect(seen).toHaveLength(1)
						expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype)
						expect(Object.keys(seen[0]!).sort()).toEqual([
							"ancestors",
							"id",
							"occurredAt",
							"parents",
							"payload",
							"stored",
							"tag",
						])
					})
			)
		}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect(
		"300 events (150 definitions, 150 renames) commit in one transaction, checkpoint at the last",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("one_batch", runs), (h) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						const things = yield* h.withStore(append(Arr.map(Arr.range(1, 150), define)))
						const renames = yield* h.withStore(
							append(Arr.map(things, (thing, i) => rename(thing, `renamed${i}`, 1000 + i)))
						)
						const checkpoint = yield* h.run
						expect(checkpoint).toBe(yield* h.withStore(seqOf(renames[149]!)))
						const [txns] = yield* sql.unsafe<{ n: number; renamed: number }>(
							`SELECT count(DISTINCT xmin::text)::int AS n, count(*) FILTER (WHERE name LIKE 'renamed%')::int AS renamed FROM "${h.schema}".things`
						).withoutTransform
						expect(txns).toEqual({ n: 1, renamed: 150 })
						// 150 restates of 150 keys: once each.
						expect(yield* Ref.get(runs)).toBe(150)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		"combined batches give the rows of one-event batches; diffSchemas sees a planted row",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* Effect.scoped(
					Effect.gen(function* () {
						const store = yield* ProjectorTesting.memoryStore(registry)
						yield* Effect.provide(mixedHistory, store)
						yield* ProjectorTesting.withStore(toy("batched", runs), store, (batched) =>
							ProjectorTesting.withStore(toy("single", runs, { batchSize: 1 }), store, (single) =>
								Effect.gen(function* () {
									const sql = yield* SqlClient.SqlClient
									yield* batched.run
									yield* single.run
									expect(yield* batched.checkpoint).toBe(yield* single.checkpoint)
									const diff = ProjectorTesting.diffSchemas(batched.schema, single.schema, TABLES, {
										ignore: ["undone_at", "delta"],
									})
									expect(zeroDiff(yield* diff)).toEqual(Arr.map(TABLES, (t) => [t, 0, 0]))
									expect((yield* batched.rows("audits"))[0]?.["seen_name"]).toBe("r0")
									expect(yield* batched.rows("things")).toHaveLength(19)

									yield* sql.unsafe(
										`INSERT INTO "${batched.schema}".thing_summary (id, upper_name, row_at, row_event) VALUES ('planted', 'X', now(), 'e')`
									)
									const planted = yield* diff
									expect(zeroDiff(planted)[4]).toEqual(["thing_summary", 1, 0])
									expect(planted[4]?.samplesA[0]?.["id"]).toBe("planted")
								})
							)
						)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect(
		"a replayed history is idempotent: stamps, causal deletes and the contribution log",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("replay", runs), (h) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						yield* h.withStore(mixedHistory)
						yield* h.run
						const before = yield* Effect.forEach(
							["things", "thing_counts", "audits", "thing_summary"],
							(t) => h.rows(t)
						)
						yield* sql.unsafe(
							`UPDATE "${h.schema}".projection_checkpoints SET last_sequence_number = 0`
						)
						yield* h.run
						const after = yield* Effect.forEach(
							["things", "thing_counts", "audits", "thing_summary"],
							(t) => h.rows(t)
						)
						expect(after).toEqual(before)
						// Counters: 20 things, (i + 1) + 2 each, minus the ten retracted first counts.
						const total = Arr.reduce(before[1]!, 0, (n, r) => n + Number(r["n"]))
						expect(total).toBe(Arr.reduce(Arr.range(6, 20), 0, (n, i) => n + i + 2))
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect(
		"a poison event at position 200 is isolated by bisection: 199 committed, seq 200 reported",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("poison", runs), (h) =>
					Effect.gen(function* () {
						const things = yield* h.withStore(append(Arr.map(Arr.range(1, 150), define)))
						const renames = yield* h.withStore(
							append(
								Arr.map(things, (thing, i) =>
									rename(thing, i === 49 ? "poison" : `renamed${i}`, 1000 + i)
								)
							)
						)
						const error = yield* Effect.flip(h.run)
						const poisonSeq = yield* h.withStore(seqOf(renames[49]!))
						expect(error).toBeInstanceOf(ProjectorPoisonError)
						expect(error instanceof ProjectorPoisonError ? [error.seq, error.tag] : []).toEqual([
							poisonSeq,
							"ThingRenamed",
						])
						expect(yield* h.checkpoint).toBe(poisonSeq - 1)
						const last = yield* h.projector.getLastError
						expect(Option.map(last, (e) => [e.eventSeq, e.eventTag])).toEqual(
							Option.some([poisonSeq, "ThingRenamed"])
						)
						const renamed = (yield* h.rows("things")).filter((r) =>
							String(r["name"]).startsWith("renamed")
						)
						expect(renamed).toHaveLength(49)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		"a sequential handler sees the rows of the events before it; a restate runs once per key",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("sequential", runs), (h) =>
					Effect.gen(function* () {
						const [thing] = yield* h.withStore(append([define(1)]))
						yield* h.withStore(
							append([
								rename(thing!, "B", 10),
								audited(thing!, "after B", 11),
								rename(thing!, "C", 12),
								rename(thing!, "D", 13),
								rename(thing!, "E", 14),
							])
						)
						yield* h.run
						expect(Arr.map(yield* h.rows("audits"), (r) => r["seen_name"])).toEqual(["B"])
						expect(Arr.map(yield* h.rows("things"), (r) => r["name"])).toEqual(["E"])
						expect(Arr.map(yield* h.rows("thing_summary"), (r) => r["upper_name"])).toEqual(["E"])
						// One restate before the audit (B), one for C, D, E together.
						expect(yield* Ref.get(runs)).toBe(2)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.effect("a stale epoch rolls back the whole batch", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			yield* ProjectorTesting.withProjector(toy("fenced", runs), (h) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const ids = yield* h.withStore(append(Arr.map(Arr.range(1, 10), define)))
					const error = yield* Effect.scoped(
						Effect.gen(function* () {
							const tenure = yield* h.withStore(h.projector.openTenure)
							yield* sql.unsafe(
								`UPDATE "${h.schema}".projection_checkpoints SET owner_epoch = owner_epoch + 1`
							)
							const events = yield* h.withStore(
								Effect.forEach(ids, (id) =>
									Effect.flatMap(EventStoreReader, (store) => store.getById(id))
								)
							)
							return yield* Effect.flip(tenure.process(events))
						})
					)
					expect(error).toBeInstanceOf(ProjectorLeaseLostError)
					expect(yield* h.rows("things")).toEqual([])
					expect(yield* h.checkpoint).toBe(0)
				})
			)
		}).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live(
		"live: the lane drains the subscription, and an idle tick advances past unhandled tags",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				yield* ProjectorTesting.withProjector(toy("live", runs, { idleTick: "50 millis" }), (h) =>
					Effect.gen(function* () {
						const ids = yield* h.withStore(append(Arr.map(Arr.range(1, 5), define)))
						yield* h.withStore(append(Arr.map(Arr.range(1, 7), unrelated)))
						const head = yield* h.withStore(
							Effect.flatMap(Sequenced, (s) => s.head.current)
						)
						const reached = yield* h.projector.checkpointStream.pipe(
							Stream.filter((cp) => cp !== null && cp >= head),
							Stream.take(1),
							Stream.runHead,
							Effect.timeout(Duration.seconds(15)),
							Effect.raceFirst(
								Effect.flatMap(h.withStore(h.projector.execute), () => Effect.never)
							),
							h.withStore
						)
						expect(Option.getOrNull(reached)).toBe(head)
						expect(yield* h.checkpoint).toBe(head)
						expect(head).toBe((yield* h.withStore(seqOf(ids[4]!))) + 7)
						expect(yield* h.rows("things")).toHaveLength(5)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)

	it.effect(
		"ParseErrors are skipped with a checkpoint advance, unhandled tags advance it too",
		() =>
			Effect.gen(function* () {
				const runs = yield* Ref.make(0)
				const strict: Omit<RuntimeSpec, "schema"> = {
					...toy("parse", runs),
					handlers: {
						...handlers(runs),
						ThingDefined: {
							run: (e) =>
								Effect.map(
									payload(S.Struct({ name: S.String, size: S.Number.check(S.isLessThan(3)) }))(e),
									(p): ReadonlyArray<Intent> => [
										upsert("things", { id: e.id }, { name: p.name }, stamp(e), {
											group: "name",
											insert: { created_at: e.occurredAt },
										}),
									]
								),
						},
					},
				}
				yield* ProjectorTesting.withProjector(strict, (h) =>
					Effect.gen(function* () {
						yield* h.withStore(append(Arr.map(Arr.range(1, 4), define)))
						yield* h.withStore(append([unrelated(1)]))
						const checkpoint = yield* h.run
						expect(checkpoint).toBe(
							yield* h.withStore(Effect.flatMap(Sequenced, (s) => s.head.current))
						)
						expect(
							Arr.map(yield* h.rows("things", { orderBy: ["name"] }), (r) => r["name"])
						).toEqual(["t1", "t2"])
						// Skipped loudly: recorded under their own sequence (reason PAYLOAD).
						expect(
							Arr.map(yield* Undecodable.list(h.schema, "parse"), (r) => [r.tag, r.reason])
						).toEqual([
							["ThingDefined", "PAYLOAD"],
							["ThingDefined", "PAYLOAD"],
						])
						expect((yield* Undecodable.summaryOf(h.projector)).total).toBe(2)
					})
				)
			}).pipe(Effect.provide(ProjectorTesting.layer))
	)
})
