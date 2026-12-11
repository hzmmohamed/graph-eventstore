/**
 * Every legal arrival order of a history (V02).
 *
 * A history plan (`History.HistoryPlan`, V01) is a DAG: each event names its
 * parents by index. An arrival order is a permutation of the plan's indices in
 * which every parent comes before its child — a *linear extension* of the
 * DAG. This module produces them:
 *
 * - {@link all}: every linear extension, lazily, by backtracking over Kahn's
 *   algorithm (each ready event in turn), up to a cap;
 * - {@link count}: how many there are, exactly, by counting over down-sets;
 * - {@link sample}: seeded random walks of Kahn's algorithm (not uniform: out
 *   of scope, see the evaluation's 3.3);
 * - {@link adversarial}: the three cheap bug-finding orders of 3.3 — oldest
 *   `time` first, newest first, and one replica's events before the other's;
 * - {@link batchings}: the ways to deliver an order in contiguous batches;
 * - {@link singleSwap}: reduces two orders with different answers to the one
 *   adjacent swap of causally unrelated events at which the answer flips;
 * - {@link downSets}: the downward-closed subsets (what a replica may hold).
 *
 * Every use states what it covered (review round 1, B-17): {@link choose}
 * picks exhaustive or sampled by the default bounds of 3.4 and returns a
 * {@link Coverage}, and {@link describe} prints it — "exhaustive: all 12
 * orders of 5 events (bound 8)", "sampled 200 of 3628800 orders of 10 events
 * (seed 42)", "reduced: …".
 *
 * Orders are arrays of plan indices; the module never reads tags, payloads or
 * ids, so a hand-written DAG works as well as a generated plan.
 */
import type { PlannedEvent } from "./History.js"

// ============================================================================
// Input
// ============================================================================

/**
 * The part of a history plan this module reads: each event's parents (indices
 * of earlier events) and, for the adversarial orders, its logical time.
 * `History.HistoryPlan` is one.
 */
export interface Dag {
	readonly events: ReadonlyArray<Pick<PlannedEvent, "parents"> & Partial<Pick<PlannedEvent, "time">>>
}

/** An arrival order: every plan index once, each parent before its child. */
export type Order = ReadonlyArray<number>

/** Each event's parents as a deduplicated index list; throws unless every parent is an earlier event. */
const parentLists = (dag: Dag): ReadonlyArray<ReadonlyArray<number>> =>
	dag.events.map((event, i) => {
		const parents = [...new Set(Object.values(event.parents))]
		for (const parent of parents) {
			if (!Number.isInteger(parent) || parent < 0 || parent >= i) {
				throw new RangeError(`Orders: event ${i} names parent ${parent}, which is not an earlier event`)
			}
		}
		return parents
	})

const childLists = (parents: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<ReadonlyArray<number>> => {
	const children: Array<Array<number>> = parents.map(() => [])
	parents.forEach((ps, i) => {
		for (const p of ps) children[p].push(i)
	})
	return children
}

/** Is `order` a linear extension of `dag`? */
export const isLinearExtension = (dag: Dag, order: Order): boolean => {
	const parents = parentLists(dag)
	if (order.length !== parents.length) return false
	const at = new Map<number, number>()
	order.forEach((event, position) => at.set(event, position))
	if (at.size !== parents.length) return false
	return parents.every((ps, i) => {
		const own = at.get(i)
		return own !== undefined && ps.every((p) => (at.get(p) ?? Infinity) < own)
	})
}

// ============================================================================
// Kahn's algorithm with a choice
// ============================================================================

/**
 * One run of Kahn's algorithm: at each step `pick` chooses among the ready
 * events (in increasing index order) by position.
 */
const kahn = (dag: Dag, pick: (ready: ReadonlyArray<number>) => number): Order => {
	const parents = parentLists(dag)
	const children = childLists(parents)
	const waiting = parents.map((ps) => ps.length)
	const ready = parents.flatMap((ps, i) => (ps.length === 0 ? [i] : []))
	const order: Array<number> = []
	while (ready.length > 0) {
		const [next] = ready.splice(pick(ready), 1)
		order.push(next)
		for (const child of children[next]) {
			if (--waiting[child] === 0) insertSorted(ready, child)
		}
	}
	return order
}

const insertSorted = (sorted: Array<number>, value: number): void => {
	let at = sorted.length
	while (at > 0 && sorted[at - 1] > value) at--
	sorted.splice(at, 0, value)
}

// ============================================================================
// All
// ============================================================================

/** Bounds of {@link all}. */
export interface AllOptions {
	/** The most orders to yield (default 100 000). */
	readonly limit?: number
}

/**
 * Every linear extension of `dag`, lazily, in lexicographic order of plan
 * indices, stopping after `limit`. Backtracking over Kahn's algorithm: each
 * ready event is tried in turn, so every order yielded is legal and none is
 * yielded twice. Use {@link count} to know whether the cap cut it short.
 */
export function* all(dag: Dag, options: AllOptions = {}): Generator<Order, void, undefined> {
	const limit = options.limit ?? 100_000
	if (limit <= 0) return
	const parents = parentLists(dag)
	const children = childLists(parents)
	const n = parents.length
	const waiting = parents.map((ps) => ps.length)
	const placed = Array.from({ length: n }, () => false)
	const order: Array<number> = []
	let yielded = 0

	function* extend(): Generator<Order, boolean, undefined> {
		if (order.length === n) {
			yield [...order]
			return ++yielded >= limit
		}
		for (let i = 0; i < n; i++) {
			if (placed[i] || waiting[i] !== 0) continue
			placed[i] = true
			order.push(i)
			for (const child of children[i]) waiting[child]--
			const done = yield* extend()
			for (const child of children[i]) waiting[child]++
			order.pop()
			placed[i] = false
			if (done) return true
		}
		return false
	}

	yield* extend()
}

/** Bounds of {@link count}. */
export interface CountOptions {
	/** The most down-sets to memoise before giving up (default 1 000 000). */
	readonly maxStates?: number
}

/**
 * The number of linear extensions of `dag`, exactly, or `undefined` when it
 * would take more than `maxStates` down-sets (or the plan has more than 52
 * events) to count. Counts by dynamic programming over down-sets: the orders
 * after a placed set are the sum, over each ready event, of the orders after
 * placing it.
 */
export const count = (dag: Dag, options: CountOptions = {}): bigint | undefined => {
	const maxStates = options.maxStates ?? 1_000_000
	const parents = parentLists(dag)
	const n = parents.length
	if (n > 52) return undefined
	const bit = (i: number): number => 2 ** i
	const parentMasks = parents.map((ps) => ps.reduce((mask, p) => mask + bit(p), 0))
	const full = 2 ** n - 1
	const memo = new Map<number, bigint>()
	// Masks above 2^31 do not fit bitwise operators: test bits arithmetically.
	const has = (mask: number, i: number): boolean => Math.floor(mask / bit(i)) % 2 === 1
	const contains = (mask: number, sub: number): boolean => {
		for (let i = 0; i < n && sub > 0; i++) {
			if (has(sub, i) && !has(mask, i)) return false
		}
		return true
	}
	const go = (placed: number): bigint | undefined => {
		if (placed === full) return 1n
		const known = memo.get(placed)
		if (known !== undefined) return known
		if (memo.size >= maxStates) return undefined
		let total = 0n
		for (let i = 0; i < n; i++) {
			if (has(placed, i) || !contains(placed, parentMasks[i])) continue
			const rest = go(placed + bit(i))
			if (rest === undefined) return undefined
			total += rest
		}
		memo.set(placed, total)
		return total
	}
	return go(0)
}

// ============================================================================
// Sample
// ============================================================================

/** A small seeded generator (mulberry32): the same seed gives the same orders everywhere. */
const random = (seed: number): (() => number) => {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/**
 * Up to `n` distinct linear extensions of `dag`, each a run of Kahn's
 * algorithm choosing uniformly among the ready events by a generator seeded
 * with `seed`. Deterministic for a seed. Not uniform over linear extensions
 * (out of scope). Draws at most `4 n` walks, so fewer than `n` come back when
 * the DAG has fewer orders (or they are hard to hit): report `k`, the length,
 * not `n`.
 */
export const sample = (dag: Dag, n: number, seed: number): ReadonlyArray<Order> => {
	const next = random(seed)
	const seen = new Set<string>()
	const orders: Array<Order> = []
	for (let draw = 0; draw < 4 * n && orders.length < n; draw++) {
		const order = kahn(dag, (ready) => Math.floor(next() * ready.length))
		const key = order.join(",")
		if (seen.has(key)) continue
		seen.add(key)
		orders.push(order)
	}
	return orders
}

// ============================================================================
// Adversarial orders
// ============================================================================

/** The three adversarial orders of 3.3, by name. */
export interface Adversarial {
	/** The ready event with the smallest `time` first (ties: lowest index). */
	readonly oldestFirst: Order
	/** The ready event with the largest `time` first (ties: highest index). */
	readonly newestFirst: Order
	/**
	 * Replica 0's events before replica 1's: a replica-1 event only when no
	 * replica-0 event is ready (a causal parent on replica 1 forces it early).
	 */
	readonly replicaFirst: Order
}

/** Options of {@link adversarial}. */
export interface AdversarialOptions {
	/**
	 * Which of two replicas wrote each event (0 or 1). Default: the plan's
	 * connected parts alternate, from 0 — so whole causal histories go together,
	 * the way they arrive from the replica that wrote them.
	 */
	readonly replicaOf?: (index: number) => 0 | 1
}

/** Plan indices to the ordinal of their connected part (by first event), parents as undirected edges. */
const partOrdinals = (parents: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<number> => {
	const root = parents.map((_, i) => i)
	const find = (i: number): number => {
		while (root[i] !== i) i = root[i] = root[root[i]]
		return i
	}
	parents.forEach((ps, i) => {
		for (const p of ps) root[find(p)] = find(i)
	})
	const ordinal = new Map<number, number>()
	return parents.map((_, i) => {
		const at = find(i)
		if (!ordinal.has(at)) ordinal.set(at, ordinal.size)
		return ordinal.get(at) ?? 0
	})
}

/**
 * The three adversarial orders of 3.3: oldest `time` first, newest first, and
 * one replica's events entirely before the other's (as far as causality
 * allows). An event without a `time` counts as time 0.
 */
export const adversarial = (dag: Dag, options: AdversarialOptions = {}): Adversarial => {
	const time = (i: number): number => dag.events[i].time ?? 0
	const parts = partOrdinals(parentLists(dag))
	const replicaOf = options.replicaOf ?? ((i: number): 0 | 1 => (parts[i] % 2 === 0 ? 0 : 1))
	const best =
		(better: (a: number, b: number) => boolean) =>
		(ready: ReadonlyArray<number>): number => {
			let at = 0
			for (let k = 1; k < ready.length; k++) if (better(ready[k], ready[at])) at = k
			return at
		}
	return {
		oldestFirst: kahn(dag, best((a, b) => time(a) < time(b))),
		newestFirst: kahn(
			dag,
			best((a, b) => time(a) > time(b) || (time(a) === time(b) && a > b))
		),
		replicaFirst: kahn(dag, best((a, b) => replicaOf(a) < replicaOf(b))),
	}
}

// ============================================================================
// Batchings
// ============================================================================

/** A delivery of an order in contiguous batches; concatenated, the batches are the order. */
export type Batching = ReadonlyArray<ReadonlyArray<number>>

/**
 * Every way to cut `order` into contiguous, non-empty batches (2^(n−1) of
 * them for n events), lazily, counting the cut positions up as a binary
 * number: from one batch of everything to one event per batch, stopping after
 * `limit` (default 100 000). An empty order has one batching: no batches.
 */
export function* batchings(order: Order, options: AllOptions = {}): Generator<Batching, void, undefined> {
	const limit = options.limit ?? 100_000
	if (limit <= 0) return
	if (order.length === 0) {
		yield []
		return
	}
	const gaps = order.length - 1
	let yielded = 0
	const cuts: Array<boolean> = Array.from({ length: gaps }, () => false)
	while (true) {
		const batches: Array<Array<number>> = [[order[0]]]
		for (let g = 0; g < gaps; g++) {
			if (cuts[g]) batches.push([order[g + 1]])
			else batches[batches.length - 1].push(order[g + 1])
		}
		yield batches
		if (++yielded >= limit) return
		// The next cut set, as a binary counter with the last gap lowest.
		let g = gaps - 1
		while (g >= 0 && cuts[g]) cuts[g--] = false
		if (g < 0) return
		cuts[g] = true
	}
}

// ============================================================================
// Single swap
// ============================================================================

/** The one adjacent swap at which an answer flips. */
export interface Swap {
	/** The order just before the swap: `differs` is false on it. */
	readonly before: Order
	/** `before` with the events at `position` and `position + 1` exchanged: `differs` is true on it. */
	readonly after: Order
	/** Where the swapped pair sits. */
	readonly position: number
	/** The two swapped events, as they appear in `before`. */
	readonly pair: readonly [number, number]
	/** How many swaps from `orderA` led to `after` (the walk's length up to the flip). */
	readonly swaps: number
}

/**
 * Reduces a difference between two arrival orders of the same history to one
 * adjacent swap. Walks from `orderA` to `orderB` by adjacent swaps (bubbling,
 * position by position, the event `orderB` has next into place) and returns
 * the first swap after which `differs` holds. When both orders are linear
 * extensions of one DAG, every order on the walk is one too and every swapped
 * pair is causally unrelated: a pair `orderB` puts one way and the current
 * order the other cannot be ancestor and descendant.
 *
 * `differs(order)` says whether the answer on `order` differs from the answer
 * on `orderA`; it must be false on `orderA`. Returns `undefined` when it is
 * false all the way to `orderB`. Throws when the orders are not permutations
 * of the same events, or `differs` holds on `orderA`.
 */
export const singleSwap = (orderA: Order, orderB: Order, differs: (order: Order) => boolean): Swap | undefined => {
	const target = new Map<number, number>()
	orderB.forEach((event, position) => target.set(event, position))
	if (
		orderA.length !== orderB.length ||
		target.size !== orderB.length ||
		new Set(orderA).size !== orderA.length ||
		orderA.some((event) => !target.has(event))
	) {
		throw new RangeError("Orders.singleSwap: the two orders are not permutations of the same events")
	}
	if (differs(orderA)) throw new RangeError("Orders.singleSwap: `differs` holds on orderA itself")
	const current = [...orderA]
	let swaps = 0
	for (let position = 0; position < orderB.length; position++) {
		let at = current.indexOf(orderB[position], position)
		while (at > position) {
			const before = [...current]
			const pair = [current[at - 1], current[at]] as const
			current[at - 1] = pair[1]
			current[at] = pair[0]
			swaps++
			at--
			if (differs(current)) return { before, after: [...current], position: at, pair, swaps }
		}
	}
	return undefined
}

// ============================================================================
// Down-sets
// ============================================================================

/**
 * Every downward-closed subset of `dag` (a set holding each member's parents),
 * as sorted plan indices, lazily, from the empty set, stopping after `limit`
 * (default 100 000). These are the states a replica may be in.
 */
export function* downSets(dag: Dag, options: AllOptions = {}): Generator<ReadonlyArray<number>, void, undefined> {
	const limit = options.limit ?? 100_000
	if (limit <= 0) return
	const parents = parentLists(dag)
	const n = parents.length
	const included = Array.from({ length: n }, () => false)
	const chosen: Array<number> = []
	let yielded = 0

	// Plan order is topological, so deciding events in index order sees each
	// event's parents decided first.
	function* decide(i: number): Generator<ReadonlyArray<number>, boolean, undefined> {
		if (i === n) {
			yield [...chosen]
			return ++yielded >= limit
		}
		if (yield* decide(i + 1)) return true
		if (parents[i].every((p) => included[p])) {
			included[i] = true
			chosen.push(i)
			const done = yield* decide(i + 1)
			chosen.pop()
			included[i] = false
			if (done) return true
		}
		return false
	}

	yield* decide(0)
}

// ============================================================================
// Coverage
// ============================================================================

/** What a run of a law over orders covered (B-17): every use states one. */
export type Coverage =
	| {
			readonly _tag: "Exhaustive"
			/** The event bound under which every order is run. */
			readonly bound: number
			readonly events: number
			/** How many orders were run: all of them. */
			readonly count: bigint
	  }
	| {
			readonly _tag: "Sampled"
			readonly seed: number
			readonly events: number
			/** How many distinct orders were run. */
			readonly k: number
			/** How many orders exist, when {@link count} could tell. */
			readonly of: bigint | undefined
	  }
	| {
			readonly _tag: "Reduced"
			/** The swap a difference reduced to. */
			readonly swap: Swap
	  }

/** One line for a test report. */
export const describe = (coverage: Coverage): string => {
	switch (coverage._tag) {
		case "Exhaustive":
			return `exhaustive: all ${coverage.count} orders of ${coverage.events} events (bound ${coverage.bound})`
		case "Sampled":
			return `sampled ${coverage.k} of ${coverage.of ?? "uncounted"} orders of ${coverage.events} events (seed ${coverage.seed})`
		case "Reduced": {
			const [x, y] = coverage.swap.pair
			return `reduced: events ${x} and ${y} swapped at position ${coverage.swap.position}, after ${coverage.swap.swaps} swaps`
		}
	}
}

/** Bounds of {@link choose}: 3.4's defaults. */
export interface ChooseOptions {
	/** Every order of a history up to this many events (default 8). */
	readonly exhaustiveUpTo?: number
	/** Orders sampled beyond it (default 200). */
	readonly samples?: number
	/** The sampling seed (default 0). */
	readonly seed?: number
}

/**
 * The orders a law runs over `dag`, by 3.4's default bounds, with what they
 * cover: all of them up to `exhaustiveUpTo` events, else `samples` seeded
 * ones (plus the three adversarial orders, which the sample may already hold).
 */
export const choose = (dag: Dag, options: ChooseOptions = {}): { readonly orders: ReadonlyArray<Order>; readonly coverage: Coverage } => {
	const bound = options.exhaustiveUpTo ?? 8
	const events = dag.events.length
	if (events <= bound) {
		const orders = [...all(dag, { limit: Number.MAX_SAFE_INTEGER })]
		return { orders, coverage: { _tag: "Exhaustive", bound, events, count: BigInt(orders.length) } }
	}
	const seed = options.seed ?? 0
	const seen = new Set<string>()
	const orders: Array<Order> = []
	const { oldestFirst, newestFirst, replicaFirst } = adversarial(dag)
	for (const order of [oldestFirst, newestFirst, replicaFirst, ...sample(dag, options.samples ?? 200, seed)]) {
		const key = order.join(",")
		if (seen.has(key)) continue
		seen.add(key)
		orders.push(order)
	}
	return { orders, coverage: { _tag: "Sampled", seed, events, k: orders.length, of: count(dag) } }
}
