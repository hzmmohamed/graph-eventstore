/**
 * Order-independence for query folds (V04): one order per footprint class
 * against a brute-force oracle, a deliberately order-dependent fold caught
 * and reduced to one swap, the library fixture's folds passing, and the
 * reductions' saving printed (orders run versus orders possible).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"
import * as fc from "fast-check"

import { queryKit } from "graph-eventstore"
// A test, never published: it may reach a core module no entry exports.
import { foldKit } from "../../../graph-eventstore/src/Fold.js"
import { OpenLoans } from "../conformance/queryContract.js"
import { libraryRegistry } from "../libraryRegistry.js"
import * as History from "./History.js"
import * as OrderIndependence from "./OrderIndependence.js"
import * as Orders from "./Orders.js"

import type { GeneratedHistory, QueryEvent } from "./OrderIndependence.js"

const { Query, Filter, Id } = queryKit(libraryRegistry)

// ============================================================================
// One order per trace
// ============================================================================

/** A DAG of up to `max` events, each with a footprint of cells out of three. */
const footprintedDag = (max: number) =>
	fc.integer({ min: 0, max }).chain((n) =>
		fc
			.tuple(
				...Array.from({ length: n }, (_, i) =>
					fc.record({
						parents: fc.subarray(Array.from({ length: i }, (_, p) => p)),
						cells: fc.subarray(["a", "b", "c"]),
					})
				)
			)
			.map((drawn) => ({
				dag: { events: drawn.map(({ parents }) => ({ parents: Object.fromEntries(parents.map((p) => [`p${p}`, p])) })) },
				cells: drawn.map(({ cells }) => new Set(cells)),
			}))
	)

const ancestors = (dag: Orders.Dag): ReadonlyArray<Set<number>> => {
	const out: Array<Set<number>> = []
	dag.events.forEach((event) => {
		const own = new Set<number>()
		for (const p of Object.values(event.parents)) {
			own.add(p)
			for (const a of out[p]) own.add(a)
		}
		out.push(own)
	})
	return out
}

describe("traceRepresentatives (V04)", () => {
	it("yields exactly one linear extension per footprint class", () => {
		fc.assert(
			fc.property(footprintedDag(6), ({ dag, cells }) => {
				const anc = ancestors(dag)
				const dependent = (a: number, b: number) => [...cells[a]].some((c) => cells[b].has(c))
				const related = (a: number, b: number) => dependent(a, b) || anc[a].has(b) || anc[b].has(a)
				const classes = new Set(
					[...Orders.all(dag)].map((order) => OrderIndependence.normalForm(order, related).join(","))
				)
				const yielded = [...OrderIndependence.traceRepresentatives(dag, dependent)]
				expect(yielded.every((order) => Orders.isLinearExtension(dag, order))).toBe(true)
				const forms = yielded.map((order) => OrderIndependence.normalForm(order, related).join(","))
				expect(new Set(forms).size).toBe(yielded.length)
				expect(new Set(forms)).toEqual(classes)
			}),
			{ numRuns: 300 }
		)
	})

	it("is every linear extension when every pair is dependent", () => {
		fc.assert(
			fc.property(footprintedDag(6), ({ dag }) => {
				const yielded = [...OrderIndependence.traceRepresentatives(dag, () => true)].map((o) => o.join(","))
				expect(yielded).toEqual([...Orders.all(dag)].map((o) => o.join(",")))
			}),
			{ numRuns: 200 }
		)
	})
})

// ============================================================================
// check, on a hand-written history
// ============================================================================

interface Ev {
	readonly name: string
	readonly value: number
}

/** Last writer wins: deliberately order-dependent. */
const lastValue = foldKit<Ev>().reduce<number | undefined>(undefined, (_, event) => event.value)
/** A sum: order-independent. */
const total = foldKit<Ev>().reduce(0, (sum, event) => sum + event.value)

/** a ← b, and c, d unrelated to both: 4 events, 12 orders. */
const subject: OrderIndependence.Subject<Ev> = {
	dag: { events: [{ parents: {} }, { parents: { a: 0 } }, { parents: {} }, { parents: {} }] },
	events: [
		{ name: "a", value: 1 },
		{ name: "b", value: 2 },
		{ name: "c", value: 3 },
		{ name: "d", value: 4 },
	],
}

describe("check (V04)", () => {
	it("catches a last-writer-wins fold and reduces it to one swap of two unrelated events", () => {
		const outcome = OrderIndependence.check(lastValue, subject)
		expect(outcome._tag).toBe("Dependent")
		if (outcome._tag !== "Dependent") return
		const [x, y] = outcome.pair
		// The swapped pair is causally unrelated (never a and b), adjacent, and at the end of the order.
		expect([x, y].sort()).not.toEqual([0, 1])
		expect(outcome.swap.after[outcome.swap.position]).toBe(y)
		expect(outcome.swap.position).toBe(subject.events.length - 2)
		expect(outcome.answers[0]).toBe(subject.events[y].value)
		expect(outcome.answers[1]).toBe(subject.events[x].value)
		const report = OrderIndependence.describeDependence("LastValue", outcome, { show: (e) => e.name })
		console.log(report)
		expect(report).toContain("depends on arrival order")
		expect(report).toContain(`answer in that order:   ${subject.events[y].value}`)
	})

	it("passes an order-independent fold over every order, and says so", () => {
		const outcome = OrderIndependence.check(total, subject)
		expect(outcome._tag).toBe("Independent")
		expect(outcome.stats).toMatchObject({ events: 4, seen: 4, possible: 12n, mode: "exhaustive", ordersRun: 12 })
	})

	it("orders only the events the fold sees", () => {
		// Seeing only a and b, which causality orders: one order, of 12 possible.
		const outcome = OrderIndependence.check(lastValue, subject, { sees: (e) => e.name === "a" || e.name === "b" })
		expect(outcome._tag).toBe("Independent")
		expect(outcome.stats).toMatchObject({ seen: 2, seenOrders: 1n, possible: 12n, ordersRun: 1 })
	})

	it("runs one order per footprint class, and still catches a dependent pair", () => {
		// c and d share a cell; a, b touch another.
		const footprint = (e: Ev) => [e.name === "c" || e.name === "d" ? "cd" : "ab"]
		const independent = OrderIndependence.check(total, subject, { footprint })
		expect(independent._tag).toBe("Independent")
		// Classes: c, d ordered either way; the (a, b) chain commutes with both: 2 orders run of 12.
		expect(independent.stats).toMatchObject({ ordersRun: 2, possible: 12n, footprints: true })
		console.log(`sum with footprints: ${OrderIndependence.describeStats(independent.stats)}`)

		const caught = OrderIndependence.check(lastValue, subject, { footprint: () => ["one"] })
		expect(caught._tag).toBe("Dependent")
	})

	it("runs batchings when given the engine's batch order, and finds a difference only a batching shows", () => {
		// y is x's child, so only one arrival order exists; but the batch order
		// sorts y first (as `(occurredAt, id)` may, when their clocks tie), so
		// one batch of both reverses them.
		const twoEvents: OrderIndependence.Subject<Ev> = {
			dag: { events: [{ parents: {} }, { parents: { x: 0 } }] },
			events: [
				{ name: "x", value: 2 },
				{ name: "y", value: 1 },
			],
		}
		const byValue = (a: Ev, b: Ev) => a.value - b.value
		expect(OrderIndependence.check(lastValue, twoEvents)._tag).toBe("Independent")
		const outcome = OrderIndependence.check(lastValue, twoEvents, { batchOrder: byValue })
		expect(outcome._tag).toBe("Dependent")
		if (outcome._tag !== "Dependent") return
		expect(outcome.batching).toEqual([[0, 1]])
		expect(outcome.stats.runs).toBe(2)
	})

	it("samples beyond the bound and says so", () => {
		const antichain: OrderIndependence.Subject<Ev> = {
			dag: { events: Array.from({ length: 9 }, () => ({ parents: {} })) },
			events: Array.from({ length: 9 }, (_, i) => ({ name: `e${i}`, value: i })),
		}
		const outcome = OrderIndependence.check(total, antichain, { samples: 20, seed: 7 })
		expect(outcome._tag).toBe("Independent")
		expect(outcome.stats).toMatchObject({ mode: "sampled", seed: 7, possible: 362880n })
		expect(outcome.stats.ordersRun).toBeLessThanOrEqual(23)
		expect(OrderIndependence.describeStats(outcome.stats)).toContain("of 362880 orders of 9 events (sampled (seed 7)")
	})
})

// ============================================================================
// orderIndependent, on generated library histories
// ============================================================================

/** The title of the book added last: deliberately order-dependent. */
const LatestTitle = Query.make("LatestTitle", {
	description: "The title of the book added last: deliberately order-dependent.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.reduce<string | undefined>(undefined, (_, event) => event.payload.title),
})

/** A book's open loans, as a count: order-independent. */
const OpenLoanCount = Query.make("OpenLoanCount", {
	description: "A book's open loans, as a count: order-independent.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"]).tracesTo(book, { anyRole: "BookAdded" }),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
})

/** Every open loan, of every book, as a sorted list of ids: order-independent. */
const AllOpenLoans = Query.make("AllOpenLoans", {
	description: "Every open loan, of every book, as a sorted list of ids: order-independent.",
	params: {},
	sources: () => Filter.tag(["BookLoaned", "BookReturned"]),
	fold: (f) =>
		f.reduce<ReadonlyArray<string>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id].sort()
				: open.filter((loan) => loan !== event.parents.loan)
		),
})

const Titles = Query.make("Titles", {
	description: "The Titles query.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

const LoanCount = Query.make("LoanCount", {
	description: "The LoanCount query.",
	params: {},
	sources: () => Filter.tag("BookLoaned"),
	fold: (f) => f.count(),
})

/** Every book of a generated history, as parameters. */
const everyBook = ({ plan, ids }: GeneratedHistory) =>
	plan.events.flatMap((event, i) => (event.tag === "BookAdded" ? [{ book: ids[i] as never }] : []))

const LAW = { registry: libraryRegistry, histories: 25, seed: 1, history: { maxEvents: 10, maxRootsPerTag: 3 } } as const

/** A loan's own id and a return's loan: two loans never share a cell. */
const loanCell = (event: QueryEvent): ReadonlyArray<string> =>
	event.tag === "BookLoaned" ? [event.id] : [String((event.parents as Record<string, unknown>)["loan"])]

describe("orderIndependent (V04)", () => {
	it.effect("catches a deliberately order-dependent fold and reduces it to one swap", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(OrderIndependence.orderIndependent(LatestTitle, LAW))
			expect(error._tag).toBe("OrderDependence")
			console.log(error.message)
			expect(error.message).toMatch(/first: {2}#\d+ BookAdded /)
			expect(error.message).toMatch(/then: {3}#\d+ BookAdded /)
			expect(error.message).toContain("answer swapped:")
			expect(error.pair[0]).not.toBe(error.pair[1])
		})
	)

	it.effect("the fixture's folds pass: reduces checked, the rest by construction", () =>
		Effect.gen(function* () {
			const open = yield* OrderIndependence.orderIndependent(OpenLoanCount, { ...LAW, params: everyBook })
			expect(open.verdict).toBe("checked")
			expect(open.checks.length).toBeGreaterThan(0)
			console.log(open.text)

			// OpenLoans (queryContract.ts) lists open loans in the order the fold
			// saw them: compared as a set it is order-independent.
			const sameMembers = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
				a.length === b.length && [...a].sort().join() === [...b].sort().join()
			const openLoans = yield* OrderIndependence.orderIndependent(OpenLoans, {
				...LAW,
				params: everyBook,
				equals: sameMembers,
			})
			expect(openLoans.verdict).toBe("checked")

			for (const query of [Titles, LoanCount]) {
				const report = yield* OrderIndependence.orderIndependent(query, LAW)
				expect(report.verdict).toBe("by-construction")
				expect(report.text).toContain("order-independent by construction")
			}
		})
	)

	it.effect("OpenLoans as written depends on arrival order: its list's order is the arrival order", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(OrderIndependence.orderIndependent(OpenLoans, { ...LAW, params: everyBook }))
			expect(error.message).toMatch(/first: {2}#\d+ BookLoaned /)
			expect(error.message).toMatch(/then: {3}#\d+ BookLoaned /)
		})
	)

	it.effect("footprints cut the orders run, and the saving is printed", () =>
		Effect.gen(function* () {
			const plain = yield* OrderIndependence.orderIndependent(AllOpenLoans, { ...LAW, batchings: false })
			const reduced = yield* OrderIndependence.orderIndependent(AllOpenLoans, {
				...LAW,
				batchings: false,
				footprint: loanCell,
			})
			console.log(plain.text.split("\n")[0])
			console.log(reduced.text.split("\n")[0])
			const run = (r: OrderIndependence.QueryLawReport) => r.checks.reduce((sum, s) => sum + s.ordersRun, 0)
			expect(run(reduced)).toBeLessThan(run(plain))
			// The same histories, never more orders: only two returns of one loan
			// (or a loan and its return, which causality orders anyway) share a cell.
			expect(reduced.checks.map((s) => s.possible)).toEqual(plain.checks.map((s) => s.possible))
			reduced.checks.forEach((s, i) => expect(s.ordersRun).toBeLessThanOrEqual(plain.checks[i].ordersRun))
			expect(reduced.text).toMatch(/ran \d+ orders of (at least )?\d+ possible/)
		})
	)

	it("generates the same histories for a seed", () => {
		const a = fc.sample(History.accepted(libraryRegistry, LAW.history).arbitrary, { numRuns: 3, seed: 1 })
		const b = fc.sample(History.accepted(libraryRegistry, LAW.history).arbitrary, { numRuns: 3, seed: 1 })
		expect(a).toEqual(b)
	})
})
