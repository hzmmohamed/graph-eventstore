import type { OptionalBacklink, SealedEventRegistry } from "./EventRegistry.js"
import type { EventIdBrand } from "./GraphNode.js"
import { Option } from "effect"
import type { DateTime, Schema } from "effect"
import type { TypedRulesLogic } from "json-logic-effect"

/**
 * Extracts a union of all possible EventIdBrands that can exist
 * in the causal history of a specific Tag.
 */
export type GetLineageUnion<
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
						| EventIdBrand<Events[Tag]["backlinks"][K][number]>
						| GetLineageUnion<Events, Events[Tag]["backlinks"][K][number]>
				:
						| EventIdBrand<Events[Tag]["backlinks"][K] & string>
						| GetLineageUnion<Events, Events[Tag]["backlinks"][K] & string>
		}[keyof Events[Tag]["backlinks"]]
	: never

/**
 * Transforms the recursive lineage into a Map-like structure:
 * {
 * "TerminalCreated": [id1, id2],
 * "NetworkModelCreated": [id3]
 * }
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
	readonly [T in GetLineageTags<Events, Tag>]?: ReadonlyArray<EventIdBrand<T>>
}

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
	Payload extends Reg["events"][Tag]["payload"]["Type"] = Reg["events"][Tag]["payload"]["Type"],
	LineageRecord extends GetLineageRecord<Reg["events"], Tag> = GetLineageRecord<Reg["events"], Tag>,
> {
	readonly _tag: "LineageEventFilter"
	readonly eventTag: Tag
	readonly payloadPredicate: TypedRulesLogic<Payload>
	/**
	 * Directed reachability grouped by Tag for optimized lookup.
	 * Example: { "TripCreated": ["trip_123"] }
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
	 * read inside the context's snapshot (`<= atSequence`) like any other, but
	 * left out of the conflict check at append, so an event it would match
	 * landing after the snapshot does not fail the command. Absent (the
	 * default): pinned, today's rule.
	 *
	 * Only for facts a command cannot hold anyway (an app's version, a
	 * device's state): misused, it turns an invariant into a check-then-act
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
 * The filters a context pins: every filter but the advisory ones. Every
 * store's `checkConflicts` scans for these only. `Option.none()` when the
 * context read something and pinned none of it (every read advisory), in
 * which case there is nothing to check; a context with no filters at all
 * keeps each store's existing rule.
 */
export const pinnedFilters = <F extends { readonly advisory?: AdvisoryRead }>(
	filters: Readonly<Record<string, F>>
): Option.Option<ReadonlyArray<F>> => {
	const all = Object.values(filters)
	const pinned = all.filter(isPinned)
	return all.length > 0 && pinned.length === 0 ? Option.none() : Option.some(pinned)
}

export const makeLineageEventFilter = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
	_Payload = Schema.Schema.Type<Reg["events"][Tag]["payload"]>,
>(
	_registry: Reg,
	tag: Tag,
	options?: {
		readonly payload?: TypedRulesLogic<Schema.Schema.Type<Reg["events"][Tag]["payload"]>>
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
	Schema.Schema.Type<Reg["events"][Tag]["payload"]>,
	GetLineageRecord<Reg["events"], Tag>
> => ({
	_tag: "LineageEventFilter",
	eventTag: tag,
	payloadPredicate: options?.payload ?? true,
	tracesTo: options?.tracesTo ?? {},
	...(options?.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
	...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
	...(options?.ids === undefined ? {} : { ids: options.ids }),
})

/**
 * Extracts the event tag from a single LineageEventFilter.
 * Uses the `eventTag` property directly for accurate extraction.
 */
export type ExtractFilterTag<Filter> = Filter extends {
	readonly eventTag: infer Tag extends string
}
	? Tag
	: never

/**
 * Extracts all event tags from an array of filters as a union type.
 * Works by extracting from the array element type directly.
 */
export type TagsFromFilters<
	Reg extends SealedEventRegistry,
	Filters extends ReadonlyArray<LineageEventFilter<Reg>>,
> = Filters extends ReadonlyArray<infer Filter> ? ExtractFilterTag<Filter> : never
