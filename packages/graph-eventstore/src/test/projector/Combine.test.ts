/**
 * The combine rules of F§8.2 as properties (projector runtime plan P0.3):
 * a combined batch applied to the in-memory model equals the intents applied
 * one by one, and so on.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, HashSet, Match, pipe } from "effect"
import * as fc from "fast-check"
import * as Arr from "effect/Array"

import { combine, describe as describeBatch, merge, sequential } from "../../projector/Combine.js"
import type { BatchItem } from "../../projector/Combine.js"
import { del, delta, restate, undo, upsert } from "../../projector/Intent.js"
import type { Stamp } from "../../projector/Intent.js"
import * as ModelTable from "../../projector/internal/ModelTable.js"

const RUNS = 500
const TABLE = "t"
const KEYS = ["k1", "k2", "k3", "k4", "k5"] as const

const stampAt = (seconds: number, event: string): Stamp => ({
	at: DateTime.makeUnsafe(seconds * 1000),
	event,
})

type Op =
	| {
			readonly t: "write"
			readonly group: "name" | "basis"
			readonly value: string
			readonly at: number
	  }
	| { readonly t: "delete"; readonly at: number }
	| { readonly t: "delta"; readonly ev: number; readonly n: number; readonly m: number }
	| { readonly t: "undo"; readonly ev: number }
	| { readonly t: "sequential" }

const opArb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 4,
		arbitrary: fc.record({
			t: fc.constant("write" as const),
			group: fc.constantFrom("name" as const, "basis" as const),
			value: fc.constantFrom("a", "b", "c"),
			at: fc.integer({ min: 0, max: 4 }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({ t: fc.constant("delete" as const), at: fc.integer({ min: 0, max: 4 }) }),
	},
	{
		weight: 3,
		arbitrary: fc.record({
			t: fc.constant("delta" as const),
			ev: fc.integer({ min: 0, max: 5 }),
			n: fc.integer({ min: -5, max: 5 }),
			m: fc.integer({ min: 0, max: 3 }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({ t: fc.constant("undo" as const), ev: fc.integer({ min: 0, max: 5 }) }),
	},
	{ weight: 1, arbitrary: fc.constant({ t: "sequential" as const }) }
)

/**
 * A key's defining event: two upserts at second 0, the `name` group carrying
 * the insert-only columns. Its event id sorts before every other event of the
 * namespace, so a delete tying on `at` is still stamped after it.
 */
const defineKey = (ns: string, k: string): ReadonlyArray<BatchItem> => [
	upsert(TABLE, { id: k }, { name: "defined" }, stampAt(0, `${ns}a-${k}`), {
		group: "name",
		insert: { created_at: 0, defined_by: ns },
	}),
	upsert(TABLE, { id: k }, { basis: "guess" }, stampAt(0, `${ns}a-${k}`), { group: "basis" }),
]

const opIntents = (ns: string, k: string, op: Op, i: number): ReadonlyArray<BatchItem> =>
	pipe(
		Match.value(op),
		Match.discriminatorsExhaustive("t")({
			write: (w): ReadonlyArray<BatchItem> => [
				upsert(TABLE, { id: k }, { [w.group]: w.value }, stampAt(w.at, `${ns}r${i}`), {
					group: w.group,
				}),
			],
			delete: (d): ReadonlyArray<BatchItem> => [del(TABLE, { id: k }, stampAt(d.at, `${ns}x${i}`))],
			// Delta events come from a pool shared across namespaces, so a batch
			// redelivers and undoes contributions the starting rows already hold.
			delta: (d): ReadonlyArray<BatchItem> => [
				delta(TABLE, { id: k }, { n: d.n, m: d.m }, `p${d.ev}`),
			],
			undo: (u): ReadonlyArray<BatchItem> => [undo(TABLE, { id: k }, `p${u.ev}`)],
			sequential: (): ReadonlyArray<BatchItem> => [sequential(i)],
		})
	)

/**
 * Intents in arrival order that respect the stated conditions: a key's
 * defining event (when it has one) arrives before every other intent on the
 * key; deletes are stamped after it. Stamps tie on `at` often (five seconds).
 */
const intentsArb = (ns: string): fc.Arbitrary<ReadonlyArray<BatchItem>> =>
	fc
		.record({
			defined: fc.array(fc.boolean(), { minLength: KEYS.length, maxLength: KEYS.length }),
			ops: fc.array(fc.record({ k: fc.integer({ min: 0, max: KEYS.length - 1 }), op: opArb }), {
				maxLength: 40,
			}),
		})
		.map(({ defined, ops }) => {
			const step = Arr.reduce(
				ops,
				{ seen: HashSet.empty<number>(), out: Arr.empty<BatchItem>() },
				(acc, { k, op }, i) => ({
					seen: HashSet.add(acc.seen, k),
					out: [
						...acc.out,
						...(!HashSet.has(acc.seen, k) && defined[k] === true ? defineKey(ns, KEYS[k]!) : []),
						...opIntents(ns, KEYS[k]!, op, i),
					],
				})
			)
			const unseenDefines = Arr.flatMap(KEYS, (key, k) =>
				!HashSet.has(step.seen, k) && defined[k] === true ? defineKey(ns, key) : []
			)
			return [...step.out, ...unseenDefines]
		})

/** Starting rows: a sequence of another namespace applied one by one. */
const rowsArb = intentsArb("P").map((prefix) => ModelTable.applyAll(ModelTable.empty, prefix))

const asLog = (model: ModelTable.Model) => ModelTable.rows(model, { log: true })

const property = <T>(arb: fc.Arbitrary<T>, check: (t: T) => void) =>
	Effect.sync(() => fc.assert(fc.property(arb, check), { numRuns: RUNS }))

describe("combine: properties", () => {
	it.effect("sequential equivalence: applyBatch(rows, combine(xs)) == fold(apply, rows, xs)", () =>
		property(fc.tuple(rowsArb, intentsArb("Q")), ([rows0, xs]) => {
			expect(asLog(ModelTable.applyBatch(rows0, combine(xs)))).toEqual(
				asLog(ModelTable.applyAll(rows0, xs))
			)
		})
	)

	it.effect("idempotence: combine(xs ++ xs) applied == combine(xs) applied", () =>
		property(fc.tuple(rowsArb, intentsArb("Q")), ([rows0, xs]) => {
			expect(asLog(ModelTable.applyBatch(rows0, combine([...xs, ...xs])))).toEqual(
				asLog(ModelTable.applyBatch(rows0, combine(xs)))
			)
		})
	)

	it.effect("split invariance: the batch boundary does not matter", () =>
		property(fc.tuple(rowsArb, intentsArb("Q"), fc.nat()), ([rows0, xs, n]) => {
			const [a, b] = Arr.splitAt(xs, xs.length === 0 ? 0 : n % (xs.length + 1))
			// Structurally: merging the two combined halves is combining the whole.
			expect(describeBatch(merge(combine(a), combine(b)))).toEqual(describeBatch(combine(xs)))
			// Applied: two batches in a row equal one.
			expect(
				asLog(ModelTable.applyBatch(ModelTable.applyBatch(rows0, combine(a)), combine(b)))
			).toEqual(asLog(ModelTable.applyBatch(rows0, combine(xs))))
		})
	)

	it.effect("undo is the inverse of the delta it undoes, in one batch or across two", () =>
		property(
			fc.tuple(
				rowsArb,
				fc.constantFrom(...KEYS),
				fc.integer({ min: -9, max: 9 }),
				fc.integer({ min: 0, max: 9 })
			),
			([rows0, k, n, m]) => {
				const add = delta(TABLE, { id: k }, { n, m }, "fresh")
				const sub = undo(TABLE, { id: k }, "fresh")
				const visible = ModelTable.rows(rows0)
				expect(ModelTable.rows(ModelTable.applyBatch(rows0, combine([add, sub])))).toEqual(visible)
				expect(
					ModelTable.rows(
						ModelTable.applyBatch(ModelTable.applyBatch(rows0, combine([add])), combine([sub]))
					)
				).toEqual(visible)
			}
		)
	)
})

describe("combine: examples", () => {
	const key = { id: "k1" }
	const define = upsert(TABLE, key, { name: "defined" }, stampAt(0, "a"), {
		group: "name",
		insert: { created_at: 0 },
	})

	it.effect("two groups on one key both survive", () =>
		Effect.sync(() => {
			const xs = [
				define,
				upsert(TABLE, key, { name: "renamed" }, stampAt(2, "r1"), { group: "name" }),
				upsert(TABLE, key, { basis: "data" }, stampAt(1, "r2"), { group: "basis" }),
			]
			expect(ModelTable.rows(ModelTable.applyBatch(ModelTable.empty, combine(xs)))).toEqual([
				{
					table: TABLE,
					key: '[["id","k1"]]',
					lww: {
						created_at: 0,
						name: "renamed",
						name_at: 2000,
						name_event: "r1",
						basis: "data",
						basis_at: 1000,
						basis_event: "r2",
					},
					counters: null,
				},
			])
		})
	)

	it.effect("the later stamp wins per group regardless of arrival order", () =>
		Effect.sync(() => {
			const late = upsert(TABLE, key, { name: "late" }, stampAt(3, "r1"), { group: "name" })
			const early = upsert(TABLE, key, { name: "early" }, stampAt(2, "r2"), { group: "name" })
			// Ties on `at` fall to the event id.
			const tie = upsert(TABLE, key, { name: "tie" }, stampAt(3, "r0"), { group: "name" })
			const one = ModelTable.rows(
				ModelTable.applyBatch(ModelTable.empty, combine([define, late, early, tie]))
			)
			const two = ModelTable.rows(
				ModelTable.applyBatch(ModelTable.empty, combine([define, tie, early, late]))
			)
			expect(one).toEqual(two)
			expect(one[0]?.lww).toMatchObject({ name: "late", name_at: 3000, name_event: "r1" })
		})
	)

	it.effect("a delete older than a later upsert loses to it; a newer one drops it", () =>
		Effect.sync(() => {
			const write = upsert(TABLE, key, { name: "x" }, stampAt(3, "r1"), { group: "name" })
			const kept = describeBatch(combine([del(TABLE, key, stampAt(2, "x1")), write]))
			const dropped = describeBatch(combine([write, del(TABLE, key, stampAt(4, "x1"))]))
			expect(JSON.stringify(kept)).toContain('"r1"')
			expect(JSON.stringify(dropped)).not.toContain('"r1"')
		})
	)

	it.effect("restates are deduped by key, in the order of their first requester", () =>
		Effect.sync(() => {
			const run = () => Effect.succeed([])
			const batch = combine([
				restate("scopes", { id: "b" }, run),
				define,
				restate("scopes", { id: "a" }, run),
				restate("scopes", { id: "b" }, run),
			])
			expect(describeBatch(batch)).toMatchObject([
				{ restates: ['scopes\u0000[["id","b"]]', 'scopes\u0000[["id","a"]]'] },
			])
		})
	)

	it.effect("a sequential handler splits the batch into segments", () =>
		Effect.sync(() => {
			const batch = combine([define, sequential("h"), define])
			expect(Arr.map(batch, (s) => s._tag)).toEqual(["Data", "Sequential", "Data"])
		})
	)
})
