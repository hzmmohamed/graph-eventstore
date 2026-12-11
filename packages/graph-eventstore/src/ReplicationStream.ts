/**
 * ReplicationStream — a declarative, parameterized replication scope.
 *
 * A descriptor is **pure data**: a name, the parameters it was built with, and
 * the `LineageEventFilter` seeds those parameters produce. It knows nothing
 * about stores, transports, or effects. Executing one against a remote is the
 * {@link Replicator}'s job — the descriptor is the *description*, and the same
 * description runs over any transport that can satisfy `RemoteSource`.
 *
 * ```ts
 * const surveyReferenceData = ReplicationStream.define(
 *   registry,
 *   "surveyReferenceData",
 *   (p: { networkModel: EventIdBrand<"NetworkModelCreated"> }) => [
 *     seed(registry, "TerminalDocumented", {
 *       tracesTo: { NetworkModelCreated: [p.networkModel] },
 *     }),
 *   ],
 * )
 *
 * const d = surveyReferenceData({ networkModel })   // inert value
 * ```
 *
 * ## Why the key is derived rather than structural
 *
 * `Data.struct`/`Data.Class` give structural `Equal`, but **field-wise via
 * `Equal.equals`** — a plain `readonly string[]` compares by reference. Seeds
 * are full of id arrays (`tracesTo: { NetworkModelCreated: [id] }`), so two
 * descriptors built from equal-but-distinct arrays would not be `Equal`, which
 * is exactly the `Atom.family` refetch-loop footgun.
 *
 * So identity is a **content address of the canonical seed set** instead. One
 * derivation, three uses: the `Atom.family` key (a plain string, always
 * structurally equal), the stream-state persistence key, and `filterKey` as the
 * p2p replication design defines it — the same value a future connection-based
 * implementation would put on the wire.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Data } from "effect"

import { hashCanonical } from "./EventHash.js"
import { lineageIds } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageEventFilter, LineageIds } from "./LineageEventFilter.js"

// ============================================================================
// Wire-shaped seed
// ============================================================================

/**
 * A seed filter in the shape the RPC layer and the key derivation both want:
 * tag, payload predicate, and tag-keyed lineage reachability.
 *
 * This is structurally `LineageEventFilterWireSchema` minus the branding, kept
 * here so `ReplicationStream` does not depend on the RPC module.
 */
export interface StreamSeed {
	readonly eventTag: string
	readonly payloadPredicate: unknown
	readonly tracesTo: Record<string, ReadonlyArray<string>>
}

/**
 * Normalize a seed so that semantically-equal seeds canonicalize identically:
 * `tracesTo` id arrays are sets, so their order is not meaningful and must not
 * affect the key.
 */
const canonicalizeSeed = (seed: StreamSeed): StreamSeed => ({
	eventTag: seed.eventTag,
	payloadPredicate: seed.payloadPredicate ?? true,
	tracesTo: Object.fromEntries(
		Object.entries(seed.tracesTo).map(([tag, ids]) => [tag, [...ids].sort()])
	),
})

/**
 * Content address of a single seed.
 *
 * Deliberately per *seed* rather than per scope: seeds are counted
 * independently by the liveness probe, so adding one seed to a scope must not
 * invalidate the recorded counts of the others.
 */
export const deriveSeedKey = (seed: StreamSeed): string => hashCanonical(canonicalizeSeed(seed))

/**
 * Derive the content address of a scope. Seeds are a *set*, so they are sorted
 * by their own canonical form before hashing — `[a, b]` and `[b, a]` name the
 * same scope and must produce the same key.
 */
export const deriveStreamKey = (name: string, seeds: ReadonlyArray<StreamSeed>): StreamKey => {
	const canonical = seeds
		.map(canonicalizeSeed)
		.map((s) => JSON.stringify([s.eventTag, s.payloadPredicate, s.tracesTo]))
		.sort()
	return hashCanonical({ name, seeds: canonical }) as StreamKey
}

/**
 * A scope's content address. Stable across stores, processes, and time.
 */
export type StreamKey = string & { readonly StreamKey: unique symbol }

// ============================================================================
// Descriptor
// ============================================================================

/**
 * An instantiated replication scope — inert data.
 *
 * `Data.Class` gives it ergonomic `Equal`/`Hash`, but nothing indexes on that:
 * everything keys on {@link ReplicationStreamDescriptor.key}.
 */
export class ReplicationStreamDescriptor extends Data.Class<{
	/** Human-readable scope name — diagnostics and logs only. */
	readonly name: string
	/** The seeds this scope resolves to, in wire shape. */
	readonly seeds: ReadonlyArray<StreamSeed>
	/** Content address of `{ name, seeds }` — the identity of this scope. */
	readonly key: StreamKey
}> {
	toString(): string {
		return `${this.name}@${this.key.slice(0, 12)}`
	}
}

/**
 * Convert a typed `LineageEventFilter` into the wire-shaped seed the descriptor
 * stores. The typed filter is what callers build (it carries registry-checked
 * tags and lineage); the seed is what hashes and what crosses the wire.
 *
 * A filter with `ids` is refused (a defect), never stripped: the wire has no
 * field for them, and without them the seed would serve every event of the
 * tag under its lineage. A scope names what it follows by lineage; a read of
 * known events is a `FetchEvent` per id.
 *
 * Role paths (`via`) do not cross the wire either: each key's ids are sent
 * path-free, so a seed with a role path fetches a superset.
 */
export const seedOf = (filter: LineageEventFilter<SealedEventRegistry>): StreamSeed => {
	if (filter.ids !== undefined)
		throw new Error(
			`seedOf: a replication seed can't carry ids (${filter.eventTag}); the wire would drop them and widen the seed to the tag`
		)
	return {
		eventTag: filter.eventTag,
		payloadPredicate: filter.payloadPredicate ?? true,
		tracesTo: Object.fromEntries(
			Object.entries(filter.tracesTo as Record<string, LineageIds | undefined>).map(
				([tag, entry]) => [tag, lineageIds({ [tag]: entry })]
			)
		),
	}
}

/**
 * Define a parameterized replication scope.
 *
 * Returns a function from parameters to a descriptor. Call it wherever the
 * parameters become known — the result is a value, so building it costs
 * nothing and commits to nothing.
 *
 * @example
 * ```ts
 * const terminalRoutes = ReplicationStream.define(
 *   "terminalRoutes",
 *   (p: { terminal: EventIdBrand<"TerminalDocumented"> }) => [
 *     makeLineageEventFilter(registry, "RouteDocumented", {
 *       tracesTo: { TerminalDocumented: [p.terminal] },
 *     }),
 *   ],
 * )
 * ```
 */
export const define =
	<P>(name: string, build: (params: P) => ReadonlyArray<LineageEventFilter<SealedEventRegistry>>) =>
	(params: P): ReplicationStreamDescriptor => {
		const seeds = build(params).map(seedOf)
		return new ReplicationStreamDescriptor({
			name,
			seeds,
			key: deriveStreamKey(name, seeds),
		})
	}

/**
 * Define a scope that takes no parameters.
 *
 * The degenerate-but-important case is the **residual** push stream: no seeds
 * at all, meaning "every pending event." It is deliberately expressible as an
 * ordinary descriptor so the push scheduler needs no special case for it.
 *
 * @example
 * ```ts
 * export const allPending = ReplicationStream.constant("allPending", [])
 * ```
 */
export const constant = (
	name: string,
	seeds: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
): ReplicationStreamDescriptor => define(name, () => seeds)(undefined)

/**
 * True when a descriptor selects everything — no seeds, no filter.
 *
 * The residual stream is the one scope whose closure step is a no-op, because
 * nothing was excluded for the closure to repair.
 */
export const isUnfiltered = (d: ReplicationStreamDescriptor): boolean => d.seeds.length === 0
