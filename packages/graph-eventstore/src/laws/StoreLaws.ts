/**
 * Store laws over generated histories (V03, part 1): idempotence, order and
 * missing parent.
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
import { Data, DateTime, Effect, Layer, Stream } from "effect"

import { resolveChain } from "../ChainResolution.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { tag as tagFilter } from "../Filter.js"
import { EventStore } from "../GraphEventStoreClient.js"
import * as History from "./History.js"
import * as Orders from "./Orders.js"

import type { ResolvedEvent } from "../ChainResolution.js"
import type { SealedEventRegistry } from "../EventRegistry.js"

// ============================================================================
// Inputs
// ============================================================================

/**
 * A store under the laws: a Layer that builds an empty store of `registry`
 * every time it is built. `R` is what it needs from outside (a SQL client).
 */
export type StoreLayer<R = never> = (registry: SealedEventRegistry) => Layer.Layer<EventStore, unknown, R>

/** A law broken: which law, in which order of the plan, and what differed. */
export class StoreLawViolation extends Data.TaggedError("StoreLawViolation")<{
	readonly law: "idempotence" | "order" | "missingParent"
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

/** U+0000, or a surrogate code unit without its pair. */
// oxlint-disable-next-line no-control-regex -- U+0000 is what it looks for
const REFUSED = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/**
 * Does a realised payload of `plan` hold a string with U+0000 or an unpaired
 * surrogate? Canonical form v1 refuses both on every store (ID02, DR-04,
 * `spec/event-id.md`); until it lands the stores disagree on them (B41).
 */
export const hasRefusedString = (registry: SealedEventRegistry, plan: History.HistoryPlan): boolean => {
	const holds = (value: unknown): boolean =>
		typeof value === "string"
			? REFUSED.test(value)
			: value !== null && typeof value === "object" && Object.values(value).some(holds)
	return resolve(registry, plan).events.some((event) => holds(event.encodedPayload))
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
		const stream = yield* store.queryStream(tagFilter(registry, Object.keys(registry.events)))
		const nodes = yield* Stream.runCollect(stream)
		return sortById(
			Array.from(nodes, (node) => ({
				id: node.id,
				tag: node.tag,
				payload: canonical(node.encodedPayload),
				backlinks: { ...node.encodedBacklinks },
				occurredAt: DateTime.toEpochMillis(node.occurredAt),
				closure: [...node.ancestorClosure].sort(),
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
	body: Effect.Effect<A, E, EventStore>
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
})

/** Adds one history's run to `tally`. */
export const record = (
	tally: Tally,
	plan: History.HistoryPlan,
	coverage: Orders.Coverage | undefined,
	nonExtensionsTried: number | undefined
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
	return lines.join("\n")
}
