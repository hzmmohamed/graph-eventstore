import type { SealedEventRegistry } from "./EventRegistry.js"
import type { StoredEvent } from "./Event.js"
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
		readonly [K in keyof F]: Stream.Stream<StoredEvent<Reg, TagsOfFilter<F[K]>>, never, never>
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
	 * The filters read, preserved for the store's conflict check at
	 * `append({ validatedAgainst })`: every one not advisory.
	 */
	readonly filters: F

	/** The reads left out of the conflict check, by key, with why ({@link CaptureOptions}); a key without a reason is pinned. */
	readonly advisory?: Readonly<Record<string, AdvisoryRead | undefined>>
}

/** Why a read is advisory: said by the command that declares it, never interpreted. */
export interface AdvisoryRead {
	readonly reason: string
}

/** Options of `captureContext`. */
export interface CaptureOptions<F> {
	/**
	 * Reads, by key, that are advisory: read inside the snapshot like any
	 * other, but left out of the conflict check at append, so an event one of
	 * them matches landing after the snapshot does not fail the append. Every
	 * other read is pinned.
	 *
	 * Only for facts a command cannot hold anyway (an app's version, a
	 * device's state): misused, it turns a requirement into a check-then-act
	 * race. A command declares it on the read (`.query(…, { advisory })`,
	 * `.require(…, { advisory })`), not on the filter.
	 */
	readonly advisory?: { readonly [K in keyof F]?: AdvisoryRead }
}

/**
 * @internal. The filters a context pins: each read not advisory. Every
 * store's conflict check scans for these only; a context that pins none
 * conflicts with nothing.
 */
export const pinnedFilters = <Reg extends SealedEventRegistry>(context: {
	readonly filters: Readonly<Record<string, FilterExpr<Reg>>>
	readonly advisory?: Readonly<Record<string, AdvisoryRead | undefined>> | undefined
}): ReadonlyArray<FilterExpr<Reg>> =>
	Object.entries(context.filters).flatMap(([key, filter]) =>
		context.advisory?.[key] === undefined ? [filter] : []
	)
