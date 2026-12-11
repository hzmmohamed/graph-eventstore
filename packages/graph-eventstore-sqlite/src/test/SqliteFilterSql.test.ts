/**
 * The SQLite filter compiler (T23, SQLite half): role paths on the stored
 * `backlink_paths` (layout 4), the migration that adds and back-fills them,
 * and a differential test of `query`, `count` and the reference
 * matcher (`filterMatcher`) against the memory store over random events and
 * random filter expressions.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { DateTime, Effect, Layer, Schema as S, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as fc from "fast-check"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { and, or } from "../../../graph-eventstore/src/Filter.js"
import { filterMatcher } from "../../../graph-eventstore/src/FilterMatch.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { SqliteStoreLayerWith } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { rolePathJsonPaths } from "../FilterSql.js"
import { SyncInbox } from "../../../graph-eventstore/src/SyncPorts.js"

import type { FilterExpr } from "../../../graph-eventstore/src/LineageEventFilter.js"

const Item = S.Struct({ name: S.String, n: S.Number })

/**
 * An account reaches a shift as its courier and as its actor; a task reaches
 * an account through its shift (two ways) and as its owner, a union with teams.
 */
const registry = new EventRegistry()
	.add("Account", { identity: { key: ["name"] }, domain: "Test", payload: Item, backlinks: {} })
	.add("Team", { identity: { key: ["name"] }, domain: "Test", payload: Item, backlinks: {} })
	.add("Shift", { actorBacklinks: ["actor"], domain: "Test", payload: Item, backlinks: { courier: "Account", actor: "Account" } })
	.add("Task", {
		identity: { key: ["shift"] },
		domain: "Test",
		payload: Item,
		backlinks: { shift: "Shift", owner: ["Account", "Team"] },
	})
	.seal()

type Reg = typeof registry
type Tag = keyof Reg["events"] & string

const T0 = 1_700_000_000_000

/** One event of a plan: its backlinks name earlier events by index. */
interface PlannedEvent {
	readonly tag: Tag
	readonly name: string
	readonly n: number
	readonly occurredAtMs: number
	readonly backlinks: Readonly<Record<string, number>>
}

/** Appends `plan` one event per chain, in order; the ids, by index. */
const appendPlan = (plan: ReadonlyArray<PlannedEvent>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const ids: Array<string> = []
		for (const event of plan) {
			const result = yield* store.append(
				DraftEventChain.create(registry).add("e", {
					tag: event.tag,
					payload: { name: event.name, n: event.n },
					backlinks: Object.fromEntries(
						Object.entries(event.backlinks).map(([key, index]) => [key, ids[index]])
					),
					occurredAt: DateTime.makeUnsafe(event.occurredAtMs),
				} as never)
			)
			ids.push(String((result.namedIds as Record<string, string>).e))
		}
		return ids
	})

const sqliteLayer = (options?: { readonly maxBoundParameters?: number }) =>
	SqliteStoreLayerWith(registry, options).pipe(
		Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))
	)

const namesOf = (filter: FilterExpr<Reg>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const events = yield* store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
		return Array.from(events).map((e) => (e.payload as { name: string }).name)
	})

/** Two accounts; a shift each, both acted by the first; a task on each, owned by the second account and by a team. */
const smallPlan: ReadonlyArray<PlannedEvent> = [
	{ tag: "Account", name: "dispatcher", n: 0, occurredAtMs: T0, backlinks: {} },
	{ tag: "Account", name: "courier", n: 0, occurredAtMs: T0, backlinks: {} },
	{ tag: "Team", name: "team", n: 0, occurredAtMs: T0, backlinks: {} },
	{ tag: "Shift", name: "own", n: 0, occurredAtMs: T0, backlinks: { courier: 0, actor: 0 } },
	{ tag: "Shift", name: "dispatched", n: 0, occurredAtMs: T0, backlinks: { courier: 1, actor: 0 } },
	{ tag: "Task", name: "t-own", n: 0, occurredAtMs: T0, backlinks: { shift: 3, owner: 1 } },
	{ tag: "Task", name: "t-dispatched", n: 0, occurredAtMs: T0, backlinks: { shift: 4, owner: 2 } },
]

/** What the role-path reads of `smallPlan` answer. */
const rolePathReads = (ids: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const account = (via: string, index: number) =>
			({ Account: { ids: [ids[index]], via } }) as never
		return {
			shiftsCouriered: yield* namesOf(
				makeLineageEventFilter(registry, "Shift", { tracesTo: account("courier", 0) })
			),
			tasksByShiftCourier: yield* namesOf(
				makeLineageEventFilter(registry, "Task", { tracesTo: account("shift.courier", 1) })
			),
			tasksByShiftActor: yield* namesOf(
				makeLineageEventFilter(registry, "Task", { tracesTo: account("shift.actor", 0) })
			),
			tasksOwned: yield* namesOf(
				makeLineageEventFilter(registry, "Task", { tracesTo: account("owner", 1) })
			),
			tasksOfTeam: yield* namesOf(
				makeLineageEventFilter(registry, "Task", {
					tracesTo: { Team: { ids: [ids[2]], via: "owner" } } as never,
				})
			),
		}
	})

const expectedRolePathReads = {
	shiftsCouriered: ["own"],
	tasksByShiftCourier: ["t-dispatched"],
	tasksByShiftActor: ["t-own", "t-dispatched"],
	tasksOwned: ["t-own"],
	tasksOfTeam: ["t-dispatched"],
}

describe("SQLite filter compiler (T23)", () => {
	it("a role path's JSON paths step into every union member", () => {
		expect(rolePathJsonPaths(registry, "Shift", ["courier"])).toEqual(['$."courier"."_id"'])
		expect(rolePathJsonPaths(registry, "Task", ["owner"])).toEqual([
			'$."owner"."[Account]"."_id"',
			'$."owner"."[Team]"."_id"',
		])
		expect(rolePathJsonPaths(registry, "Task", ["shift", "actor"])).toEqual([
			'$."shift"."actor"."_id"',
		])
	})

	it.effect("role paths match on the stored backlink paths, through unions and nested paths", () =>
		Effect.gen(function* () {
			const ids = yield* appendPlan(smallPlan)
			expect(yield* rolePathReads(ids)).toEqual(expectedRolePathReads)
		}).pipe(Effect.provide(sqliteLayer()))
	)

	it.effect("a replicated event's backlink paths are filled from its parents", () =>
		Effect.gen(function* () {
			// Written on one store, replicated in order into another.
			const source = yield* Effect.gen(function* () {
				const ids = yield* appendPlan(smallPlan)
				const store = yield* EventStore
				const events = yield* Effect.forEach(ids, (id) => store.getById(id as never))
				return { ids, events }
			}).pipe(Effect.provide(sqliteLayer()))
			const reads = yield* Effect.gen(function* () {
				const inbox = yield* SyncInbox
				for (const event of source.events)
					yield* inbox.insertReplicatedEvent({
						id: event.id,
						tag: event.tag,
						payload: event.payload,
						backlinks: Object.fromEntries(
							Object.entries(smallPlan[source.ids.indexOf(String(event.id))]!.backlinks).map(
								([key, index]) => [key, source.ids[index]]
							)
						),
						occurredAt: event.occurredAt,
						persistedAt: event.stored.persistedAt,
					} as never)
				return yield* rolePathReads(source.ids)
			}).pipe(Effect.provide(sqliteLayer()))
			expect(reads).toEqual(expectedRolePathReads)
		})
	)

	it.effect("a store at layout 3 migrates to the latest and its role-path reads answer correctly", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const pathsNow = () =>
				sql<{ id: string; backlink_paths: string }>`SELECT id, backlink_paths FROM events ORDER BY sequence_number`
			// Written at the latest layout, then rewound to what a layout-3 build
			// left: no backlink_paths or rev column, no record of steps 4 and 5.
			const ids = yield* appendPlan(smallPlan).pipe(
				Effect.provide(SqliteStoreLayerWith(registry, { maxBoundParameters: 2 }))
			)
			const written = yield* pathsNow()
			yield* sql`ALTER TABLE events DROP COLUMN backlink_paths`
			yield* sql`ALTER TABLE events DROP COLUMN rev`
			yield* sql`DELETE FROM events_schema_meta WHERE key IN ('migration:4', 'migration:5')`
			yield* sql`UPDATE events_schema_meta SET value = '3' WHERE key = 'layout_version'`

			// Reopened: step 4 adds the column and back-fills it, two rows a
			// batch, so parents come from earlier batches as well as this one.
			const reads = yield* Effect.gen(function* () {
				const store = yield* EventStore
				expect(store.layout.version).toBe(5)
				return yield* rolePathReads(ids)
			}).pipe(Effect.provide(SqliteStoreLayerWith(registry, { maxBoundParameters: 2 })))
			expect(reads).toEqual(expectedRolePathReads)
			expect(yield* pathsNow()).toEqual(written)
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)
})

// ---------------------------------------------------------------------------
// Differential: SQLite against memory and the reference matcher
// ---------------------------------------------------------------------------

const planArbitrary: fc.Arbitrary<ReadonlyArray<PlannedEvent>> = fc
	.record({
		accounts: fc.integer({ min: 1, max: 3 }),
		teams: fc.integer({ min: 1, max: 2 }),
		shifts: fc.array(fc.record({ courier: fc.nat(), actor: fc.nat() }), { maxLength: 4 }),
		tasks: fc.array(fc.record({ shift: fc.nat(), owner: fc.nat(), team: fc.boolean() }), {
			maxLength: 5,
		}),
		ns: fc.array(fc.nat({ max: 4 }), { minLength: 14, maxLength: 14 }),
		times: fc.array(fc.nat({ max: 4 }), { minLength: 14, maxLength: 14 }),
	})
	.map(({ accounts, teams, shifts, tasks, ns, times }) => {
		const plan: Array<PlannedEvent> = []
		const add = (tag: Tag, backlinks: Record<string, number>) => {
			const k = plan.length
			plan.push({ tag, name: `${tag}${k}`, n: ns[k]!, occurredAtMs: T0 + times[k]! * 1_000, backlinks })
			return k
		}
		const accountIds = Array.from({ length: accounts }, () => add("Account", {}))
		const teamIds = Array.from({ length: teams }, () => add("Team", {}))
		const shiftIds = shifts.map((s) =>
			add("Shift", {
				courier: accountIds[s.courier % accounts]!,
				actor: accountIds[s.actor % accounts]!,
			})
		)
		if (shiftIds.length > 0)
			for (const t of tasks)
				add("Task", {
					shift: shiftIds[t.shift % shiftIds.length]!,
					owner: t.team ? teamIds[t.owner % teams]! : accountIds[t.owner % accounts]!,
				})
		return plan
	})

/** A leaf, with ids and lineage targets as indices into the plan's events. */
interface LeafSpec {
	readonly tag: Tag
	readonly predicate: { readonly op: "==" | "<"; readonly k: number } | null
	readonly lineage: { readonly path: number; readonly target: number } | null
	readonly window: { readonly from: number; readonly length: number } | null
	readonly ids: ReadonlyArray<number> | null
}

type ExprSpec =
	| { readonly _tag: "leaf"; readonly leaf: LeafSpec }
	| { readonly _tag: "or" | "and"; readonly parts: ReadonlyArray<ExprSpec> }

const leafArbitrary: fc.Arbitrary<LeafSpec> = fc.record({
	tag: fc.constantFrom<Tag>("Account", "Team", "Shift", "Task"),
	predicate: fc.option(fc.record({ op: fc.constantFrom<"==" | "<">("==", "<"), k: fc.nat({ max: 5 }) })),
	lineage: fc.option(fc.record({ path: fc.nat(), target: fc.nat() })),
	window: fc.option(fc.record({ from: fc.nat({ max: 4 }), length: fc.nat({ max: 3 }) })),
	ids: fc.option(fc.array(fc.nat(), { maxLength: 3 })),
})

const exprArbitrary: fc.Arbitrary<ExprSpec> = fc.letrec<{ expr: ExprSpec }>((tie) => ({
	expr: fc.oneof(
		{ depthSize: "small", maxDepth: 3 },
		leafArbitrary.map((leaf): ExprSpec => ({ _tag: "leaf", leaf })),
		fc
			.record({
				_tag: fc.constantFrom<"or" | "and">("or", "and"),
				parts: fc.array(tie("expr"), { maxLength: 3 }),
			})
			.map((e): ExprSpec => e)
	),
})).expr

/** Each tag's lineage choices: the target tag and a role path, or any role. */
const LINEAGE: Record<Tag, ReadonlyArray<{ readonly target: Tag; readonly via?: string }>> = {
	Account: [],
	Team: [],
	Shift: [{ target: "Account", via: "courier" }, { target: "Account", via: "actor" }, { target: "Account" }],
	Task: [
		{ target: "Account", via: "shift.courier" },
		{ target: "Account", via: "shift.actor" },
		{ target: "Account", via: "owner" },
		{ target: "Account" },
		{ target: "Shift" },
		{ target: "Team", via: "owner" },
		{ target: "Team" },
	],
}

const toFilter = (
	spec: ExprSpec,
	plan: ReadonlyArray<PlannedEvent>,
	ids: ReadonlyArray<string>
): FilterExpr<Reg> => {
	if (spec._tag !== "leaf") {
		const parts = spec.parts.map((p) => toFilter(p, plan, ids))
		return (spec._tag === "or" ? or(...parts) : and(...parts)) as never
	}
	const { tag, predicate, lineage, window, ids: idIndices } = spec.leaf
	const choices = LINEAGE[tag]
	const tracesTo = (() => {
		if (lineage === null || choices.length === 0) return undefined
		const choice = choices[lineage.path % choices.length]!
		const candidates = plan.flatMap((e, i) => (e.tag === choice.target ? [ids[i]!] : []))
		if (candidates.length === 0) return undefined
		const target = [candidates[lineage.target % candidates.length]!]
		return {
			[choice.target]:
				choice.via !== undefined
					? { ids: target, via: choice.via }
					: choice.target === "Account"
						? { ids: target, anyRole: true }
						: target,
		}
	})()
	return makeLineageEventFilter(registry, tag, {
		...(predicate === null ? {} : { payload: { [predicate.op]: [{ var: "n" }, predicate.k] } as never }),
		...(tracesTo === undefined ? {} : { tracesTo: tracesTo as never }),
		...(window === null
			? {}
			: {
					occurredAt: {
						from: DateTime.makeUnsafe(T0 + window.from * 1_000),
						to: DateTime.makeUnsafe(T0 + (window.from + window.length) * 1_000),
					},
				}),
		...(idIndices === null ? {} : { ids: idIndices.map((i) => ids[i % ids.length]!) as never }),
	}) as FilterExpr<Reg>
}

/** What a store answers for each filter: the names `query` returns, in order, and `count`. */
const answers = (filters: ReadonlyArray<FilterExpr<Reg>>) =>
	Effect.forEach(filters, (filter) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			return { names: yield* namesOf(filter), count: yield* store.count(filter) }
		})
	)

/** The reference matcher over SQLite's stored rows, as stored (payload, ancestors, backlink paths). */
const referenceAnswers = (filters: ReadonlyArray<FilterExpr<Reg>>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const rows = yield* sql<{
			id: string
			tag: string
			payload: string
			flat_ids: string
			backlink_paths: string
			occurred_at: string
		}>`SELECT id, tag, payload, flat_ids, backlink_paths, occurred_at FROM events ORDER BY sequence_number`
		const events = rows.map((row) => ({
			id: row.id,
			tag: row.tag,
			occurredAt: Date.parse(row.occurred_at),
			payload: JSON.parse(row.payload) as { name: string },
			ancestors: JSON.parse(row.flat_ids) as ReadonlyArray<string>,
			backlinkPaths: JSON.parse(row.backlink_paths) as Record<string, unknown>,
		}))
		return filters.map((filter) => {
			const matches = filterMatcher(filter)
			const names = events.filter((e) => matches(e)).map((e) => e.payload.name)
			return { names, count: names.length }
		})
	})

describe("SQLite filter compiler: differential (T23)", () => {
	it("query and count answer as the memory store and the reference matcher", async () => {
		await fc.assert(
			fc.asyncProperty(planArbitrary, fc.array(exprArbitrary, { minLength: 1, maxLength: 12 }), async (plan, specs) => {
				const memory = await Effect.runPromise(
					Effect.gen(function* () {
						const ids = yield* appendPlan(plan)
						const filters = specs.map((s) => toFilter(s, plan, ids))
						return { ids, answers: yield* answers(filters) }
					}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
				)
				const sqlite = await Effect.runPromise(
					Effect.gen(function* () {
						const ids = yield* appendPlan(plan)
						const filters = specs.map((s) => toFilter(s, plan, ids))
						return {
							ids,
							answers: yield* answers(filters),
							reference: yield* referenceAnswers(filters),
						}
					}).pipe(Effect.provide(sqliteLayer()))
				)
				expect(sqlite.ids).toEqual(memory.ids)
				expect(sqlite.answers).toEqual(sqlite.reference)
				expect(sqlite.answers).toEqual(memory.answers)
				for (const a of sqlite.answers) expect(a.count).toBe(a.names.length)
			}),
			{ numRuns: 60 }
		)
	}, 120_000)
})
