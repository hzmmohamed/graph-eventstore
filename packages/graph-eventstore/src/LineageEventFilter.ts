import { backlinkTargets } from "./EventRegistry.js"
import { isIdList, pinnedPart } from "./FilterLeaves.js"
import type { OptionalBacklink, SealedEventRegistry } from "./EventRegistry.js"
import type { EventIdBrand } from "./GraphNode.js"
import { Option } from "effect"
import type { DateTime, Schema } from "effect"
import { validateJsonLogic } from "json-logic-effect"
import type { TypedRulesLogic } from "json-logic-effect"

/**
 * A leaf's lineage, keyed by the ancestor's tag:
 * {
 * "TerminalCreated": [id1, id2],
 * "NetworkModelCreated": { ids: [id3], via: "network" }
 * }
 * Several ids under one key mean "all of them". See {@link LineageIds}.
 */
export type GetLineageRecord<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends string,
> = {
	// We use the union of all reachable tags as the keys
	readonly [T in GetLineageTags<Events, Tag>]?: LineageIds<EventIdBrand<T>>
}

/**
 * The ancestors one `tracesTo` key names (role paths, decision DR-06):
 *
 * - `[id, …]`: path-free, for a target reachable from the leaf's tag by one
 *   backlink path only (checked by {@link makeLineageEventFilter});
 * - `{ ids, via: "trip.network" }`: reached through that backlink path, the
 *   backlink keys from the leaf's event to the ancestor, dot-separated;
 * - `{ ids, anyRole: true }`: path-free, written out, for a target reachable
 *   by more than one path (an account that is both actor and courier).
 *
 * Several ids mean "all of them", each through the same path.
 */
export type LineageIds<Id extends string = string> =
	| ReadonlyArray<Id>
	| { readonly ids: ReadonlyArray<Id>; readonly via: string }
	| { readonly ids: ReadonlyArray<Id>; readonly anyRole: true }

/**
 * Helper to get the union of all reachable TAGS (strings) in the lineage.
 */
type GetLineageTags<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends string,
> = Tag extends keyof Events
	? {
			[K in keyof Events[Tag]["backlinks"]]: Events[Tag]["backlinks"][K] extends readonly string[]
				?
						| Events[Tag]["backlinks"][K][number]
						| GetLineageTags<Events, Events[Tag]["backlinks"][K][number]>
				:
						| (Events[Tag]["backlinks"][K] & string)
						| GetLineageTags<Events, Events[Tag]["backlinks"][K] & string>
		}[keyof Events[Tag]["backlinks"]]
	: never

/** A half-open `[from, to)` window on `occurredAt`; either end may be open. */
export interface OccurredAtWindow {
	readonly from?: DateTime.Utc
	readonly to?: DateTime.Utc
}

export interface LineageEventFilter<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
	Payload extends Reg["events"][Tag]["payload"]["Encoded"] = Reg["events"][Tag]["payload"]["Encoded"],
	LineageRecord extends GetLineageRecord<Reg["events"], Tag> = GetLineageRecord<Reg["events"], Tag>,
> {
	readonly _tag: "LineageEventFilter"
	readonly eventTag: Tag
	readonly payloadPredicate: TypedRulesLogic<Payload>
	/**
	 * Lineage, keyed by the ancestor's tag: every id named must be in the
	 * event's causal past, through the role path given (see {@link LineageIds}).
	 * Example: { "TripCreated": ["trip_123"] }. Several ids under one key mean
	 * "all of them". Lineage is this leaf's own: it never pools with another
	 * leaf's (contract rule 3).
	 */
	readonly tracesTo: LineageRecord
	/**
	 * Only events whose `occurredAt` falls in this window. It filters; it is
	 * never a position. It never ends a subscription, because an offline device
	 * can sync an event into any past window. Replication scopes don't carry
	 * it: their wire schema holds tag, predicate and lineage and drops extra
	 * properties, so a windowed seed fetches a superset.
	 */
	readonly occurredAt?: OccurredAtWindow
	/**
	 * Read, not pinned (chained lineage filters §3e1). Present: the filter is
	 * read inside the context's snapshot (at or before `at`) like any other, but
	 * left out of the conflict check at append, so an event it would match
	 * landing after the snapshot does not fail the command. Absent (the
	 * default): pinned, today's rule.
	 *
	 * Only for facts a command cannot hold anyway (an app's version, a
	 * device's state): misused, it turns a requirement into a check-then-act
	 * race. The reason says why the fact is advisory; it is not interpreted.
	 */
	readonly advisory?: AdvisoryRead
	/**
	 * Exactly these events of the tag, by their own ids (chained lineage
	 * filters §3e3): for a read that would otherwise take the whole tag and
	 * pick by id in memory. Absent: any id. Empty: no event. It narrows, as
	 * `tracesTo` and the predicate do (every condition holds).
	 *
	 * Conflicts: an id names one immutable, content-addressed event, which is
	 * stored once. So an `ids` filter conflicts only when one of its ids is
	 * appended after the snapshot (it was absent from the read); an id the
	 * snapshot held never conflicts. Replication seeds refuse it (`seedOf`).
	 */
	readonly ids?: ReadonlyArray<string>
}

/** Why a filter is read without being pinned (see `LineageEventFilter.advisory`). */
export interface AdvisoryRead {
	readonly reason: string
}

/** Whether a filter is part of its context's conflict set (not advisory). */
export const isPinned = (filter: { readonly advisory?: AdvisoryRead }): boolean =>
	filter.advisory === undefined

/**
 * The expressions a context pins (each entry's {@link pinnedPart}). Every
 * store's `checkConflicts` scans for these only. `Option.none()` when the
 * context read something and pinned none of it (every read advisory), in
 * which case there is nothing to check; a context with no filters at all
 * keeps each store's existing rule.
 */
export const pinnedFilters = <Reg extends SealedEventRegistry>(
	filters: Readonly<Record<string, FilterExpr<Reg>>>
): Option.Option<ReadonlyArray<FilterExpr<Reg>>> => {
	const all = Object.values(filters)
	const pinned = all.flatMap((f) => Option.toArray(pinnedPart(f)))
	return all.length > 0 && pinned.length === 0 ? Option.none() : Option.some(pinned)
}

/**
 * Backlink paths from `tag` to an ancestor tagged `target`, up to `limit` of
 * them. A cycle on the way to `target` counts as many paths.
 */
const pathsTo = (
	registry: SealedEventRegistry,
	tag: string,
	target: string,
	limit: number
): ReadonlyArray<ReadonlyArray<string>> => {
	const found: Array<ReadonlyArray<string>> = []
	const walk = (current: string, path: ReadonlyArray<string>, onPath: ReadonlySet<string>) => {
		for (const [key, definition] of Object.entries(registry.events[current]?.backlinks ?? {})) {
			for (const next of backlinkTargets(definition)) {
				if (found.length >= limit) return
				const nextPath = [...path, key]
				if (next === target) found.push(nextPath)
				if (onPath.has(next)) {
					// A cycle: if it leads to the target at all, the target is
					// reachable by unboundedly many paths.
					if (pathsTo(registry, next, target, 1).length > 0) found.push(nextPath, nextPath)
					continue
				}
				walk(next, nextPath, new Set([...onPath, next]))
			}
		}
	}
	walk(tag, [], new Set([tag]))
	return found.slice(0, limit)
}

/** Does the backlink path `via` lead from `tag` to an event of `target`? */
const pathReaches = (
	registry: SealedEventRegistry,
	tag: string,
	via: ReadonlyArray<string>,
	target: string
): boolean => {
	let current: ReadonlyArray<string> = [tag]
	for (const key of via) {
		current = current.flatMap((t) => backlinkTargets(registry.events[t]?.backlinks[key]))
		if (current.length === 0) return false
	}
	return current.includes(target)
}

/**
 * The role-path rule (DR-06): a `via` path must lead from the leaf's tag to
 * the key's tag, and a key whose tag is reachable by more than one path must
 * name one (`via`) or say `anyRole`. Throws: a filter is built from code, so
 * a wrong one is a defect.
 */
const checkRolePaths = (
	registry: SealedEventRegistry,
	tag: string,
	tracesTo: Readonly<Record<string, LineageIds | undefined>>
): void => {
	// A registry without event definitions (a test double) has nothing to check against.
	if (registry.events?.[tag] === undefined) return
	for (const [target, entry] of Object.entries(tracesTo)) {
		if (entry === undefined) continue
		if (isIdList(entry)) {
			if (pathsTo(registry, tag, target, 2).length > 1)
				throw new Error(
					`Filter on ${tag}: ${target} is reachable by more than one backlink path; name one with { ids, via } or write { ids, anyRole: true } (DR-06)`
				)
		} else if ("via" in entry && !pathReaches(registry, tag, entry.via.split("."), target)) {
			throw new Error(`Filter on ${tag}: the backlink path "${entry.via}" does not lead to ${target}`)
		}
	}
}

export const makeLineageEventFilter = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
	_Payload = Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>,
>(
	registry: Reg,
	tag: Tag,
	options?: {
		readonly payload?: TypedRulesLogic<Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>>
		readonly tracesTo?: GetLineageRecord<Reg["events"], Tag>
		readonly occurredAt?: OccurredAtWindow
		/** Read without pinning: see `LineageEventFilter.advisory`. */
		readonly advisory?: AdvisoryRead
		/** Exactly these events: see `LineageEventFilter.ids`. */
		readonly ids?: ReadonlyArray<EventIdBrand<Tag>>
	}
): LineageEventFilter<
	Reg,
	Tag,
	Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>,
	GetLineageRecord<Reg["events"], Tag>
> => {
	const tracesTo = options?.tracesTo ?? {}
	checkRolePaths(registry, tag, tracesTo)
	// The predicate's operators are the SQL compilers' set (T25): another
	// operator in untyped input is a `JsonLogicError` here, not at the read.
	if (options?.payload !== undefined) validateJsonLogic(options.payload)
	return {
		_tag: "LineageEventFilter",
		eventTag: tag,
		payloadPredicate: options?.payload ?? true,
		tracesTo,
		...(options?.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
		...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
		...(options?.ids === undefined ? {} : { ids: options.ids }),
	}
}

/**
 * Leaves of either side, any of them (contract rule 3). An event matches when
 * it matches at least one part, each part evaluated on its own.
 */
export interface FilterOr<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> {
	readonly _tag: "FilterOr"
	readonly filters: ReadonlyArray<FilterExpr<Reg, Tag>>
	/** Every tag a part can select. */
	readonly eventTags: ReadonlyArray<Tag>
}

/** Every part at once: an event matches when it matches each part. */
export interface FilterAnd<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> {
	readonly _tag: "FilterAnd"
	readonly filters: ReadonlyArray<FilterExpr<Reg, Tag>>
	/** Every tag a part can select (an event must have one of them). */
	readonly eventTags: ReadonlyArray<Tag>
}

/**
 * A filter expression: a leaf ({@link LineageEventFilter}) or an explicit
 * `or` / `and` of expressions (`Filter.or`, `Filter.and`). Every read, count,
 * subscription and context entry takes one. There is no `not` (DR-01):
 * absence is a query answer.
 */
export type FilterExpr<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = LineageEventFilter<Reg, Tag> | FilterOr<Reg, Tag> | FilterAnd<Reg, Tag>

/** The tags an expression can select. */
export type TagsOfFilter<F> = F extends { readonly eventTag: infer Tag extends string }
	? Tag
	: F extends { readonly eventTags: ReadonlyArray<infer Tag extends string> }
		? Tag
		: never

/** The registry an expression is typed by. */
export type RegistryOfFilter<F> =
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- infer requires any in conditional type
	F extends LineageEventFilter<infer R, any>
		? R
		: // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
			F extends FilterOr<infer R, any> | FilterAnd<infer R, any>
			? R
			: SealedEventRegistry
