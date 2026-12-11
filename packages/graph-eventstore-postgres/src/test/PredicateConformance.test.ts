/**
 * The predicate conformance table (T25, DR-02): every supported operator over
 * a table of values — a missing field, an explicit null, numeric strings
 * against numbers, dates as ISO strings, booleans, arrays — through the
 * in-memory engine (`matchesJsonLogic` over the encoded payload, and the
 * memory store), SQLite and, when `GES_PG_URL` is set, Postgres. Every
 * engine must give the same answer.
 *
 * The rules (DR-02, stated in `json-logic-effect/src/evaluator.ts`): a
 * missing field equals null; a comparison with null never matches (and so
 * its negation does); no coercion between types; dates compare as their
 * encoded ISO strings; strings order by code point.
 *
 * Two parts: `TABLE`, hand-written expectations that pin the semantics, and
 * `GRID`, every operator × every field × every literal (and field against
 * field, `in` both ways, each negated), where the engines must agree with
 * the in-memory engine.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S, Stream } from "effect"
import { matchesJsonLogic } from "json-logic-effect"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../Layers.js"
import { SqliteStoreLayerWith } from "graph-eventstore-sqlite"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { pgEnabled, TestSqlLayer } from "./postgresFixtures.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import type { JsonLogicValue } from "json-logic-effect"

const Row = S.Struct({
	k: S.String,
	n: S.optionalKey(S.NullOr(S.Number)),
	m: S.optionalKey(S.NullOr(S.Number)),
	s: S.optionalKey(S.NullOr(S.String)),
	b: S.optionalKey(S.NullOr(S.Boolean)),
	// A date field: introspected as "date", stored as its ISO string.
	d: S.optionalKey(S.NullOr(S.DateFromString.pipe(S.annotate({ identifier: "Date" })))),
	arr: S.optionalKey(S.Array(S.Union([S.String, S.Number, S.Boolean]))),
})

const registry = new EventRegistry().add("Row", { domain: "Test", payload: Row, backlinks: {} })

const date = (iso: string) => new Date(iso)

/** The value table, by label. */
const ROWS = {
	missing: { k: "missing" },
	null: { k: "null", n: null, m: null, s: null, b: null, d: null },
	five: {
		k: "five",
		n: 5,
		m: 10,
		s: "5",
		b: true,
		d: date("2024-01-01T00:00:00.000Z"),
		arr: ["5", 1, true],
	},
	ten: {
		k: "ten",
		n: 10,
		m: 10,
		s: "10",
		b: false,
		d: date("2024-06-15T00:00:00.000Z"),
		arr: [5, false],
	},
	neg: { k: "neg", n: -1.5, m: 0, s: "a", b: true, d: date("2023-12-31T23:59:59.999Z"), arr: [1] },
	upper: {
		k: "upper",
		n: 0,
		m: -2,
		s: "B",
		b: false,
		d: date("2024-01-01T00:00:00.001Z"),
		arr: ["B"],
	},
	accent: { k: "accent", n: 0.1, s: "é" },
} as const

type Label = keyof typeof ROWS
const LABELS = Object.keys(ROWS) as ReadonlyArray<Label>
const encoded = Object.fromEntries(
	LABELS.map((l) => [l, S.encodeSync(Row)(ROWS[l] as never)])
) as Record<Label, unknown>

const v = (path: string) => ({ var: path })
const not = (rule: JsonLogicValue): JsonLogicValue => ({ "!": rule })
const all = LABELS
const except = (...ls: ReadonlyArray<Label>) => LABELS.filter((l) => !ls.includes(l))
const D0 = "2024-01-01T00:00:00.000Z"

/** Hand-written expectations: the semantics, pinned. */
const TABLE: ReadonlyArray<readonly [string, JsonLogicValue, ReadonlyArray<Label>]> = [
	// null and missing
	["== null never matches", { "==": [v("n"), null] }, []],
	["!= null never matches", { "!=": [v("n"), null] }, []],
	["! (== null) matches everything", not({ "==": [v("n"), null] }), all],
	["== on a number", { "==": [v("n"), 5] }, ["five"]],
	["!= skips missing and null", { "!=": [v("n"), 5] }, ["ten", "neg", "upper", "accent"]],
	["! (==) keeps missing and null", not({ "==": [v("n"), 5] }), except("five")],
	["=== is ==", { "===": [v("n"), 10] }, ["ten"]],
	["!== is !=", { "!==": [v("s"), "a"] }, ["five", "ten", "upper", "accent"]],
	// numeric strings: no coercion
	["number field == numeric string", { "==": [v("n"), "5"] }, []],
	["number field != numeric string", { "!=": [v("n"), "5"] }, except("missing", "null")],
	["string field == number", { "==": [v("s"), 5] }, []],
	["string field == numeric string", { "==": [v("s"), "5"] }, ["five"]],
	["string field > number", { ">": [v("s"), 5] }, []],
	["string field > numeric string orders as text", { ">": [v("s"), "10"] }, [
		"five",
		"neg",
		"upper",
		"accent",
	]],
	// orderings
	[">", { ">": [v("n"), 0] }, ["five", "ten", "accent"]],
	[">=", { ">=": [v("n"), 0] }, ["five", "ten", "upper", "accent"]],
	["<", { "<": [v("n"), 0] }, ["neg"]],
	["<=", { "<=": [v("n"), 0.1] }, ["neg", "upper", "accent"]],
	["< with missing", { "<": [v("n"), 10] }, ["five", "neg", "upper", "accent"]],
	// strings order by code point: "B" < "a" < "é"
	["strings by code point (<)", { "<": [v("s"), "a"] }, ["five", "ten", "upper"]],
	["strings by code point (>=)", { ">=": [v("s"), "a"] }, ["neg", "accent"]],
	// dates as ISO strings
	["date <", { "<": [v("d"), D0] }, ["neg"]],
	["date >=", { ">=": [v("d"), D0] }, ["five", "ten", "upper"]],
	["date <= to the millisecond", { "<=": [v("d"), "2024-01-01T00:00:00.001Z"] }, [
		"five",
		"neg",
		"upper",
	]],
	["date ==", { "==": [v("d"), "2024-06-15T00:00:00.000Z"] }, ["ten"]],
	// booleans
	["boolean == true", { "==": [v("b"), true] }, ["five", "neg"]],
	["boolean == 1", { "==": [v("b"), 1] }, []],
	["boolean != true", { "!=": [v("b"), true] }, ["ten", "upper"]],
	["boolean > false", { ">": [v("b"), false] }, ["five", "neg"]],
	// field against field
	["field < field", { "<": [v("n"), v("m")] }, ["five", "neg"]],
	["field != field skips a missing side", { "!=": [v("n"), v("m")] }, ["five", "neg", "upper"]],
	["! (field < field)", not({ "<": [v("n"), v("m")] }), ["missing", "null", "ten", "upper", "accent"]],
	["string field == number field", { "==": [v("s"), v("n")] }, []],
	["string field != number field", { "!=": [v("s"), v("n")] }, except("missing", "null")],
	// in: a value in a list
	["in a list, null and other types never members", { in: [v("n"), [5, "10", null]] }, ["five"]],
	["in a list of strings", { in: [v("s"), ["10", 5, null]] }, ["ten"]],
	["! in a list", not({ in: [v("n"), [5]] }), except("five")],
	["in an empty list", { in: [v("n"), []] }, []],
	// in: an array field containing a value
	["array contains a string", { in: ["5", v("arr")] }, ["five"]],
	["array contains a number", { in: [5, v("arr")] }, ["ten"]],
	["array contains 1, not true", { in: [1, v("arr")] }, ["five", "neg"]],
	["array contains true, not 1", { in: [true, v("arr")] }, ["five"]],
	["array contains false", { in: [false, v("arr")] }, ["ten"]],
	["array contains null: never", { in: [null, v("arr")] }, []],
	// and / or / !
	["or", { or: [{ "==": [v("n"), 5] }, { "==": [v("s"), "a"] }] }, ["five", "neg"]],
	["! (or) over unknowns", not({ or: [{ ">": [v("n"), 0] }, { "==": [v("s"), "B"] }] }), [
		"missing",
		"null",
		"neg",
	]],
	["and", { and: [{ ">=": [v("n"), 0] }, { "==": [v("b"), false] }] }, ["ten", "upper"]],
	["true", true, all],
	["false", false, []],
]

const COMPARISONS = ["==", "===", "!=", "!==", ">", ">=", "<", "<="] as const
const FIELDS = ["n", "m", "s", "b", "d", "arr"] as const
const LITERALS: ReadonlyArray<string | number | boolean | null> = [
	null,
	0,
	5,
	10,
	-1.5,
	"5",
	"10",
	"a",
	"B",
	D0,
	true,
	false,
]

/** Every operator over every field and literal, and its negation. */
const GRID: ReadonlyArray<JsonLogicValue> = (() => {
	const rules: Array<JsonLogicValue> = []
	for (const op of COMPARISONS) {
		for (const f of FIELDS) {
			for (const lit of LITERALS) rules.push({ [op]: [v(f), lit] })
			for (const g of FIELDS) rules.push({ [op]: [v(f), v(g)] })
		}
	}
	for (const f of FIELDS) {
		rules.push({ in: [v(f), [...LITERALS]] })
		for (const lit of LITERALS) rules.push({ in: [v(f), [lit]] })
	}
	for (const lit of LITERALS) rules.push({ in: [lit, v("arr")] })
	return [...rules, ...rules.map(not)]
})()

/** What the in-memory engine selects. */
const reference = (rule: JsonLogicValue): ReadonlyArray<Label> =>
	LABELS.filter((l) => matchesJsonLogic(rule, encoded[l]))

const sorted = (ls: ReadonlyArray<string>) => [...ls].sort()

/** Appends the table, then answers each rule through the store's `query`. */
const throughStore = (rules: ReadonlyArray<JsonLogicValue>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const labelOf = new Map<string, Label>()
		for (const l of LABELS) {
			const result = yield* store.append(
				DraftEventChain.create(registry).add("e", {
					tag: "Row",
					payload: encoded[l],
					backlinks: {},
				} as never)
			)
			labelOf.set(String((result.namedIds as Record<string, string>)["e"]), l)
		}
		const answers: Array<ReadonlyArray<string>> = []
		for (const rule of rules) {
			const filter = makeLineageEventFilter(registry, "Row", { payload: rule as never })
			const nodes = yield* store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
			answers.push(sorted(Array.from(nodes, (node) => labelOf.get(String(node.id))!)))
		}
		return answers
	})

const memoryLayer = () => InMemoryStoreLayer(registry as unknown as SealedEventRegistry)

const sqliteLayer = () =>
	SqliteStoreLayerWith(registry as unknown as SealedEventRegistry).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

const postgresLayer = () =>
	PostgresStoreLayer(registry as unknown as SealedEventRegistry, {
		tableName: "predicate_conformance_events",
	}).pipe(
		Layer.provideMerge(TestSqlLayer),
		Layer.tap((context) =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql("predicate_conformance_events")}`
			}).pipe(Effect.provide(context), Effect.orDie)
		)
	)

const ENGINES = [
	{ name: "memory store", layer: memoryLayer, enabled: true },
	{ name: "SQLite", layer: sqliteLayer, enabled: true },
	{ name: "Postgres", layer: postgresLayer, enabled: pgEnabled },
] as const

describe("predicate conformance (DR-02): one semantics in three engines", () => {
	it("the in-memory engine gives the table's answers", () => {
		for (const [name, rule, expected] of TABLE) {
			expect(sorted(reference(rule)), name).toEqual(sorted(expected))
		}
	})

	it("the grid covers every operator and is not trivial", () => {
		const answers = GRID.map(reference)
		expect(GRID.length).toBeGreaterThan(1000)
		expect(answers.some((a) => a.length === 0)).toBe(true)
		expect(answers.some((a) => a.length > 0 && a.length < LABELS.length)).toBe(true)
	})

	for (const engine of ENGINES) {
		it.live.skipIf(!engine.enabled)(`${engine.name}: the table and the grid`, () =>
			Effect.gen(function* () {
				const rules = [...TABLE.map(([, rule]) => rule), ...GRID]
				const answers = yield* throughStore(rules)
				TABLE.forEach(([name, , expected], i) => {
					expect(answers[i], `${engine.name}: ${name}`).toEqual(sorted(expected))
				})
				GRID.forEach((rule, i) => {
					expect(answers[TABLE.length + i], `${engine.name}: ${JSON.stringify(rule)}`).toEqual(
						sorted(reference(rule))
					)
				})
			}).pipe(Effect.provide(engine.layer() as Layer.Layer<EventStore, unknown>)), 120_000)
	}
})
