/**
 * Filter combinators (contract rule 3): filters combine only through `or` and
 * `and`, never through an implicit list. Each leaf is evaluated on its own
 * (tag, window, ids, predicate, lineage); `filterMatcher` is the reference
 * semantics. There is no `not` (DR-01).
 *
 * A leaf reads as a sentence (AE03): the tag, then what narrows it.
 *
 *     Filter.or(
 *       Filter.tag("TaskAssigned").tracesTo(project, { via: "task.project" }),
 *       Filter.tag("TaskClosed").where({ reason: "duplicate" }),
 *     )
 *
 * (`Filter.tag` here is the kit's, `Model.kit(registry).Filter`; the free
 * function takes the registry first.)
 */
import { backlinkTargets } from "./EventRegistry.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"

import type { OptionalBacklink, SealedEventRegistry } from "./EventRegistry.js"
import type { DistributedEventIdBrand, EventIdBrand } from "./GraphNode.js"
import type {
	FilterAnd,
	FilterExpr,
	FilterOr,
	LineageIds,
	OccurredAtWindow,
	RegistryOfFilter,
	TagsOfFilter,
} from "./LineageEventFilter.js"
import type { Schema } from "effect"
import type { TypedRulesLogic } from "json-logic-effect"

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

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** The tag(s) one backlink definition points at: a tag, a union's members, or an optional backlink's target. */
type BacklinkTagsOf<B> =
	B extends OptionalBacklink<infer T> ? T : B extends ReadonlyArray<infer M> ? M : B

/**
 * The role paths (`"assignment.package"`) from an event tagged `Tag` to an
 * ancestor tagged `Target`: the backlink keys, dot-separated, to depth 6
 * (as `PathBuilder`). A path through a union backlink counts when one of its
 * members leads on. What `Filter.tag(…).tracesTo(id, { via })` takes.
 */
export type PathsTo<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends keyof Events,
	Target extends string,
	Depth extends ReadonlyArray<0> = [],
> = Depth["length"] extends 6
	? never
	: {
			[K in keyof Events[Tag]["backlinks"] & string]: BacklinkTagsOf<
				Events[Tag]["backlinks"][K]
			> extends infer Next
				? Next extends string
					?
							| (Next extends Target ? K : never)
							| (Next extends keyof Events
									? `${K}.${PathsTo<Events, Next, Target, [...Depth, 0]>}`
									: never)
					: never
				: never
		}[keyof Events[Tag]["backlinks"] & string]

/**
 * The role paths from every one of `Tags` to `Target` (a path a filter over
 * several tags names must lead there from each of them).
 */
type CommonPathsTo<Reg extends SealedEventRegistry, From extends Tags<Reg>, Target extends string> = (
	From extends string ? (path: PathsTo<Reg["events"], From, Target>) => void : never
) extends (path: infer Common) => void
	? Common & string
	: never

/** `Target` when every one of `From` reaches it by some backlink path (depth 6), else `never`. */
type ReachableFromEach<Reg extends SealedEventRegistry, From extends Tags<Reg>, Target extends string> =
	false extends (From extends string ? ([PathsTo<Reg["events"], From, Target>] extends [never] ? false : true) : never)
		? never
		: Target

/** What `Filter.tag` takes besides the tags: a JSON Logic predicate on the payload, and a window. */
export interface TagOptions<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> {
	/**
	 * A JSON Logic predicate on the encoded payload, for what `.where({ field: value })`
	 * (equality) does not say: `{ ">": [{ var: "weight" }, 20] }`.
	 */
	readonly payload?: TypedRulesLogic<Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>>
	/** Only events whose `occurredAt` falls in this window (`LineageEventFilter.occurredAt`). */
	readonly occurredAt?: OccurredAtWindow
}

/**
 * The narrowings of a filter `Filter.tag` made, each returning a new filter
 * (the filter itself is data: `lineage`, `ids`, `payloadPredicate`).
 */
export interface TagNarrowing<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> {
	/**
	 * Only the events that trace to `ancestor` (one id, or several: all of them).
	 * The ancestor's tag is the id's own. `via` is the role path from the
	 * filter's tag to it, completed and checked against the registry: a path
	 * that does not lead there does not compile. `{ anyRole: "Tag" }` is
	 * path-free lineage (DR-06): the ancestor through any backlink path.
	 *
	 *     Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
	 *     Filter.tag("TaskDone").tracesTo(account, { anyRole: "AccountOpened" })
	 *
	 * Calls compose: every lineage named must hold.
	 */
	readonly tracesTo: <const Target extends Tags<Reg>>(
		ancestor: EventIdBrand<Target> | ReadonlyArray<EventIdBrand<Target>>,
		path:
			| { readonly via: CommonPathsTo<Reg, Tag, Target> }
			| { readonly anyRole: ReachableFromEach<Reg, Tag, Target> }
	) => TagFilter<Reg, Tag>
	/** Only these events of the tag, by their own ids (`LineageEventFilter.ids`). */
	readonly only: (...ids: ReadonlyArray<DistributedEventIdBrand<Tag>>) => TagFilter<Reg, Tag>
	/**
	 * Only the events whose encoded payload has these values (JSON Logic `==`,
	 * every field at once). Anything else is the `payload` option of `Filter.tag`.
	 */
	readonly where: (
		equals: Partial<Schema.Codec.Encoded<Reg["events"][Tag]["payload"]>>
	) => TagFilter<Reg, Tag>
}

/** A filter `Filter.tag` made: a filter expression that can still be narrowed. */
export type TagFilter<Reg extends SealedEventRegistry, Tag extends Tags<Reg>> = FilterExpr<Reg, Tag> &
	TagNarrowing<Reg, Tag>

/** One lineage a filter names, before it is keyed by the ancestor's tag for each leaf. */
type LineageStep =
	| { readonly ids: ReadonlyArray<string>; readonly via: string }
	| { readonly ids: ReadonlyArray<string>; readonly anyRole: string }

/** How a `Filter.tag` filter was made: rebuilt on each narrowing. */
interface Recipe {
	readonly registry: SealedEventRegistry
	readonly tags: ReadonlyArray<string>
	readonly payload?: unknown
	readonly occurredAt?: OccurredAtWindow
	readonly ids?: ReadonlyArray<string>
	readonly lineage: ReadonlyArray<LineageStep>
}

const recipes = new WeakMap<object, Recipe>()

const recipeOf = (filter: object): Recipe => {
	const recipe = recipes.get(filter)
	if (recipe === undefined)
		throw new Error("Filter: narrow a filter Filter.tag made, not a copy of one")
	return recipe
}

/**
 * The tags a role path from `tag` ends at: one, or a union's members (the
 * ancestor is whichever the backlink names). Throws when it ends nowhere.
 */
const pathEnds = (registry: SealedEventRegistry, tag: string, via: string): ReadonlyArray<string> => {
	let current: ReadonlyArray<string> = [tag]
	for (const key of via.split(".")) {
		current = [
			...new Set(current.flatMap((t) => backlinkTargets(registry.events[t]?.backlinks[key]))),
		]
		if (current.length === 0)
			throw new Error(`Filter on ${tag}: the backlink path "${via}" does not lead anywhere ("${key}")`)
	}
	return current
}

/** A leaf's lineage record from the steps: keyed by the ancestor's tag, ids of one path merged. */
const lineageFor = (
	registry: SealedEventRegistry,
	tag: string,
	steps: ReadonlyArray<LineageStep>
): Record<string, LineageIds> => {
	const record: Record<string, LineageIds> = {}
	const pathOf: Record<string, string> = {}
	for (const step of steps) {
		// A path that ends at a union names the ancestor under each member: the
		// same condition each time, so the read is the same; the footprint
		// pins every member.
		const [targets, path] =
			"via" in step ? [pathEnds(registry, tag, step.via), step.via] : [[step.anyRole], "(any role)"]
		for (const target of targets) {
			const before = record[target]
			if (before !== undefined && pathOf[target] !== path)
				throw new Error(
					`Filter on ${tag}: ${target} is named through two different paths; write Filter.and of two filters, one per path`
				)
			const ids = [...(before === undefined ? [] : (before as { readonly ids: ReadonlyArray<string> }).ids), ...step.ids]
			record[target] = "via" in step ? { ids, via: step.via } : { ids, anyRole: true }
			pathOf[target] = path
		}
	}
	return record
}

const narrowing: TagNarrowing<SealedEventRegistry, string> = {
	tracesTo(this: object, ancestor, path) {
		const recipe = recipeOf(this)
		const ids = typeof ancestor === "string" ? [ancestor] : [...(ancestor as ReadonlyArray<string>)]
		const step: LineageStep =
			"via" in path ? { ids, via: path.via as string } : { ids, anyRole: path.anyRole as string }
		return build({ ...recipe, lineage: [...recipe.lineage, step] }) as never
	},
	only(this: object, ...ids) {
		const recipe = recipeOf(this)
		return build({ ...recipe, ids: [...(recipe.ids ?? []), ...ids] }) as never
	},
	where(this: object, equals) {
		const recipe = recipeOf(this)
		const tests = Object.entries(equals as Record<string, unknown>).map(([field, value]) => ({
			"==": [{ var: field }, value],
		}))
		const all = [...(recipe.payload === undefined ? [] : [recipe.payload]), ...tests]
		return build({
			...recipe,
			...(all.length === 0 ? {} : { payload: all.length === 1 ? all[0] : { and: all } }),
		}) as never
	},
}

const build = (recipe: Recipe): TagFilter<SealedEventRegistry, string> => {
	const leaves = recipe.tags.map((t) =>
		makeLineageEventFilter(recipe.registry, t, {
			...(recipe.payload === undefined ? {} : { payload: recipe.payload as never }),
			...(recipe.occurredAt === undefined ? {} : { occurredAt: recipe.occurredAt }),
			...(recipe.ids === undefined ? {} : { ids: recipe.ids as never }),
			lineage: lineageFor(recipe.registry, t, recipe.lineage) as never,
		})
	)
	const data =
		leaves.length === 1 ? leaves[0]! : { _tag: "FilterOr", filters: leaves, eventTags: recipe.tags }
	// The narrowings live on the prototype: the filter's own fields stay its data.
	const filter = Object.assign(Object.create(narrowing) as object, data)
	recipes.set(filter, recipe)
	return filter as never
}

/**
 * One leaf per tag, all narrowed the same way (the shorthand of contract rule
 * 3): one tag gives the leaf itself, several their `or`. Narrow it with
 * `.tracesTo(id, { via })`, `.only(id, …)` and `.where({ field: value })`.
 */
export const tag = <Reg extends SealedEventRegistry, const Tag extends Tags<Reg>>(
	registry: Reg,
	tags: Tag | ReadonlyArray<Tag>,
	options?: TagOptions<Reg, Tag>
): TagFilter<Reg, Tag> =>
	build({
		registry,
		tags: typeof tags === "string" ? [tags] : [...(tags as ReadonlyArray<Tag>)],
		...(options?.payload === undefined ? {} : { payload: options.payload }),
		...(options?.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
		lineage: [],
	}) as never
