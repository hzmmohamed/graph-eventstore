/**
 * Differential test of filter expressions (T23): random events, random
 * expressions (leaves with tag, payload predicate, window, ids and lineage,
 * role paths through a union backlink included, under `or` and `and`). The
 * reference is `filterMatcher` over a model of the stored events; every
 * store's `query` and `count` must select exactly what it selects.
 * Memory and SQLite always run; Postgres when `GES_PG_URL` is set.
 *
 * `GES_DIFF_SEEDS` (default 5) datasets × `GES_DIFF_EXPRESSIONS` (default 40)
 * expressions per dataset.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S, Stream } from "effect"

import { backlinkPathEntry } from "../../../graph-eventstore/src/AppendChecks.js"
import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { and, or } from "../../../graph-eventstore/src/Filter.js"
import { filterMatcher } from "../../../graph-eventstore/src/FilterMatch.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { PostgresStoreLayer } from "../Layers.js"
import { SqliteStoreLayerWith } from "graph-eventstore-sqlite"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { pgEnabled, TestSqlLayer } from "./postgresFixtures.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import type { MatchableEvent } from "../../../graph-eventstore/src/FilterMatch.js"
import type { FilterExpr } from "../../../graph-eventstore/src/LineageEventFilter.js"

const SEEDS = Number(process.env["GES_DIFF_SEEDS"] ?? 5)
const EXPRESSIONS = Number(process.env["GES_DIFF_EXPRESSIONS"] ?? 40)

const N = S.Struct({ n: S.Number })
const registry = new EventRegistry()
	.add("Org", { domain: "Test", payload: N, backlinks: {} })
	.add("Account", { domain: "Test", payload: N, backlinks: {} })
	.add("Post", {
		domain: "Test",
		payload: S.Struct({ n: S.Number, title: S.String, score: S.Number }),
		backlinks: { org: "Org" },
	})
	// An account reaches a shift two ways.
	.add("Shift", { domain: "Test", payload: N, backlinks: { courier: "Account", actor: "Account" } })
	// A union backlink: `backlink_paths` keys the parent `[Post]` or `[Shift]`.
	.add("Comment", {
		domain: "Test",
		payload: S.Struct({ n: S.Number, text: S.String }),
		backlinks: { parent: ["Post", "Shift"] },
	})

type Reg = typeof registry
type Tag = keyof Reg["events"] & string

const T0 = 1_700_000_000_000
const SPAN = 100_000

/** mulberry32: a small seeded PRNG, so a failure names its seed. */
const prng = (seed: number) => {
	let a = seed >>> 0
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	const int = (n: number) => Math.floor(next() * n)
	const pick = <A>(xs: ReadonlyArray<A>): A => xs[int(xs.length)]!
	const chance = (p: number) => next() < p
	return { int, pick, chance }
}
type Rng = ReturnType<typeof prng>

/** One event to append, as the model knows it. */
interface Planned {
	readonly tag: Tag
	readonly payload: Record<string, unknown>
	/** Backlink key → index of the parent in the plan. */
	readonly parents: Readonly<Record<string, number>>
	readonly occurredAt: number
}

const plan = (rng: Rng): ReadonlyArray<Planned> => {
	const events: Array<Planned> = []
	let n = 0
	const add = (tag: Tag, payload: Record<string, unknown>, parents: Record<string, number> = {}) => {
		events.push({ tag, payload: { n: n++, ...payload }, parents, occurredAt: T0 + rng.int(SPAN) })
		return events.length - 1
	}
	const orgs = [0, 1, 2].map(() => add("Org", {}))
	const accounts = [0, 1, 2, 3].map(() => add("Account", {}))
	const posts = Array.from({ length: 15 }, () =>
		add("Post", { title: rng.pick(["a", "b", "c"]), score: rng.int(10) }, { org: rng.pick(orgs) })
	)
	const shifts = Array.from({ length: 12 }, () =>
		add("Shift", {}, { courier: rng.pick(accounts), actor: rng.pick(accounts) })
	)
	Array.from({ length: 15 }, () =>
		add("Comment", { text: rng.pick(["x", "y"]) }, { parent: rng.pick([...posts, ...shifts]) })
	)
	return events
}

/** Appends the plan, one event per chain, and returns the model of what is stored. */
const appendAll = (events: ReadonlyArray<Planned>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stored: Array<MatchableEvent> = []
		for (const e of events) {
			const backlinks = Object.fromEntries(
				Object.entries(e.parents).map(([k, i]) => [k, stored[i]!.id])
			)
			const result = yield* store.append(
				DraftEventChain.create(registry).add("e", {
					tag: e.tag,
					payload: e.payload,
					backlinks,
					occurredAt: DateTime.makeUnsafe(e.occurredAt),
				} as never)
			)
			const id = String((result.namedIds as Record<string, string>)["e"])
			const parents = Object.entries(e.parents).map(([k, i]) => [k, stored[i]!] as const)
			stored.push({
				id,
				tag: e.tag,
				occurredAt: e.occurredAt,
				payload: e.payload,
				ancestors: parents.flatMap(([, p]) => [p.id, ...p.ancestors]),
				backlinkPaths: Object.fromEntries(
					parents.map(([k, p]) => [
						k,
						backlinkPathEntry(
							(registry.events[e.tag].backlinks as Record<string, unknown>)[k],
							p.id,
							p.tag,
							p.backlinkPaths ?? {}
						),
					])
				),
			})
		}
		return stored
	})

const idsOf = (stored: ReadonlyArray<MatchableEvent>, tag: string) =>
	stored.filter((e) => e.tag === tag).map((e) => e.id)

const randomLeaf = (rng: Rng, stored: ReadonlyArray<MatchableEvent>): FilterExpr<Reg> => {
	const tag = rng.pick<Tag>(["Org", "Account", "Post", "Shift", "Comment", "Post", "Shift", "Comment"])
	const options: Record<string, unknown> = {}
	if (rng.chance(0.5)) {
		options["payload"] =
			tag === "Post"
				? rng.pick([
						{ "==": [{ var: "title" }, rng.pick(["a", "b", "c"])] },
						{ ">=": [{ var: "score" }, rng.int(10)] },
						{
							and: [
								{ "==": [{ var: "title" }, rng.pick(["a", "b"])] },
								{ "<": [{ var: "score" }, rng.int(10)] },
							],
						},
					])
				: tag === "Comment"
					? { "==": [{ var: "text" }, rng.pick(["x", "y"])] }
					: { "<": [{ var: "n" }, rng.int(50)] }
	}
	if (rng.chance(0.3)) {
		const a = T0 + rng.int(SPAN)
		const b = a + rng.int(SPAN / 2)
		options["occurredAt"] = {
			...(rng.chance(0.8) ? { from: DateTime.makeUnsafe(a) } : {}),
			...(rng.chance(0.8) ? { to: DateTime.makeUnsafe(b) } : {}),
		}
	}
	if (rng.chance(0.15)) {
		const own = idsOf(stored, tag)
		options["ids"] = own.filter(() => rng.chance(0.4))
	}
	if (rng.chance(0.5)) {
		const org = () => rng.pick(idsOf(stored, "Org"))
		const account = () => rng.pick(idsOf(stored, "Account"))
		const role = (via: ReadonlyArray<string>) =>
			rng.chance(0.3) ? { ids: [account()], anyRole: true } : { ids: [account()], via: rng.pick(via) }
		const tracesTo =
			tag === "Post"
				? { Org: rng.chance(0.2) ? [org(), org()] : [org()] }
				: tag === "Shift"
					? { Account: role(["courier", "actor"]) }
					: tag === "Comment"
						? rng.pick([
								{ Org: [org()] },
								{ Account: role(["parent.courier", "parent.actor"]) },
								{ Post: [rng.pick(idsOf(stored, "Post"))] },
								{ Shift: [rng.pick(idsOf(stored, "Shift"))], Org: [org()] },
							])
						: undefined
		if (tracesTo !== undefined) options["tracesTo"] = tracesTo
	}
	return makeLineageEventFilter(registry, tag, options as never) as FilterExpr<Reg>
}

const randomExpr = (rng: Rng, stored: ReadonlyArray<MatchableEvent>, depth = 0): FilterExpr<Reg> => {
	if (depth >= 2 || rng.chance(0.4)) return randomLeaf(rng, stored)
	const parts = Array.from({ length: 2 + rng.int(2) }, () => randomExpr(rng, stored, depth + 1))
	return rng.chance(0.65) ? (or(...parts) as never) : (and(...parts) as never)
}

const describeExpr = (expr: FilterExpr<Reg>): unknown =>
	expr._tag === "LineageEventFilter"
		? {
				tag: expr.eventTag,
				payload: expr.payloadPredicate,
				tracesTo: expr.tracesTo,
				ids: expr.ids,
				occurredAt: expr.occurredAt && {
					from: expr.occurredAt.from && DateTime.formatIso(expr.occurredAt.from),
					to: expr.occurredAt.to && DateTime.formatIso(expr.occurredAt.to),
				},
			}
		: { [expr._tag]: expr.filters.map(describeExpr) }

/** Every seed's dataset and expressions against one store: how many were checked, how many selected an event. */
const differential = (layer: () => Layer.Layer<EventStore, unknown>) =>
	Effect.gen(function* () {
		let checked = 0
		let nonEmpty = 0
		for (let seed = 1; seed <= SEEDS; seed++) {
			const rng = prng(seed)
			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const stored = yield* appendAll(plan(rng))
				for (let i = 0; i < EXPRESSIONS; i++) {
					const expr = randomExpr(rng, stored)
					const matches = filterMatcher(expr)
					const expected = stored.filter((e) => matches(e)).map((e) => e.id).sort()
					const read = Array.from(
						yield* store.query(expr).pipe(Effect.flatMap(Stream.runCollect))
					)
						.map((e) => String(e.id))
						.sort()
					const count = yield* store.count(expr)
					const context = { seed, expression: i, expr: describeExpr(expr) }
					expect({ ...context, ids: read }).toEqual({ ...context, ids: expected })
					expect({ ...context, count }).toEqual({ ...context, count: expected.length })
					checked++
					if (expected.length > 0) nonEmpty++
				}
			}).pipe(Effect.provide(layer()))
		}
		return { checked, nonEmpty }
	})

const memoryLayer = () => InMemoryStoreLayer(registry as unknown as SealedEventRegistry)

/** A fresh in-memory database per dataset. */
const sqliteLayer = () =>
	SqliteStoreLayerWith(registry as unknown as SealedEventRegistry).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

const postgresLayer = () =>
	PostgresStoreLayer(registry as unknown as SealedEventRegistry, {
		tableName: "filter_differential_events",
	}).pipe(
		Layer.provideMerge(TestSqlLayer),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql("filter_differential_events")}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

describe("filter expressions: stores agree with filterMatcher (differential)", () => {
	it.live(
		"memory",
		() =>
			Effect.map(differential(memoryLayer), ({ checked, nonEmpty }) => {
				console.log(
					`differential (memory): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		120_000
	)

	it.live(
		"SQLite",
		() =>
			Effect.map(differential(sqliteLayer as never), ({ checked, nonEmpty }) => {
				console.log(
					`differential (SQLite): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		120_000
	)

	it.live.skipIf(!pgEnabled)(
		"Postgres",
		() =>
			Effect.map(differential(postgresLayer as never), ({ checked, nonEmpty }) => {
				console.log(
					`differential (Postgres): ${checked} expressions agree (${SEEDS} seeds; ${nonEmpty} select at least one event)`
				)
				expect(checked).toBe(SEEDS * EXPRESSIONS)
			}),
		300_000
	)
})
