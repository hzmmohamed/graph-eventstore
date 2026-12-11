/**
 * The commutativity path builder: the `PathBuilder` a `commutes` callback
 * walks, the rules it produces, and how they reduce to `PathStep` arrays.
 * Pure types and functions; checking rules at append is `AppendChecks.ts`.
 */
import type { OptionalBacklink } from "./EventRegistry.js"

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
 * path points at. It is neither covariant nor contravariant, so `rule()` accepts only paths that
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
export const resolveCommutes = (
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
