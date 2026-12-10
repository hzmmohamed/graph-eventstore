import { Effect, Graph, Option, SchemaGetter, SchemaIssue, Predicate, Schema as S } from "effect"
import * as Schema from "effect/Schema"

import { EventIdString } from "./EventHash.js"

import { DeprecatedEventEmitted, EventStoreReader } from "./GraphEventStoreClient.js"

import type { BacklinkMigrationSpec, ClosureNodeSingle } from "./BacklinkMigration.js"
import type { DistributedEventIdBrand, EventIdBrand, LiveEventNodeSingle } from "./GraphNode.js"
// /**
//  * 2. TRANSITIVE CLOSURE UTILITY
//  * We use a specialized type to extract all reachable tags.
//  */
// export type GetTransitive<
// 	Tag extends string,
// 	All extends Record<string, { backlinks: Record<string, string> }>,
// > = Tag extends keyof All
// 	?
// 			| All[Tag]["backlinks"][keyof All[Tag]["backlinks"]]
// 			| {
// 					[K in keyof All[Tag]["backlinks"]]: GetTransitive<
// 						All[Tag]["backlinks"][K],
// 						All
// 					>
// 			  }[keyof All[Tag]["backlinks"]]
// 	: never

/**
 * 2. TRANSITIVE CLOSURE UTILITY (Revised)
 * Instead of returning the Tags, we return an object where:
 * Keys = The names of the backlinks (e.g., 'project', 'organization')
 * Values = string (The ID of that event)
 */
/**
 * A schema with no service requirements (v3's `SchemaNoContext`).
 * Payload schemas are decoded by the stores with nothing in context.
 */
// `unknown` instead of `any` here makes every concrete payload's `.Type` collapse to `unknown`
// for every reader (confirmed: tsgo TS18046/TS2571 on `delivered.event.payload`,
// `parentNode.payload` in the Postgres/KV store tests) wherever the specific schema isn't known.
// `any` here is the type-erasure boundary itself, not a shortcut around it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
export type SchemaNoContext = Schema.Codec<any, any, never, never>

/**
 * Flattens an intersection into a single readable object.
 */
type Pretty<T> = { [K in keyof T]: T[K] } & {}

export const EventTagSchema = Schema.Trimmed.check(Schema.isNonEmpty())

// ============================================================================
// Optional Backlinks
// ============================================================================

const OptionalBacklinkBrand: unique symbol = Symbol.for("graph-eventstore/OptionalBacklinkBrand")

/**
 * Branded type marking a backlink as optional in the schema.
 * Created only via the `opt()` callback in `.add()` or internally by `.addBacklink()`.
 */
export type OptionalBacklink<T extends string> = {
	readonly [OptionalBacklinkBrand]: true
	/** One tag, or the member tags of a union target (`addBacklink` with an array). */
	readonly target: T | ReadonlyArray<T>
}

/** Internal constructor for OptionalBacklink markers. */
function mkOptional<T extends string>(target: T | ReadonlyArray<T>): OptionalBacklink<T> {
	return { [OptionalBacklinkBrand]: true, target }
}

/**
 * Unwrap: if T is OptionalBacklink<Tag>, return Tag. Otherwise return T unchanged.
 */
export type UnwrapBacklinkTarget<T> = T extends OptionalBacklink<infer Tag> ? Tag : T

/** The tag(s) of an `addBacklink` target: the tag itself, or an array's members. */
export type BacklinkTargetTags<Target> = Target extends readonly (infer Tag extends string)[]
	? Tag
	: Target & string

/**
 * The schema a writer's payload is checked against: the event's current shape
 * (`currentPayload`) when it has one, else `payload`. A revised event's
 * `payload` is the read schema, whose Encoded side is `unknown` (it accepts
 * previous shapes), so typing writes against it would accept anything.
 */
export type WritePayloadSchema<Definition> = Definition extends {
	readonly currentPayload: infer Current extends Schema.Top
}
	? Current
	: Definition extends { readonly payload: infer Payload }
		? Payload
		: never

/** The encoded payload a writer supplies for an event definition. */
export type WritePayloadEncoded<Definition> = Schema.Codec.Encoded<WritePayloadSchema<Definition>>

/**
 * Extract keys of a backlinks record that are required (not wrapped in OptionalBacklink).
 */
export type RequiredBacklinkKeys<Backlinks extends Record<string, unknown>> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<string> ? never : K
}[keyof Backlinks]

/**
 * Extract keys of a backlinks record that are optional (wrapped in OptionalBacklink).
 */
export type OptionalBacklinkKeys<Backlinks extends Record<string, unknown>> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<string> ? K : never
}[keyof Backlinks]

/**
 * Runtime check: is this value an OptionalBacklink marker?
 */
export function isOptionalBacklink(value: unknown): value is OptionalBacklink<string> {
	return (
		typeof value === "object" &&
		value !== null &&
		Predicate.hasProperty(value, OptionalBacklinkBrand) &&
		value[OptionalBacklinkBrand] === true
	)
}

/** The tags a backlink definition (`backlinks[key]` of a registered event) may point at. */
export const backlinkTargets = (definition: unknown): ReadonlyArray<string> => {
	const raw = isOptionalBacklink(definition) ? definition.target : definition
	return Array.isArray(raw) ? (raw as ReadonlyArray<string>) : typeof raw === "string" ? [raw] : []
}

/**
 * Is the backlink a union — declared with an array, required or optional? Its
 * parent may be any member, and `backlink_paths` keys it by `[Tag]`.
 */
export const isUnionBacklink = (definition: unknown): boolean =>
	Array.isArray(isOptionalBacklink(definition) ? definition.target : definition)

/** The tag a ghost over this backlink carries: one tag, or the members joined by " | ". */
export const ghostTagOf = (definition: unknown): string => backlinkTargets(definition).join(" | ")

/**
 * `backlinks[key]` on an event tagged `tag` declares the tag(s) its target
 * may carry. Given the target's *actual* tag, this returns the declared
 * tags when `actualTag` is not among them — the backlink's KIND is wrong,
 * even though (by the time this is worth calling) its existence already
 * checked out. `undefined` when the key declares nothing to check (an
 * undeclared key — a different bug, not this one) or `actualTag` is one of
 * the declared tags.
 */
export const backlinkTagMismatch = (
	registry: SealedEventRegistry,
	tag: string,
	key: string,
	actualTag: string
): ReadonlyArray<string> | undefined => {
	const declared = backlinkTargets(registry.events[tag]?.backlinks[key])
	return declared.length > 0 && !declared.includes(actualTag) ? declared : undefined
}

// ============================================================================

export type GetFlattenedTransitive<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends string,
> = Tag extends keyof Events
	? Pretty<
			// 1. Map current level REQUIRED backlinks to Branded IDs
			{
				[K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> &
					string]: Events[Tag]["backlinks"][K] extends readonly string[]
					? EventIdBrand<Events[Tag]["backlinks"][K][number]>
					: EventIdBrand<Events[Tag]["backlinks"][K] & string>
			} & UnionToIntersection<
				// 2. Recursively merge parent backlinks (required only)
				{
					[K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> &
						string]: Events[Tag]["backlinks"][K] extends readonly string[]
						? GetFlattenedTransitive<Events, Events[Tag]["backlinks"][K][number]>
						: GetFlattenedTransitive<Events, Events[Tag]["backlinks"][K] & string>
				}[RequiredBacklinkKeys<Events[Tag]["backlinks"]> & string]
			>
		>
	: {}

/**
 * Converts a flattened transitive object type to a tuple of ancestor IDs in order.
 * The order follows the topological sort of the backlink chain.
 */
export type GetFlattenedTransitiveAsTuple<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends string,
	Flattened = GetFlattenedTransitive<Events, Tag>,
> = Tag extends keyof Events ? ObjectValuesToTuple<Flattened> : []

/**
 * Helper type to convert an object's values to a tuple.
 * Preserves the key order as defined in the object type.
 */
type ObjectValuesToTuple<T> =
	T extends Record<string, unknown>
		? {
				[K in keyof T]: T[K]
			}[keyof T][]
		: []
/**
 * Standard utility to convert Union types (A | B) to Intersections (A & B).
 * Necessary because an event might have multiple backlinks (e.g. Origin and Destination),
 * and we need to merge the transitive keys of BOTH branches.
 */
type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
	k: infer I
) => void
	? I
	: never
/** * 1. TYPE UTILITIES
 */

// /**
//  * RECURSIVE NESTED TRANSITIVE CLOSURE
//  * Transforms flat backlinks into a nested tree of Branded IDs.
//  */
// export type GetNestedTransitive<
//   Events extends Record<string, { backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>> }>,
//   Tag extends string
// > = Tag extends keyof Events
//   ? Pretty<{
//       [K in keyof Events[Tag]["backlinks"]]: Events[Tag]["backlinks"][K] extends readonly string[]
//         ? // Polymorphic case: Union of nested results
//           GetNestedTransitive<Events, Events[Tag]["backlinks"][K][number]> | EventIdBrand<Events[Tag]["backlinks"][K][number]>
//         : // Standard case: The nested parent + the ID itself
//           GetNestedTransitive<Events, Events[Tag]["backlinks"][K] & string> & EventIdBrand<Events[Tag]["backlinks"][K] & string>
//     }>
//   : {};
/**
 * A Node in the Causal Graph.
 * Holds the specific Event ID and a nested map of its parents.
 */
export type CausalNode<IdType extends string, ParentTree> = {
	readonly id: EventIdBrand<IdType>
	readonly backlinks: ParentTree
}

/**
 * RECURSIVE NESTED TRANSITIVE CLOSURE
 * Transforms flat backlink definitions into a deep tree of CausalNodes.
 */
export type GetNestedTransitive<
	Events extends Record<
		string,
		{
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
		}
	>,
	Tag extends string,
> = Tag extends keyof Events
	? Pretty<{
			[K in keyof Events[Tag]["backlinks"]]: Events[Tag]["backlinks"][K] extends readonly string[]
				? // Polymorphic: Union of nodes for each possible event type
					{
						[K2 in Events[Tag]["backlinks"][K][number]]: CausalNode<
							K2,
							GetNestedTransitive<Events, K2>
						>
					}[Events[Tag]["backlinks"][K][number]]
				: // Standard: Single node type
					CausalNode<
						Events[Tag]["backlinks"][K] & string,
						GetNestedTransitive<Events, Events[Tag]["backlinks"][K] & string>
					>
		}>
	: {}
/**
 * A group's history grade: how much meaning its history carries, so how fine
 * its event vocabulary must be.
 * - `CHRONICLE`: the history is the domain (the world, the field). One named
 *   act per meaning; never a generic edit.
 * - `VERSIONED`: the subject is published as versions others pin; a draft may
 *   be edited until it is published.
 * - `CHANGELOG`: configuration, latest wins; the history is an audit trail, so
 *   a coarse `*Updated` is acceptable.
 */
export type HistoryGrade = "CHRONICLE" | "VERSIONED" | "CHANGELOG"

export type GroupMetadata = {
	readonly label: string
	readonly description: string
	readonly grade?: HistoryGrade
}

/**
 * A step in a commutativity path.
 *
 * Plain string: follow this backlink key. On a union backlink it lands on
 * whichever member the event links (the typed builder allows that only as the
 * LAST step — the next key is unknown until the branch is).
 * `{ key, narrow }`: follow this union backlink key, but only apply
 * the rule when the resolved event has tag matching `narrow`.
 * If the variant doesn't match, the rule is skipped.
 */
export type PathStep = string | { readonly key: string; readonly narrow: string }

/**
 * A structural commutativity rule — two backlink paths that must
 * resolve to the same ancestor event for the event to be semantically coherent.
 *
 * Explicit form: `{ pathA, pathB }` — walk each path from the event's backlinks
 * (added backlinks included, as `addBacklink` derives them) and verify they
 * reach the same event id. Ids are content-addressed and unique across tags, so
 * two paths ending on the same union backlink agree only on the same branch.
 * The rule is skipped when either path does not resolve: an optional backlink
 * on the way is absent, or a `narrow` step meets another variant.
 *
 * Shorthand form: `{ convergesTo, via }` — for large union backlinks where
 * explicit path enumeration is infeasible. From each `via` backlink, collect
 * the events of tag `convergesTo` in its causal past (the linked event itself
 * included). The two sets must share an event; the rule is skipped when a
 * `via` backlink is absent or either set is empty.
 *
 * Use `CommutesOption` with the typed `PathBuilder` callback for compile-time
 * validation of path steps against the schema graph. Raw arrays are still
 * accepted for backward compatibility.
 */
export type CommutativityRule =
	| {
			readonly pathA: ReadonlyArray<PathStep>
			readonly pathB: ReadonlyArray<PathStep>
	  }
	| {
			readonly convergesTo: string
			readonly via: readonly [string, string]
	  }

/**
 * Terminal value produced by the path builder. Carries the recorded
 * path steps at runtime.
 *
 * The phantom type parameter `ResolvedTag` tracks which event tag — or, for
 * a path ending on an un-narrowed union backlink, which union of tags — this
 * path points at. It is invariant, so `rule()` accepts only paths that
 * resolve to exactly the same tag or the same union.
 */
declare const PathTerminalSymbol: unique symbol
declare const PathTerminalTag: unique symbol
export type PathTerminal<ResolvedTag extends string = string> = AnyPathTerminal & {
	readonly [PathTerminalTag]: (tag: ResolvedTag) => ResolvedTag
}

/** A path terminal with its resolved tag erased. */
export type AnyPathTerminal = {
	readonly [PathTerminalSymbol]: true
	readonly __steps: ReadonlyArray<PathStep>
}

/** Increment helper for depth limiting (0→1→2→...→10). */
type Increment<N extends number> = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10][N]

/** IsUnion<"A" | "B"> = true, IsUnion<"A"> = false */
type IsUnion<T, U = T> = T extends U ? ([U] extends [T] ? false : true) : never

type PathEvents = Record<
	string,
	{
		backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
	}
>

/**
 * A union backlink step: `.narrow()` picks one variant and continues the
 * builder chain; un-narrowed, it is a terminal resolving to the union, and
 * nothing can follow it.
 */
type UnionStep<Events extends PathEvents, Targets extends string, Depth extends number> = {
	readonly narrow: <T extends Targets>(tag: T) => PathBuilder<Events, T, Depth>
} & PathTerminal<Targets>

/**
 * Recursive path builder type. Each property corresponds to a backlink
 * key on the current event tag. Accessing a property "follows" the
 * backlink and returns a new builder for the target event's backlinks.
 *
 * For union backlinks (an array target, or an optional union added by
 * `addBacklink`), the property returns a `UnionStep`.
 *
 * Every level extends PathTerminal so the chain can stop anywhere.
 * Depth is limited to 10 to avoid infinite type instantiation.
 */
export type PathBuilder<
	Events extends PathEvents,
	Tag extends string,
	Depth extends number = 0,
> = Depth extends 10
	? PathTerminal<Tag>
	: Tag extends keyof Events
		? {
				readonly [K in keyof Events[Tag]["backlinks"] &
					string]: Events[Tag]["backlinks"][K] extends OptionalBacklink<infer Target extends string>
					? IsUnion<Target> extends true
						? UnionStep<Events, Target, Increment<Depth>>
						: PathBuilder<Events, Target, Increment<Depth>>
					: Events[Tag]["backlinks"][K] extends readonly string[]
						? UnionStep<Events, Events[Tag]["backlinks"][K][number] & string, Increment<Depth>>
						: PathBuilder<Events, Events[Tag]["backlinks"][K] & string, Increment<Depth>>
			} & PathTerminal<Tag>
		: PathTerminal<Tag>

/**
 * A typed commutativity rule produced by the path builder.
 * Both paths must resolve to the same event tag — enforced by the
 * shared `ResolvedTag` phantom type on `PathTerminal`.
 */
export type TypedCommutativityRule<ResolvedTag extends string = string> = {
	readonly pathA: PathTerminal<ResolvedTag>
	readonly pathB: PathTerminal<ResolvedTag>
}

/** A typed rule with its resolved tag erased — what a `commutes` callback returns. */
export type AnyTypedCommutativityRule = {
	readonly pathA: AnyPathTerminal
	readonly pathB: AnyPathTerminal
}

/**
 * Type for the `opt` callback parameter in the backlinks callback form.
 * Constrains to registered event tags for autocomplete and type safety.
 */
type OptFn<RegisteredEvents> = <T extends keyof RegisteredEvents & string>(
	tag: T
) => OptionalBacklink<T>

/**
 * Helper function passed to `commutes` callbacks. Infers the resolved
 * tag from `pathA` and constrains `pathB` to the same tag, guaranteeing
 * both sides of a commutativity rule converge to the same event type.
 *
 * @example
 * ```typescript
 * commutes: (path, rule) => [
 *   rule(path.origin.network, path.destination.network),          // OK — both end at "Network"
 *   rule(path.origin.network, path.destination),                  // Error — "Terminal" ≠ "Network"
 * ]
 * ```
 *
 * **Union backlinks:** two paths that end on the same union backlink type
 * (e.g. both reach `direction: ["RouteDocumented", "RouteReturnDirectionDocumented"]`)
 * compare without `.narrow()`: `rule(path.a.direction, path.b.direction)`.
 * The store compares the linked event ids, so different branches are a
 * violation. A union never compares with another union or with one of its
 * members. To compare something reached THROUGH a branch, `.narrow()` both
 * sides per variant.
 */
export type RuleFn = <T extends string>(
	pathA: PathTerminal<T>,
	pathB: PathTerminal<NoInfer<T>>
) => TypedCommutativityRule<T>

/**
 * The commutes option: either raw arrays (backward compat) or
 * a callback receiving a typed PathBuilder and a `rule` helper.
 */
export type CommutesOption<Events extends PathEvents, Tag extends string> =
	| ReadonlyArray<CommutativityRule>
	| ((
			path: PathBuilder<Events, Tag>,
			rule: RuleFn
	  ) => ReadonlyArray<AnyTypedCommutativityRule | CommutativityRule>)

/**
 * Runtime implementation of `RuleFn` — constructs a TypedCommutativityRule
 * from two PathTerminal values. At runtime these are just Proxy objects;
 * the type-level constraint does the real work.
 */
const makeRule: RuleFn = (pathA, pathB) => ({ pathA, pathB })

/**
 * Rules as stored on a definition: a callback is invoked with a path builder
 * and its PathTerminals reduced to PathStep arrays.
 */
const resolveCommutes = (
	// Any registry's `CommutesOption`; its shape is checked below.
	rawCommutes: unknown
): ReadonlyArray<CommutativityRule> => {
	if (rawCommutes === undefined) return []
	if (Array.isArray(rawCommutes)) return rawCommutes as ReadonlyArray<CommutativityRule>
	const builder = createPathBuilder()
	const rules = (rawCommutes as Function)(builder, makeRule)
	return (rules as ReadonlyArray<AnyTypedCommutativityRule | CommutativityRule>).map(
		(rule): CommutativityRule => {
			if ("convergesTo" in rule) return rule as CommutativityRule
			if (PATH_BUILDER_BRAND in rule.pathA) {
				return {
					pathA: extractPathSteps((rule as AnyTypedCommutativityRule).pathA),
					pathB: extractPathSteps((rule as AnyTypedCommutativityRule).pathB),
				}
			}
			return rule as CommutativityRule
		}
	)
}

/**
 * Creates a runtime path builder using ES Proxy.
 * Each property access records the step name. .narrow(tag) records
 * a { key, narrow } step.
 */
export function createPathBuilder(): AnyPathTerminal {
	return _createPathBuilderProxy([])
}

const PATH_BUILDER_BRAND = Symbol.for("PathBuilder")

// TS limitation: a Proxy fakes every property (including PathBuilder's
// per-event-tag keys and AnyPathTerminal's own `[PathTerminalSymbol]`) at
// runtime through its `get`/`has` traps; `target` itself carries neither, so
// typing this function's return as `AnyPathTerminal` fails to compile.
// Confirmed by removing the cast: tsgo TS2741, "Property '[PathTerminalSymbol]'
// is missing in type '{ [PATH_BUILDER_BRAND]: boolean; __steps: PathStep[]; }'
// but required in type 'AnyPathTerminal'." Same runtime-type-erasure
// reasoning as `makeGhost`'s own Proxy internals (`GraphNode.ts`).
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see comment above
function _createPathBuilderProxy(steps: PathStep[]): any {
	const target = {
		[PATH_BUILDER_BRAND]: true,
		__steps: steps,
	}
	return new Proxy(target, {
		get(t, prop: string | symbol) {
			if (prop === PATH_BUILDER_BRAND) return true
			if (prop === "__steps") return steps
			if (typeof prop === "symbol") return undefined
			if (prop === "narrow") {
				return (tag: string) => {
					// .narrow() is called on a union property node.
					// The union key was the last step pushed — pop it and
					// re-push as { key, narrow }.
					const key = steps[steps.length - 1]
					if (typeof key === "string") {
						return _createPathBuilderProxy([...steps.slice(0, -1), { key, narrow: tag }])
					}
					return _createPathBuilderProxy(steps)
				}
			}
			return _createPathBuilderProxy([...steps, prop])
		},
		has(t, prop) {
			if (prop === PATH_BUILDER_BRAND) return true
			if (prop === "__steps") return true
			return false
		},
	})
}

/**
 * Extract the recorded path steps from a PathTerminal value.
 */
export function extractPathSteps(terminal: AnyPathTerminal): ReadonlyArray<PathStep> {
	return terminal.__steps ?? []
}

/**
 * Adds (or overwrites) one entry on a record, keyed by `key`, and returns the
 * exact type `R` the caller's method declares as its return type.
 *
 * TS limitation: a computed property key typed by a generic (`{ [key]:
 * value }` with `key: string`) widens to an index signature (`{ [x: string]:
 * V }`), never the mapped-over-one-key type (`{ [K in Tag]: V }`) every
 * `EventRegistry` mutator method declares as its return type, so the object
 * literal itself never typechecks against it. Confirmed by removing the
 * cast: tsgo TS2322, "Type '... { [x: string]: V } ...' is not assignable to
 * type '... { [K in Tag]: V } ...'". Each mutator also carries its own gap
 * between this internal literal and its public return shape — `.add()`'s
 * runtime object also carries `commutes` bookkeeping the per-event type
 * never declares, and its `group`/`description` are typed required in the
 * return shape (every real caller supplies them) though the input type
 * allows omitting them; `.addBacklink()`/`.addRules()` similarly carry
 * `backlinkMigrations`/`commutes` fields the record type doesn't model. None
 * of that changes what a caller may pass in or read back — it is this one
 * assertion, reviewed once here instead of once per mutator, from the
 * literal actually built to the shape the mutator promises.
 */
function withEntry<T, R>(record: T, key: string, value: unknown): R {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see doc comment: TS2322 computed-key widening
	return { ...record, [key]: value } as any
}

export class EventRegistry<
	Groups extends Record<string, GroupMetadata> = Record<string, GroupMetadata>,
	RegisteredEvents extends Record<
		string,
		{
			tag: string
			payload: SchemaNoContext
			currentPayload?: Schema.Struct<Schema.Struct.Fields>
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
			// group: keyof Groups;
			description: string // New: Event-level documentation
			// Bookkeeping the per-call mutator return types don't model (every
			// `.add`/`.addBacklink`/`.addRules`/`.deprecate` definition carries
			// some of these at runtime; declaring them here as optional lets
			// readers access them without a cast).
			commutes?: ReadonlyArray<CommutativityRule>
			backlinkMigrations?: ReadonlyArray<BacklinkMigrationSpec>
			deprecation?: DeprecationInfo
		}
	> = Record<
		string,
		{
			tag: string
			payload: SchemaNoContext
			currentPayload?: Schema.Struct<Schema.Struct.Fields>
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
			// group: keyof Groups;
			description: string // New: Event-level documentation
			commutes?: ReadonlyArray<CommutativityRule>
			backlinkMigrations?: ReadonlyArray<BacklinkMigrationSpec>
			deprecation?: DeprecationInfo
		}
	>,
> {
	constructor(
		readonly groups: Groups = {} as Groups,
		readonly events: RegisteredEvents = {} as RegisteredEvents,
		// NEW: The schema graph where nodes are tags and edges are backlink keys
		readonly schemaGraph: Graph.Graph<string, string> = Graph.directed<string, string>()
	) {}

	defineGroups<const G extends Record<string, GroupMetadata>>(groups: G): EventRegistry<G, {}> {
		return new EventRegistry(groups, {})
	}

	add<
		Tag extends string,
		Payload extends Schema.Struct<Schema.Struct.Fields>,
		Links extends Record<
			string,
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[]
			| OptionalBacklink<keyof RegisteredEvents & string>
		>,
		GroupName extends keyof Groups & string,
	>(
		tag: Tag,
		options: {
			group?: GroupName
			description?: string
			payload: Payload
			// The plain form forbids optional markers (they come from `opt`): its
			// values are strings or arrays, and `Links`' constraint already makes
			// them registered tags. Intersecting with the tag union itself instead
			// would cross the two tag unions (n² members), and TypeScript refuses
			// past 100,000 (TS2590): it broke at 317 tags (2026-11-29).
			backlinks:
				| (Links & Record<string, string | readonly string[]>)
				| ((opt: OptFn<RegisteredEvents>) => Links)
			commutes?: CommutesOption<
				RegisteredEvents & {
					[K in Tag]: {
						tag: Tag
						payload: Payload
						backlinks: Links
						group: GroupName
						description: string
					}
				},
				Tag
			>
		}
	): EventRegistry<
		Groups,
		RegisteredEvents & {
			[K in Tag]: {
				tag: Tag
				payload: Payload
				currentPayload: Payload
				backlinks: Links
				group: GroupName
				description: string
			}
		}
	> {
		// Resolve backlinks — plain record or callback
		const resolvedBacklinks: Links =
			typeof options.backlinks === "function" ? options.backlinks(mkOptional) : options.backlinks

		// 1. Begin mutation to update the schema graph
		const transaction = Graph.beginMutation(this.schemaGraph)

		// 2. Add the current event as a node (Value is the tag string)
		const nodeIndex = Graph.addNode(transaction, tag)

		// 3. Add edges for each backlink
		for (const [linkKey, targetTags] of Object.entries(resolvedBacklinks)) {
			for (const targetTag of backlinkTargets(targetTags)) {
				const targetIndex = this.findNodeIndexByTag(targetTag)
				if (targetIndex !== undefined) {
					Graph.addEdge(transaction, nodeIndex, targetIndex, linkKey)
				}
			}
		}
		const resolvedCommutes = resolveCommutes(options.commutes)

		return new EventRegistry(
			this.groups,
			withEntry<
				RegisteredEvents,
				RegisteredEvents & {
					[K in Tag]: {
						tag: Tag
						payload: Payload
						currentPayload: Payload
						backlinks: Links
						group: GroupName
						description: string
					}
				}
			>(this.events, tag, {
				tag,
				group: options.group,
				description: options.description,
				payload: options.payload,
				currentPayload: options.payload,
				backlinks: resolvedBacklinks,
				commutes: resolvedCommutes,
			}),
			Graph.endMutation(transaction)
		)
	}

	/**
	 * Appends a payload revision to an existing event's revision chain.
	 *
	 * The type parameter `RegisteredEvents` updates to reflect the new payload type.
	 *
	 * At runtime the event's `payload` becomes a read schema:
	 * `Union(newPayload, previous → upcast)`, where `previous` is the event's
	 * read schema before this revision. The Postgres, Memory and KV stores decode
	 * stored rows with `events[tag].payload`, so payloads persisted in an older
	 * shape decode through `upcast` into the new shape (in memory — rows are
	 * never rewritten), while current-shape payloads decode and encode unchanged
	 * (the first union member matches first). Encoding back to a previous shape
	 * is forbidden. The Sqlite (mobile) store does NOT decode: its nodes carry
	 * the raw stored payload, so mobile readers of a revised event must decode
	 * it themselves with `registry.events[tag].payload`.
	 *
	 * The previous-shape branch only accepts input that genuinely has the
	 * previous shape: raw input carrying any key the revision adds (new fields
	 * minus the prior `currentPayload` fields) is rejected there, so an invalid
	 * current-shape payload fails to decode instead of silently upcasting. A
	 * revision that adds no keys (a pure type change) has no such guard — any
	 * input the first member rejects is tried against the previous shape.
	 * A revision that adds only optional fields never upcasts: old rows already
	 * match the first member.
	 *
	 * The revised `payload` is typed as `Schema<Type<New>, unknown>`
	 * — not a Struct — so `.fields` / `.ast` introspection on it fails to
	 * compile. `currentPayload` holds the plain new Struct: use it for the write
	 * shape (decoding writer inputs, reading `.fields`, walking the AST). Use
	 * `payload` only to read stored rows. A decoded old row re-encodes in the NEW
	 * shape, so it no longer hashes to its id: to transmit or re-hash an existing
	 * event use the node's `encodedPayload` (the stored bytes) instead.
	 *
	 * Revisions compose: revising twice chains the upcasts, since the second
	 * revision's `previous` is the first revision's read schema.
	 *
	 * This method is append-only — old revisions are never deleted.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .add("ProjectCreated", {
	 *     payload: S.Struct({ name: S.NonEmptyString }),
	 *     backlinks: { organizationCreation: "OrganizationCreated" }
	 *   })
	 *   .revisePayload("ProjectCreated", {
	 *     payload: S.Struct({ name: S.NonEmptyString, description: S.String }),
	 *     upcast: (old) => ({ ...old, description: "" })
	 *   })
	 * ```
	 */
	revisePayload<
		Tag extends keyof RegisteredEvents & string,
		NewPayload extends Schema.Struct<Schema.Struct.Fields>,
	>(
		tag: Tag,
		options: {
			payload: NewPayload
			upcast: (
				old: Schema.Schema.Type<RegisteredEvents[Tag]["payload"]>
			) => Schema.Schema.Type<NewPayload>
		}
	): EventRegistry<
		Groups,
		Omit<RegisteredEvents, Tag> & {
			[K in Tag]: Omit<RegisteredEvents[Tag], "payload" | "currentPayload"> & {
				payload: Schema.Codec<
					Schema.Schema.Type<NewPayload>,
					// The previous-shape branch decodes from raw input.
					unknown
				>
				currentPayload: NewPayload
			}
		}
	> {
		const previous: SchemaNoContext = this.events[tag].payload
		const priorFields: Readonly<Record<string, unknown>> =
			this.events[tag].currentPayload?.fields ?? {}
		const addedKeys = Object.keys(options.payload.fields).filter(
			(key) => !Predicate.hasProperty(priorFields, key)
		)
		const hasAddedKey = (input: unknown): boolean =>
			addedKeys.some((key) => Predicate.hasProperty(input, key))
		const currentShape = S.toType(options.payload)
		const decodePrevious = S.decodeUnknownEffect(previous)
		const upcastMember = S.Unknown.pipe(
			S.decodeTo(currentShape, {
				decode: SchemaGetter.transformEffect((input: unknown) =>
					hasAddedKey(input)
						? Effect.fail(
								new SchemaIssue.InvalidValue(
									{
										message: `not a previous payload shape: has a key added by the revision (${addedKeys.join(", ")})`,
									},
									input
								)
							)
						: decodePrevious(input).pipe(
								Effect.mapError((error) => error.issue),
								Effect.map((old) =>
									options.upcast(old as Schema.Schema.Type<RegisteredEvents[Tag]["payload"]>)
								)
							)
				),
				// Writers always encode the current shape (the first union member
				// matches first); encoding back to a previous shape is never needed.
				encode: SchemaGetter.transformEffect(
					(value: NewPayload["Type"]): Effect.Effect<unknown, SchemaIssue.Issue> =>
						Effect.fail(
							new SchemaIssue.Forbidden({ message: "previous payload shapes are read-only" }, value)
						)
				),
			})
		)
		const readSchema = S.Union([options.payload, upcastMember])
		return new EventRegistry(
			this.groups,
			withEntry<
				RegisteredEvents,
				Omit<RegisteredEvents, Tag> & {
					[K in Tag]: Omit<RegisteredEvents[Tag], "payload" | "currentPayload"> & {
						payload: Schema.Codec<Schema.Schema.Type<NewPayload>, unknown>
						currentPayload: NewPayload
					}
				}
			>(this.events, tag, {
				...this.events[tag],
				payload: readSchema,
				currentPayload: options.payload,
			}),
			this.schemaGraph
		)
	}

	/**
	 * Adds a single backlink to an existing event definition.
	 *
	 * Events written from now on carry the key (the type level requires it for
	 * `required: true`). Events stored BEFORE — whose bytes and content-addressed
	 * ids can never change — get it at read time from `migrate`, in every store:
	 * `immediateBacklinkIds` and the ghost `backlinks` present it as if stored,
	 * while `encodedBacklinks` keeps the stored record for re-hashing and sync.
	 *
	 * `migrate` sees ONLY the event's causal past: a {@link ClosureNodeSingle}
	 * whose `backlinks` follow the event's own backlinks, ancestor to ancestor.
	 * Its environment is empty — no `EventStoreReader`, no other service — so it
	 * cannot look sideways, and every replica holding the event (which always
	 * holds its closure) derives the same backlink. It never writes. The result
	 * is checked at read time: it must be an event of `target` (of one of its
	 * members, for a union) in the event's causal past, or the read fails.
	 *
	 * `target` is one tag or a readonly array of tags. An array adds a union
	 * backlink, exactly like an array in `.add` (`.narrow()` in path builders,
	 * polymorphic ghosts); `migrate` returns an id branded as any member, and
	 * the store reads which member it is from the event it names.
	 *
	 * - `required: true` — `migrate` returns the id for every pre-existing event.
	 *   Consumers get `GhostNode`; writers must supply the key.
	 * - `required: false` (default) — `migrate` returns `Option`; `none` leaves
	 *   the backlink absent. Consumers get `Effect<Option<GhostNode>>`.
	 *
	 * Migrations of one tag run in registration order: a later `migrate` sees
	 * the keys derived by earlier ones.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .add("OnboardSurveyStarted", {
	 *     payload: S.Struct({}),
	 *     backlinks: { tripAddition: "TripDocumented" }
	 *   })
	 *   .addBacklink("OnboardSurveyStarted", {
	 *     key: "network",
	 *     target: "NetworkCreated",
	 *     required: true,
	 *     // The trip's network: reached through the event's own backlinks.
	 *     migrate: (event) =>
	 *       event.backlinks.tripAddition.pipe(
	 *         Effect.map((trip) => trip.immediateBacklinkIds.network)
	 *       ),
	 *   })
	 * ```
	 */
	addBacklink<
		Tag extends keyof RegisteredEvents & string,
		Key extends string,
		const Target extends
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[],
		Req extends boolean = false,
	>(
		tag: Tag,
		options: {
			key: Key
			target: Target
			required?: Req
			migrate: (event: ClosureNodeSingle<RegisteredEvents, Tag>) => Effect.Effect<
				Req extends true
					? DistributedEventIdBrand<BacklinkTargetTags<Target>>
					: Option.Option<DistributedEventIdBrand<BacklinkTargetTags<Target>>>,
				unknown,
				// Closure-only: no services. Following `event.backlinks` needs none.
				never
			>
		}
	): EventRegistry<
		Groups,
		// An intersection, not `Omit<…> & …`: adding a key only adds to the
		// definition (`backlinks` intersects to old & new), and intersections
		// stay flat where each `Omit` nests the registry type a level deeper.
		RegisteredEvents & {
			[K in Tag]: {
				backlinks: {
					[K2 in Key]: Req extends true ? Target : OptionalBacklink<BacklinkTargetTags<Target>>
				}
			}
		}
	> {
		const targets = backlinkTargets(options.target)
		const updatedBacklinks = {
			...this.events[tag].backlinks,
			[options.key]:
				options.required === true ? options.target : mkOptional<string>(options.target),
		}

		// Update the schema graph
		const transaction = Graph.beginMutation(this.schemaGraph)
		const nodeIndex = this.findNodeIndexByTag(tag)
		if (nodeIndex !== undefined) {
			targets.forEach((target) => {
				const targetIndex = this.findNodeIndexByTag(target)
				if (targetIndex !== undefined) {
					Graph.addEdge(transaction, nodeIndex, targetIndex, options.key)
				}
			})
		}

		const spec: BacklinkMigrationSpec = {
			key: options.key,
			targets,
			required: options.required === true,
			migrate: options.migrate as BacklinkMigrationSpec["migrate"],
		}
		const previousMigrations: ReadonlyArray<BacklinkMigrationSpec> =
			this.events[tag].backlinkMigrations ?? []

		return new EventRegistry(
			this.groups,
			withEntry<
				RegisteredEvents,
				RegisteredEvents & {
					[K in Tag]: {
						backlinks: {
							[K2 in Key]: Req extends true ? Target : OptionalBacklink<BacklinkTargetTags<Target>>
						}
					}
				}
			>(this.events, tag, {
				...this.events[tag],
				backlinks: updatedBacklinks,
				backlinkMigrations: [...previousMigrations, spec],
			}),
			Graph.endMutation(transaction)
		)
	}

	/**
	 * Adds commutativity rules to an existing event.
	 *
	 * Rules are checked when an event is appended, never against stored events,
	 * so they can be added at any time. Use this for rules over keys that
	 * `addBacklink` added — `.add`'s path builder cannot see them, since they
	 * are registered later. Events appended from now on must satisfy them;
	 * stored events are not rechecked. The registry type is unchanged.
	 *
	 * @example
	 * ```typescript
	 * registry
	 *   .addBacklink("SessionScheduled", { key: "terminal", target: "Terminal", required: true, migrate })
	 *   .addRules("SessionScheduled", (path, rule) => [
	 *     rule(path.route.originTerminal, path.terminal),
	 *   ])
	 * ```
	 */
	addRules<Tag extends keyof RegisteredEvents & string>(
		tag: Tag,
		commutes: CommutesOption<RegisteredEvents, Tag>
	): EventRegistry<Groups, RegisteredEvents> {
		const previous: ReadonlyArray<CommutativityRule> = this.events[tag].commutes ?? []
		return new EventRegistry(
			this.groups,
			withEntry<RegisteredEvents, RegisteredEvents>(this.events, tag, {
				...this.events[tag],
				commutes: [...previous, ...resolveCommutes(commutes)],
			}),
			this.schemaGraph
		)
	}

	/**
	 * Retires an event: it can no longer be emitted, but stays readable.
	 *
	 * - Type level: the tag drops out of `EmittableTag`, so `DraftEventChain`'s
	 *   `add` / `addWithRef` and a command's `.emits([...])` reject it.
	 * - Runtime: every store's `append` fails with `DeprecatedEventEmitted`
	 *   for a chain containing it. Replicated events (`insertReplicatedEvent`)
	 *   are still accepted — an offline device running an older build may
	 *   hold some — and stored ones decode, query and subscribe as before.
	 * - Metadata: `registry.events[tag].deprecation` (`reason`,
	 *   `supersededBy`) for documentation.
	 *
	 * @example
	 * ```typescript
	 * registry.deprecate("RouteCoverageTargetSet_v1", {
	 *   reason: "superseded by coverage assertions and the solver",
	 *   supersededBy: ["RouteCoverageAsserted_v1"],
	 * })
	 * ```
	 */
	deprecate<
		Tag extends keyof RegisteredEvents & string,
		const SupersededBy extends keyof RegisteredEvents & string = never,
	>(
		tag: Tag,
		options: {
			readonly reason: string
			readonly supersededBy?: ReadonlyArray<SupersededBy>
		}
	): EventRegistry<
		Groups,
		// An intersection, as for `addBacklink`: deprecation only adds a key.
		RegisteredEvents & {
			[K in Tag]: {
				readonly deprecation: DeprecationInfo<SupersededBy>
			}
		}
	> {
		const deprecation: DeprecationInfo<SupersededBy> = {
			reason: options.reason,
			supersededBy: options.supersededBy ?? [],
		}
		return new EventRegistry(
			this.groups,
			withEntry<
				RegisteredEvents,
				RegisteredEvents & { [K in Tag]: { readonly deprecation: DeprecationInfo<SupersededBy> } }
			>(this.events, tag, { ...this.events[tag], deprecation }),
			this.schemaGraph
		)
	}

	/**
	 * Seals the registry, preventing further structural modifications.
	 *
	 * Returns the same registry instance with a narrowed type that removes
	 * mutation methods (`.add()`, `.revisePayload()`, `.addBacklink()`, `.deprecate()`,
	 * `.defineGroups()`). The sealed registry can still be queried — `.eventId()`,
	 * `.liveEventNode()`, `.schemaGraph`, `.events` all remain available.
	 *
	 * Downstream consumers (`CommandRegistry`, `DraftEventChain`, store clients)
	 * accept `EventRegistry` which `SealedEventRegistry` extends, so sealed
	 * registries work everywhere unsealeded ones do.
	 *
	 * @example
	 * ```typescript
	 * const sealed = registry
	 *   .add("ProjectCreated", { ... })
	 *   .add("TaskAdded", { ... })
	 *   .seal()
	 *
	 * sealed.add(...)           // Type error: Property 'add' does not exist
	 * sealed.eventId("TaskAdded")  // OK
	 * ```
	 */
	seal(): SealedEventRegistry<Groups, RegisteredEvents> {
		return this
	}

	/**
	 * Internal helper to find a node index in the current graph by its tag value
	 */
	private findNodeIndexByTag(tag: string): Graph.NodeIndex | undefined {
		return Option.getOrUndefined(Graph.findNode(this.schemaGraph, (value) => value === tag))
	}

	// TODO: Add a lightweight `eventIdBrand(tag)` variant that returns
	// `EventIdString.pipe(S.brand(tag))` — same branded type, no async filterEffect.
	// Use it in display/state schemas where EventStore is not in context
	// (e.g., effect-machine state schemas decoded on daemon fibers).
	// Keep `eventId(tag)` for command input schemas where validation matters.

	/**
	 * Creates a Schema with Async DI and OpenTelemetry Instrumentation.
	 * Requires EventStore in the Effect context for validation.
	 *
	 * Event IDs are content-addressed (multibase base32). This builds on the
	 * UNbranded `EventIdString` so the output is a single tag brand
	 * (`EventIdBrand<Tag>`), not a double `Brand<"EventId"> & Brand<Tag>`. For
	 * schemas that don't need store validation (display types, machine state
	 * schemas), use `EventIdString.pipe(S.brand(tag))` directly instead.
	 */
	eventId<Tag extends keyof RegisteredEvents & string>(tag: Tag) {
		return EventIdString.pipe(
			// v4 checks the brand key is a single literal; a generic `Tag` cannot prove it.
			S.brand<Tag>(tag as never),
			S.decode({
				encode: SchemaGetter.passthrough(),
				decode: SchemaGetter.checkEffect((id: EventIdBrand<Tag>) =>
					Effect.gen(function* () {
						const store = yield* EventStoreReader

						// Perform the lookup with a trace span
						const eventNode = yield* store.getById(id)

						const isValid = eventNode !== undefined && eventNode.tag === tag

						// // Log the validation result within the trace
						// if (!isValid) {
						// 	yield* Effect.annotateLogs({
						// 		reason: eventNode ? "Tag mismatch" : "Not found",
						// 		expectedTag: tag,
						// 		actualTag: eventNode?.tag,
						// 	})
						// }

						return isValid
					}).pipe(
						// INSTRUMENTATION: Wrap the entire check in a span
						Effect.withSpan("CommandRegistry.validateEventId", {
							attributes: {
								"event.tag": tag,
								"event.id": id,
								"domain.entity": tag.replace(/Created_v\d+/, ""),
							},
						}),
						// Resilience: If the store fails, log the error and fail validation
						Effect.catchCause((cause) =>
							Effect.gen(function* () {
								yield* Effect.logError("EventId validation infrastructure failure", cause)
								return false
							})
						)
					)
				),
			}),
			S.annotate({
				message: `Referenced ${tag} ID does not exist in the Event Store`,
				identifier: `ExistsInStore(${tag})`,
			})
		)
	}

	/**
	 * Creates a Schema that validates a content-addressed event ID and returns the
	 * complete LiveEventNode. Unlike `eventId()` which returns a branded ID, this
	 * returns the full event data.
	 */
	liveEventNode<Tag extends keyof RegisteredEvents & string>(tag: Tag) {
		// A placeholder codec that carries the target `Type` for `decodeTo`
		// below; the guard is never run — `decode` replaces it entirely with
		// the store lookup, and `encode` never produces a value this guard
		// would need to check.
		const node = S.declare((_u: unknown): _u is LiveEventNodeSingle<EventRegistry, Tag> => true)
		return EventIdString.pipe(
			S.decodeTo<typeof node, typeof EventIdString, EventStoreReader, never>(node, {
				decode: SchemaGetter.transformEffect((id: string) =>
					Effect.gen(function* () {
						const store = yield* EventStoreReader

						// Perform the lookup with a trace span
						const eventNode = yield* store.getById(id)

						if (eventNode === undefined) {
							return yield* Effect.fail(
								new SchemaIssue.InvalidValue(
									{ message: `Event with ID ${id} not found in Event Store` },
									id
								)
							)
						}

						if (eventNode.tag !== tag) {
							return yield* Effect.fail(
								new SchemaIssue.InvalidValue(
									{ message: `Event ${id} has tag ${eventNode.tag}, expected ${tag}` },
									id
								)
							)
						}

						return eventNode as LiveEventNodeSingle<EventRegistry, Tag>
					}).pipe(
						// INSTRUMENTATION: Wrap the entire check in a span
						Effect.withSpan("EventRegistry.fetchLiveEventNode", {
							attributes: {
								"event.tag": tag,
								"event.id": id,
								"domain.entity": tag.replace(/Created_v\d+/, ""),
							},
						}),
						// Resilience: If the store fails, log the error and fail with a SchemaError
						Effect.catchCause((cause) =>
							Effect.gen(function* () {
								yield* Effect.logError("LiveEventNode fetch infrastructure failure", cause)
								return yield* Effect.fail(
									new SchemaIssue.InvalidValue({ message: `Failed to fetch event: ${cause}` }, id)
								)
							})
						)
					)
				),
				// node.id is a tag-branded EventIdBrand; the transform's from-type is the
				// EventId (multibase) brand. Same underlying string, different phantom.
				encode: SchemaGetter.transform(
					(node: LiveEventNodeSingle<EventRegistry, Tag>) => node.id as string
				),
			}),
			S.annotate({
				message: `Failed to load ${tag} event node from Event Store`,
				identifier: `LiveEventNode(${tag})`,
			})
		)
	}
}

/**
 * A sealed EventRegistry — the read-only surface after `.seal()`.
 *
 * Retains all query methods and properties (eventId, liveEventNode, schemaGraph,
 * events, groups) but removes mutation methods (add, revisePayload, addBacklink, deprecate,
 * defineGroups, seal).
 *
 * All downstream consumers (CommandRegistry, DraftEventChain, store clients,
 * GraphNode) use `EReg extends SealedEventRegistry` as their constraint.
 * This ensures they accept both sealed and unsealed registries (since
 * `EventRegistry` structurally satisfies `SealedEventRegistry`), while
 * `.seal()` genuinely prevents further mutation at the call site.
 */
export type SealedEventRegistry<
	Groups extends Record<string, GroupMetadata> = Record<string, GroupMetadata>,
	RegisteredEvents extends Record<
		string,
		{
			tag: string
			payload: SchemaNoContext
			currentPayload?: Schema.Struct<Schema.Struct.Fields>
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
			description: string
			commutes?: ReadonlyArray<CommutativityRule>
			backlinkMigrations?: ReadonlyArray<BacklinkMigrationSpec>
			deprecation?: DeprecationInfo
		}
	> = Record<
		string,
		{
			tag: string
			payload: SchemaNoContext
			currentPayload?: Schema.Struct<Schema.Struct.Fields>
			backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
			description: string
			commutes?: ReadonlyArray<CommutativityRule>
			backlinkMigrations?: ReadonlyArray<BacklinkMigrationSpec>
			deprecation?: DeprecationInfo
		}
	>,
> = Pick<
	EventRegistry<Groups, RegisteredEvents>,
	"groups" | "events" | "schemaGraph" | "eventId" | "liveEventNode"
>

// ============================================================================
// Deprecation
// ============================================================================

/** Why an event was retired, and what to emit instead (`EventRegistry.deprecate`). */
export interface DeprecationInfo<SupersededBy extends string = string> {
	readonly reason: string
	readonly supersededBy: ReadonlyArray<SupersededBy>
}

/**
 * The tags that may still be emitted: every registered tag except deprecated
 * ones. Writers (`DraftEventChain`, `.emits([...])`) are constrained to it;
 * readers (filters, subscriptions, decoding) use every tag.
 */
export type EmittableTag<Reg extends SealedEventRegistry> = {
	[K in keyof Reg["events"] & string]: Reg["events"][K] extends {
		readonly deprecation: DeprecationInfo
	}
		? never
		: K
}[keyof Reg["events"] & string]

/** The deprecation of `tag`, if the registry has deprecated it. */
export const deprecationOf = (
	registry: SealedEventRegistry,
	tag: string
): Option.Option<DeprecationInfo> => Option.fromUndefinedOr(registry.events[tag]?.deprecation)

/**
 * Runtime backstop for `EmittableTag`: fails with `DeprecatedEventEmitted` on
 * the first deprecated tag. Every store's `append` runs it before writing.
 */
export const ensureEmittable = (
	registry: SealedEventRegistry,
	tags: ReadonlyArray<string>
): Effect.Effect<void, DeprecatedEventEmitted> =>
	Effect.forEach(
		tags,
		(tag) =>
			Option.match(deprecationOf(registry, tag), {
				onNone: () => Effect.void,
				onSome: (deprecation) =>
					Effect.fail(
						new DeprecatedEventEmitted({
							tag,
							reason: deprecation.reason,
							supersededBy: [...deprecation.supersededBy],
						})
					),
			}),
		{ discard: true }
	)

export type RegistryEventUnion<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = {
	[K in keyof Reg["events"] & string]: {
		readonly tag: K
		readonly payload: Schema.Schema.Type<Reg["events"][K]["payload"]>
		readonly backlinks: {
			readonly [K in keyof Reg["events"][Tag]["backlinks"] &
				string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
				? EventIdBrand<Reg["events"][Tag]["backlinks"][K][number] & string>
				: EventIdBrand<Reg["events"][Tag]["backlinks"][K] & string>
		}
	}
}[keyof Reg["events"] & string]

// ============================================================================
// Reachability
// ============================================================================

/**
 * Every tag whose causal history can reach `anchor` — i.e. every kind of event
 * that could ever be a descendant of one.
 *
 * Derived from the registry's backlinks rather than listed, and that is the
 * point. A push scope like "the survey I am recording right now" wants *all*
 * the events of that survey, and a scope has to name tags — so a hand-written
 * list would go stale the moment a new observation event is added, silently
 * demoting it out of the priority tier. Deriving it means a new event tag joins
 * the scope by virtue of backlinking into the survey, which is the same fact
 * that makes it part of the survey.
 *
 * Structural reachability, not instance reachability: the result says which
 * tags *could* descend from the anchor. Whether a particular event actually
 * does is what `tracesTo` decides at query time.
 *
 * Note the direction. Backlinks point from child to parent, so this inverts
 * them: the answer is the set of tags with a path DOWN to `anchor`.
 */
export const tagsReaching = (
	registry: SealedEventRegistry,
	anchor: string
): ReadonlyArray<string> => {
	const parentsOf = (tag: string): ReadonlyArray<string> => {
		const event = registry.events[tag]
		if (event === undefined) return []
		return Object.values(event.backlinks).flatMap(backlinkTargets)
	}

	// Memoized DFS rather than a fixpoint sweep: the backlink graph is a DAG,
	// so each tag is decided once and cycles cannot arise.
	const decided = new Map<string, boolean>()
	const reaches = (tag: string, seen: ReadonlySet<string>): boolean => {
		const known = decided.get(tag)
		if (known !== undefined) return known
		if (seen.has(tag)) return false
		const next = new Set(seen).add(tag)
		const result = parentsOf(tag).some((parent) => parent === anchor || reaches(parent, next))
		decided.set(tag, result)
		return result
	}

	return Object.keys(registry.events).filter((tag) => reaches(tag, new Set()))
}
