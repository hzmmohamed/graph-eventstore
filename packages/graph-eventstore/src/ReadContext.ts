import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LiveEventNode } from "./GraphNode.js"
import type { FilterExpr, TagsOfFilter } from "./LineageEventFilter.js"
import type { Position } from "./Position.js"
import type { Stream } from "effect"

/**
 * ReadContext - A highly-typed, multi-stream snapshot of the graph at one
 * store position (`at`). F represents the specific record of filters defined
 * in the command or requirement.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- type erasure required for generic filter boundary and conditional type matching */
export interface ReadContext<
	Reg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<Reg, any>> = Record<string, any>,
> {
	/**
	 * Keyed streams matching the specific filters provided.
	 * This provides the same developer experience as MaterializedContext.
	 */
	readonly streams: {
		readonly [K in keyof F]: Stream.Stream<LiveEventNode<Reg, TagsOfFilter<F[K]>>, never, never>
	}
	/* eslint-enable @typescript-eslint/no-explicit-any */

	/**
	 * The store position the snapshot was read at, issued by the store.
	 * `append({ validatedAgainst })` fails when an event a pinned filter
	 * matches landed after it; a store refuses a context another instance
	 * captured (`PositionFromAnotherInstance`).
	 */
	readonly at: Position

	/**
	 * The store's sequence number at capture time: `at`'s numeric view.
	 *
	 * @deprecated Kept until T27c (PR72): the SQLite conflict check reads it
	 * until T27c moves it onto `at` (memory and Postgres read `at`). Read `at`.
	 */
	readonly atSequence: number

	/**
	 * The raw filters, preserved for the Store to perform the
	 * "Consistency Proof" during append.
	 */
	readonly filters: F
}
