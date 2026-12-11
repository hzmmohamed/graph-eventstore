/**
 * Order-independence as a user-facing law, query folds first (V04).
 *
 * A query's fold sees its sources in `(occurredAt, id)` order, so the one-shot
 * engine gives the same answer on every store whatever the fold does. What
 * this law checks is that the answer does not depend on *arrival* order
 * (`docs/architecture/queries.md` §1): a fold cache, a replica or a device
 * applies events as they come, so a `reduce` that is order-dependent answers
 * differently there. `exists`, `count` and `list` are order-independent by
 * construction and are reported as such without running.
 *
 * {@link check} runs a fold over the arrival orders of one history: every
 * linear extension up to 8 events (3.4's bound), seeded samples and the
 * adversarial orders beyond, and the batchings of each (an incremental engine
 * sorts a batch by its own order before folding it). On a difference it
 * reduces the two orders to one adjacent swap (`Orders.singleSwap`) and
 * reports the two events and the answer either side of the swap.
 *
 * Two reductions keep the run small (3.4, items 1 and 2, finding B-17):
 *
 * - **Sources.** Only the events the fold sees are ordered: the others cannot
 *   change its answer. Their order is the one the history's causality induces
 *   on them (an ancestor before its descendant).
 * - **Footprints.** A footprint names the cells of the answer an event touches
 *   (a loan's book, an account). Two causally unrelated events with disjoint
 *   footprints commute, so the law runs one order per class of orders that
 *   differ only by such swaps (a Mazurkiewicz trace), found by a depth-first
 *   search with sleep sets. Without a footprint every pair is dependent and
 *   every order runs. A footprint is an assumption the report names.
 *
 * Every run states what it covered and what it saved: orders run against
 * orders possible (the whole history's linear extensions).
 *
 * {@link orderIndependent} is the user-facing form: it generates histories of
 * a registry (`History.accepted`), appends each to a fresh memory store, reads
 * the query's sources for each parameter value and checks the fold on them,
 * failing with {@link OrderDependence} on the first difference.
 *
 * The declared-projector half (`orderClass(projector)`, intents as
 * footprints) comes after T36a (0.3).
 */
import { Data, DateTime, Effect, Equal, Stream } from "effect"
import * as fc from "fast-check"

import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import * as History from "./History.js"
import * as Orders from "./Orders.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { Fold, FoldKind } from "../Fold.js"
import type { LiveEventNode } from "../GraphNode.js"
import type { AnswerOf, ParamsOf, Query } from "../Query.js"

// ============================================================================
// Input
// ============================================================================

/** One history to check a fold on: its DAG and, for each of its events, the event the fold would get. */
export interface Subject<Ev> {
	readonly dag: Orders.Dag
	/** `events[i]` is DAG event `i`. */
	readonly events: ReadonlyArray<Ev>
}

/** Options of {@link check}. 3.4's bounds are {@link Orders.ChooseOptions}'s. */
export interface CheckOptions<Ev, A> extends Orders.ChooseOptions {
	/** Which events the fold sees (a query's sources). Default: all of them. */
	readonly sees?: (event: Ev, index: number) => boolean
	/**
	 * The cells of the answer `event` touches. Two causally unrelated events
	 * with disjoint footprints are assumed to commute, and only one of their
	 * orders is run. Default: none given, so every pair is dependent.
	 */
	readonly footprint?: (event: Ev, index: number) => ReadonlyArray<string>
	/**
	 * The order an incremental engine puts one batch in before folding it (a
	 * query engine: `(occurredAt, id)`). Default: none, so batchings are not run
	 * (folding a batch in arrival order is folding the order).
	 */
	readonly batchOrder?: (a: Ev, b: Ev) => number
	/** Batchings run per order beyond `2^7` (seeded cuts); every batching up to that. Default 128. */
	readonly batchingsPerOrder?: number
	/** Whether two answers are the same. Default: `Equal.equals` (structural). */
	readonly equals?: (a: A, b: A) => boolean
	/** How the report prints an event. Default: its index. */
	readonly show?: (event: Ev, index: number) => string
	/** How the report prints an answer. Default: JSON, or `String`. */
	readonly showAnswer?: (answer: A) => string
	/** The most fold runs per history (default 100 000); the stats say when it cut the run short. */
	readonly maxRuns?: number
}

// ============================================================================
// Output
// ============================================================================

/** What one check covered. */
export interface Stats {
	/** Events in the history. */
	readonly events: number
	/** Events the fold sees. */
	readonly seen: number
	/** Linear extensions of the whole history, when `Orders.count` can tell. */
	readonly possible: bigint | undefined
	/** Linear extensions of the seen events, when `Orders.count` can tell. */
	readonly seenOrders: bigint | undefined
	/** Exhaustive over the seen events (up to the bound) or sampled. */
	readonly mode: "exhaustive" | "sampled"
	/** The sampling seed, when sampled. */
	readonly seed: number | undefined
	/** Whether footprints reduced the orders (one per class). */
	readonly footprints: boolean
	/** Arrival orders run. */
	readonly ordersRun: number
	/** Distinct event sequences folded, orders and batchings together. */
	readonly runs: number
	/** Whether `maxRuns` cut the run short. */
	readonly truncated: boolean
}

/** A difference reduced to one swap. */
export interface Dependence<Ev, A> {
	readonly swap: Orders.Swap
	/** The two swapped events, as {@link Orders.Swap.pair} has them (history indices). */
	readonly pair: readonly [number, number]
	readonly events: readonly [Ev, Ev]
	/** The answer on `swap.before` and on `swap.after`. */
	readonly answers: readonly [A, A]
	/** The batching the difference was found in, when it was one (as history indices). */
	readonly batching: Orders.Batching | undefined
}

/** The outcome of one {@link check}. */
export type Outcome<Ev, A> =
	| { readonly _tag: "Independent"; readonly stats: Stats }
	| ({ readonly _tag: "Dependent"; readonly stats: Stats } & Dependence<Ev, A>)

// ============================================================================
// Projection onto the seen events
// ============================================================================

/** Each event's ancestors, as sets of indices. */
const ancestorsOf = (dag: Orders.Dag): ReadonlyArray<ReadonlySet<number>> => {
	const ancestors: Array<Set<number>> = []
	dag.events.forEach((event, i) => {
		const own = new Set<number>()
		for (const parent of Object.values(event.parents)) {
			if (!Number.isInteger(parent) || parent < 0 || parent >= i) {
				throw new RangeError(`OrderIndependence: event ${i} names parent ${parent}, which is not an earlier event`)
			}
			own.add(parent)
			for (const a of ancestors[parent]) own.add(a)
		}
		ancestors.push(own)
	})
	return ancestors
}

/**
 * The seen events as a DAG of their own: event `k` is history event
 * `seen[k]`, its parents every seen ancestor (the order causality induces).
 */
const project = (
	dag: Orders.Dag,
	seen: ReadonlyArray<number>,
	ancestors: ReadonlyArray<ReadonlySet<number>>
): Orders.Dag => ({
	events: seen.map((i) => ({
		parents: Object.fromEntries(seen.flatMap((j, k) => (ancestors[i].has(j) ? [[`a${k}`, k]] : []))),
		time: dag.events[i].time,
	})),
})

// ============================================================================
// One order per trace
// ============================================================================

/**
 * One linear extension of `dag` per class of orders that differ only by
 * swapping adjacent, causally unrelated events that are not `dependent` (a
 * Mazurkiewicz trace), lazily, stopping after `limit`. A depth-first search
 * with sleep sets (Godefroid): after exploring event `e` from a state, `e`
 * sleeps in its later siblings' subtrees until a dependent event runs, so no
 * two complete orders yielded are in one class, and every class is reached.
 * With every pair dependent this is `Orders.all`.
 */
export function* traceRepresentatives(
	dag: Orders.Dag,
	dependent: (a: number, b: number) => boolean,
	options: Orders.AllOptions = {}
): Generator<Orders.Order, void, undefined> {
	const limit = options.limit ?? 100_000
	if (limit <= 0) return
	const n = dag.events.length
	const parents = dag.events.map((event) => [...new Set(Object.values(event.parents))])
	const children: Array<Array<number>> = parents.map(() => [])
	parents.forEach((ps, i) => {
		for (const p of ps) children[p].push(i)
	})
	const waiting = parents.map((ps) => ps.length)
	const placed = Array.from({ length: n }, () => false)
	const order: Array<number> = []
	let yielded = 0

	function* extend(sleep: ReadonlyArray<number>): Generator<Orders.Order, boolean, undefined> {
		if (order.length === n) {
			yield [...order]
			return ++yielded >= limit
		}
		const explored: Array<number> = []
		for (let i = 0; i < n; i++) {
			if (placed[i] || waiting[i] !== 0 || sleep.includes(i)) continue
			const next = [...sleep, ...explored].filter((z) => !dependent(z, i))
			placed[i] = true
			order.push(i)
			for (const child of children[i]) waiting[child]--
			const done = yield* extend(next)
			for (const child of children[i]) waiting[child]++
			order.pop()
			placed[i] = false
			if (done) return true
			explored.push(i)
		}
		return false
	}

	yield* extend([])
}

/**
 * The lexicographically least order of `order`'s class: repeatedly the
 * smallest event that nothing still before it is `related` to. Two orders
 * are in one class exactly when their normal forms are equal. `related` must
 * hold for an ancestor and its descendant.
 */
export const normalForm = (order: Orders.Order, related: (a: number, b: number) => boolean): Orders.Order => {
	const remaining = [...order]
	const out: Array<number> = []
	while (remaining.length > 0) {
		let pick = -1
		for (const candidate of [...remaining].sort((a, b) => a - b)) {
			const at = remaining.indexOf(candidate)
			if (remaining.slice(0, at).every((x) => !related(x, candidate))) {
				pick = at
				break
			}
		}
		out.push(remaining[pick])
		remaining.splice(pick, 1)
	}
	return out
}

// ============================================================================
// Batchings
// ============================================================================

/** A small seeded generator (mulberry32), as `Orders.sample` uses. */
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

/** The batchings of `order` to run: all of them while there are at most `perOrder`, else `perOrder` seeded ones. */
const batchingsOf = (order: Orders.Order, perOrder: number, seed: number): ReadonlyArray<Orders.Batching> => {
	if (order.length === 0) return []
	if (2 ** (order.length - 1) <= perOrder) return [...Orders.batchings(order)]
	const next = random(seed)
	return Array.from({ length: perOrder }, () => {
		const batches: Array<Array<number>> = [[order[0]]]
		for (let g = 1; g < order.length; g++) {
			if (next() < 0.5) batches.push([order[g]])
			else batches[batches.length - 1].push(order[g])
		}
		return batches
	})
}

// ============================================================================
// Check
// ============================================================================

const defaultShowAnswer = (answer: unknown): string => {
	try {
		const json = JSON.stringify(answer, (_, value: unknown) => (typeof value === "bigint" ? `${value}n` : value))
		return json ?? String(answer)
	} catch {
		return String(answer)
	}
}

/**
 * Runs `fold` over the arrival orders of `subject` (and their batchings, with
 * a `batchOrder`) and compares the answers. `Dependent` carries the one swap a
 * difference reduces to; `Independent` what was covered.
 */
export const check = <Ev, A>(fold: Fold<A, Ev>, subject: Subject<Ev>, options: CheckOptions<Ev, A> = {}): Outcome<Ev, A> => {
	const { dag, events } = subject
	if (events.length !== dag.events.length) {
		throw new RangeError("OrderIndependence.check: one event per DAG event is needed")
	}
	const bound = options.exhaustiveUpTo ?? 8
	const maxRuns = options.maxRuns ?? 100_000
	const perOrder = options.batchingsPerOrder ?? 128
	const seed = options.seed ?? 0
	const equals = options.equals ?? ((a: A, b: A) => Equal.equals(a, b))

	const ancestors = ancestorsOf(dag)
	const seen = events.flatMap((event, i) => (options.sees === undefined || options.sees(event, i) ? [i] : []))
	const local = project(dag, seen, ancestors)
	const seenEvents = seen.map((i) => events[i])

	const footprint = options.footprint
	const cells = footprint === undefined ? undefined : seen.map((i) => new Set(footprint(events[i], i)))
	const dependent = (a: number, b: number): boolean =>
		cells === undefined || [...cells[a]].some((cell) => cells[b].has(cell))
	const related = (a: number, b: number): boolean =>
		dependent(a, b) || ancestors[seen[a]].has(seen[b]) || ancestors[seen[b]].has(seen[a])

	// The orders to run, on local indices.
	const exhaustive = seen.length <= bound
	let orders: ReadonlyArray<Orders.Order>
	if (exhaustive) {
		orders = [...traceRepresentatives(local, dependent, { limit: maxRuns })]
	} else {
		const chosen = Orders.choose(local, { exhaustiveUpTo: bound, samples: options.samples, seed }).orders
		const classes = new Set<string>()
		orders = chosen.filter((order) => {
			if (cells === undefined) return true
			const key = normalForm(order, related).join(",")
			if (classes.has(key)) return false
			classes.add(key)
			return true
		})
	}

	const stats = (ordersRun: number, runs: number, truncated: boolean): Stats => ({
		events: events.length,
		seen: seen.length,
		possible: Orders.count(dag),
		seenOrders: Orders.count(local),
		mode: exhaustive ? "exhaustive" : "sampled",
		seed: exhaustive ? undefined : seed,
		footprints: cells !== undefined,
		ordersRun,
		runs,
		truncated,
	})

	const answerOf = (sequence: Orders.Order): A => fold.run(sequence.map((k) => seenEvents[k]))
	const toHistory = (order: Orders.Order): Orders.Order => order.map((k) => seen[k])

	const baseline = orders[0] ?? []
	const baselineAnswer = answerOf(baseline)
	const done = new Set<string>([baseline.join(",")])
	let runs = 1
	let truncated = exhaustive && orders.length >= maxRuns

	const sorted = (batch: ReadonlyArray<number>): ReadonlyArray<number> => {
		const by = options.batchOrder
		return by === undefined ? batch : [...batch].sort((a, b) => by(seenEvents[a], seenEvents[b]) || a - b)
	}

	for (let o = 0; o < orders.length; o++) {
		const order = orders[o]
		const candidates: ReadonlyArray<{ readonly sequence: Orders.Order; readonly batching: Orders.Batching | undefined }> =
			options.batchOrder === undefined
				? [{ sequence: order, batching: undefined }]
				: batchingsOf(order, perOrder, seed + o).map((batching) => ({
						sequence: batching.flatMap(sorted),
						batching,
					}))
		for (const { sequence, batching } of candidates) {
			const key = sequence.join(",")
			if (done.has(key)) continue
			if (runs >= maxRuns) {
				truncated = true
				break
			}
			done.add(key)
			runs++
			if (equals(answerOf(sequence), baselineAnswer)) continue
			const swap = Orders.singleSwap(baseline, sequence, (current) => !equals(answerOf(current), baselineAnswer))
			if (swap === undefined) continue
			const pair = [seen[swap.pair[0]], seen[swap.pair[1]]] as const
			return {
				_tag: "Dependent",
				stats: stats(o + 1, runs, truncated),
				swap: { ...swap, before: toHistory(swap.before), after: toHistory(swap.after), pair },
				pair,
				events: [events[pair[0]], events[pair[1]]],
				answers: [answerOf(swap.before), answerOf(swap.after)],
				batching: batching?.map(toHistory),
			}
		}
		if (truncated) return { _tag: "Independent", stats: stats(o + 1, runs, truncated) }
	}
	return { _tag: "Independent", stats: stats(orders.length, runs, truncated) }
}

// ============================================================================
// Report
// ============================================================================

/** One line: what a check covered and what the reductions saved (orders run versus orders possible). */
export const describeStats = (stats: Stats): string => {
	const possible = stats.possible === undefined ? "uncounted" : `${stats.possible}`
	const mode =
		stats.mode === "exhaustive"
			? `exhaustive over the ${stats.seen} seen`
			: `sampled (seed ${stats.seed}) over the ${stats.seen} seen`
	const reduced = stats.footprints ? ", one per footprint class" : ""
	const seenOrders = stats.seenOrders === undefined ? "uncounted" : `${stats.seenOrders}`
	const cut = stats.truncated ? ", cut short by maxRuns" : ""
	return `ran ${stats.ordersRun} of ${possible} orders of ${stats.events} events (${mode}, ${seenOrders} orders of those${reduced}); ${stats.runs} fold runs with batchings${cut}`
}

/** The report of a `Dependent` outcome: the two events, the answer either side of the swap, and what was covered. */
export const describeDependence = <Ev, A>(
	name: string,
	outcome: Extract<Outcome<Ev, A>, { readonly _tag: "Dependent" }>,
	options: Pick<CheckOptions<Ev, A>, "show" | "showAnswer"> = {}
): string => {
	const show = options.show ?? ((_: Ev, index: number) => `#${index}`)
	const showAnswer = options.showAnswer ?? defaultShowAnswer
	const [x, y] = outcome.pair
	const lines = [
		`${name} depends on arrival order: swapping two adjacent events changes the answer`,
		`  first:  ${show(outcome.events[0], x)}`,
		`  then:   ${show(outcome.events[1], y)}`,
		`  answer in that order:   ${showAnswer(outcome.answers[0])}`,
		`  answer swapped:         ${showAnswer(outcome.answers[1])}`,
		`  ${Orders.describe({ _tag: "Reduced", swap: outcome.swap })}`,
	]
	if (outcome.batching !== undefined) {
		lines.push(`  found in batching ${outcome.batching.map((batch) => `[${batch.join(",")}]`).join(" ")}`)
	}
	lines.push(`  ${describeStats(outcome.stats)}`)
	return lines.join("\n")
}

// ============================================================================
// Queries
// ============================================================================

/** A generated history, as the `params` option sees it. */
export interface GeneratedHistory {
	readonly plan: History.HistoryPlan
	/** Each plan event's id, by plan index. */
	readonly ids: ReadonlyArray<string>
}

/** An event a query folds, as the options see it. */
export type QueryEvent = LiveEventNode<SealedEventRegistry>

/** Options of {@link orderIndependent}. */
export interface QueryLawOptions<P, A>
	extends Omit<CheckOptions<QueryEvent, A>, "sees" | "batchOrder" | "seed"> {
	/** The registry the histories are generated from (the query's). */
	readonly registry: SealedEventRegistry
	/** The parameter values to check each history at. Default: `{}` alone. */
	readonly params?: (history: GeneratedHistory) => ReadonlyArray<P>
	/** How many histories (default 30). */
	readonly histories?: number
	/** Seeds the histories and the sampled orders (default 0). */
	readonly seed?: number
	/** Bounds of the generated histories (default: up to 10 events, 3 roots per tag). */
	readonly history?: History.ArbitraryOptions
	/** Run batchings, each sorted by `(occurredAt, id)` as the engine sorts (default true). */
	readonly batchings?: boolean
}

/** The fold kinds that are order-independent by construction (`queries.md` §1). */
export const byConstruction: ReadonlySet<FoldKind> = new Set(["exists", "count", "list"])

/** Any query, whatever its registry (the law reads its fold and sources only). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
type AnyQuery = Query<string, never, unknown, any>

/** What {@link orderIndependent} covered. */
export interface QueryLawReport {
	readonly query: string
	readonly kind: FoldKind
	/** `"by-construction"`: not run; `"checked"`: run on every history. */
	readonly verdict: "by-construction" | "checked"
	/** One entry per (history, parameter value) checked. */
	readonly checks: ReadonlyArray<Stats>
	/** The report, one line per check after a summary. */
	readonly text: string
}

/** A query fold whose answer depends on arrival order: the report names the swap. */
export class OrderDependence extends Data.TaggedError("OrderDependence")<{
	readonly query: string
	readonly message: string
	readonly pair: readonly [string, string]
	readonly params: unknown
}> {}

const byOccurredAtThenId = (a: QueryEvent, b: QueryEvent): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

const showEvent = (event: QueryEvent, index: number): string =>
	`#${index} ${event.tag} ${event.id} at ${DateTime.formatIso(event.occurredAt)}`

/** Sums of the reductions over every check: orders run versus orders possible. */
export const summarise = (checks: ReadonlyArray<Stats>): string => {
	const run = checks.reduce((sum, s) => sum + s.ordersRun, 0)
	const runs = checks.reduce((sum, s) => sum + s.runs, 0)
	const uncounted = checks.some((s) => s.possible === undefined)
	const possible = checks.reduce((sum, s) => sum + (s.possible ?? 0n), 0n)
	const exhaustive = checks.filter((s) => s.mode === "exhaustive").length
	return `${checks.length} checks (${exhaustive} exhaustive, ${checks.length - exhaustive} sampled): ran ${run} orders of ${uncounted ? "at least " : ""}${possible} possible, ${runs} fold runs with batchings`
}

/**
 * `Verify.orderIndependent(query, { registry })`: the query's fold gives the
 * same answer in every arrival order of generated histories. Fails with
 * {@link OrderDependence} (the two events, the answer either side of the
 * swap) on the first difference. `exists`, `count` and `list` folds are
 * order-independent by construction and are not run.
 */
export const orderIndependent = <Q extends AnyQuery>(
	query: Q,
	options: QueryLawOptions<ParamsOf<Q>, AnswerOf<Q>>
): Effect.Effect<QueryLawReport, OrderDependence> =>
	Effect.gen(function* () {
		const kind = query.fold.kind
		if (byConstruction.has(kind)) {
			return {
				query: query.name,
				kind,
				verdict: "by-construction",
				checks: [],
				text: `${query.name}: ${kind} fold, order-independent by construction (not run)`,
			} satisfies QueryLawReport
		}
		const seed = options.seed ?? 0
		const plans = fc.sample(
			History.accepted(options.registry, { maxEvents: 10, ...options.history }).arbitrary,
			{ numRuns: options.histories ?? 30, seed }
		)
		const checks: Array<Stats> = []
		const lines: Array<string> = []
		for (const [h, plan] of plans.entries()) {
			const outcome = yield* checkHistory(
				query as unknown as Query<string, ParamsOf<Q>, AnswerOf<Q>>,
				plan,
				h,
				options
			)
			for (const { stats, dependent } of outcome) {
				if (dependent !== undefined) return yield* dependent
				checks.push(stats)
				lines.push(`  history ${h}: ${describeStats(stats)}`)
			}
		}
		return {
			query: query.name,
			kind,
			verdict: "checked",
			checks,
			text: [`${query.name}: order-independent on ${summarise(checks)}`, ...lines].join("\n"),
		} satisfies QueryLawReport
	}).pipe(Effect.withSpan("OrderIndependence.orderIndependent", { attributes: { "query.name": query.name } }))

/** Appends one plan to a fresh memory store, reads the sources at each parameter value and checks the fold. */
const checkHistory = <P, A>(query: Query<string, P, A>, plan: History.HistoryPlan, h: number, options: QueryLawOptions<P, A>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const ids = yield* History.append(History.realise(options.registry, plan))
		const indexOf = new Map(ids.map((id, i) => [id, i]))
		const results: Array<{ readonly stats: Stats; readonly dependent: Effect.Effect<never, OrderDependence> | undefined }> = []
		for (const params of options.params?.({ plan, ids }) ?? [{} as P]) {
			const stream = yield* store.queryStream(query.sources(params))
			const read = Array.from(yield* Stream.runCollect(stream)) as ReadonlyArray<QueryEvent>
			const events: Array<QueryEvent | undefined> = ids.map(() => undefined)
			for (const event of read) {
				const at = indexOf.get(event.id)
				if (at !== undefined) events[at] = event
			}
			const sees = new Set(read.map((event) => indexOf.get(event.id)))
			const outcome = check(query.fold as Fold<A, QueryEvent>, { dag: plan, events: events as ReadonlyArray<QueryEvent> }, {
				...options,
				seed: options.seed ?? 0,
				sees: (_, i) => sees.has(i),
				batchOrder: options.batchings === false ? undefined : byOccurredAtThenId,
				show: options.show ?? showEvent,
			})
			if (outcome._tag === "Dependent") {
				const message = `${describeDependence(query.name, outcome, { show: options.show ?? showEvent, showAnswer: options.showAnswer })}\n  history ${h} (seed ${options.seed ?? 0}), params ${defaultShowAnswer(params)}`
				return [
					{
						stats: outcome.stats,
						dependent: Effect.fail(
							new OrderDependence({
								query: query.name,
								message,
								pair: [outcome.events[0].id, outcome.events[1].id],
								params,
							})
						),
					},
				]
			}
			results.push({ stats: outcome.stats, dependent: undefined })
		}
		return results
	}).pipe(
		Effect.orDie,
		Effect.provide(InMemoryStoreLayer(options.registry))
	)
