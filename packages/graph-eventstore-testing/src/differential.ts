/**
 * The differential test (T46): random histories appended to the memory store and to a store under test,
 * what each then holds compared. Each history is a `History` plan of the registry (`laws/History.ts`):
 * random tags and backlinks, payloads drawn from `Arbitrary.schema` of each event's payload schema,
 * realised as chains and appended chain by chain to a fresh store of each kind. The two stores must hold
 * the same events (the same ids, each with the same tag, stored payload and backlinks), and each store's
 * read must list every event after its parents.
 *
 * The memory store is the reference: only histories it accepts are drawn (`History.accepted`).
 */
import { it } from "@effect/vitest"
import { Data, Effect, Layer, ManagedRuntime, Stream } from "effect"
import * as fc from "fast-check"
import { EventStore, Filter } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import * as History from "./laws/History.js"
import { libraryRegistry } from "./libraryRegistry.js"

import type { SealedEventRegistry } from "graph-eventstore"

/** A store under the differential test: an empty store of `registry` each time it is built. */
export type DifferentialLayer<R = never> = (registry: SealedEventRegistry) => Layer.Layer<EventStore, unknown, R>

/** The store under test held something other than the memory store, or read a child before its parent. */
export class DifferentialMismatch extends Data.TaggedError("DifferentialMismatch")<{
	/** The history that showed it, as plan events (tag, parents by index). */
	readonly plan: History.HistoryPlan
	readonly message: string
}> {}

/** Options of {@link differential} and {@link runDifferential}. */
export interface DifferentialOptions<R = never> {
	/** The registry the histories are drawn from (default: the library fixture). */
	readonly registry?: SealedEventRegistry
	/** What the store layer needs from outside (a SQL client), built once for the whole run. */
	readonly outside?: Layer.Layer<R, unknown>
	/** How many histories (default 50). */
	readonly runs?: number
	/** The most events per history (default 12). */
	readonly maxEvents?: number
	/** fast-check's seed, to replay a run. */
	readonly seed?: number
	/** The test's timeout in milliseconds, for {@link runDifferential} (default 120 000). */
	readonly timeout?: number
}

/** One stored event as the test compares it. */
interface Held {
	readonly id: string
	readonly tag: string
	readonly payload: string
	readonly parents: ReadonlyArray<string>
}

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, v: unknown) =>
		v !== null && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: v
	)

/** Every event the store holds, in the order its read lists them. */
const readAll = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const stream = yield* store.query(Filter.tag(registry, Object.keys(registry.events)), { decode: false })
		const nodes = yield* Stream.runCollect(stream)
		return Array.from(
			nodes,
			(node): Held => ({
				id: String(node.id),
				tag: node.tag,
				payload: canonical(node.encodedPayload),
				parents: Object.values(node.parents as Readonly<Record<string, unknown>>)
					.flatMap((parent) => (typeof parent === "string" ? [parent] : []))
					.sort(),
			})
		)
	})

/** The first event `held` lists before one of its parents, if any. */
const childBeforeParent = (held: ReadonlyArray<Held>): string | undefined => {
	const ids = new Set(held.map((event) => event.id))
	const seen = new Set<string>()
	for (const event of held) {
		const late = event.parents.find((parent) => ids.has(parent) && !seen.has(parent))
		if (late !== undefined) return `${event.id} (${event.tag}) is read before its parent ${late}`
		seen.add(event.id)
	}
	return undefined
}

/** How `got` differs from `want` as sets of events, if it does. */
const differ = (got: ReadonlyArray<Held>, want: ReadonlyArray<Held>): string | undefined => {
	const g = new Map(got.map((event) => [event.id, event]))
	const w = new Map(want.map((event) => [event.id, event]))
	const missing = [...w.keys()].filter((id) => !g.has(id))
	const extra = [...g.keys()].filter((id) => !w.has(id))
	if (missing.length > 0 || extra.length > 0) {
		return `holds ${g.size} events, the memory store ${w.size}: missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extra)}`
	}
	for (const [id, want] of w) {
		const have = g.get(id)!
		for (const field of ["tag", "payload", "parents"] as const) {
			if (canonical(have[field]) !== canonical(want[field])) {
				return `event ${id} (${want.tag}): ${field} is ${canonical(have[field])}, the memory store's ${canonical(want[field])}`
			}
		}
	}
	return undefined
}

/**
 * One history on both stores: appended chain by chain to a fresh memory store and a fresh store from
 * `layer`, then read back. Fails with {@link DifferentialMismatch} when the store under test refuses an
 * append the memory store took, holds other events, or reads a child before its parent.
 */
export const compare = <R>(
	layer: DifferentialLayer<R>,
	plan: History.HistoryPlan,
	registry: SealedEventRegistry = libraryRegistry
): Effect.Effect<void, DifferentialMismatch, R> =>
	Effect.gen(function* () {
		const chains = History.realise(registry, plan)
		const mismatch = (message: string) => new DifferentialMismatch({ plan, message })
		const appendAndRead = Effect.flatMap(History.append(chains), () => readAll(registry))
		// The memory store accepted the plan when it was drawn: a failure there is a broken test, not a finding.
		const want = yield* appendAndRead.pipe(Effect.provide(InMemoryStoreLayer(registry)), Effect.orDie)
		const got = yield* appendAndRead.pipe(
			Effect.provide(Layer.orDie(layer(registry))),
			Effect.mapError((error) => mismatch(`the store under test failed where the memory store did not: ${describe(error)}`))
		)
		const order = childBeforeParent(got) ?? childBeforeParent(want)
		if (order !== undefined) return yield* mismatch(order)
		const diff = differ(got, want)
		if (diff !== undefined) return yield* mismatch(`the store under test ${diff}`)
	})

const describe = (error: unknown): string =>
	error !== null && typeof error === "object" && "_tag" in error ? `${String(error._tag)}: ${JSON.stringify(error)}` : String(error)

/** Runs {@link compare} over random histories (fast-check); rejects with the smallest history that fails. */
export const differential = async <R = never>(layer: DifferentialLayer<R>, options: DifferentialOptions<R> = {}): Promise<void> => {
	const registry = options.registry ?? libraryRegistry
	const histories = History.accepted(registry, { maxEvents: options.maxEvents ?? 12 }).arbitrary
	const runtime = ManagedRuntime.make((options.outside ?? Layer.empty) as Layer.Layer<R, unknown>)
	try {
		await fc.assert(
			fc.asyncProperty(histories, (plan) => runtime.runPromise(compare(layer, plan, registry))),
			{ numRuns: options.runs ?? 50, ...(options.seed === undefined ? {} : { seed: options.seed }) }
		)
	} finally {
		await runtime.dispose()
	}
}

/** Registers {@link differential} as one test named after the store. */
export const runDifferential = <R = never>(name: string, layer: DifferentialLayer<R>, options: DifferentialOptions<R> = {}) =>
	it(`${name}: holds what the memory store holds for random histories, parents first`, () => differential(layer, options), options.timeout ?? 120_000)
