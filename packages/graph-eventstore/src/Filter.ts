/**
 * Filter combinators (contract rule 3): filters combine only through `or` and
 * `and`, never through an implicit list. Each leaf is evaluated on its own
 * (tag, window, ids, predicate, lineage); `filterMatcher` is the reference
 * semantics. There is no `not` (DR-01).
 *
 *     Filter.or(
 *       makeLineageEventFilter(registry, "TaskAssigned", { tracesTo: { Project: [p1] } }),
 *       makeLineageEventFilter(registry, "TaskClosed", { payload: { "==": [{ var: "reason" }, "duplicate"] } }),
 *     )
 */
import { makeLineageEventFilter } from "./LineageEventFilter.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type {
	FilterAnd,
	FilterExpr,
	FilterOr,
	RegistryOfFilter,
	TagsOfFilter,
} from "./LineageEventFilter.js"

const tagsOf = (filters: ReadonlyArray<FilterExpr<SealedEventRegistry, string>>) =>
	Array.from(
		new Set(filters.flatMap((f) => (f._tag === "LineageEventFilter" ? [f.eventTag] : f.eventTags)))
	)

/** Any of the parts: an event matches when it matches at least one. */
export const or = <const Fs extends ReadonlyArray<FilterExpr<SealedEventRegistry, string>>>(
	...filters: Fs
): FilterOr<RegistryOfFilter<Fs[number]>, TagsOfFilter<Fs[number]>> =>
	({ _tag: "FilterOr", filters, eventTags: tagsOf(filters) }) as never

/** Every part at once: an event matches when it matches each. */
export const and = <const Fs extends ReadonlyArray<FilterExpr<SealedEventRegistry, string>>>(
	...filters: Fs
): FilterAnd<RegistryOfFilter<Fs[number]>, TagsOfFilter<Fs[number]>> =>
	({ _tag: "FilterAnd", filters, eventTags: tagsOf(filters) }) as never

/**
 * One leaf per tag, all narrowed the same way (the shorthand of contract rule
 * 3): exactly `or(makeLineageEventFilter(registry, "A", options), …)`. One
 * tag gives the leaf itself.
 */
export const tag = <Reg extends SealedEventRegistry, const Tag extends keyof Reg["events"] & string>(
	registry: Reg,
	tags: Tag | ReadonlyArray<Tag>,
	options?: Parameters<typeof makeLineageEventFilter<Reg, Tag>>[2]
): FilterExpr<Reg, Tag> => {
	const list: ReadonlyArray<Tag> = typeof tags === "string" ? [tags] : (tags as ReadonlyArray<Tag>)
	const leaves = list.map((t) => makeLineageEventFilter(registry, t, options as never))
	return leaves.length === 1
		? (leaves[0] as FilterExpr<Reg, Tag>)
		: ({ _tag: "FilterOr", filters: leaves, eventTags: list } as FilterOr<Reg, Tag>)
}
