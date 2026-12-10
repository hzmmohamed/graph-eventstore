import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LiveEventNode } from "./GraphNode.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { Stream } from "effect"

/**
 * FineGrainedContext - A highly-typed, multi-stream snapshot of the graph.
 * F represents the specific record of filters defined in the command or invariant.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- type erasure required for generic filter boundary and conditional type matching */
export interface FineGrainedContext<
	Reg extends SealedEventRegistry,
	F extends Record<string, LineageEventFilter<Reg, any, any, any>> = Record<string, any>,
> {
	/**
	 * Keyed streams matching the specific filters provided.
	 * This provides the same developer experience as MaterializedContext.
	 */
	readonly streams: {
		readonly [K in keyof F]: F[K] extends LineageEventFilter<Reg, infer Tag, infer _Payload, any>
			? Stream.Stream<LiveEventNode<Reg, Tag>, never, never>
			: never
	}
	/* eslint-enable @typescript-eslint/no-explicit-any */

	/**
	 * The global sequence number at capture time.
	 */
	readonly atSequence: number

	/**
	 * The raw filters, preserved for the Store to perform the
	 * "Consistency Proof" during append.
	 */
	readonly filters: F
}
