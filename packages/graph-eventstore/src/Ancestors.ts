/**
 * The opt-in ancestor walk (T29's second half). A read returns a plain
 * {@link StoredEvent}; {@link withAncestors} adds `backlinks`, a lazy typed
 * walk over its parents (`backlinks.x.fetch`, `.id`, `.backlinks`, and
 * `narrow` / `match` on a union parent). It is the only part of an event that
 * needs {@link EventStoreReader}: each step reads the store when run, never
 * when built.
 *
 * The walk refuses what the registry does not declare: `backlinks` holds
 * exactly the keys the event's tag declares (a union ghost: the keys every
 * member declares), with no catch-all; each fetch checks the event it read
 * carries one of the tags the backlink declares; and every error a step can
 * fail with is in its type ({@link AncestorError}).
 */
import { DateTime, Duration, Effect, Metric, Option } from "effect"

import { backlinkTargets, isOptionalBacklink } from "./EventRegistry.js"
import { EventStoreReader } from "./EventStore.js"
import { EventTagMismatchError } from "./StoreErrors.js"

import type {
	OptionalBacklinkKeys,
	RequiredBacklinkKeys,
	SealedEventRegistry,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
import type { EventNotFoundError, PersistedStorageError } from "./StoreErrors.js"
import type { StoredEvent, StoredEventSingle } from "./Event.js"
import type { DistributedEventIdBrand } from "./GraphNode.js"

const ghostFetchesTotal = Metric.counter("graph_eventstore_ghost_node_fetches_total")
const ghostFetchLatency = Metric.histogram("graph_eventstore_ghost_node_fetch_latency_ms", {
	boundaries: Metric.linearBoundaries({ start: 0, width: 10, count: 101 }),
	description: "Ghost node fetch latency in milliseconds",
})

/**
 * What a step of the walk can fail with: the store's read failed, an ancestor
 * the walk reached is not in the store (`EventNotFoundError`), or the event it
 * read carries a tag the backlink does not declare (`EventTagMismatchError`,
 * whose `expectedTag` lists the declared tags joined by `" | "`).
 */
export type AncestorError = PersistedStorageError | EventNotFoundError | EventTagMismatchError

/** The tag(s) one backlink declaration names. */
type TargetTag<Target> = Target extends readonly string[] ? Target[number] & string : Target & string

/**
 * The parents of an event of `Tag`, as ghosts: each required key a
 * {@link GhostNode}, each optional key an effect of an optional ghost (the
 * walk knows whether it is set only once it has read the child).
 */
export type Ancestors<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> = {
	readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: GhostNode<
		Reg,
		TargetTag<Reg["events"][Tag]["backlinks"][K]>
	>
} & {
	readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: Effect.Effect<
		Option.Option<GhostNode<Reg, UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string>>,
		AncestorError,
		EventStoreReader
	>
}

/** IsUnion<"A" | "B"> = true, IsUnion<"A"> = false. */
type IsUnion<T, U = T> = T extends U ? ([U] extends [T] ? false : true) : never

interface BaseGhostNode<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> {
	/** The ancestor's id; reads the store only when an earlier step has to be read to know it. */
	readonly id: Effect.Effect<DistributedEventIdBrand<Tag>, AncestorError, EventStoreReader>
	/** The ancestor's own parents, one level further up. */
	readonly backlinks: Ancestors<Reg, Tag>
	/** Reads this ancestor from the store, as plain data, checking its tag is one of `Tag`. */
	readonly fetch: Effect.Effect<StoredEvent<Reg, Tag>, AncestorError, EventStoreReader>
}

interface PolymorphicGhostMethods<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> {
	/**
	 * This ancestor as a ghost of one member tag: reads it and fails
	 * `EventTagMismatchError` when it carries another tag.
	 */
	readonly narrow: <T extends Tag>(tag: T) => Effect.Effect<GhostNode<Reg, T>, AncestorError, EventStoreReader>
	/** Reads this ancestor and runs the case for its tag, with the event narrowed to that tag. */
	readonly match: <R extends Effect.Effect<unknown, unknown, unknown>>(cases: {
		[K in Tag]: (event: StoredEventSingle<Reg, K>) => R
	}) => Effect.Effect<Effect.Success<R>, Effect.Error<R> | AncestorError, Effect.Services<R> | EventStoreReader>
}

/**
 * One ancestor in the walk, not yet read. On a union of tags (a polymorphic
 * backlink) it also has `narrow` and `match`.
 */
export type GhostNode<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> = BaseGhostNode<
	Reg,
	Tag
> &
	(IsUnion<Tag> extends true ? PolymorphicGhostMethods<Reg, Tag> : unknown)

/** A stored event with its opt-in ancestor walk, `backlinks`. */
export type WithAncestors<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = {
	[K in Tag]: StoredEventSingle<Reg, K> & { readonly backlinks: Ancestors<Reg, K> }
}[Tag]

// ============================================================================
// Runtime
// ============================================================================

/*
 * The walk is built from runtime strings (a backlink's target tags, an id)
 * that the types above describe per registry; the runtime cannot carry the
 * registry's type, so these helpers work on erased shapes and the exported
 * functions cast once at their boundary.
 */
type AnyEvent = StoredEvent<SealedEventRegistry, string>
type AnyId = Effect.Effect<string, AncestorError, EventStoreReader>
type Definitions = Readonly<Record<string, { readonly backlinks: Readonly<Record<string, unknown>> }>>

const definitionsOf = (registry: SealedEventRegistry): Definitions => registry.events as Definitions

/** The keys every one of `tags` declares, with their merged targets and optionality. */
const sharedBacklinks = (
	registry: SealedEventRegistry,
	tags: ReadonlyArray<string>
): ReadonlyArray<{ readonly key: string; readonly targets: ReadonlyArray<string>; readonly optional: boolean }> => {
	const definitions = definitionsOf(registry)
	const declared = tags.map((tag) => definitions[tag]?.backlinks ?? {})
	const [first = {}, ...rest] = declared
	return Object.keys(first)
		.filter((key) => rest.every((backlinks) => key in backlinks))
		.map((key) => ({
			key,
			targets: [...new Set(declared.flatMap((backlinks) => backlinkTargets(backlinks[key])))],
			optional: declared.some((backlinks) => isOptionalBacklink(backlinks[key])),
		}))
}

/**
 * The ghosts of `parentsOf`'s parents: one property per shared key, each built
 * on first access (the walk is lazy and may be deep), and nothing else.
 */
const ancestorsOf = (
	registry: SealedEventRegistry,
	tags: ReadonlyArray<string>,
	parentsOf: Effect.Effect<Readonly<Record<string, string | undefined>>, AncestorError, EventStoreReader>
): Record<string, unknown> => {
	const ancestors: Record<string, unknown> = {}
	for (const { key, targets, optional } of sharedBacklinks(registry, tags)) {
		const parentId = Effect.map(parentsOf, (parents) => parents[key])
		let built: unknown
		Object.defineProperty(ancestors, key, {
			enumerable: true,
			get: () =>
				(built ??= optional
					? Effect.map(parentId, (id) =>
							id === undefined ? Option.none() : Option.some(makeGhost(registry, targets, Effect.succeed(id)))
						)
					: makeGhost(
							registry,
							targets,
							Effect.flatMap(parentId, (id) =>
								// A required key is set on every stored event of a tag that
								// declares it (migrated keys included); an unset one is a
								// broken store, not a case a caller handles.
								id === undefined
									? Effect.die(new Error(`required backlink ${key} is unset on a stored event`))
									: Effect.succeed(id)
							)
						)),
		})
	}
	return Object.freeze(ancestors)
}

const fetchChecked = (tags: ReadonlyArray<string>, idSource: AnyId): Effect.Effect<AnyEvent, AncestorError, EventStoreReader> => {
	const expectedTag = tags.join(" | ")
	return Effect.gen(function* () {
		const startTime = yield* DateTime.now
		const id = yield* idSource
		yield* Effect.annotateCurrentSpan({ "ghost.operation": "fetch", "ghost.node_id": id, "ghost.tag": expectedTag })
		const store = yield* EventStoreReader
		const event = yield* store.getById<SealedEventRegistry, string>(id)
		if (!tags.includes(event.tag)) {
			return yield* new EventTagMismatchError({ id, expectedTag, actualTag: event.tag })
		}
		const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))
		yield* Effect.all([Metric.update(ghostFetchesTotal, 1), Metric.update(ghostFetchLatency, durationMs)])
		yield* Effect.annotateCurrentSpan({ "ghost.fetch_duration_ms": durationMs, "ghost.resolved_tag": event.tag })
		return event
	}).pipe(Effect.withSpan("graph_eventstore.ghost_fetch", { attributes: { "ghost.tag": expectedTag } }))
}

/** A ghost of an event of one of `tags`, whose id `idSource` yields; `known` when it was already read. */
const makeGhost = (
	registry: SealedEventRegistry,
	tags: ReadonlyArray<string>,
	idSource: AnyId,
	known?: AnyEvent
): unknown => {
	const fetch = known === undefined ? fetchChecked(tags, idSource) : Effect.succeed(known)
	const ghost: Record<string, unknown> = {
		id: idSource,
		fetch,
		backlinks: ancestorsOf(
			registry,
			tags,
			Effect.map(fetch, (event) => event.parents as Readonly<Record<string, string | undefined>>)
		),
	}
	if (tags.length > 1) {
		ghost["narrow"] = (tag: string) =>
			fetch.pipe(
				Effect.flatMap((event) =>
					event.tag === tag
						? Effect.succeed(makeGhost(registry, [tag], Effect.succeed(event.id), event))
						: Effect.fail(new EventTagMismatchError({ id: event.id, expectedTag: tag, actualTag: event.tag }))
				),
				Effect.withSpan("graph_eventstore.ghost_narrow", { attributes: { "ghost.tag": tags.join(" | "), "ghost.target_tag": tag } })
			)
		ghost["match"] = (cases: Readonly<Record<string, (event: AnyEvent) => Effect.Effect<unknown, unknown, unknown>>>) =>
			fetch.pipe(
				Effect.flatMap((event) => cases[event.tag]!(event)),
				Effect.withSpan("graph_eventstore.ghost_match", { attributes: { "ghost.tag": tags.join(" | ") } })
			)
	}
	return Object.freeze(ghost)
}

/**
 * The event with its ancestor walk: the same plain fields, plus `backlinks`,
 * one ghost per backlink key its tag declares (an optional key as an effect of
 * an optional ghost). Building it reads nothing; running a step reads the
 * store through {@link EventStoreReader}.
 *
 * @example
 * ```ts
 * const comment = yield* store.getById(commentId, "Comment")
 * const org = yield* withAncestors(registry, comment).backlinks.parent.backlinks.org.fetch
 * ```
 */
export const withAncestors = <Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string>(
	registry: Reg,
	event: StoredEvent<Reg, Tag>
): WithAncestors<Reg, Tag> => {
	const erased = event as unknown as AnyEvent
	const backlinks = ancestorsOf(
		registry,
		[erased.tag],
		Effect.succeed(erased.parents as Readonly<Record<string, string | undefined>>)
	)
	// TS limitation: `backlinks` is built by a runtime walk over the registry's
	// declared keys; no type in this generic function proves it matches
	// `Ancestors<Reg, Tag>` (the registry's sealing does).
	return { ...erased, backlinks } as unknown as WithAncestors<Reg, Tag>
}
