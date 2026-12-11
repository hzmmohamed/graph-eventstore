import type { LocalTagStats } from "./SyncPorts.js"
import { buildPendingChains, isPending } from "./PendingChains.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"
import { resolveLocalOnlyTags } from "./LocalOnly.js"
import { refusalOf } from "./EventDeletion.js"
import {
	Chunk,
	Filter,
	DateTime,
	Effect,
	Result,
	HashMap,
	Layer,
	Option,
	Stream,
	TxPubSub,
	TxQueue,
	TxRef,
} from "effect"
import type { Scope } from "effect"

import { positionSequence, seqPositionFor, sequenceBounds, sequenceStart } from "./Position.js"
import { filterMatcher } from "./FilterMatch.js"

import type { PositionFromAnotherInstance, QueryBounds, SubscribeOptions } from "./Position.js"

import { ChainExecutionError } from "./DraftEventChain.js"
import { makeBacklinkMigrator } from "./BacklinkMigration.js"
import { planAppend } from "./AppendPlan.js"
import { presentBacklinks } from "./AppendChecks.js"
import { backlinkTagMismatch } from "./EventRegistry.js"
import { hashEvent, toWireBacklinks, toWireEventId } from "./EventHash.js"
import {
	buildEncodedEventNode,
	buildLiveEventNode as buildLiveEventNodeShared,
	decodeStoredPayload,
	reportUndecodable,
} from "./LiveEventNodeBuilder.js"
import {
	ContentAddressMismatch,
	EventNotFoundError,
	InvalidBacklinkTag,
	MissingCausalParent,
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	OptimisticLockError,
	PersistedStorageError,
	projectLayer,
	readerOf,
	writerOf,
} from "./GraphEventStoreClient.js"
import { makeUuid7s } from "./Uuid7.js"
import { ID_FORMAT_VERSION } from "./Migrations.js"

import type { DraftEventChain } from "./DraftEventChain.js"
import type { EventChain, PersistedEvent } from "./EventChain.js"
import type { CommutativityReader } from "./AppendChecks.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { ReadContext } from "./ReadContext.js"
import type {
	AppendResult,
	EncodedEventNode,
	EventDeletionRefused,
	GraphStoreError,
	OnUndecodable,
	ReadOptions,
	SequenceNumber,
	UndecodableEvent,
} from "./GraphEventStoreClient.js"
import type { ReplicationResult } from "./SyncPorts.js"
import type { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import {
	type FilterExpr,
	type LineageEventFilter,
	pinnedFilters,
	type TagsOfFilter,
} from "./LineageEventFilter.js"
import type { FetchEventResponse } from "./SyncPorts.js"
import { checkReplicated, replicateFromRemote as replicateShared } from "./Replication.js"
import type { ReplicatedEventRefused, ReplicatedParent } from "./Replication.js"
import type { Context } from "effect"

// ============================================================================
// Internal Types
// ============================================================================

interface EventNode {
	readonly id: string
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: Record<string, string>
	readonly flatIds: ReadonlyArray<string>
	readonly backlinkPaths: Record<string, unknown>
	readonly sequenceNumber: number
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	readonly syncedAt: DateTime.Utc
	/** The payload revision (`docs/spec/event-id.md` §2), outside the id's preimage. */
	readonly rev?: number | undefined
	readonly isReplicated: boolean
	readonly isSynced: boolean
}

/**
 * Everything the store holds: each event by id, the ids in sequence order and,
 * per tag, that tag's ids in sequence order. A read walks the lists of the
 * tags its filter can select; nothing else is kept (lineage is each event's
 * `flatIds`).
 */
interface StoreState {
	readonly byId: HashMap.HashMap<string, EventNode>
	readonly inSequence: Chunk.Chunk<string>
	readonly byTag: HashMap.HashMap<string, Chunk.Chunk<string>>
	readonly nextSequence: number
}

interface NotifyPayload {
	readonly id: string
	readonly sequence_number: number
}

// ============================================================================
// Helpers
// ============================================================================

const emptyState: StoreState = {
	byId: HashMap.empty(),
	inSequence: Chunk.empty(),
	byTag: HashMap.empty(),
	nextSequence: 1,
}

const nodeOf = (state: StoreState, id: string): Option.Option<EventNode> =>
	HashMap.get(state.byId, id)

const nodesOf = (state: StoreState, ids: Iterable<string>): Array<EventNode> => {
	const nodes: Array<EventNode> = []
	for (const id of ids) {
		const node = HashMap.get(state.byId, id)
		if (Option.isSome(node)) nodes.push(node.value)
	}
	return nodes
}

/** Every stored event, in sequence order. */
const allNodes = (state: StoreState): Array<EventNode> => nodesOf(state, state.inSequence)

/** `node` stored at the end of the sequence, under the next sequence number. */
const withNode = (state: StoreState, node: EventNode): StoreState => ({
	byId: HashMap.set(state.byId, node.id, node),
	inSequence: Chunk.append(state.inSequence, node.id),
	byTag: HashMap.set(
		state.byTag,
		node.tag,
		Chunk.append(
			Option.getOrElse(HashMap.get(state.byTag, node.tag), () => Chunk.empty<string>()),
			node.id
		)
	),
	nextSequence: node.sequenceNumber + 1,
})

/** The events of `ids` removed; sequence numbers are never reused. */
const withoutNodes = (state: StoreState, ids: ReadonlySet<string>): StoreState => {
	const kept = (id: string) => !ids.has(id)
	return {
		byId: [...ids].reduce((map, id) => HashMap.remove(map, id), state.byId),
		inSequence: Chunk.filter(state.inSequence, kept),
		byTag: HashMap.map(state.byTag, (tagIds) => Chunk.filter(tagIds, kept)),
		nextSequence: state.nextSequence,
	}
}

/**
 * The tags an expression can select, or `undefined` when it can select any
 * (an `and` of nothing matches every event, so `eventTags` is not a bound).
 */
const tagBound = <Reg extends SealedEventRegistry>(
	filter: FilterExpr<Reg>
): ReadonlySet<string> | undefined => {
	if (filter._tag === "LineageEventFilter") return new Set([filter.eventTag])
	const parts = filter.filters.map(tagBound)
	if (filter._tag === "FilterOr") {
		const union = new Set<string>()
		for (const part of parts) {
			if (part === undefined) return undefined
			for (const tag of part) union.add(tag)
		}
		return union
	}
	// An event matching an `and` matches each part: within every bounded part's tags.
	const bounded = parts.filter((part): part is ReadonlySet<string> => part !== undefined)
	if (bounded.length === 0) return undefined
	return new Set([...bounded[0]].filter((tag) => bounded.every((part) => part.has(tag))))
}

/**
 * The events a filter can select, in sequence order: the lists of its tags,
 * merged; every event when its tags are not bounded.
 */
const candidates = <Reg extends SealedEventRegistry>(
	state: StoreState,
	filter: FilterExpr<Reg>
): Array<EventNode> => {
	const bound = tagBound(filter)
	if (bound === undefined) return allNodes(state)
	const tags = [...bound]
	const nodes = tags.flatMap((tag) =>
		nodesOf(state, Option.getOrElse(HashMap.get(state.byTag, tag), () => Chunk.empty<string>()))
	)
	if (tags.length > 1) nodes.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
	return nodes
}

/**
 * A stored node as a `LiveEventNode` (payload decoded against its event's
 * schema by the shared {@link decodeStoredPayload}, ghost backlinks built by
 * the shared builder), or the {@link UndecodableEvent} that says why it cannot
 * be one.
 */
const decodeNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	node: EventNode
): Result.Result<LiveEventNode<Reg, Tag>, UndecodableEvent> =>
	Result.map(
		decodeStoredPayload(registry, {
			id: node.id,
			tag: node.tag,
			sequenceNumber: node.sequenceNumber,
			payload: node.payload,
			rev: node.rev,
		}),
		(payload) =>
			buildLiveEventNodeShared<Reg, Tag>(
				registry,
				{
					id: node.id,
					tag: node.tag,
					backlinks: node.backlinks,
					sequenceNumber: node.sequenceNumber,
					occurredAt: node.occurredAt,
					persistedAt: node.persistedAt,
					syncedAt: node.syncedAt,
					ancestorClosure: node.flatIds,
					rev: node.rev,
				},
				payload,
				node.payload
			)
	)

/**
 * {@link decodeNode} for reads that cannot report per event: a node that does
 * not decode dies with the named defect `StoredPayloadUndecodable`.
 */
const toLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	node: EventNode
): Effect.Effect<LiveEventNode<Reg, Tag>> =>
	Result.match(decodeNode<Reg, Tag>(registry, node), {
		onSuccess: Effect.succeed,
		onFailure: (undecodable) => Effect.die(undecodable.toDefect()),
	})

/**
 * {@link decodeNode} for the reads that can report per event
 * ({@link reportUndecodable}).
 */
const decodeOrReport = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	node: EventNode,
	onUndecodable: OnUndecodable | undefined
): Effect.Effect<Option.Option<LiveEventNode<Reg, Tag>>> =>
	reportUndecodable(decodeNode<Reg, Tag>(registry, node), onUndecodable)

/**
 * What the matcher needs of a stored node. A node with backlinks but no
 * materialised paths (a replicated event) gives none, so a role path matches
 * it as path-free lineage rather than never.
 */
const matchable = (node: EventNode) => ({
	id: node.id,
	tag: node.tag,
	occurredAt: DateTime.toEpochMillis(node.occurredAt),
	payload: node.payload,
	ancestors: node.flatIds,
	...(Object.keys(node.backlinkPaths).length === 0 && Object.keys(node.backlinks).length > 0
		? {}
		: { backlinkPaths: node.backlinkPaths }),
})

/**
 * Filter events from state by a filter expression (`filterMatcher`).
 */
const filterEvents = <Reg extends SealedEventRegistry>(
	state: StoreState,
	filter: FilterExpr<Reg>,
	maxSequenceNumber?: number,
	fromSequenceNumber?: number
): ReadonlyArray<EventNode> => {
	const matcher = filterMatcher(filter)
	return candidates(state, filter).filter(
		(node) =>
			(fromSequenceNumber === undefined || node.sequenceNumber >= fromSequenceNumber) &&
			(maxSequenceNumber === undefined || node.sequenceNumber <= maxSequenceNumber) &&
			// Tag, lineage, window and payload
			matcher(matchable(node))
	)
}

/** {@link filterEvents} as an effect: a predicate that throws fails the read. */
const matching = <Reg extends SealedEventRegistry>(
	state: StoreState,
	filter: FilterExpr<Reg>,
	maxSequenceNumber?: number,
	fromSequenceNumber?: number
): Effect.Effect<ReadonlyArray<EventNode>, PersistedStorageError> =>
	Effect.try({
		try: () => filterEvents(state, filter, maxSequenceNumber, fromSequenceNumber),
		catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
	})

/** One node against a matcher: a predicate that throws fails the stream. */
const matchesNode = (
	matcher: ReturnType<typeof filterMatcher>,
	node: EventNode
): Effect.Effect<boolean, PersistedStorageError> =>
	Effect.try({
		try: () => matcher(matchable(node)),
		catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
	})

// ============================================================================
// Store Factory
// ============================================================================

type EventStoreService = Context.Service.Shape<typeof EventStore>

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: LocalOnlyOptions
): Effect.Effect<Context.Service.Shape<typeof EventStore>, never, never> =>
	Effect.gen(function* () {
		/** Kept here, never sent: see {@link LocalOnlyOptions}. */
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)

		// Initialize transactional state
		const stateRef = yield* TxRef.make<StoreState>(emptyState)

		// TxPubSub for notifications
		const pubsub = yield* TxPubSub.unbounded<NotifyPayload>()

		// UUID generation: chain ids (sync wire) and the instance id, minted
		// from the fiber's Clock and Random — no `crypto` global needed (Hermes).
		const generateIds = makeUuid7s

		/**
		 * An ephemeral store, so a fresh identity per instance: positions from a
		 * previous instance are refused by reads and contexts, and replay in a
		 * subscription.
		 */
		const [instanceId] = yield* generateIds(1)
		const positionOf = seqPositionFor(String(instanceId))

		/** A read's bounds as inclusive sequence numbers, either form (see `sequenceBounds`). */
		const boundsOf = (
			bounds: number | QueryBounds | undefined,
			fromSequenceNumber: number | undefined
		) => Effect.fromResult(sequenceBounds(bounds, fromSequenceNumber, String(instanceId)))

		// ================================================================
		// Read Methods
		// ================================================================

		const getLatestSequenceNumber = Effect.tx(
			TxRef.get(stateRef).pipe(Effect.map((state) => Math.max(0, state.nextSequence - 1)))
		).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

		/** The stored event as is — added backlinks NOT yet migrated. */
		const getByIdRaw = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<LiveEventNode<R, T>, EventNotFoundError | PersistedStorageError, never> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) =>
					Option.match(nodeOf(state, id), {
						onNone: () => Effect.fail(new EventNotFoundError({ id })),
						// TS limitation (TS2345): `R extends Reg` is this call's own
						// narrower generic, and the module's one `eventRegistry: Reg`
						// can't be narrowed to an arbitrary caller's `R` without a cast.
						onSome: (node) => toLiveEventNode<R, T>(eventRegistry as never, node),
					})
				),
				Effect.mapError((e) =>
					e._tag === "EventNotFoundError" ? e : new PersistedStorageError({ cause: e })
				)
			)

		// Added backlinks (EventRegistry.addBacklink) are derived at read time
		// for events stored before them, from their causal past only.
		const migrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: (id) => getByIdRaw(id),
		})

		const getById = <R extends Reg, T extends keyof R["events"] & string>(
			id: string
		): Effect.Effect<LiveEventNode<R, T>, EventNotFoundError | PersistedStorageError, never> =>
			getByIdRaw<R, T>(id).pipe(Effect.flatMap((node) => migrator.apply(node)))

		/** Stored events as rule checking reads them: added backlinks derived. */
		const commutativityReader: CommutativityReader<EventNotFoundError | PersistedStorageError> = {
			node: (id) =>
				Effect.all([getById(id), Effect.tx(TxRef.get(stateRef))]).pipe(
					Effect.map(([node, state]) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.immediateBacklinkIds),
						backlinkPaths: nodeOf(state, id).pipe(
							Option.match({
								onNone: () => ({}),
								onSome: (stored) => stored.backlinkPaths,
							})
						),
						ancestorClosure: node.ancestorClosure,
					}))
				),
			withTag: (ids, tag) =>
				Effect.tx(TxRef.get(stateRef)).pipe(
					Effect.map((state) =>
						ids.filter((id) =>
							nodeOf(state, id).pipe(Option.exists((stored) => stored.tag === tag))
						)
					)
				),
		}

		/** `queryStream` within inclusive sequence bounds: the store's own reads. */
		const queryStreamSeq = <
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number,
			readOptions?: ReadOptions
		): Effect.Effect<
			Stream.Stream<LiveEventNode<Reg, TagsOfFilter<F>>, PersistedStorageError>,
			PersistedStorageError
		> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) => matching(state, filter, maxSequenceNumber, fromSequenceNumber)),
				Effect.map((filtered) =>
					Stream.fromIterable(filtered).pipe(
						// A node that does not decode is reported and skipped when the
						// caller asks (`readOptions.onUndecodable`); otherwise the read
						// dies with `StoredPayloadUndecodable`.
						Stream.mapEffect((node) =>
							decodeOrReport<Reg, TagsOfFilter<F>>(
								eventRegistry,
								node,
								readOptions?.onUndecodable
							)
						),
						Stream.filterMap(Filter.fromPredicateOption((node) => node)),
						Stream.mapEffect(migrator.apply)
					)
				),
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

		// One implementation of the position form and the positional numbers
		// (kept until T27c). TS limitation: an implementation cannot be checked
		// against an overloaded type, so each is cast to its member's overloads;
		// only the position form fails with `PositionFromAnotherInstance`.
		const queryStream = (<
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			bounds?: number | QueryBounds,
			fromSequenceNumber?: number,
			readOptions?: ReadOptions
		) =>
			boundsOf(bounds, fromSequenceNumber).pipe(
				Effect.flatMap(({ to, from }) => queryStreamSeq<R, T, F>(filter, to, from, readOptions))
			)) as EventStoreService["queryStream"]

		/** `queryStream`'s events as stored: no payload decode, no backlink derivation. */
		const queryEncodedStream = (<
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			bounds?: number | QueryBounds,
			fromSequenceNumber?: number
		): Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsOfFilter<F>>, PersistedStorageError>,
			PersistedStorageError | PositionFromAnotherInstance
		> =>
			Effect.all([Effect.tx(TxRef.get(stateRef)), boundsOf(bounds, fromSequenceNumber)]).pipe(
				Effect.flatMap(([state, { to, from }]) => matching(state, filter, to, from)),
				Effect.map((filtered) =>
					Stream.fromIterable(filtered).pipe(
						Stream.map((node) =>
							buildEncodedEventNode<TagsOfFilter<F>>(
								{ ...node, ancestorClosure: node.flatIds },
								node.payload
							)
						)
					)
				),
				Effect.mapError((e) =>
					e._tag === "PositionFromAnotherInstance" ? e : new PersistedStorageError({ cause: e })
				)
			)) as EventStoreService["queryEncodedStream"]

		const queryCount = (<
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			bounds?: number | QueryBounds,
			fromSequenceNumber?: number
		): Effect.Effect<number, PersistedStorageError | PositionFromAnotherInstance> =>
			Effect.all([Effect.tx(TxRef.get(stateRef)), boundsOf(bounds, fromSequenceNumber)]).pipe(
				Effect.flatMap(([state, { to, from }]) => matching(state, filter, to, from)),
				Effect.map((filtered) => filtered.length),
				Effect.mapError((e) =>
					e._tag === "PositionFromAnotherInstance" ? e : new PersistedStorageError({ cause: e })
				)
			)) as EventStoreService["queryCount"]

		const subscribeToLatestSequence: Effect.Effect<
			Stream.Stream<number, PersistedStorageError>,
			PersistedStorageError
		> = Effect.gen(function* () {
			// Attach BEFORE reading the current sequence, and before returning.
			// `Stream.fromPubSub` would subscribe at the stream's first pull —
			// which in a forked consumer happens some time after this effect
			// resolves, losing every write in between. Running the
			// subscribe here attaches now; the dequeue is drained by the stream
			// below and shut down when it ends.
			//
			// Ordering attach-then-read can duplicate one sequence number if a
			// write lands between them. That is the right way round for this
			// consumer: a repeated "latest sequence" costs a redundant re-read,
			// a missed one stalls until the next write.
			const dequeue = yield* Effect.tx(TxPubSub.acquireSubscriber(pubsub))
			const currentSequenceNumber = yield* getLatestSequenceNumber

			const liveSequenceStream = Stream.fromEffectRepeat(TxQueue.take(dequeue)).pipe(
				Stream.map((n) => n.sequence_number),
				Stream.mapError(
					(e) =>
						new PersistedStorageError({
							cause: e,
							message: "error in subscribeToLatestSequence",
						})
				)
			)

			return Stream.make(currentSequenceNumber).pipe(
				Stream.concat(liveSequenceStream),
				Stream.ensuring(Effect.tx(TxPubSub.releaseSubscriber(pubsub, dequeue)))
			)
		})

		const subscribe = <
			R extends Reg,
			T extends keyof R["events"] & string,
			Filters extends FilterExpr<R, T>,
		>(
			filter: Filters,
			options?: SubscribeOptions
		) =>
			Effect.gen(function* () {
				// Attach, THEN read the cutoff. At or below the cutoff comes from the
				// backlog, above it from the queue: no gap, no overlap.
				const dequeue = yield* TxPubSub.subscribe(pubsub)
				const cutoff = yield* getLatestSequenceNumber
				const start = sequenceStart(options?.from, String(instanceId), cutoff)
				const until = options?.until
				const state = yield* Effect.tx(TxRef.get(stateRef))
				const untilHeld = until !== undefined && HashMap.has(state.byId, until)
				const matcher = filterMatcher(filter)

				const backlog =
					start >= cutoff
						? Stream.empty
						: Stream.unwrap(
								queryStreamSeq(filter, cutoff, start + 1, { onUndecodable: options?.onUndecodable })
							)

				const notified = Stream.fromEffectRepeat(TxQueue.take(dequeue)).pipe(
					Stream.filter((n) => n.sequence_number > cutoff)
				)
				const bounded =
					until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
				const live = untilHeld
					? Stream.empty
					: bounded.pipe(
							Stream.mapEffect((n) =>
								Effect.tx(TxRef.get(stateRef)).pipe(Effect.map((s) => nodeOf(s, n.id)))
							),
							Stream.filterMap(Filter.fromPredicateOption((node) => node)),
							Stream.filterEffect((node) => matchesNode(matcher, node)),
							Stream.mapEffect((node) =>
								decodeOrReport<Reg, TagsOfFilter<Filters>>(
									eventRegistry,
									node,
									options?.onUndecodable
								)
							),
							Stream.filterMap(Filter.fromPredicateOption((node) => node)),
							Stream.mapEffect(migrator.apply)
						)

				return Stream.concat(backlog, live).pipe(
					Stream.map((event) => ({
						event,
						position: positionOf(event.sequenceNumber),
					}))
				)
			})

		const captureContext = function <const F extends Record<string, FilterExpr<Reg>>>(
			filters: F
		): Effect.Effect<ReadContext<Reg, F>, PersistedStorageError, never> {
			// @ts-expect-error — streams record type cannot be inferred precisely
			return Effect.gen(function* () {
				const maxSeq = yield* getLatestSequenceNumber

				const streams = yield* Effect.all(
					Object.fromEntries(
						Object.entries(filters).map(([key, filter]) => [key, queryStreamSeq(filter, maxSeq, 0)])
					)
				)

				return {
					streams,
					at: positionOf(maxSeq),
					atSequence: maxSeq,
					filters,
				}
			}).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))
		}

		const getPendingLocalEvents = <R extends SealedEventRegistry>(): Effect.Effect<
			ReadonlyArray<LiveEventNode<R>>,
			PersistedStorageError
		> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) =>
					Effect.forEach(
						allNodes(state).filter((node) => isPending(node, localOnly)),
						(node) =>
							// TS limitation (TS2345): same "Reg -> R narrowing" shape as
							// getByIdRaw's toLiveEventNode call above.
							toLiveEventNode<R>(eventRegistry as never, node).pipe(
								Effect.flatMap(migrator.apply)
							)
					)
				),
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

		// Budget and window applied after the fact (`buildPendingChains`): this
		// store builds every chain anyway, and does not run on a UI thread.
		const getPendingChains = (
			deviceId: string,
			// Scoped selection is a push-prioritisation feature and lands with
			// the intentional-sync work. Dying is deliberate: silently ignoring
			// a scope would send the WRONG events first while looking like it
			// worked.
			scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			options?: PendingChainsOptions
		): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
			scope !== undefined && scope.length > 0
				? Effect.die(new Error("getPendingChains(scope) is implemented only by the KV store"))
				: Effect.gen(function* () {
						const state = yield* Effect.tx(TxRef.get(stateRef))
						const pending = allNodes(state).filter((node) => isPending(node, localOnly))
						return yield* buildPendingChains(
							pending.map(
								(event): PersistedEvent => ({
									id: toWireEventId(event.id as EventIdBrand),
									tag: event.tag,
									payload: event.payload,
									backlinks: toWireBacklinks(event.backlinks as Record<string, EventIdBrand>),
									occurredAt: event.occurredAt,
									...(event.rev === undefined ? {} : { rev: event.rev }),
								})
							),
							{ ...options, deviceId }
						)
					}).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

		// ================================================================
		// Write Methods
		// ================================================================

		/**
		 * Insert a replicated event: `checkReplicated` over the stored parents,
		 * then the write, unless the event is already held.
		 *
		 * Same rule as the other stores, and it matters that they agree: this is
		 * the store the tests and training mode run on, so a version that trusted
		 * the wire here would make the test suite prove something the device does
		 * not do.
		 */
		const insertReplicatedEvent = (
			event: FetchEventResponse
		): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
			Effect.gen(function* () {
				const now = yield* DateTime.now

				// Checked inside the transaction, before the "already held" shortcut.
				const derived = yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.map((state) => {
							const parents = new Map<string, ReplicatedParent>()
							for (const parentId of Object.values(event.backlinks as Record<string, string>)) {
								const parent = nodeOf(state, parentId)
								if (Option.isSome(parent)) {
									parents.set(parentId, { tag: parent.value.tag, flatIds: parent.value.flatIds })
								}
							}
							return checkReplicated(eventRegistry, event, parents)
						})
					)
				)
				if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
				const closure = derived.success

				yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.flatMap((state) => {
							// Skip if already exists
							if (HashMap.has(state.byId, event.id)) {
								return Effect.void
							}

							const next = withNode(state, {
								id: event.id,
								tag: event.tag,
								payload: event.payload,
								backlinks: event.backlinks as Record<string, string>,
								flatIds: closure,
								backlinkPaths: {},
								sequenceNumber: state.nextSequence,
								occurredAt: event.occurredAt,
								persistedAt: event.persistedAt ?? now,
								syncedAt: now,
								rev: event.rev,
								isReplicated: true,
								isSynced: true,
							})

							return TxRef.set(stateRef, next).pipe(
								Effect.tap(() =>
									TxPubSub.publish(pubsub, {
										id: event.id,
										sequence_number: state.nextSequence,
									})
								)
							)
						})
					)
				)
				// No blanket `Effect.mapError` here: the gen block's only typed
				// failures are `checkReplicated`'s refusals, and wrapping them in
				// `PersistedStorageError` would hide them behind one tag.
			})

		const markEventsSynced = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<void, PersistedStorageError> => {
			if (eventIds.length === 0) return Effect.void

			const idsSet = new Set(eventIds)

			return Effect.tx(
				TxRef.get(stateRef).pipe(
					Effect.flatMap((state) =>
						TxRef.set(stateRef, {
							...state,
							byId: nodesOf(state, idsSet)
								// A local-only event was never sent, so it cannot have been synced.
								.filter((node) => !localOnly.has(node.tag))
								.reduce(
									(byId, node) => HashMap.set(byId, node.id, { ...node, isSynced: true }),
									state.byId
								),
						})
					)
				)
			).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))
		}

		const replicateFromRemote = (eventId: string) =>
			replicateShared(
				{
					has: (id) =>
						Effect.tx(TxRef.get(stateRef)).pipe(
							Effect.map((state) =>
								nodeOf(state, id).pipe(
									Option.map(
										(node): FetchEventResponse =>
											({
												id: node.id,
												tag: node.tag,
												payload: node.payload,
												occurredAt: node.occurredAt,
												persistedAt: node.persistedAt,
												backlinks: node.backlinks,
												...(node.rev === undefined ? {} : { rev: node.rev }),
											}) as FetchEventResponse
									)
								)
							)
						),
					insertReplicated: insertReplicatedEvent,
				},
				eventId
			)

		// ================================================================
		// Append
		// ================================================================

		/**
		 * Fails when an event one of the context's pinned filters would have
		 * read (window included) landed after its snapshot (`at`). Advisory
		 * filters never conflict, and a context that pins nothing conflicts with
		 * nothing. A context another instance captured is refused, never compared.
		 */
		const checkConflicts = <F extends Record<string, FilterExpr<Reg>>>(
			context: ReadContext<Reg, F>,
			state: StoreState,
			/**
			 * Content-addressed ids of the chain being appended. They are excluded
			 * from the conflict scan: if a previous attempt of this very append
			 * already landed them, they sit above `at` and would otherwise
			 * make an identical retry fail against its own prior work. Concurrent
			 * writes by *other* actors have different ids and still conflict.
			 */
			chainIds: ReadonlySet<string>
		): Effect.Effect<void, OptimisticLockError | PositionFromAnotherInstance> => {
			const at = positionSequence(context.at, String(instanceId))
			if (at._tag === "Failure") return Effect.fail(at.failure)
			const atSequence = at.success
			const pinned: ReadonlyArray<FilterExpr<Reg>> = Option.getOrElse(
				pinnedFilters<Reg>(context.filters),
				() => []
			)
			// Each pinned expression as a read evaluates it (the reference matcher).
			const latest = pinned
				.flatMap((filter) => {
					const matches = filterMatcher(filter)
					return candidates(state, filter).filter(
						(node) =>
							node.sequenceNumber > atSequence &&
							!chainIds.has(node.id) &&
							matches(matchable(node))
					)
				})
				.reduce((max, node) => Math.max(max, node.sequenceNumber), 0)

			return latest > 0
				? Effect.fail(
						new OptimisticLockError({
							expectedSequence: atSequence,
							actualSequence: latest,
						})
					)
				: Effect.void
		}

		const append = <
			R extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<R, Defined, Required>,
			options?: {
				readonly validatedAgainst?: ReadContext<R>
				readonly seed?: Uint8Array
			}
		): keyof Required extends never
			? Effect.Effect<
					AppendResult<R, Defined>,
					| OptimisticLockError
					| PositionFromAnotherInstance
					| GraphStoreError
					| ChainExecutionError
				>
			: never =>
			Effect.gen(function* () {
				const now = yield* DateTime.now
				const context = options?.validatedAgainst as ReadContext<Reg> | undefined
				const conflicts = (state: StoreState, ids: ReadonlyArray<string>) =>
					context === undefined ? Effect.void : checkConflicts(context, state, new Set(ids))
				const { events, namedIds } = yield* planAppend(eventRegistry, chain, {
					now,
					seed: options?.seed,
					// Checked early so a stale context is reported before the chain's
					// other faults, as on every store; the check that decides runs again
					// inside the write's transaction below (B3).
					checkConflicts: (ids) =>
						Effect.tx(TxRef.get(stateRef)).pipe(
							Effect.flatMap((state) => conflicts(state, ids))
						),
					parents: (parentIds) =>
						Effect.tx(TxRef.get(stateRef)).pipe(
							Effect.map(
								(state) =>
									new Map(
										parentIds.flatMap((id) =>
											Option.match(nodeOf(state, id), {
												onNone: () => [],
												onSome: (stored) => [
													[
														id,
														{
															tag: stored.tag,
															flatIds: stored.flatIds,
															backlinkPaths: stored.backlinkPaths,
														},
													] as const,
												],
											})
										)
									)
							)
						),
					backlinkPaths: true,
					derivePending: migrator.derivePending,
					commutativity: commutativityReader,
				})
				const ids = events.map((event) => event.id)

				// One transaction: the conflict check, the write and the notifications.
				// The check reads the state the write writes, so no append validated
				// against the same context can land in between (B3). The stored
				// occurredAt is the one folded into each content address.
				//
				// Idempotence: an id that already exists is the same event by
				// construction, so it is skipped entirely — no node, no sequence
				// number consumed, no notification.
				const { insertedIds, lastSeq } = yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.tap((state) => conflicts(state, ids)),
						Effect.flatMap((state) => {
							let next = state
							const inserted: Array<{ id: string; sequenceNumber: number }> = []
							// Sequence numbers of the whole chain, inserted and pre-existing alike.
							const chainSequences: Array<number> = []

							for (const event of events) {
								const existing = nodeOf(next, event.id)
								if (Option.isSome(existing)) {
									chainSequences.push(existing.value.sequenceNumber)
									continue
								}
								const sequenceNumber = next.nextSequence
								next = withNode(next, {
									id: event.id,
									tag: event.tag,
									payload: event.encodedPayload,
									backlinks: event.backlinks,
									flatIds: event.ancestorClosure,
									backlinkPaths: event.backlinkPaths,
									sequenceNumber,
									occurredAt: event.occurredAt,
									persistedAt: now,
									syncedAt: now,
									rev: event.rev,
									isReplicated: false,
									isSynced: false,
								})
								inserted.push({ id: event.id, sequenceNumber })
								chainSequences.push(sequenceNumber)
							}

							const chainMax =
								chainSequences.length > 0
									? Math.max(...chainSequences)
									: Math.max(0, state.nextSequence - 1)

							return TxRef.set(stateRef, next).pipe(
								// Publish notifications only for events actually written
								Effect.tap(() =>
									Effect.all(
										inserted.map((e) =>
											TxPubSub.publish(pubsub, {
												id: e.id,
												sequence_number: e.sequenceNumber,
											})
										)
									)
								),
								Effect.map(() => ({
									insertedIds: inserted.map((e) => e.id),
									lastSeq: chainMax,
								}))
							)
						})
					)
				)

				// Branded-type coercion: event ids are content-addressed strings
				// (`EventHash.ts`), not schema-validated at this boundary, and
				// `EventIdBrand<T>`'s brand is a pure compile-time marker (no runtime
				// tag to check) — there is nothing to decode. Same as Sqlite/KV's
				// append (take 5): `Brand.nominal<EventIdBrand<...>>()` doesn't apply
				// either, since its `Unbranded<X>` doesn't resolve back to plain
				// `string` when X's Tag parameter is a union.
				return {
					ids: ids as unknown as ReadonlyArray<EventIdBrand<keyof R["events"] & string>>,
					namedIds: namedIds as {
						readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]>
					},
					insertedIds: insertedIds as unknown as ReadonlyArray<
						EventIdBrand<keyof R["events"] & string>
					>,
					position: positionOf(lastSeq),
					lastSequenceNumber: lastSeq as SequenceNumber,
				}
				// TS limitation, re-confirmed after take 4's EventRegistry/
				// ChainBacklinks tightening (TS2322): append's return type is
				// `keyof Required extends never ? Effect<AppendResult<R, Defined>,
				// ...> : never` — conditional on the caller's own Defined/Required,
				// which this one shared implementation cannot narrow to. Same family
				// as Postgres/Sqlite/KV's append (takes 2/3/4/5).
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
			}) as any

		// ================================================================
		// Deletion (see EventStore.deleteEvents and EventDeletion.ts)
		// ================================================================

		/**
		 * One transaction: checked and removed together. The descendant check
		 * reads every node's ancestor set (`flatIds`). Bound: the store's size;
		 * this store holds tests and the training world only.
		 */
		const deleteEvents = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> =>
			Effect.tx(
				TxRef.get(stateRef).pipe(
					Effect.flatMap((state) => {
						const deleting = new Set(eventIds)
						const found = nodesOf(state, deleting)
						const withDescendants = new Set(
							allNodes(state)
								.filter((node) => !deleting.has(node.id))
								.flatMap((node) => node.flatIds.filter((id) => deleting.has(id)))
						)
						const refusal = refusalOf(
							found.map((node) => ({
								id: node.id,
								tag: node.tag,
								pending: isPending(node, localOnly),
							})),
							withDescendants
						)
						if (refusal !== null) return Effect.fail(refusal)
						if (found.length === 0) return Effect.succeed(0)

						return TxRef.set(
							stateRef,
							withoutNodes(state, new Set(found.map((node) => node.id)))
						).pipe(Effect.as(found.length))
					})
				)
			)

		// ================================================================
		// Assemble the full EventStore service
		// ================================================================

		return {
			registry: eventRegistry,
			// Nothing is stored past the process: one layout, always.
			layout: { version: 1, idFormat: ID_FORMAT_VERSION },
			getLatestSequenceNumber,
			getById,
			queryStream,
			queryEncodedStream,
			queryCount,
			subscribe,
			subscribeToLatestSequence,
			captureContext,
			getPendingLocalEvents,
			getPendingChains,
			append,
			insertReplicatedEvent,
			markEventsSynced,
			// Parking is push-side bookkeeping and only the KV store — the one
			// the mobile app pushes from — implements it. Dying is deliberate:
			// silently accepting a failure record would leave the worker
			// believing it had backoff when it had none.
			recordSyncFailure: () =>
				Effect.die(new Error("recordSyncFailure is implemented only by the KV store")),
			getParkedEvents: () =>
				Effect.die(new Error("getParkedEvents is implemented only by the KV store")),
			unparkEvents: () => Effect.die(new Error("unparkEvents is implemented only by the KV store")),
			scopeProgress: () =>
				Effect.die(new Error("scopeProgress is implemented only by the KV store")),
			// No parking in this store, so nothing is ever blocked.
			localStats: () =>
				Effect.tx(TxRef.get(stateRef)).pipe(
					Effect.map((state) => {
						const byTag = new Map<string, LocalTagStats>()
						for (const node of HashMap.values(state.byId)) {
							const prev = byTag.get(node.tag) ?? {
								tag: node.tag,
								uploaded: 0,
								pending: 0,
								blocked: 0,
								received: 0,
								localOnly: 0,
							}
							const key = node.isReplicated
								? "received"
								: localOnly.has(node.tag)
									? "localOnly"
									: node.isSynced
										? "uploaded"
										: "pending"
							byTag.set(node.tag, { ...prev, [key]: prev[key] + 1 })
						}
						return [...byTag.values()]
					})
				),
			deleteEvents,
			replicateFromRemote,
		}
	})

// ============================================================================
// Layer Factories
// ============================================================================

/**
 * Creates a Layer providing EventStore, EventStoreReader, and EventStoreWriter
 * held in memory with transactional (Effect.tx) concurrency.
 * The reader and writer are views of the one instance (`readerOf`, `writerOf`).
 */
export const InMemoryStoreLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		projectLayer(base, EventStore, EventStoreReader, readerOf),
		projectLayer(base, EventStore, EventStoreWriter, writerOf)
	)
}
