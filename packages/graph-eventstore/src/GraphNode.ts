import { DateTime, Duration, Effect, Metric, Option } from "effect"

import { backlinkTargets, ghostTagOf, isOptionalBacklink } from "./EventRegistry.js"
import { EventStoreReader } from "./EventStore.js"

import type {
	OptionalBacklinkKeys,
	RequiredBacklinkKeys,
	SealedEventRegistry,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
import type {
	EventNotFoundError,
	EventTagMismatchError,
	PersistedStorageError,
} from "./StoreErrors.js"
import { EventTagMismatchError as EventTagMismatchErrorValue } from "./StoreErrors.js"
import type { StoredEvent, StoredEventSingle } from "./Event.js"
import type { Brand } from "effect"

// Metrics for ghost node operations
const ghostFetchesTotal = Metric.counter("graph_eventstore_ghost_node_fetches_total")
const ghostFetchLatency = Metric.histogram("graph_eventstore_ghost_node_fetch_latency_ms", {
	boundaries: Metric.linearBoundaries({ start: 0, width: 10, count: 101 }),
	description: "Ghost node fetch latency in milliseconds",
})
export type GetGhostTransitive<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
> = {
	// Required backlinks — always a GhostNode
	readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
		? GhostNode<Reg, Reg["events"][Tag]["backlinks"][K][number] & string>
		: GhostNode<Reg, Reg["events"][Tag]["backlinks"][K] & string>
} & {
	// Optional backlinks — Effect<Option<GhostNode>>
	// Effect because GhostNode.backlinks uses a Proxy that doesn't know
	// if the backlink is present until the parent is fetched.
	// From a known event (`ghostsOf`), the known value is wrapped in Effect.succeed().
	readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: Effect.Effect<
		Option.Option<
			GhostNode<Reg, UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string>
		>,
		PersistedStorageError | EventNotFoundError,
		EventStoreReader
	>
}

/**
 * Detects whether T is a union type (has more than one member).
 * IsUnion<"A" | "B"> = true, IsUnion<"A"> = false
 */
type IsUnion<T, U = T> = T extends U ? ([U] extends [T] ? false : true) : never

/**
 * Base ghost node — always present on every ghost.
 */
interface BaseGhostNode<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> {
	readonly id: Effect.Effect<DistributedEventIdBrand<Tag>, PersistedStorageError, EventStoreReader>

	/**
	 * Recursive access to parents as Ghosts.
	 * Nests one level per backlink, ancestor to ancestor.
	 */
	readonly backlinks: GetGhostTransitive<Reg, Tag>

	/**
	 * The Sibling 'fetch': reads THIS node from the store, as plain data
	 * (a discriminated union when `Tag` is a union).
	 */
	readonly fetch: Effect.Effect<
		StoredEvent<Reg, Tag>,
		PersistedStorageError | EventNotFoundError,
		EventStoreReader
	>
}

/**
 * Additional methods available only on polymorphic ghost nodes (where Tag is a union).
 */
interface PolymorphicGhostMethods<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
> {
	/**
	 * Narrow a polymorphic ghost to a specific tag.
	 * Fetches the node and verifies the tag matches at runtime.
	 * Returns a narrowed GhostNode for continued lazy chaining.
	 *
	 * @example
	 * ```typescript
	 * const terminalId = yield* e.backlinks.assignment
	 *   .narrow("IdentificationSurveyScheduled")
	 *   .pipe(Effect.andThen(ghost => ghost.backlinks.terminal.id))
	 * ```
	 */
	readonly narrow: <T extends Tag>(
		tag: T
	) => Effect.Effect<
		GhostNode<Reg, T>,
		EventTagMismatchError | EventNotFoundError | PersistedStorageError,
		EventStoreReader
	>

	/**
	 * Exhaustively match on the tag of a polymorphic ghost.
	 * Fetches the node, discriminates by tag, and runs the matched branch.
	 * Each callback receives the {@link StoredEventSingle} narrowed to that tag.
	 *
	 * @example
	 * ```typescript
	 * const targetId = yield* e.backlinks.assignment.match({
	 *   IdentificationSurveyScheduled: (node) => Effect.succeed(node.parents.terminal),
	 *   OnboardSurveyScheduled: (node) => Effect.succeed(node.parents.trip),
	 *   // ... all branches required
	 * })
	 * ```
	 */
	readonly match: <R extends Effect.Effect<unknown, unknown, unknown>>(cases: {
		[K in Tag]: (node: StoredEventSingle<Reg, K>) => R
	}) => Effect.Effect<
		Effect.Success<R>,
		Effect.Error<R> | EventNotFoundError | PersistedStorageError,
		Effect.Services<R> | EventStoreReader
	>
}

/**
 * A ghost node in the event DAG.
 *
 * When Tag is a union (polymorphic backlink), includes `narrow` and `match`
 * methods for type-safe branching. Monomorphic ghosts have only the base
 * `id`, `backlinks`, and `fetch` members.
 */
export type GhostNode<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
> = BaseGhostNode<Reg, Tag> &
	(IsUnion<Tag> extends true ? PolymorphicGhostMethods<Reg, Tag> : unknown)

export const makeGhost = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
>(
	registry: Reg,
	tag: Tag,
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- idSource may carry any error/context types
	idSource: EventIdBrand<Tag> | Effect.Effect<EventIdBrand<Tag>, any, any>
): GhostNode<Reg, Tag> => {
	// 1. Ensure id is always an Effect
	const id: Effect.Effect<
		EventIdBrand<Tag>,
		PersistedStorageError,
		EventStoreReader
	> = Effect.isEffect(idSource) ? idSource : Effect.succeed(idSource)

	// 2. Fetch is a function that returns a pure Effect
	const fetch = Effect.gen(function* () {
		const startTime = yield* DateTime.now
		const actualId = yield* id

		yield* Effect.logDebug("Fetching ghost node", {
			ghostNodeId: actualId,
			tag,
		})

		yield* Effect.annotateCurrentSpan({
			"ghost.operation": "fetch",
			"ghost.node_id": actualId,
			"ghost.tag": tag,
		})

		const store = yield* EventStoreReader
		const node = yield* store.getById(actualId)

		const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

		yield* Effect.all([
			Metric.update(ghostFetchesTotal, 1),
			Metric.update(ghostFetchLatency, durationMs),
		])

		yield* Effect.annotateCurrentSpan({
			"ghost.fetch_duration_ms": durationMs,
			"ghost.resolved_tag": node.tag,
		})

		yield* Effect.logDebug("Ghost node fetched", {
			ghostNodeId: actualId,
			resolvedTag: node.tag,
			durationMs,
		})

		return node
	}).pipe(
		Effect.withSpan("graph_eventstore.ghost_fetch", {
			attributes: {
				"ghost.tag": tag,
			},
		})
	)

	// Parse the tag(s) this ghost represents — may be a single tag or " | "-joined union
	const tagMembers = tag.includes(" | ") ? tag.split(" | ") : [tag]

	/**
	 * Resolves the target tag for a backlink key across all tag members.
	 * When this ghost is polymorphic (union of tags), the backlink key may
	 * resolve to different targets per member — we collect and deduplicate.
	 */
	/* eslint-disable @typescript-eslint/no-explicit-any -- Proxy-based ghost graph requires runtime type erasure */
	const resolveBacklinkTarget = (key: string): string => {
		const targets = new Set<string>(
			tagMembers.flatMap((member) =>
				backlinkTargets((registry.events as any)[member]?.backlinks?.[key])
			)
		)
		if (targets.size === 0) return "any"
		return [...targets].join(" | ")
	}

	// 3. The Proxy builds the NEXT ID source by flatMapping the CURRENT fetch
	const backlinks = new Proxy({} as any, {
		get(_, key: string) {
			const targetTag = resolveBacklinkTarget(key)

			// Check if this backlink is optional in any of the tag members
			const isOpt = tagMembers.some((member) =>
				isOptionalBacklink((registry.events as any)[member]?.backlinks?.[key])
			)

			if (isOpt) {
				// Return Effect<Option<GhostNode>> — fetches parent to check presence
				return fetch.pipe(
					Effect.map((node) => {
						const backlinkId = (node.parents as any)[key]
						if (backlinkId == null) return Option.none()
						return Option.some(makeGhost(registry, targetTag as any, backlinkId as any))
					})
				)
			}

			// Required backlink — existing behavior
			const nextIdSource = fetch.pipe(Effect.map((node) => (node.parents as any)[key]))

			return makeGhost(registry, targetTag as any, nextIdSource as any)
		},
	})

	const base = { id, fetch, backlinks }

	// Runtime union detection
	const isPolymorphic = tagMembers.length > 1
	if (!isPolymorphic) return base as any

	const narrow = (targetTag: string) =>
		fetch.pipe(
			Effect.flatMap((node) =>
				node.tag !== targetTag
					? Effect.fail(
							new EventTagMismatchErrorValue({
								id: String(node.id),
								expectedTag: targetTag,
								actualTag: node.tag,
							})
						)
					: Effect.succeed(makeGhost(registry, targetTag as any, node.id as any))
			),
			Effect.withSpan("graph_eventstore.ghost_narrow", {
				attributes: { "ghost.tag": tag, "ghost.target_tag": targetTag },
			})
		)

	const match = (cases: Record<string, Function>) =>
		fetch.pipe(
			Effect.flatMap((node) => {
				const handler = cases[node.tag]
				const result = handler(node)
				return Effect.isEffect(result) ? result : Effect.succeed(result)
			}),
			Effect.withSpan("graph_eventstore.ghost_match", {
				attributes: { "ghost.tag": tag },
			})
		)

	return { ...base, narrow, match } as any
	/* eslint-enable @typescript-eslint/no-explicit-any */
}
/**
 * The ghost backlinks of a stored event: each backlink key as a lazy
 * {@link GhostNode} (an optional key as `Effect<Option<GhostNode>>`), reading
 * the store only when fetched. Kept for the walk until `withAncestors`
 * (T29's second half, PR81) replaces it; reads return plain {@link StoredEvent}s.
 */
export const ghostsOf = <Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string>(
	registry: Reg,
	event: StoredEventSingle<Reg, Tag>
): GetGhostTransitive<Reg, Tag> => {
	const definition = registry.events[event.tag]
	const parents = event.parents as Readonly<Record<string, string | undefined>>
	const ghosts: Record<string, unknown> = {}
	for (const key of Object.keys(definition.backlinks)) {
		const target = definition.backlinks[key]
		const id = parents[key]
		// TS limitation: a ghost's target tag is a runtime string (possibly a
		// " | "-joined union); `makeGhost` is typed to a compile-time tag union.
		const targetTag = ghostTagOf(target) as Tag
		ghosts[key] = isOptionalBacklink(target)
			? Effect.succeed(id == null ? Option.none() : Option.some(makeGhost(registry, targetTag, id as EventIdBrand<Tag>)))
			: makeGhost(registry, targetTag, id as EventIdBrand<Tag>)
	}
	// TS limitation: built by a runtime loop over the registry's backlink keys.
	return ghosts as unknown as GetGhostTransitive<Reg, Tag>
}

export type EventIdBrand<T extends string = string> = Brand.Brand<T> & string

/**
 * Distributes EventIdBrand over a union so that EventIdBrand<"A"> is assignable
 * to a slot that accepts "A" | "B" — without requiring EventIdBrand<"A" | "B">.
 */
export type DistributedEventIdBrand<T extends string> = T extends string ? EventIdBrand<T> : never
