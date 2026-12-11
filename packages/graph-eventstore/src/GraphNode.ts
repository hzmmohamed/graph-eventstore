import { DateTime, Duration, Effect, Metric, Option } from "effect"

import { backlinkTargets, isOptionalBacklink } from "./EventRegistry.js"
import { EventStoreReader } from "./GraphEventStoreClient.js"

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
} from "./GraphEventStoreClient.js"
import { EventTagMismatchError as EventTagMismatchErrorValue } from "./GraphEventStoreClient.js"
import type { Brand, Schema } from "effect"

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
	// On LiveEventNode, toLiveEventNode wraps the known value in Effect.succeed().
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
	 * The Sibling 'fetch': Materializes the full data for THIS node.
	 * Uses LiveEventNode (distributed) so union Tags produce a proper discriminated union.
	 */
	readonly fetch: Effect.Effect<
		LiveEventNode<Reg, Tag>,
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
	 * Each callback receives a `LiveEventNodeSingle` narrowed to that tag.
	 *
	 * @example
	 * ```typescript
	 * const targetId = yield* e.backlinks.assignment.match({
	 *   IdentificationSurveyScheduled: (node) => node.backlinks.terminal.id,
	 *   OnboardSurveyScheduled: (node) => node.backlinks.trip.id,
	 *   // ... all branches required
	 * })
	 * ```
	 */
	readonly match: <R extends Effect.Effect<unknown, unknown, unknown>>(cases: {
		[K in Tag]: (node: LiveEventNodeSingle<Reg, K>) => R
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

export interface BasicLiveEventNode<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> {
	readonly id: EventIdBrand<Tag>
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<Reg["events"][Tag]["payload"]>
	readonly sequenceNumber: number
	/** When the event actually happened (caller-provided or auto-generated at append time). */
	readonly occurredAt: DateTime.Utc
	/** When the event was first persisted to a store (always store-generated). */
	readonly persistedAt: DateTime.Utc
	/** When the event was synced to/from a remote store. */
	readonly syncedAt: DateTime.Utc

	readonly immediateBacklinkIds: {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
			string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
			? DistributedEventIdBrand<Reg["events"][Tag]["backlinks"][K][number] & string>
			: EventIdBrand<Reg["events"][Tag]["backlinks"][K] & string>
	} & {
		readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: Option.Option<
			DistributedEventIdBrand<UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string>
		>
	}
}

/**
 * A single LiveEventNode for a specific tag.
 * This is the base interface - use `LiveEventNode` for discriminated unions.
 */
export interface LiveEventNodeSingle<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
> {
	readonly id: EventIdBrand<Tag>
	readonly tag: Tag
	readonly payload: Schema.Schema.Type<Reg["events"][Tag]["payload"]>
	/**
	 * The payload exactly as stored — the canonical encoded (JSON) form the
	 * event's content-addressed id was hashed from.
	 *
	 * In the Postgres, Memory and KV stores `payload` is the DECODED value, and
	 * decoding may upcast a previous payload shape (see
	 * `EventRegistry.revisePayload`), so re-encoding `payload` can yield
	 * different bytes than were hashed. The Sqlite (mobile) store does not decode:
	 * there `payload` is the raw stored payload (equal to this field), and mobile
	 * readers of a revised event must decode it with `registry.events[tag].payload`.
	 * Anything that transmits an existing event to a peer or recomputes its id
	 * must use this field, never `Schema.encode(payload)`.
	 */
	readonly encodedPayload: unknown
	/**
	 * The backlinks exactly as stored — the record the event's id was hashed
	 * from, key → parent id.
	 *
	 * `immediateBacklinkIds` and `backlinks` are the registry's CURRENT view:
	 * they include keys added by `EventRegistry.addBacklink` and derived at read
	 * time for events stored before the key existed, and wrap optional keys in
	 * `Option`. Anything that transmits an existing event to a peer or
	 * recomputes its id must use this field, as with `encodedPayload`.
	 */
	readonly encodedBacklinks: Readonly<Record<string, string>>
	readonly sequenceNumber: number
	/** When the event actually happened (caller-provided or auto-generated at append time). */
	readonly occurredAt: DateTime.Utc
	/** When the event was first persisted to a store (always store-generated). */
	readonly persistedAt: DateTime.Utc
	/** When the event was synced to/from a remote store. */
	readonly syncedAt: DateTime.Utc
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * stored beside the event and outside its id's preimage; absent for an event
	 * stored before revisions were recorded.
	 */
	readonly rev?: number | undefined

	readonly immediateBacklinkIds: {
		readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
			string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
			? DistributedEventIdBrand<Reg["events"][Tag]["backlinks"][K][number] & string>
			: EventIdBrand<Reg["events"][Tag]["backlinks"][K] & string>
	} & {
		readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: Option.Option<
			DistributedEventIdBrand<UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string>
		>
	}
	/**
	 * The entry point into the ghost graph.
	 */
	readonly backlinks: GetGhostTransitive<Reg, Tag>

	/**
	 * Every event this one transitively descends from — its **ancestor
	 * closure**, the principal down-set of this event in the DAG.
	 *
	 * Named for what it is rather than how it is kept. The relational stores
	 * materialize it as a `flat_ids` array with a GIN index because that is what
	 * makes lineage filtering one indexed containment check; a store answering
	 * the same question by recursive CTE would be indistinguishable from here.
	 * The closure laws written elsewhere in the sync corpus — closure-soundness
	 * `κ(G) = G`, closure-completeness — are laws about *this*, which the old
	 * name `flatAncestorIds` gave no way to tell.
	 *
	 * Unbranded, because a closure mixes every tag in the lineage.
	 */
	readonly ancestorClosure: ReadonlyArray<string>
}

/**
 * Helper type that distributes over a union of tags to create LiveEventNodeSingle instances.
 * Uses mapped type + index access pattern for proper union distribution.
 */
type DistributedLiveEventNode<
	Reg extends SealedEventRegistry,
	Tags extends keyof Reg["events"] & string,
> = {
	[K in Tags]: LiveEventNodeSingle<Reg, K>
}[Tags]

/**
 * A discriminated union of LiveEventNodes.
 *
 * When `Tag` is a union type (e.g., "A" | "B" | "C"), this distributes over
 * each tag to create a proper discriminated union that can be narrowed with
 * `Match.discriminators("tag")` or `Extract<..., { tag: "A" }>`.
 *
 * @example
 * ```ts
 * type MyEvents = LiveEventNode<Registry, "Created" | "Updated" | "Deleted">
 * // Equivalent to:
 * // LiveEventNodeSingle<Registry, "Created">
 * // | LiveEventNodeSingle<Registry, "Updated">
 * // | LiveEventNodeSingle<Registry, "Deleted">
 * ```
 */
export type LiveEventNode<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = DistributedLiveEventNode<Reg, Tag>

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
						const backlinkId = (node.immediateBacklinkIds as any)[key]
						if (Option.isOption(backlinkId)) {
							return Option.map(backlinkId, (id: any) => makeGhost(registry, targetTag as any, id))
						}
						// Fallback for pre-optional data
						if (backlinkId == null) return Option.none()
						return Option.some(makeGhost(registry, targetTag as any, backlinkId as any))
					})
				)
			}

			// Required backlink — existing behavior
			const nextIdSource = fetch.pipe(Effect.map((node) => (node.immediateBacklinkIds as any)[key]))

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
export type EventIdBrand<T extends string = string> = Brand.Brand<T> & string

/**
 * Distributes EventIdBrand over a union so that EventIdBrand<"A"> is assignable
 * to a slot that accepts "A" | "B" — without requiring EventIdBrand<"A" | "B">.
 */
export type DistributedEventIdBrand<T extends string> = T extends string ? EventIdBrand<T> : never
