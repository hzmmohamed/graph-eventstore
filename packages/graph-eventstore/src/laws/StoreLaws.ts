/**
 * Store laws over generated histories (V03): idempotence, order and missing
 * parent (part 1); filter algebra, SQL agreement, conformance and convergence
 * (part 2); positions and evolution (part 3).
 *
 * Each law takes a history plan (`History`, V01), the registry and a store
 * Layer, and runs against fresh stores built from that Layer, so the same
 * laws run on memory, SQLite and Postgres today and on a deployed substrate
 * later (the Alchemy amendment: `GraphTest.conformance`). The Layer is built
 * once per run of a law's body: it must give an empty store every time it is
 * built (a Postgres test layer empties its table when it builds).
 *
 * - {@link idempotence}: appending a history twice changes nothing — the
 *   second append succeeds and the stored events are as after the first.
 * - {@link order}: every linear extension of the plan (`Orders.choose`:
 *   exhaustive up to a bound, else sampled), appended one event per append,
 *   stores the same events, with the same ids and ancestor closures, as the
 *   plan says.
 * - {@link missingParent}: an order that is not a linear extension fails with
 *   `MissingCausalParent` and stores nothing (contract rule 1) — appended as
 *   one chain, and appended one event per append (the first event whose parent
 *   has not arrived is refused; what arrived before it stays, alone).
 *
 * - {@link positions}: a subscription resumed from any position (a delivered
 *   one, an append's, the beginning) has no gap and no repeat, across the
 *   backlog and the live tail.
 * - {@link evolution}: a history written under registry revision n reads
 *   under n+1, every payload decoding and every backlink of the current view
 *   (those `addBacklink` derives at read time too) inside the event's
 *   ancestor closure.
 *
 * A law fails with {@link StoreLawViolation}, which names the law, the order
 * and what differed. A run returns what it covered (B-17): the order law its
 * `Orders.Coverage`, the missing-parent law how many orders it tried; {@link
 * Tally} sums them over many histories and {@link describeTally} prints them.
 *
 * What the laws compare is each stored event as stored: id, tag, encoded
 * payload (canonical JSON), encoded backlinks, `occurredAt` and the ancestor
 * closure (as a set). The expected events are computed from the plan alone:
 * ids by `resolveChain` (the hash every store uses), closures from the plan's
 * parents.
 */
import { Data, DateTime, Duration, Effect, Layer, Option, Stream } from "effect"

import { backlinkPathEntry } from "../AppendChecks.js"
import { resolveChain } from "../ChainResolution.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { backlinkTargets, deprecationOf } from "../EventRegistry.js"
import { and, or, tag as tagFilter } from "../Filter.js"
import { filterMatcher } from "../FilterMatch.js"
import { EventStore } from "../EventStore.js"
import { SyncInbox } from "../SyncPorts.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import * as History from "./History.js"
import * as Orders from "./Orders.js"

import type { ResolvedEvent } from "../ChainResolution.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { MatchableEvent } from "../FilterMatch.js"
import type { FilterExpr } from "../LineageEventFilter.js"
import type { Position, SubscribeFrom } from "../Position.js"

// ============================================================================
// Inputs
// ============================================================================

/**
 * A store under the laws: a Layer that builds an empty store of `registry`
 * every time it is built, with its `SyncInbox` (the laws that receive
 * events use it). `R` is what it needs from outside (a SQL client).
 */
export type StoreLayer<R = never> = (registry: SealedEventRegistry) => Layer.Layer<EventStore | SyncInbox, unknown, R>

/** A law broken: which law, in which order of the plan, and what differed. */
export class StoreLawViolation extends Data.TaggedError("StoreLawViolation")<{
	readonly law: "idempotence" | "order" | "missingParent" | "filterAlgebra" | "filterAgreement" | "conformance" | "convergence" | "positions" | "evolution"
	/** The arrival order (plan indices), when the law ran one. */
	readonly order?: ReadonlyArray<number> | undefined
	readonly message: string
}> {}

// ============================================================================
// Expected events
// ============================================================================

/** One stored event as the laws compare it. */
export interface StoredEvent {
	readonly id: string
	readonly tag: string
	/** The encoded payload as canonical JSON (keys sorted). */
	readonly payload: string
	readonly backlinks: Readonly<Record<string, string>>
	readonly occurredAt: number
	/** The ancestor closure, sorted. */
	readonly closure: ReadonlyArray<string>
}

/** A plan made concrete: each event resolved (its id fixed), by plan index, with its closure by index. */
export interface ResolvedHistory {
	readonly plan: History.HistoryPlan
	readonly chains: ReadonlyArray<History.RealisedChain>
	/** Plan index → the resolved event (id, encoded payload, backlinks as ids, `occurredAt`). */
	readonly events: ReadonlyArray<ResolvedEvent>
	/** Plan index → indices of its ancestors. */
	readonly ancestors: ReadonlyArray<ReadonlySet<number>>
}

/** Any fixed instant: every realised event has its own `occurredAt`. */
const NOW = DateTime.makeUnsafe(0)

/** Resolves `plan`'s events: realised as `History.realise` does, each id computed as the stores compute it. */
export const resolve = (registry: SealedEventRegistry, plan: History.HistoryPlan): ResolvedHistory => {
	const chains = History.realise(registry, plan)
	const events: Array<ResolvedEvent> = []
	for (const { events: indices, chain } of chains) {
		const resolved = Effect.runSync(resolveChain(registry, chain, NOW))
		indices.forEach((i, k) => {
			events[i] = resolved.events[k]
		})
	}
	const ancestors: Array<Set<number>> = []
	plan.events.forEach((event) => {
		const own = new Set<number>()
		for (const parent of Object.values(event.parents)) {
			own.add(parent)
			for (const a of ancestors[parent]) own.add(a)
		}
		ancestors.push(own)
	})
	return { plan, chains, events, ancestors }
}

/** Canonical JSON: object keys sorted at every depth. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** What the store should hold after the events `indices` arrived, sorted by id. */
const expected = (history: ResolvedHistory, indices: Iterable<number>): ReadonlyArray<StoredEvent> =>
	sortById(
		// Two plan events of equal content are one event (one id): keep one.
		[...new Map([...indices].map((i) => [history.events[i].id, i])).values()].map((i) => {
			const event = history.events[i]
			return {
				id: event.id,
				tag: event.tag,
				payload: canonical(event.encodedPayload),
				backlinks: event.backlinks,
				occurredAt: DateTime.toEpochMillis(event.occurredAt),
				closure: [...history.ancestors[i]].map((a) => history.events[a].id).sort(),
			}
		})
	)

const sortById = (events: ReadonlyArray<StoredEvent>): ReadonlyArray<StoredEvent> =>
	[...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

// ============================================================================
// Store access
// ============================================================================

/** Every event the store holds, as the laws compare them, sorted by id. */
const snapshot = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stream = yield* store.query(tagFilter(registry, Object.keys(registry.events)), { decode: false })
		const nodes = yield* Stream.runCollect(stream)
		return sortById(
			Array.from(nodes, (node) => ({
				id: node.id,
				tag: node.tag,
				payload: canonical(node.encodedPayload),
				backlinks: { ...node.parents },
				occurredAt: DateTime.toEpochMillis(node.occurredAt),
				closure: [...node.ancestors].sort(),
			}))
		)
	})

type AddNode = (
	name: string,
	fn: () => object
) => DraftEventChain<SealedEventRegistry>

/** The events `indices`, in that order, as one chain whose backlinks are ids given as is. */
const chainOf = (registry: SealedEventRegistry, history: ResolvedHistory, indices: ReadonlyArray<number>) => {
	let chain: DraftEventChain<SealedEventRegistry> = DraftEventChain.create(registry)
	for (const i of indices) {
		const event = history.events[i]
		const add = chain.add as unknown as AddNode
		chain = add.call(chain, History.nodeName(i), () => ({
			tag: event.tag,
			payload: event.encodedPayload,
			backlinks: { ...event.backlinks },
			occurredAt: event.occurredAt,
		}))
	}
	return chain
}

/** Appends one chain; the failure, if any, is returned rather than raised. */
const tryAppend = (chain: DraftEventChain<SealedEventRegistry>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* Effect.result(store.append(chain))
	})

/** Runs `body` on a fresh store built from `layer`. */
const onFreshStore = <A, E, R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	body: Effect.Effect<A, E, EventStore | SyncInbox>
): Effect.Effect<A, E, R> =>
	// A store that cannot be built is a broken test setup, not a broken law.
	body.pipe(Effect.provide(Layer.orDie(layer(registry))))

const differ = (actual: ReadonlyArray<StoredEvent>, wanted: ReadonlyArray<StoredEvent>): string | undefined => {
	const a = new Map(actual.map((e) => [e.id, e]))
	const w = new Map(wanted.map((e) => [e.id, e]))
	const missing = [...w.keys()].filter((id) => !a.has(id))
	const extra = [...a.keys()].filter((id) => !w.has(id))
	if (missing.length > 0 || extra.length > 0) {
		return `stored ${actual.length} events, expected ${wanted.length}: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}`
	}
	for (const [id, want] of w) {
		const got = a.get(id)!
		for (const field of ["tag", "payload", "backlinks", "occurredAt", "closure"] as const) {
			if (canonical(got[field]) !== canonical(want[field])) {
				return `event ${id} (${want.tag}): ${field} is ${canonical(got[field])}, expected ${canonical(want[field])}`
			}
		}
	}
	return undefined
}

const describeFailure = (error: unknown): string =>
	error !== null && typeof error === "object" && "_tag" in error ? `${String(error._tag)}: ${JSON.stringify(error)}` : String(error)

// ============================================================================
// Idempotence
// ============================================================================

/**
 * Appending the plan's chains twice changes nothing: the second append of each
 * chain succeeds, returns the same ids, and the store holds exactly the plan's
 * events afterwards.
 */
export const idempotence = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan
): Effect.Effect<void, StoreLawViolation, R> => {
	const history = resolve(registry, plan)
	const want = expected(history, plan.events.keys())
	const violation = (message: string) => new StoreLawViolation({ law: "idempotence", message })
	return onFreshStore(
		registry,
		layer,
		Effect.gen(function* () {
			for (const round of ["first", "second"] as const) {
				for (const { events, chain } of history.chains) {
					const result = yield* tryAppend(chain)
					if (result._tag === "Failure") {
						return yield* violation(`the ${round} append of events ${JSON.stringify(events)} failed: ${describeFailure(result.failure)}`)
					}
					const namedIds = result.success.namedIds as Readonly<Record<string, string>>
					for (const i of events) {
						if (namedIds[History.nodeName(i)] !== history.events[i].id) {
							return yield* violation(`the ${round} append gave event ${i} the id ${namedIds[History.nodeName(i)]}, expected ${history.events[i].id}`)
						}
					}
				}
				const diff = differ(yield* snapshot(registry), want)
				if (diff !== undefined) return yield* violation(`after the ${round} append: ${diff}`)
			}
		}).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
	)
}

// ============================================================================
// Order
// ============================================================================

/**
 * Every order `Orders.choose` picks for the plan, appended one event per
 * append on a fresh store, stores the plan's events with the plan's ids and
 * ancestor closures. Returns what it covered.
 */
export const order = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan,
	options: Orders.ChooseOptions = {}
): Effect.Effect<Orders.Coverage, StoreLawViolation, R> => {
	const history = resolve(registry, plan)
	const want = expected(history, plan.events.keys())
	const { orders, coverage } = Orders.choose(plan, options)
	return Effect.forEach(
		orders,
		(arrival) => {
			const violation = (message: string) => new StoreLawViolation({ law: "order", order: arrival, message })
			return onFreshStore(
				registry,
				layer,
				Effect.gen(function* () {
					for (const i of arrival) {
						const result = yield* tryAppend(chainOf(registry, history, [i]))
						if (result._tag === "Failure") {
							return yield* violation(`appending event ${i} (${history.events[i].tag}) failed: ${describeFailure(result.failure)}`)
						}
					}
					const diff = differ(yield* snapshot(registry), want)
					if (diff !== undefined) return yield* violation(diff)
				}).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
			)
		},
		{ discard: true }
	).pipe(Effect.as(coverage))
}

// ============================================================================
// Missing parent
// ============================================================================

/** Options of {@link missingParent}. */
export interface MissingParentOptions {
	/**
	 * How the order arrives: `"events"` one event per append (default), or
	 * `"chain"` as one chain whose backlinks are ids given as is.
	 */
	readonly delivery?: "events" | "chain"
	/** How many non-extension orders to try per plan (default 3). */
	readonly orders?: number
	/** Seed of the orders (default 0). */
	readonly seed?: number
}

/**
 * Up to `n` orders of `plan` that are not linear extensions: a sampled linear
 * extension with one child moved to just before one of its parents. Empty
 * when the plan has no backlink (every order is then an extension).
 */
export const nonExtensions = (plan: History.HistoryPlan, n: number, seed: number): ReadonlyArray<Orders.Order> => {
	const edges = plan.events.flatMap((event, child) =>
		[...new Set(Object.values(event.parents))].map((parent) => [child, parent] as const)
	)
	if (edges.length === 0) return []
	const seen = new Set<string>()
	const out: Array<Orders.Order> = []
	Orders.sample(plan, n, seed).forEach((extension, k) => {
		const [child, parent] = edges[(seed + k * 7919) % edges.length]
		const moved = extension.filter((i) => i !== child)
		moved.splice(moved.indexOf(parent), 0, child)
		const key = moved.join(",")
		if (!seen.has(key)) {
			seen.add(key)
			out.push(moved)
		}
	})
	return out
}

/**
 * Every order of {@link nonExtensions} is refused with `MissingCausalParent`
 * and stores nothing (contract rule 1), on a fresh store:
 *
 * - `delivery: "events"`: every event up to the first whose parent has not
 *   arrived is stored; that one fails with `MissingCausalParent` naming its
 *   tag, a backlink whose parent has not arrived and that parent; the store
 *   then holds exactly the events before it.
 * - `delivery: "chain"`: the order as one chain (a child before its parent in
 *   the same chain) fails with `MissingCausalParent` and the store stays empty.
 *
 * Returns how many orders it tried.
 */
export const missingParent = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan,
	options: MissingParentOptions = {}
): Effect.Effect<number, StoreLawViolation, R> => {
	const history = resolve(registry, plan)
	// Two plan events of equal content share an id, so moving a child before
	// one of them may leave its parent arrived as the other: keep the orders
	// in which some backlink names an id that has not arrived.
	const orphans = (arrival: Orders.Order) => {
		const arrived = new Set<string>()
		return arrival.some((i) => {
			const orphan = Object.values(history.events[i].backlinks).some((id) => !arrived.has(id))
			arrived.add(history.events[i].id)
			return orphan
		})
	}
	const orders = nonExtensions(plan, options.orders ?? 3, options.seed ?? 0).filter(orphans)
	const delivery = options.delivery ?? "events"
	return Effect.forEach(
		orders,
		(arrival) => {
			const violation = (message: string) =>
				new StoreLawViolation({ law: "missingParent", order: arrival, message: `${delivery}: ${message}` })
			const refusal = (failure: unknown, what: string) =>
				failure !== null && typeof failure === "object" && "_tag" in failure && failure._tag === "MissingCausalParent"
					? Effect.succeed(failure as unknown as { readonly id: string; readonly tag?: string; readonly backlink?: string })
					: Effect.fail(violation(`${what} failed with ${describeFailure(failure)}, expected MissingCausalParent`))

			const asChain = Effect.gen(function* () {
				const result = yield* tryAppend(chainOf(registry, history, arrival))
				if (result._tag === "Success") {
					const diff = differ(yield* snapshot(registry), expected(history, arrival))
					return yield* violation(
						`the chain was accepted${diff === undefined ? " (every closure complete)" : `: ${diff}`}`
					)
				}
				yield* refusal(result.failure, "the append")
				const stored = yield* snapshot(registry)
				if (stored.length > 0) return yield* violation(`the refused append stored ${stored.length} events`)
			})

			const oneByOne = Effect.gen(function* () {
				const arrived = new Set<number>()
				const arrivedIds = new Set<string>()
				for (const i of arrival) {
					const tag = history.events[i].tag
					const absent = Object.entries(history.events[i].backlinks).filter(([, id]) => !arrivedIds.has(id))
					const result = yield* tryAppend(chainOf(registry, history, [i]))
					if (absent.length === 0) {
						if (result._tag === "Failure") {
							return yield* violation(`event ${i} (${tag}), whose parents had arrived, failed: ${describeFailure(result.failure)}`)
						}
						arrived.add(i)
						arrivedIds.add(history.events[i].id)
						continue
					}
					if (result._tag === "Success") {
						return yield* violation(`event ${i} (${tag}) was accepted before its parent ${absent[0][1]} (backlink ${absent[0][0]}) arrived`)
					}
					const error = yield* refusal(result.failure, `event ${i} (${tag})`)
					const named = absent.some(([backlink, id]) => error.backlink === backlink && error.id === id)
					if (!named || error.tag !== tag) {
						return yield* violation(
							`event ${i}'s refusal names ${JSON.stringify({ id: error.id, tag: error.tag, backlink: error.backlink })}, expected tag ${tag} and one of the backlinks ${JSON.stringify(absent.map(([key]) => key))}`
						)
					}
					const diff = differ(yield* snapshot(registry), expected(history, arrived))
					if (diff !== undefined) return yield* violation(`after the refused event ${i}: ${diff}`)
					return
				}
				return yield* violation("every event was accepted")
			})

			return onFreshStore(
				registry,
				layer,
				(delivery === "chain" ? asChain : oneByOne).pipe(
					Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e))))
				)
			)
		},
		{ discard: true }
	).pipe(Effect.as(orders.length))
}

// ============================================================================
// Filter expressions
// ============================================================================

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
	const pick = <A>(xs: ReadonlyArray<A>): A => xs[int(xs.length)]
	const chance = (p: number) => next() < p
	return { int, pick, chance }
}
type Rng = ReturnType<typeof prng>

type Expr = FilterExpr<SealedEventRegistry, string>

/**
 * The plan's events as `filterMatcher` sees them, one per id: encoded payload,
 * ancestor closure and `backlink_paths` built as the stores build them.
 */
export const matchables = (registry: SealedEventRegistry, history: ResolvedHistory): ReadonlyArray<MatchableEvent> => {
	const paths: Array<Record<string, unknown>> = []
	const byId = new Map<string, MatchableEvent>()
	history.plan.events.forEach((planned, i) => {
		const event = history.events[i]
		const own: Record<string, unknown> = {}
		for (const [key, parent] of Object.entries(planned.parents)) {
			own[key] = backlinkPathEntry(
				(registry.events[planned.tag].backlinks as Record<string, unknown>)[key],
				history.events[parent].id,
				history.events[parent].tag,
				paths[parent]
			)
		}
		paths.push(own)
		if (!byId.has(event.id)) {
			byId.set(event.id, {
				id: event.id,
				tag: event.tag,
				occurredAt: DateTime.toEpochMillis(event.occurredAt),
				payload: event.encodedPayload,
				ancestors: [...history.ancestors[i]].map((a) => history.events[a].id),
				backlinkPaths: own,
			})
		}
	})
	return [...byId.values()]
}

/** A backlink path from a tag to an ancestor tag: the keys, in order. */
interface Route {
	readonly target: string
	readonly via: ReadonlyArray<string>
}

/** Backlink paths from `tag`, up to `depth` steps; `cyclic` when some path meets a tag twice. */
const routesFrom = (registry: SealedEventRegistry, tag: string, depth = 4) => {
	const routes: Array<Route> = []
	let cyclic = false
	const walk = (current: string, via: ReadonlyArray<string>, onPath: ReadonlySet<string>) => {
		if (via.length >= depth) return
		for (const [key, definition] of Object.entries(registry.events[current]?.backlinks ?? {})) {
			for (const next of backlinkTargets(definition)) {
				const path = [...via, key]
				routes.push({ target: next, via: path })
				if (onPath.has(next)) cyclic = true
				else walk(next, path, new Set([...onPath, next]))
			}
		}
	}
	walk(tag, [], new Set([tag]))
	return { routes, cyclic }
}

/** Is `key` a payload field a predicate can name (`json-logic-effect`'s safe path segment)? */
const SAFE_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * One random leaf, drawn so that it hits real data (the PR57 default): its tag
 * mostly one the history holds; a payload comparison against a value an event
 * of that tag holds; a window bounded by events' times; ids among the tag's
 * events; lineage through the registry's backlink paths to an ancestor some
 * event of the tag has (path-free when one path reaches it, else `via` or
 * `anyRole`).
 */
const randomLeaf = (registry: SealedEventRegistry, rng: Rng, events: ReadonlyArray<MatchableEvent>): Expr => {
	const declared = Object.keys(registry.events).filter((t) => Option.isNone(deprecationOf(registry, t)))
	const held = [...new Set(events.map((e) => e.tag))]
	const tag = held.length > 0 && rng.chance(0.85) ? rng.pick(held) : rng.pick(declared)
	const own = events.filter((e) => e.tag === tag)
	const byId = new Map(events.map((e) => [e.id, e]))
	const options: Record<string, unknown> = {}

	if (own.length > 0 && rng.chance(0.4)) {
		const payload = rng.pick(own).payload
		const fields =
			payload !== null && typeof payload === "object" && !Array.isArray(payload)
				? Object.entries(payload).filter(
						([key, value]) =>
							SAFE_FIELD.test(key) && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
					)
				: []
		if (fields.length > 0) {
			const [field, value] = rng.pick(fields)
			const op = typeof value === "boolean" ? rng.pick(["==", "!="]) : rng.pick(["==", "!=", "<", ">=", "<="])
			const predicate = { [op]: [{ var: field }, value] }
			options["payload"] = rng.chance(0.2) ? { "!": predicate } : predicate
		}
	}
	if (events.length > 0 && rng.chance(0.25)) {
		const times = [rng.pick(events).occurredAt + rng.pick([-1, 0, 0, 1]), rng.pick(events).occurredAt + rng.pick([0, 0, 1])].sort(
			(x, y) => x - y
		)
		options["occurredAt"] = {
			...(rng.chance(0.8) ? { from: DateTime.makeUnsafe(times[0]) } : {}),
			...(rng.chance(0.8) ? { to: DateTime.makeUnsafe(times[1]) } : {}),
		}
	}
	if (rng.chance(0.15)) {
		options["ids"] = own.filter(() => rng.chance(0.5)).map((e) => e.id)
	}
	if (rng.chance(0.5)) {
		const { routes, cyclic } = routesFrom(registry, tag)
		if (routes.length > 0) {
			const route = rng.pick(routes)
			const fromOwn = own.flatMap((e) => e.ancestors.filter((a) => byId.get(a)?.tag === route.target))
			const pool = [...new Set(fromOwn.length > 0 ? fromOwn : events.filter((e) => e.tag === route.target).map((e) => e.id))]
			if (pool.length > 0) {
				const ids = rng.chance(0.2) ? [rng.pick(pool), rng.pick(pool)] : [rng.pick(pool)]
				const single = !cyclic && routes.filter((r) => r.target === route.target).length === 1
				options["tracesTo"] = {
					[route.target]:
						single && rng.chance(0.6)
							? ids
							: !single && rng.chance(0.4)
								? { ids, anyRole: true }
								: { ids, via: route.via.join(".") },
				}
			}
		}
	}
	return makeLineageEventFilter(registry, tag, options as never) as Expr
}

const randomExpr = (registry: SealedEventRegistry, rng: Rng, events: ReadonlyArray<MatchableEvent>, depth: number): Expr => {
	if (depth <= 0 || rng.chance(0.4)) return randomLeaf(registry, rng, events)
	const parts = Array.from({ length: 2 + rng.int(2) }, () => randomExpr(registry, rng, events, depth - 1))
	return (rng.chance(0.6) ? or(...parts) : and(...parts)) as Expr
}

/** An expression as plain JSON, for a violation's message. */
export const describeExpr = (expr: Expr): unknown =>
	expr._tag === "LineageEventFilter"
		? {
				tag: expr.eventTag,
				...(expr.payloadPredicate === true ? {} : { payload: expr.payloadPredicate }),
				...(Object.keys(expr.tracesTo ?? {}).length === 0 ? {} : { tracesTo: expr.tracesTo }),
				...(expr.ids === undefined ? {} : { ids: expr.ids }),
				...(expr.occurredAt === undefined
					? {}
					: {
							occurredAt: {
								from: expr.occurredAt.from && DateTime.toEpochMillis(expr.occurredAt.from),
								to: expr.occurredAt.to && DateTime.toEpochMillis(expr.occurredAt.to),
							},
						}),
			}
		: { [expr._tag === "FilterOr" ? "or" : "and"]: expr.filters.map(describeExpr) }

/** What a store answers for one expression: ids read, the count, ids a subscription delivers. Ids sorted. */
interface Answer {
	readonly read: ReadonlyArray<string>
	readonly count?: number
	readonly subscribed?: ReadonlyArray<string>
}

/** Reads `expr` (and, with `full`, counts it and subscribes to it up to the held event `until`). */
const answer = (expr: Expr, full: boolean, until: string | undefined) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const read = Array.from(yield* Stream.runCollect(yield* store.query(expr)), (node) => String(node.id)).sort()
		if (!full) return { read } satisfies Answer
		const count = yield* store.count(expr)
		const subscribed =
			until === undefined
				? []
				: Array.from(
						yield* Effect.scoped(
							Effect.flatMap(store.subscribe(expr, { until }), (stream) =>
								Stream.runCollect(Stream.map(stream, ({ event }) => String(event.id)))
							)
						)
					).sort()
		return { read, count, subscribed } satisfies Answer
	})

/** Which parts of {@link filters} to check. */
export type FilterCheck = "algebra" | "agreement" | "conformance"

/** Options of {@link filters}. */
export interface FilterLawOptions {
	/** Expressions per history for agreement and conformance (default 4). */
	readonly expressions?: number
	/** Nesting depth of the generated expressions (default 2). */
	readonly depth?: number
	/** Seed of the expressions (default 0). */
	readonly seed?: number
}

/** What {@link filters} covered on one history. */
export interface FilterCoverage {
	/** Expressions whose answers were compared. */
	readonly expressions: number
	/** Of those, how many selected at least one event. */
	readonly nonEmpty: number
	/** Algebraic identities compared (`"algebra"`). */
	readonly identities: number
}

/** Identities of `or`/`and` over `a`, `b`, `c`: each pair of sides must read the same. */
const identities = (a: Expr, b: Expr, c: Expr): ReadonlyArray<{ readonly name: string; readonly sides: ReadonlyArray<Expr> }> =>
	([["or", or], ["and", and]] as const).flatMap(([name, op]) => {
		const f = op as (...parts: ReadonlyArray<Expr>) => Expr
		return [
			{ name: `${name} is commutative`, sides: [f(a, b), f(b, a)] },
			{ name: `${name} is associative`, sides: [f(a, f(b, c)), f(f(a, b), c), f(a, b, c)] },
			{ name: `${name} is idempotent`, sides: [f(a, a), a] },
		]
	})

/**
 * The filter laws on one history, on a fresh store with the history appended
 * (its chains, in plan order), over expressions generated from the registry
 * and the history (`randomLeaf`):
 *
 * - `"algebra"`: for three expressions `a`, `b`, `c` and each of `or`, `and`:
 *   `op(a, b)` reads as `op(b, a)`; `op(a, op(b, c))` as `op(op(a, b), c)`
 *   and as `op(a, b, c)`; `op(a, a)` as `a`.
 * - `"agreement"`: each expression's `query` ids, `count` and
 *   `subscribe` ids (up to the last held event) are exactly what
 *   `filterMatcher` selects from the plan's events — on a SQL store, its
 *   filter compiler agrees with the reference.
 * - `"conformance"`: the same three answers equal the memory store's, given
 *   the same history.
 */
export const filters = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan,
	check: FilterCheck,
	options: FilterLawOptions = {}
): Effect.Effect<FilterCoverage, StoreLawViolation, R> => {
	const history = resolve(registry, plan)
	const events = matchables(registry, history)
	const rng = prng(options.seed ?? 0)
	const depth = options.depth ?? 2
	const law = check === "algebra" ? "filterAlgebra" : check === "agreement" ? "filterAgreement" : "conformance"
	const violation = (message: string) => new StoreLawViolation({ law, message })
	const last = history.chains.at(-1)?.events.at(-1)
	const until = last === undefined ? undefined : history.events[last].id

	const exprs =
		check === "algebra"
			? identities(...([0, 1, 2].map(() => randomExpr(registry, rng, events, depth - 1)) as [Expr, Expr, Expr]))
			: Array.from({ length: options.expressions ?? 4 }, () => ({ name: "", sides: [randomExpr(registry, rng, events, depth)] }))
	const full = check !== "algebra"

	const answers = (on: StoreLayer<R> | StoreLayer<never>) =>
		onFreshStore(
			registry,
			on as StoreLayer<R>,
			Effect.gen(function* () {
				for (const { events: indices, chain } of history.chains) {
					const result = yield* tryAppend(chain)
					if (result._tag === "Failure") {
						return yield* violation(`appending events ${JSON.stringify(indices)} failed: ${describeFailure(result.failure)}`)
					}
				}
				return yield* Effect.forEach(exprs, ({ sides }) => Effect.forEach(sides, (expr) => answer(expr, full, until)))
			}).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
		)

	const same = (x: Answer, y: Answer) => canonical(x) === canonical(y)
	const show = (x: Answer) => canonical(x)

	return Effect.gen(function* () {
		const got = yield* answers(layer)
		let nonEmpty = 0
		if (check === "algebra") {
			for (const [k, { name, sides }] of exprs.entries()) {
				const [first, ...rest] = got[k]
				if (first.read.length > 0) nonEmpty++
				for (const [j, other] of rest.entries()) {
					if (!same(first, other)) {
						return yield* violation(
							`${name}: ${canonical(describeExpr(sides[0]))} reads ${show(first)}, but ${canonical(describeExpr(sides[j + 1]))} reads ${show(other)}`
						)
					}
				}
			}
			return { expressions: 0, nonEmpty, identities: exprs.length }
		}
		const want: ReadonlyArray<Answer> =
			check === "agreement"
				? exprs.map(({ sides: [expr] }) => {
						const matches = filterMatcher(expr)
						const read = events.filter((e) => matches(e)).map((e) => e.id).sort()
						return { read, count: read.length, subscribed: until === undefined ? [] : read }
					})
				: (yield* answers(((r: SealedEventRegistry) => InMemoryStoreLayer(r)) as StoreLayer<never>)).map(([a]) => a)
		for (const [k, { sides: [expr] }] of exprs.entries()) {
			const [mine] = got[k]
			if (want[k].read.length > 0) nonEmpty++
			if (!same(mine, want[k])) {
				return yield* violation(
					`${canonical(describeExpr(expr))}: the store answers ${show(mine)}, ${check === "agreement" ? "filterMatcher" : "the memory store"} ${show(want[k])}`
				)
			}
		}
		return { expressions: exprs.length, nonEmpty, identities: 0 }
	})
}

// ============================================================================
// Convergence
// ============================================================================

/** Options of {@link convergence}. */
export interface ConvergenceOptions {
	/** Seed of the halves and of each replica's order (default 0). */
	readonly seed?: number
}

/**
 * Two replicas converge (through `insertReplicatedEvent`; the sync-path
 * variant is V11): the plan's events are split into two random halves; each
 * replica, on a fresh store, takes the events in its own linear extension of
 * the plan (`Orders.sample`), appending its half (one event per append) and
 * receiving the other half with `insertReplicatedEvent`, as a peer sends it.
 * Both replicas then hold the same events, and those are the plan's, with
 * the plan's ids and ancestor closures.
 */
export const convergence = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan,
	options: ConvergenceOptions = {}
): Effect.Effect<void, StoreLawViolation, R> => {
	const seed = options.seed ?? 0
	const history = resolve(registry, plan)
	const want = expected(history, plan.events.keys())
	const rng = prng(seed)
	const sideOf = plan.events.map(() => rng.int(2))
	const orders = Orders.sample(plan, 2, seed)
	const arrivals = [orders[0] ?? [], orders[1] ?? orders[0] ?? []]

	const replica = (side: number) => {
		const arrival = arrivals[side]
		const violation = (message: string) =>
			new StoreLawViolation({ law: "convergence", order: arrival, message: `replica ${side}: ${message}` })
		return onFreshStore(
			registry,
			layer,
			Effect.gen(function* () {
				const inbox = yield* SyncInbox
				for (const i of arrival) {
					const event = history.events[i]
					if (sideOf[i] === side) {
						const result = yield* tryAppend(chainOf(registry, history, [i]))
						if (result._tag === "Failure") {
							return yield* violation(`appending event ${i} (${event.tag}) failed: ${describeFailure(result.failure)}`)
						}
					} else {
						const result = yield* Effect.result(
							// Ids are branded on the wire type; these are the plan's own.
							inbox.insertReplicatedEvent({
								id: event.id as never,
								tag: event.tag,
								payload: event.encodedPayload,
								occurredAt: event.occurredAt,
								persistedAt: event.occurredAt,
								backlinks: { ...event.backlinks } as never,
								rev: event.rev,
							})
						)
						if (result._tag === "Failure") {
							return yield* violation(`receiving event ${i} (${event.tag}) failed: ${describeFailure(result.failure)}`)
						}
					}
				}
				const stored = yield* snapshot(registry)
				const diff = differ(stored, want)
				if (diff !== undefined) return yield* violation(diff)
				return stored
			}).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
		)
	}

	return Effect.gen(function* () {
		const first = yield* replica(0)
		const second = yield* replica(1)
		const diff = differ(second, first)
		if (diff !== undefined) {
			return yield* new StoreLawViolation({ law: "convergence", message: `the replicas differ: ${diff}` })
		}
	})
}

// ============================================================================
// Positions
// ============================================================================

/** Options of {@link positions}. */
export interface PositionsOptions {
	/** Seed of the arrival order and of the live cut (default 0). */
	readonly seed?: number
	/** How long one subscription may take to reach its `until` (default 10 s). */
	readonly timeout?: Duration.Input
}

/** What {@link positions} covered for one plan. */
export interface PositionCoverage {
	/** Subscriptions resumed (from a delivered position, an append's position or the beginning). */
	readonly resumes: number
	/** Of those, the ones opened before the rest of the events were appended (backlog, then tail). */
	readonly live: number
}

/**
 * Where a subscription resumes, and the ids it has seen there: one set, or for
 * an append's position any of several (see {@link positions}).
 */
interface Resume {
	readonly label: string
	readonly from: SubscribeFrom
	readonly seen: ReadonlyArray<ReadonlySet<string>>
}

/**
 * A subscription resumed from any position has no gap and no repeat: on a
 * fresh store the plan's events arrive in one linear extension (one event per
 * append), cut in two at `cut`. After the first part, a subscription from the
 * beginning gives a position after each event it delivers; then a
 * subscription is opened from the beginning, from each delivered position and
 * from each append's `AppendResult.position`, all before the rest of the
 * events are appended. Each then runs up to the last event of the plan
 * (`until`) and delivers exactly the plan's events it had not seen at its
 * position, each once: the resumed backlog and the live tail meet with no
 * gap and no repeat.
 *
 * An append's position is "past all of its events, newly inserted and
 * pre-existing alike": when the appended event was already held, the store
 * may place it just past that event or anywhere up to its head. So from an
 * append's position the law takes any cut of the store's order between the
 * appended event and the head at that append; from a delivered position, the
 * events delivered up to it exactly.
 *
 * Two cuts per plan: after every event (backlog only) and one drawn from
 * `seed` (backlog and tail). Returns what it covered.
 */
export const positions = <R>(
	registry: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan,
	options: PositionsOptions = {}
): Effect.Effect<PositionCoverage, StoreLawViolation, R> => {
	const seed = options.seed ?? 0
	const timeout = options.timeout ?? "10 seconds"
	const history = resolve(registry, plan)
	const arrival: Orders.Order = Orders.sample(plan, 1, seed)[0] ?? [...plan.events.keys()]
	const ids = arrival.map((i) => history.events[i].id)
	const all = new Set(ids)
	/** The plan's ids in the order the store first holds them. */
	const distinct = [...all]
	if (ids.length === 0) return Effect.succeed({ resumes: 0, live: 0 })
	// The stream completes once this is held: the last id to arrive for the first time.
	const until = ids[lastNew(ids)]
	const rng = prng(seed)
	const cuts = [...new Set([arrival.length, rng.int(arrival.length)])]

	const atCut = (cut: number) => {
		const violation = (message: string) =>
			new StoreLawViolation({ law: "positions", order: arrival, message: `cut after ${cut} events: ${message}` })

		/** Collects `stream` to its `until`; a repeat, a gap or an extra id breaks the law. */
		const delivered = (
			resume: Resume,
			stream: Stream.Stream<{ readonly event: { readonly id: string }; readonly position: Position }, unknown>,
			wants: ReadonlyArray<ReadonlySet<string>>
		) =>
			Effect.gen(function* () {
				const got = yield* Stream.runCollect(stream).pipe(
					Effect.mapError((e) => violation(`the subscription from ${resume.label} failed: ${describeFailure(e)}`)),
					Effect.timeoutOption(timeout)
				)
				if (Option.isNone(got)) {
					return yield* violation(`the subscription from ${resume.label} did not reach ${until} within ${Duration.format(Duration.fromInputUnsafe(timeout))}`)
				}
				const out = Array.from(got.value, ({ event, position }) => ({ id: String(event.id), position }))
				const seen = new Set<string>()
				const repeats = out.filter(({ id }) => seen.has(id) || (seen.add(id), false)).map(({ id }) => id)
				const same = (want: ReadonlySet<string>) => want.size === seen.size && [...want].every((id) => seen.has(id))
				// Report against the strictest reading: the last one.
				const want = wants.find(same) ?? wants[wants.length - 1]
				const missing = [...want].filter((id) => !seen.has(id))
				const extra = [...seen].filter((id) => !want.has(id))
				if (repeats.length > 0 || missing.length > 0 || extra.length > 0) {
					return yield* violation(
						`the subscription from ${resume.label} delivered ${out.length} events, expected ${want.size}: repeated ${JSON.stringify(repeats)}, missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}`
					)
				}
				return out
			})

		return onFreshStore(
			registry,
			layer,
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* EventStore
					const resumes: Array<Resume> = [{ label: "the beginning", from: "beginning", seen: [new Set()] }]
					const held = new Set<string>()
					const append = (k: number) =>
						Effect.gen(function* () {
							const i = arrival[k]
							const result = yield* tryAppend(chainOf(registry, history, [i]))
							if (result._tag === "Failure") {
								return yield* violation(`appending event ${i} (${history.events[i].tag}) failed: ${describeFailure(result.failure)}`)
							}
							held.add(history.events[i].id)
							return result.success.position
						})
					for (let k = 0; k < cut; k++) {
						const position = yield* append(k)
						// Ids in store order are first arrivals: any prefix from the appended event's to the head.
						const lo = distinct.indexOf(ids[k]) + 1
						resumes.push({
							label: `the position of append ${k}`,
							from: position,
							seen: Array.from({ length: held.size - lo + 1 }, (_, n) => new Set(distinct.slice(0, lo + n))),
						})
					}
					if (held.size > 0) {
						// The positions a subscription gives, one after each event it delivers.
						const reference: Resume = { label: "the beginning (reference)", from: "beginning", seen: [new Set()] }
						const last = ids[lastNew(ids.slice(0, cut))]
						const out = yield* delivered(
							reference,
							yield* store.subscribe(tagFilter(registry, Object.keys(registry.events)), { from: "beginning", until: last }),
							[held]
						)
						out.forEach(({ position }, k) =>
							resumes.push({
								label: `the position after delivery ${k} (${out[k].id})`,
								from: position,
								seen: [new Set(out.slice(0, k + 1).map(({ id }) => id))],
							})
						)
					}
					const streams = yield* Effect.forEach(resumes, (resume) =>
						store.subscribe(tagFilter(registry, Object.keys(registry.events)), { from: resume.from, until })
					)
					for (let k = cut; k < arrival.length; k++) yield* append(k)
					yield* Effect.forEach(
						resumes,
						(resume, k) =>
							delivered(
								resume,
								streams[k],
								resume.seen.map((seen) => new Set([...all].filter((id) => !seen.has(id))))
							),
						{ discard: true }
					)
					return { resumes: resumes.length, live: cut < arrival.length ? resumes.length : 0 }
				})
			).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
		)
	}

	return Effect.forEach(cuts, atCut).pipe(
		Effect.map((runs) => ({
			resumes: runs.reduce((n, run) => n + run.resumes, 0),
			live: runs.reduce((n, run) => n + run.live, 0),
		}))
	)
}

/** The index of the last id in `ids` that is not repeated from earlier in `ids`. */
const lastNew = (ids: ReadonlyArray<string>): number => {
	for (let k = ids.length - 1; k >= 0; k--) if (ids.indexOf(ids[k]) === k) return k
	return ids.length - 1
}

// ============================================================================
// Evolution
// ============================================================================

/** What {@link evolution} covered for one plan. */
export interface EvolutionCoverage {
	/** Events read under the later revision. */
	readonly events: number
	/** Backlinks the later revision added and derived at read time (present ones). */
	readonly migrated: number
}

/** The ids a node's `parents` names, by key (a required key, an `Option`, or a list). */
const backlinkIds = (value: unknown): ReadonlyArray<string> =>
	Option.isOption(value)
		? Option.match(value as Option.Option<unknown>, { onNone: () => [], onSome: backlinkIds })
		: Array.isArray(value)
			? value.flatMap(backlinkIds)
			: value === undefined || value === null
				? []
				: [String(value)]

/**
 * A history written under registry revision n reads under n+1: the plan
 * resolved under `before` (ids, encoded payloads and backlinks as a build of
 * revision n writes them) is stored with `insertReplicatedEvent` in a fresh
 * store of `after`, in plan order. Then `query` and `subscribe` under
 * `after` each give every event, every payload decoding, the stored bytes and
 * closures as written; and every backlink of the current view
 * (`parents`, the keys `addBacklink` added derived at read time)
 * names an event inside that event's ancestor closure. Returns what it covered.
 */
export const evolution = <R>(
	before: SealedEventRegistry,
	after: SealedEventRegistry,
	layer: StoreLayer<R>,
	plan: History.HistoryPlan
): Effect.Effect<EvolutionCoverage, StoreLawViolation, R> => {
	const history = resolve(before, plan)
	const want = expected(history, plan.events.keys())
	const violation = (message: string) => new StoreLawViolation({ law: "evolution", message })
	const filter = tagFilter(after, Object.keys(after.events))

	interface Node {
		readonly id: string
		readonly tag: string
		readonly parents: Readonly<Record<string, unknown>>
		readonly ancestors: ReadonlyArray<string>
	}
	/** Each event's backlinks as revision n wrote (and the store holds) them. */
	const written = new Map(history.events.map((event) => [String(event.id), event.backlinks] as const))
	const check = (via: string, nodes: ReadonlyArray<Node>) =>
		Effect.gen(function* () {
			const got = new Set(nodes.map((node) => String(node.id)))
			const missing = want.filter((e) => !got.has(e.id)).map((e) => e.id)
			if (missing.length > 0 || nodes.length !== want.length) {
				return yield* violation(`${via} gave ${nodes.length} events, expected ${want.length}: missing ${JSON.stringify(missing)}`)
			}
			let migrated = 0
			for (const node of nodes) {
				const closure = new Set(node.ancestors)
				for (const [key, value] of Object.entries(node.parents)) {
					const named = backlinkIds(value)
					if (!(key in (written.get(String(node.id)) ?? {})) && named.length > 0) migrated++
					const outside = named.filter((id) => !closure.has(id))
					if (outside.length > 0) {
						return yield* violation(
							`${via}: event ${node.id} (${node.tag}): backlink ${key} names ${JSON.stringify(outside)}, outside its ancestor closure`
						)
					}
				}
			}
			return migrated
		})

	return onFreshStore(
		after,
		layer,
		Effect.gen(function* () {
			const store = yield* EventStore
			const inbox = yield* SyncInbox
			for (const [i, event] of history.events.entries()) {
				const result = yield* Effect.result(
					// Ids are branded on the wire type; these are the plan's own.
					inbox.insertReplicatedEvent({
						id: event.id as never,
						tag: event.tag,
						payload: event.encodedPayload,
						occurredAt: event.occurredAt,
						persistedAt: event.occurredAt,
						backlinks: { ...event.backlinks } as never,
						rev: event.rev,
					})
				)
				if (result._tag === "Failure") {
					return yield* violation(`storing event ${i} (${event.tag}) as revision n wrote it failed: ${describeFailure(result.failure)}`)
				}
			}
			const read = yield* store.query(filter).pipe(
				Effect.flatMap(Stream.runCollect),
				Effect.mapError((e) => violation(`reading under revision n+1 failed: ${describeFailure(e)}`))
			)
			const diff = differ(yield* snapshot(after), want)
			if (diff !== undefined) return yield* violation(`the stored events changed: ${diff}`)
			const migrated = yield* check("query", Array.from(read) as unknown as ReadonlyArray<Node>)
			const until = history.events[history.events.length - 1]?.id
			if (until !== undefined) {
				const delivered = yield* Effect.scoped(
					Effect.flatMap(store.subscribe(filter, { until }), (stream) =>
						Stream.runCollect(Stream.map(stream, ({ event }) => event))
					)
				).pipe(Effect.mapError((e) => violation(`subscribing under revision n+1 failed: ${describeFailure(e)}`)))
				yield* check("subscribe", Array.from(delivered) as unknown as ReadonlyArray<Node>)
			}
			return { events: read.length, migrated }
		}).pipe(Effect.catchTag("PersistedStorageError", (e) => Effect.fail(violation(describeFailure(e)))))
	)
}

// ============================================================================
// Report
// ============================================================================

/** What the laws covered over many histories (B-17). */
export interface Tally {
	histories: number
	events: number
	/** Order law: histories run over every order, and how many orders. */
	exhaustive: number
	exhaustiveOrders: number
	/** Order law: histories run over a sample, and how many orders. */
	sampled: number
	sampledOrders: number
	/** Missing-parent law: non-extension orders tried, and histories with none (no backlink). */
	nonExtensions: number
	vacuous: number
	/** Filter laws: expressions compared, of those selecting something, and identities compared. */
	expressions: number
	nonEmpty: number
	identities: number
	/** Convergence law: histories whose two replicas converged. */
	converged: number
	/** Positions law: subscriptions resumed, and of those opened before the tail arrived. */
	resumes: number
	live: number
	/** Evolution law: events read under the later revision, and backlinks derived at read time. */
	evolved: number
	migrated: number
}

export const emptyTally = (): Tally => ({
	histories: 0,
	events: 0,
	exhaustive: 0,
	exhaustiveOrders: 0,
	sampled: 0,
	sampledOrders: 0,
	nonExtensions: 0,
	vacuous: 0,
	expressions: 0,
	nonEmpty: 0,
	identities: 0,
	converged: 0,
	resumes: 0,
	live: 0,
	evolved: 0,
	migrated: 0,
})

/** Adds one history's run to `tally`. */
export const record = (
	tally: Tally,
	plan: History.HistoryPlan,
	coverage: Orders.Coverage | undefined,
	nonExtensionsTried: number | undefined,
	more: {
		readonly filters?: FilterCoverage
		readonly converged?: boolean
		readonly positions?: PositionCoverage
		readonly evolution?: EvolutionCoverage
	} = {}
): void => {
	tally.histories++
	tally.events += plan.events.length
	if (coverage?._tag === "Exhaustive") {
		tally.exhaustive++
		tally.exhaustiveOrders += Number(coverage.count)
	} else if (coverage?._tag === "Sampled") {
		tally.sampled++
		tally.sampledOrders += coverage.k
	}
	if (nonExtensionsTried !== undefined) {
		tally.nonExtensions += nonExtensionsTried
		if (nonExtensionsTried === 0) tally.vacuous++
	}
	if (more.filters !== undefined) {
		tally.expressions += more.filters.expressions
		tally.nonEmpty += more.filters.nonEmpty
		tally.identities += more.filters.identities
	}
	if (more.converged === true) tally.converged++
	if (more.positions !== undefined) {
		tally.resumes += more.positions.resumes
		tally.live += more.positions.live
	}
	if (more.evolution !== undefined) {
		tally.evolved += more.evolution.events
		tally.migrated += more.evolution.migrated
	}
}

/** One line per law that ran. */
export const describeTally = (name: string, tally: Tally, options: Orders.ChooseOptions = {}): string => {
	const lines = [`${name}: ${tally.histories} histories, ${tally.events} events`]
	if (tally.exhaustive + tally.sampled > 0) {
		lines.push(
			`  order: exhaustive on ${tally.exhaustive} histories (${tally.exhaustiveOrders} orders, up to ${options.exhaustiveUpTo ?? 8} events), sampled on ${tally.sampled} (${tally.sampledOrders} orders, ${options.samples ?? 200} samples + 3 adversarial, seed ${options.seed ?? 0})`
		)
	}
	if (tally.nonExtensions + tally.vacuous > 0) {
		lines.push(`  missing parent: ${tally.nonExtensions} non-extension orders; ${tally.vacuous} histories without a backlink`)
	}
	if (tally.expressions > 0) {
		lines.push(`  filters: ${tally.expressions} expressions, ${tally.nonEmpty} selecting at least one event`)
	}
	if (tally.identities > 0) {
		lines.push(`  filter algebra: ${tally.identities} identities, ${tally.nonEmpty} with a non-empty read`)
	}
	if (tally.converged > 0) {
		lines.push(`  convergence: ${tally.converged} pairs of replicas converged`)
	}
	if (tally.resumes > 0) {
		lines.push(`  positions: ${tally.resumes} subscriptions resumed, ${tally.live} of them before the tail arrived`)
	}
	if (tally.evolved > 0) {
		lines.push(`  evolution: ${tally.evolved} events read under revision n+1, ${tally.migrated} backlinks derived at read time`)
	}
	return lines.join("\n")
}
