/**
 * Linear extensions (V02): `Orders.all` against a naive permutation filter on
 * every DAG shape fast-check draws up to 7 events (and on generated library
 * histories), `singleSwap` on a deliberately order-dependent fold, and the
 * rest of the module's contracts. The oracles below read parents on their own.
 */
import { describe, expect, it } from "@effect/vitest"
import * as fc from "fast-check"

import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import * as History from "./History.js"
import * as Orders from "./Orders.js"

const RUNS = 300

// ============================================================================
// Oracles
// ============================================================================

/** A DAG of up to `max` events: each event's parents are any subset of the earlier ones. */
const dagArbitrary = (max: number): fc.Arbitrary<Orders.Dag> =>
	fc.integer({ min: 0, max }).chain((n) =>
		fc
			.tuple(
				...Array.from({ length: n }, (_, i) =>
					fc.record({
						parents: fc.subarray(Array.from({ length: i }, (_, p) => p)),
						tick: fc.nat({ max: 2 }),
					})
				)
			)
			.map((drawn) => {
				let time = 0
				return {
					events: drawn.map(({ parents, tick }) => {
						time += tick
						return { parents: Object.fromEntries(parents.map((p) => [`p${p}`, p])), time }
					}),
				}
			})
	)

const permutations = (items: ReadonlyArray<number>): ReadonlyArray<ReadonlyArray<number>> =>
	items.length === 0
		? [[]]
		: items.flatMap((item, i) =>
				permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest])
			)

/** Every permutation in which each parent comes before its child. */
const naiveExtensions = (dag: Orders.Dag): ReadonlyArray<string> =>
	permutations(dag.events.map((_, i) => i))
		.filter((order) => {
			const at = new Map(order.map((event, position) => [event, position]))
			return dag.events.every((event, i) =>
				Object.values(event.parents).every((p) => (at.get(p) ?? 0) < (at.get(i) ?? 0))
			)
		})
		.map((order) => order.join(","))
		.sort()

const ancestors = (dag: Orders.Dag, i: number): ReadonlySet<number> => {
	const seen = new Set<number>()
	const stack = Object.values(dag.events[i].parents)
	while (stack.length > 0) {
		const next = stack.pop() as number
		if (seen.has(next)) continue
		seen.add(next)
		stack.push(...Object.values(dag.events[next].parents))
	}
	return seen
}

const unrelated = (dag: Orders.Dag, x: number, y: number): boolean =>
	!ancestors(dag, x).has(y) && !ancestors(dag, y).has(x)

const keys = (orders: Iterable<Orders.Order>): ReadonlyArray<string> => [...orders].map((o) => o.join(",")).sort()

/** A hand-written DAG: 0 → 1 → 3, 0 → 2, 4 alone (times 0, 1, 1, 2, 0). */
const diamond: Orders.Dag = {
	events: [
		{ parents: {}, time: 0 },
		{ parents: { a: 0 }, time: 1 },
		{ parents: { a: 0 }, time: 1 },
		{ parents: { a: 1 }, time: 2 },
		{ parents: {}, time: 0 },
	],
}

// ============================================================================
// all and count
// ============================================================================

describe("Orders.all", () => {
	it("returns exactly the linear extensions on DAGs of up to 7 events", () => {
		fc.assert(
			fc.property(dagArbitrary(7), (dag) => {
				const orders = [...Orders.all(dag)]
				expect(keys(orders)).toEqual(naiveExtensions(dag))
				expect(new Set(keys(orders)).size).toBe(orders.length)
				expect(Orders.count(dag)).toBe(BigInt(orders.length))
			}),
			{ numRuns: RUNS }
		)
	})

	it("returns exactly the linear extensions of generated library histories of up to 7 events", () => {
		fc.assert(
			fc.property(History.arbitrary(libraryRegistry, { maxEvents: 7 }), (plan) => {
				expect(keys(Orders.all(plan))).toEqual(naiveExtensions(plan))
			}),
			{ numRuns: RUNS }
		)
	})

	it("is lazy and stops at the cap", () => {
		const antichain: Orders.Dag = { events: Array.from({ length: 12 }, () => ({ parents: {} })) }
		const first = Orders.all(antichain, { limit: 5 })
		expect([...first]).toHaveLength(5)
		// 12! orders exist; taking three from the generator does not build them.
		const lazy = Orders.all(antichain)
		expect([lazy.next().value, lazy.next().value, lazy.next().value]).toEqual([
			[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
			[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 10],
			[0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 9, 11],
		])
		expect(Orders.count(antichain)).toBe(479001600n)
	})

	it("has one order for a chain and none to skip for the empty history", () => {
		const chain: Orders.Dag = { events: [{ parents: {} }, { parents: { a: 0 } }, { parents: { a: 1 } }] }
		expect([...Orders.all(chain)]).toEqual([[0, 1, 2]])
		expect([...Orders.all({ events: [] })]).toEqual([[]])
		expect(Orders.count({ events: [] })).toBe(1n)
	})

	it("gives up counting past maxStates", () => {
		const antichain: Orders.Dag = { events: Array.from({ length: 20 }, () => ({ parents: {} })) }
		expect(Orders.count(antichain, { maxStates: 1000 })).toBeUndefined()
	})

	it("refuses a parent that is not an earlier event", () => {
		expect(() => [...Orders.all({ events: [{ parents: { a: 1 } }, { parents: {} }] })]).toThrow(RangeError)
	})
})

// ============================================================================
// sample and the adversarial orders
// ============================================================================

describe("Orders.sample", () => {
	it("draws distinct legal orders, the same for the same seed", () => {
		fc.assert(
			fc.property(dagArbitrary(9), fc.integer(), (dag, seed) => {
				const drawn = Orders.sample(dag, 20, seed)
				expect(drawn.length).toBeGreaterThan(0)
				expect(drawn.length).toBeLessThanOrEqual(20)
				for (const order of drawn) expect(Orders.isLinearExtension(dag, order)).toBe(true)
				expect(new Set(keys(drawn)).size).toBe(drawn.length)
				expect(Orders.sample(dag, 20, seed)).toEqual(drawn)
			}),
			{ numRuns: RUNS }
		)
	})

	it("finds every order of a small DAG", () => {
		expect(keys(Orders.sample(diamond, 100, 7))).toEqual(keys(Orders.all(diamond)))
	})
})

describe("Orders.adversarial", () => {
	it("gives three legal orders: oldest first is sorted by time, newest first starts at the latest root", () => {
		fc.assert(
			fc.property(dagArbitrary(9), (dag) => {
				const { oldestFirst, newestFirst, replicaFirst } = Orders.adversarial(dag)
				for (const order of [oldestFirst, newestFirst, replicaFirst]) {
					expect(Orders.isLinearExtension(dag, order)).toBe(true)
				}
				const times = oldestFirst.map((i) => dag.events[i].time ?? 0)
				expect(times).toEqual([...times].sort((a, b) => a - b))
			}),
			{ numRuns: RUNS }
		)
		const { newestFirst } = Orders.adversarial(diamond)
		expect(newestFirst).toEqual([4, 0, 2, 1, 3])
	})

	it("puts replica 0 first wherever causality allows", () => {
		// 0 and 1 on replica 1; 2 on replica 0 depends on 1, 3 on replica 0 alone.
		const dag: Orders.Dag = {
			events: [{ parents: {} }, { parents: { a: 0 } }, { parents: { a: 1 } }, { parents: {} }],
		}
		const replicaOf = (i: number): 0 | 1 => (i < 2 ? 1 : 0)
		expect(Orders.adversarial(dag, { replicaOf }).replicaFirst).toEqual([3, 0, 1, 2])
		// By default connected parts alternate: {0, 1, 2} on 0, {3} on 1.
		expect(Orders.adversarial(dag).replicaFirst).toEqual([0, 1, 2, 3])
		expect(Orders.adversarial(diamond).replicaFirst).toEqual([0, 1, 2, 3, 4])
	})
})

// ============================================================================
// batchings
// ============================================================================

describe("Orders.batchings", () => {
	it("cuts an order into every contiguous batching, once each", () => {
		for (let n = 0; n <= 7; n++) {
			const order = Array.from({ length: n }, (_, i) => 10 + i)
			const all = [...Orders.batchings(order)]
			expect(all).toHaveLength(n === 0 ? 1 : 2 ** (n - 1))
			for (const batching of all) {
				expect(batching.flat()).toEqual(order)
				for (const batch of batching) expect(batch.length).toBeGreaterThan(0)
			}
			expect(new Set(all.map((b) => JSON.stringify(b))).size).toBe(all.length)
		}
		expect([...Orders.batchings([1, 2, 3])]).toEqual([[[1, 2, 3]], [[1, 2], [3]], [[1], [2, 3]], [[1], [2], [3]]])
		expect([...Orders.batchings([1, 2, 3, 4], { limit: 2 })]).toHaveLength(2)
	})
})

// ============================================================================
// singleSwap
// ============================================================================

/**
 * A deliberately order-dependent fold: a register whose value is the last
 * root written (last writer wins by arrival, not by time). Non-root events
 * leave it alone, so only the relative order of roots matters.
 */
const lastRoot = (dag: Orders.Dag, order: Orders.Order): number =>
	order.reduce((value, i) => (Object.keys(dag.events[i].parents).length === 0 ? i : value), -1)

describe("Orders.singleSwap", () => {
	it("reduces an order-dependent fold's difference to one adjacent swap of unrelated events", () => {
		let reduced = 0
		fc.assert(
			fc.property(dagArbitrary(7), fc.integer(), (dag, seed) => {
				const orders = [...Orders.all(dag)]
				const orderA = orders[0]
				const differing = Orders.sample(dag, 10, seed).filter((o) => lastRoot(dag, o) !== lastRoot(dag, orderA))
				const differs = (order: Orders.Order) => lastRoot(dag, order) !== lastRoot(dag, orderA)
				for (const orderB of [orders[orders.length - 1], ...differing]) {
					const swap = Orders.singleSwap(orderA, orderB, differs)
					if (!differs(orderB)) {
						expect(swap).toBeUndefined()
						continue
					}
					expect(swap).toBeDefined()
					if (swap === undefined) return
					reduced++
					const [x, y] = swap.pair
					expect(swap.before[swap.position]).toBe(x)
					expect(swap.before[swap.position + 1]).toBe(y)
					expect(swap.after).toEqual(
						swap.before.map((e, i) => (i === swap.position ? y : i === swap.position + 1 ? x : e))
					)
					expect(differs(swap.before)).toBe(false)
					expect(differs(swap.after)).toBe(true)
					expect(Orders.isLinearExtension(dag, swap.before)).toBe(true)
					expect(Orders.isLinearExtension(dag, swap.after)).toBe(true)
					expect(unrelated(dag, x, y)).toBe(true)
					// The fold flips only on two roots trading places.
					expect(Object.keys(dag.events[x].parents)).toHaveLength(0)
					expect(Object.keys(dag.events[y].parents)).toHaveLength(0)
				}
			}),
			{ numRuns: RUNS }
		)
		expect(reduced).toBeGreaterThan(0)
	})

	it("names the pair on a hand-written history", () => {
		const orderA = [0, 1, 2, 3, 4]
		const orderB = [4, 0, 2, 1, 3]
		const differs = (order: Orders.Order) => lastRoot(diamond, order) !== lastRoot(diamond, orderA)
		const swap = Orders.singleSwap(orderA, orderB, differs)
		expect(swap?.pair).toEqual([0, 4])
		expect(swap?.before).toEqual([0, 4, 1, 2, 3])
		expect(swap?.after).toEqual([4, 0, 1, 2, 3])
		expect(swap && Orders.describe({ _tag: "Reduced", swap })).toBe(
			"reduced: events 0 and 4 swapped at position 0, after 4 swaps"
		)
	})

	it("refuses orders of different events and a difference already on orderA", () => {
		expect(() => Orders.singleSwap([0, 1], [0, 2], () => true)).toThrow(RangeError)
		expect(() => Orders.singleSwap([0, 1], [1, 0], () => true)).toThrow(RangeError)
	})
})

// ============================================================================
// downSets
// ============================================================================

describe("Orders.downSets", () => {
	it("returns exactly the downward-closed subsets on DAGs of up to 7 events", () => {
		fc.assert(
			fc.property(dagArbitrary(7), (dag) => {
				const n = dag.events.length
				const naive: Array<string> = []
				for (let mask = 0; mask < 2 ** n; mask++) {
					const members = dag.events.map((_, i) => i).filter((i) => (mask >> i) & 1)
					const closed = members.every((i) =>
						Object.values(dag.events[i].parents).every((p) => (mask >> p) & 1)
					)
					if (closed) naive.push(members.join(","))
				}
				const sets = [...Orders.downSets(dag)]
				expect(sets.map((s) => s.join(",")).sort()).toEqual(naive.sort())
				for (const set of sets) expect([...set]).toEqual([...set].sort((a, b) => a - b))
			}),
			{ numRuns: RUNS }
		)
	})

	it("stops at the cap", () => {
		const antichain: Orders.Dag = { events: Array.from({ length: 30 }, () => ({ parents: {} })) }
		expect([...Orders.downSets(antichain, { limit: 10 })]).toHaveLength(10)
		expect([...Orders.downSets(diamond)]).toHaveLength(14)
	})
})

// ============================================================================
// choose and describe (B-17)
// ============================================================================

describe("Orders.choose", () => {
	it("runs every order up to the bound and says so", () => {
		const { orders, coverage } = Orders.choose(diamond)
		expect(keys(orders)).toEqual(keys(Orders.all(diamond)))
		expect(Orders.describe(coverage)).toBe("exhaustive: all 15 orders of 5 events (bound 8)")
	})

	it("samples beyond the bound, with the adversarial orders, and reports k of N", () => {
		const antichain: Orders.Dag = { events: Array.from({ length: 10 }, (_, i) => ({ parents: {}, time: i })) }
		const { orders, coverage } = Orders.choose(antichain, { seed: 42 })
		const { oldestFirst, newestFirst, replicaFirst } = Orders.adversarial(antichain)
		expect(orders.slice(0, 3)).toEqual([oldestFirst, newestFirst, replicaFirst])
		for (const order of orders) expect(Orders.isLinearExtension(antichain, order)).toBe(true)
		expect(coverage).toMatchObject({ _tag: "Sampled", seed: 42, events: 10, of: 3628800n })
		expect(Orders.describe(coverage)).toBe(`sampled ${orders.length} of 3628800 orders of 10 events (seed 42)`)
		expect(orders.length).toBeGreaterThanOrEqual(200)
	})
})
