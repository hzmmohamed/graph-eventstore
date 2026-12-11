/**
 * Internal helpers over filter expressions and their lineage, shared by the
 * stores and the reference matcher. Not part of the public surface.
 */
import { Option } from "effect"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type {
	AdvisoryRead,
	FilterExpr,
	LineageEventFilter,
	LineageIds,
} from "./LineageEventFilter.js"

/** Is this `tracesTo` entry a plain list of ids (path-free)? */
export const isIdList = (entry: LineageIds): entry is ReadonlyArray<string> => Array.isArray(entry)

const isPinnedLeaf = (filter: { readonly advisory?: AdvisoryRead }): boolean =>
	filter.advisory === undefined

/** One lineage condition of a leaf: an ancestor id, and the backlink path it is reached by (none: any). */
export interface LineageCondition {
	readonly id: string
	/** Backlink keys from the event to the ancestor; absent for a path-free condition. */
	readonly via?: ReadonlyArray<string>
}

/** A leaf's lineage as conditions, every one of which must hold. */
export const lineageConditions = (
	tracesTo: Readonly<Record<string, LineageIds | undefined>>
): ReadonlyArray<LineageCondition> =>
	Object.values(tracesTo).flatMap((entry): ReadonlyArray<LineageCondition> => {
		if (entry === undefined) return []
		if (isIdList(entry)) return entry.map((id) => ({ id }))
		const via = "via" in entry ? entry.via.split(".") : undefined
		return entry.ids.map((id) => (via === undefined ? { id } : { id, via }))
	})

/**
 * Every ancestor id a leaf names, whatever its path: what a store that cannot
 * yet match role paths (Postgres until T23's half, PR40) narrows by, a superset.
 */
export const lineageIds = (
	tracesTo: Readonly<Record<string, LineageIds | undefined>>
): ReadonlyArray<string> => lineageConditions(tracesTo).map((c) => c.id)

/**
 * The part of an expression a context pins: an advisory leaf drops out of an
 * `or`; an `and` stays whole while any of its parts is pinned (dropping a part
 * of an `and` would widen it). `Option.none()` when nothing is pinned.
 */
export const pinnedPart = <Reg extends SealedEventRegistry>(
	expr: FilterExpr<Reg>
): Option.Option<FilterExpr<Reg>> => {
	switch (expr._tag) {
		case "LineageEventFilter":
			return isPinnedLeaf(expr) ? Option.some(expr) : Option.none()
		case "FilterOr": {
			const parts = expr.filters.flatMap((f) => Option.toArray(pinnedPart(f)))
			return parts.length === 0
				? Option.none()
				: Option.some(parts.length === 1 ? parts[0] : { ...expr, filters: parts })
		}
		case "FilterAnd":
			return expr.filters.some((f) => Option.isSome(pinnedPart(f)))
				? Option.some(expr)
				: Option.none()
	}
}

/** The leaves of an expression, in order. */
export const leavesOf = <Reg extends SealedEventRegistry>(
	expr: FilterExpr<Reg>
): ReadonlyArray<LineageEventFilter<Reg>> =>
	expr._tag === "LineageEventFilter" ? [expr] : expr.filters.flatMap((f) => leavesOf(f))

/**
 * The leaves of an expression made of leaves and `or`s only (a union of
 * leaves), or none when it holds an `and`.
 */
export const unionLeaves = <Reg extends SealedEventRegistry>(
	expr: FilterExpr<Reg>
): Option.Option<ReadonlyArray<LineageEventFilter<Reg>>> => {
	switch (expr._tag) {
		case "LineageEventFilter":
			return Option.some([expr])
		case "FilterAnd":
			return Option.none()
		case "FilterOr":
			return Option.map(Option.all(expr.filters.map((f) => unionLeaves(f))), (parts) =>
				parts.flat()
			)
	}
}
