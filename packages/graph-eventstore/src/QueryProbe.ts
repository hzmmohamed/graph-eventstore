/**
 * Calling a query's sources with parameters generated from its `params`
 * schema by fixed seeds, as `Footprint.of` probes commands. `Model.make` and
 * `Footprint.of(rule)` read the tags the probes select ({@link sourceTags});
 * `Deployment.manifest` hashes their shape.
 * Not part of the public surface.
 */
import { Arbitrary, Effect, Exit, Option, Schema } from "effect"

import { leavesOf } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import type { AnyQuery } from "./QueryRegistry.js"

/** How many generated parameter sets a query's sources are probed with. */
export const PROBES = 8

/** One probe: the parameters generated and the filter the sources returned for them. */
export interface Probe {
	readonly params: unknown
	readonly sources: FilterExpr<SealedEventRegistry>
}

/**
 * The probes of a query's sources, in seed order, leaving out a parameter set
 * the sources threw on. `none` when no parameters could be generated or every
 * probe threw.
 */
export const probeSources = (query: AnyQuery): Option.Option<ReadonlyArray<Probe>> => {
	const schema = query.params as Schema.Codec<unknown, unknown, unknown, unknown>
	const exit = Effect.runSyncExit(
		Effect.suspend(() => Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: PROBES, seed: 0 }))
	)
	if (Exit.isFailure(exit)) return Option.none()
	const probes: Array<Probe> = []
	for (const params of exit.value) {
		try {
			probes.push({ params, sources: query.sources(params) })
		} catch {
			continue
		}
	}
	return probes.length > 0 ? Option.some(probes) : Option.none()
}

/** The tags a query's sources select across its probes, sorted; `none` when no probe reached them. */
export const sourceTags = (query: AnyQuery): Option.Option<ReadonlyArray<string>> =>
	Option.map(probeSources(query), (probes) =>
		[...new Set(probes.flatMap((probe) => leavesOf(probe.sources).map((leaf) => leaf.eventTag)))].sort()
	)
