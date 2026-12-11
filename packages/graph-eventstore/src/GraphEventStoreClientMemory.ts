import type { LocalTagStats } from "./SyncPorts.js"
import { selectPendingChains } from "./PendingChains.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"
import { resolveLocalOnlyTags } from "./LocalOnly.js"
import { refusalOf } from "./EventDeletion.js"
import {
	Filter,
	DateTime,
	Effect,
	Result,
	Graph,
	HashMap,
	Layer,
	Option,
	Schema,
	Stream,
	TxPubSub,
	TxQueue,
	TxRef,
} from "effect"
import type { Scope } from "effect"

import { seqCursorFor, sequenceStart } from "./Cursor.js"
import { filterMatcher } from "./FilterMatch.js"

import type { SubscribeOptions } from "./Cursor.js"

import { decodeFailureOf } from "./ChainDecodeFailure.js"
import { ChainExecutionError, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import { makeBacklinkMigrator } from "./BacklinkMigration.js"
import {
	backlinkPathEntry,
	enforceBacklinkTags,
	enforceCommutativity,
	ensureEmittable,
	presentBacklinks,
} from "./AppendChecks.js"
import { backlinkTagMismatch } from "./EventRegistry.js"
import { hashEvent, toWireBacklinks, toWireEventId } from "./EventHash.js"
import {
	buildEncodedEventNode,
	buildLiveEventNode as buildLiveEventNodeShared,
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
} from "./GraphEventStoreClient.js"
import { makeUuid7s } from "./Uuid7.js"
import { ID_FORMAT_VERSION } from "./Migrations.js"

import type { DraftEventChain } from "./DraftEventChain.js"
import type { EventChain, PersistedEvent } from "./EventChain.js"
import type { CommutativityReader } from "./AppendChecks.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type {
	AppendResult,
	EncodedEventNode,
	EventDeletionRefused,
	GraphStoreError,
	SequenceNumber,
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
import { Fetcher } from "./SyncPorts.js"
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
	readonly isReplicated: boolean
	readonly isSynced: boolean
}

interface StoreState {
	readonly graph: Graph.DirectedGraph<EventNode, string>
	readonly idToIndex: HashMap.HashMap<string, Graph.NodeIndex>
	readonly nextSequence: number
}

interface NotifyPayload {
	readonly id: string
	readonly sequence_number: number
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Convert an EventNode to a LiveEventNode with ghost backlinks.
 */
/**
 * Maps the in-memory node to the store-agnostic {@link RawEventRecord}
 * shape, decodes its payload against the event's own schema (this store
 * decodes, like Postgres and KV — see `LiveEventNodeSingle.encodedPayload`'s
 * doc comment in `GraphNode.ts`), and hands off to the shared
 * {@link buildLiveEventNodeShared} for the ghost-backlink construction every
 * store shares.
 */
const toLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	node: EventNode
): LiveEventNode<Reg, Tag> => {
	const definition = registry.events[node.tag as keyof Reg["events"] & string]
	const payload = Schema.decodeUnknownSync(definition.payload)(node.payload)

	return buildLiveEventNodeShared<Reg, Tag>(
		registry,
		{
			id: node.id,
			tag: node.tag,
			backlinks: node.backlinks,
			sequenceNumber: node.sequenceNumber,
			occurredAt: node.occurredAt,
			persistedAt: node.persistedAt,
			syncedAt: node.syncedAt,
			ancestorClosure: node.flatIds ?? [],
		},
		payload,
		node.payload
	)
}
/* eslint-enable @typescript-eslint/no-explicit-any */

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

/** Every leaf of `expr` without its window (see `checkConflicts`, B39). */
const withoutWindows = <Reg extends SealedEventRegistry>(expr: FilterExpr<Reg>): FilterExpr<Reg> => {
	if (expr._tag !== "LineageEventFilter")
		return { ...expr, filters: expr.filters.map(withoutWindows) }
	const { occurredAt: _window, ...leaf } = expr
	return leaf
}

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

	const nodes: EventNode[] = []

	for (const [, nodeData] of state.graph) {
		// Sequence bounds
		if (fromSequenceNumber !== undefined && nodeData.sequenceNumber < fromSequenceNumber) continue
		if (maxSequenceNumber !== undefined && nodeData.sequenceNumber > maxSequenceNumber) continue

		// Tag, lineage, window and payload
		if (!matcher(matchable(nodeData))) continue

		nodes.push(nodeData)
	}

	// Sort by sequence number ascending
	nodes.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
	return nodes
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

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: LocalOnlyOptions
): Effect.Effect<Context.Service.Shape<typeof EventStore>, never, never> =>
	Effect.gen(function* () {
		/** Kept here, never sent: see {@link LocalOnlyOptions}. */
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)

		// Initialize transactional state
		const stateRef = yield* TxRef.make<StoreState>({
			graph: Graph.directed<EventNode, string>(),
			idToIndex: HashMap.empty<string, Graph.NodeIndex>(),
			nextSequence: 1,
		})

		// TxPubSub for notifications
		const pubsub = yield* TxPubSub.unbounded<NotifyPayload>()

		// UUID generation: chain ids (sync wire) and the instance id, minted
		// from the fiber's Clock and Random — no `crypto` global needed (Hermes).
		const generateIds = makeUuid7s

		/** An ephemeral store, so a fresh identity per instance: tokens from a previous instance replay. */
		const [instanceId] = yield* generateIds(1)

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
				Effect.flatMap((state) => {
					const indexOpt = HashMap.get(state.idToIndex, id)
					if (Option.isNone(indexOpt)) {
						return Effect.fail(new EventNotFoundError({ id }))
					}
					const nodeOpt = Graph.getNode(state.graph, indexOpt.value)
					if (Option.isNone(nodeOpt)) {
						return Effect.fail(new EventNotFoundError({ id }))
					}
					return Effect.succeed(
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2345): "'Reg' is assignable to the
						// constraint of type 'R', but 'R' could be instantiated with a
						// different subtype" -- `R extends Reg` is this call's own narrower
						// generic, and the module's one `eventRegistry: Reg` can't be
						// narrowed to an arbitrary caller's `R` without a cast. (Unlike KV's
						// identically-shaped `toLiveEventNode<R,T>(eventRegistry, ...)`,
						// which does typecheck unaided -- tried the same unaided call here
						// first, per the brief, and it genuinely doesn't for this file.)
						toLiveEventNode<R, T>(eventRegistry as never, nodeOpt.value)
					)
				}),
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
						backlinkPaths: HashMap.get(state.idToIndex, id).pipe(
							Option.flatMap((index) => Graph.getNode(state.graph, index)),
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
							HashMap.get(state.idToIndex, id).pipe(
								Option.flatMap((index) => Graph.getNode(state.graph, index)),
								Option.exists((stored) => stored.tag === tag)
							)
						)
					)
				),
		}

		const queryStream = <
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<
			Stream.Stream<LiveEventNode<Reg, TagsOfFilter<F>>, PersistedStorageError>,
			PersistedStorageError
		> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) => matching(state, filter, maxSequenceNumber, fromSequenceNumber)),
				Effect.map((filtered) => {
					return Stream.fromIterable(filtered).pipe(
						Stream.map((node) =>
							toLiveEventNode<Reg, TagsOfFilter<F>>(eventRegistry, node)
						),
						Stream.mapEffect(migrator.apply)
					)
				}),
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

		/** `queryStream`'s events as stored: no payload decode, no backlink derivation. */
		const queryEncodedStream = <
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsOfFilter<F>>, PersistedStorageError>,
			PersistedStorageError
		> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) => matching(state, filter, maxSequenceNumber, fromSequenceNumber)),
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
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

		const queryCount = <
			R extends Reg,
			T extends keyof R["events"] & string,
			F extends FilterExpr<R, T>,
		>(
			filter: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		): Effect.Effect<number, PersistedStorageError> =>
			Effect.tx(TxRef.get(stateRef)).pipe(
				Effect.flatMap((state) => matching(state, filter, maxSequenceNumber, fromSequenceNumber)),
				Effect.map((filtered) => filtered.length),
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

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
				const cursorOf = seqCursorFor(String(instanceId))
				const until = options?.until
				const state = yield* Effect.tx(TxRef.get(stateRef))
				const untilHeld = until !== undefined && HashMap.has(state.idToIndex, until)
				const matcher = filterMatcher(filter)

				const backlog =
					start >= cutoff ? Stream.empty : Stream.unwrap(queryStream(filter, cutoff, start + 1))

				const notified = Stream.fromEffectRepeat(TxQueue.take(dequeue)).pipe(
					Stream.filter((n) => n.sequence_number > cutoff)
				)
				const bounded =
					until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
				const live = untilHeld
					? Stream.empty
					: bounded.pipe(
							Stream.mapEffect((n) =>
								Effect.tx(TxRef.get(stateRef)).pipe(
									Effect.map((s) =>
										Option.flatMap(HashMap.get(s.idToIndex, n.id), (i) => Graph.getNode(s.graph, i))
									)
								)
							),
							Stream.filterMap(Filter.fromPredicateOption((node) => node)),
							Stream.filterEffect((node) => matchesNode(matcher, node)),
							Stream.map((node) =>
								toLiveEventNode<Reg, TagsOfFilter<Filters>>(eventRegistry, node)
							),
							Stream.mapEffect(migrator.apply)
						)

				return Stream.concat(backlog, live).pipe(
					Stream.map((event) => ({
						event,
						cursor: cursorOf(event.sequenceNumber),
					}))
				)
			})

		const captureContext = function <const F extends Record<string, FilterExpr<Reg>>>(
			filters: F
		): Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never> {
			// @ts-expect-error — streams record type cannot be inferred precisely
			return Effect.gen(function* () {
				const maxSeq = yield* getLatestSequenceNumber

				const streams = yield* Effect.all(
					Object.fromEntries(
						Object.entries(filters).map(([key, filter]) => [key, queryStream(filter, maxSeq, 0)])
					)
				)

				return {
					streams,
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
				Effect.flatMap((state) => {
					const pending: EventNode[] = []
					for (const [, nodeData] of state.graph) {
						if (!nodeData.isReplicated && !nodeData.isSynced && !localOnly.has(nodeData.tag)) {
							pending.push(nodeData)
						}
					}
					pending.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
					return Effect.forEach(pending, (node) =>
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2345): same "Reg -> R narrowing"
						// shape as getByIdRaw's toLiveEventNode call above.
						migrator.apply(toLiveEventNode<R>(eventRegistry as never, node))
					)
				}),
				Effect.mapError((e) => new PersistedStorageError({ cause: e }))
			)

		// Budget and window applied after the fact: these stores build every
		// chain anyway, and none of them runs on a UI thread.
		const getPendingChains = (
			deviceId: string,
			scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			options?: PendingChainsOptions
		): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
			allPendingChains(deviceId, scope).pipe(
				Effect.map((chains) => selectPendingChains(chains, options))
			)

		const allPendingChains = (
			deviceId: string,
			// Scoped selection is a push-prioritisation feature and lands with
			// the intentional-sync work. Dying is deliberate: silently ignoring
			// a scope would send the WRONG events first while looking like it
			// worked.
			scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
		): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
			scope !== undefined && scope.length > 0
				? Effect.die(new Error("getPendingChains(scope) is implemented only by the KV store"))
				: Effect.gen(function* () {
						const state = yield* Effect.tx(TxRef.get(stateRef))

						const unsyncedEvents: EventNode[] = []
						for (const [, nodeData] of state.graph) {
							if (!nodeData.isReplicated && !nodeData.isSynced && !localOnly.has(nodeData.tag)) {
								unsyncedEvents.push(nodeData)
							}
						}

						if (unsyncedEvents.length === 0) return []

						const unsyncedIds = new Set<string>(unsyncedEvents.map((e) => e.id))
						const eventsById = new Map<string, EventNode>(unsyncedEvents.map((e) => [e.id, e]))
						const childrenOf = new Map<string, string[]>()

						// Build parent→child adjacency
						for (const event of unsyncedEvents) {
							for (const parentId of Object.values(event.backlinks)) {
								if (unsyncedIds.has(parentId)) {
									const children = childrenOf.get(parentId) ?? []
									children.push(event.id)
									childrenOf.set(parentId, children)
								}
							}
						}

						// Find roots (events whose backlinks all point to synced/external events)
						const roots: string[] = []
						for (const event of unsyncedEvents) {
							const allParentsSynced = Object.values(event.backlinks).every(
								(parentId) => !unsyncedIds.has(parentId)
							)
							if (allParentsSynced) roots.push(event.id)
						}

						// BFS forward from each root to discover connected components
						const visited = new Set<string>()
						const chains: EventChain[] = []
						const now = yield* DateTime.now

						for (const rootId of roots) {
							if (visited.has(rootId)) continue

							const componentIds: string[] = []
							const queue = [rootId]
							while (queue.length > 0) {
								const current = queue.shift()
								if (current === undefined) break
								if (visited.has(current)) continue
								visited.add(current)
								componentIds.push(current)
								for (const childId of childrenOf.get(current) ?? []) {
									if (!visited.has(childId)) queue.push(childId)
								}
							}

							// Topological sort via Kahn's algorithm
							const inDegree = new Map<string, number>()
							const componentSet = new Set(componentIds)
							for (const id of componentIds) inDegree.set(id, 0)
							for (const id of componentIds) {
								for (const childId of childrenOf.get(id) ?? []) {
									if (componentSet.has(childId)) {
										inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
									}
								}
							}

							const sorted: PersistedEvent[] = []
							const topoQueue = componentIds.filter((id) => inDegree.get(id) === 0)
							while (topoQueue.length > 0) {
								const id = topoQueue.shift()
								if (id === undefined) break
								const event = eventsById.get(id)
								if (event === undefined) continue
								sorted.push({
									id: toWireEventId(event.id as EventIdBrand),
									tag: event.tag,
									payload: event.payload,
									backlinks: toWireBacklinks(event.backlinks as Record<string, EventIdBrand>),
									occurredAt: event.occurredAt,
								} satisfies PersistedEvent)
								for (const childId of childrenOf.get(id) ?? []) {
									if (!componentSet.has(childId)) continue
									const deg = (inDegree.get(childId) ?? 1) - 1
									inDegree.set(childId, deg)
									if (deg === 0) topoQueue.push(childId)
								}
							}

							if (sorted.length > 0) {
								const [chainId] = yield* generateIds(1)
								chains.push({
									chainId,
									events: sorted,
									createdAt: now,
									deviceId,
								} as EventChain)
							}
						}

						return chains
					}).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

		// ================================================================
		// Write Methods
		// ================================================================

		/**
		 * Insert a replicated event, deriving its ancestor closure from the parents
		 * rather than accepting the sender's.
		 *
		 * Same rule as the KV store, and it matters that the two agree: this is the
		 * store the tests and training mode run on, so a version that trusted the
		 * wire here would make the test suite prove something the device does not
		 * do.
		 */
		/** `insertReplicatedEvent`'s one failure mode, pre-{@link InvalidBacklinkTag}/{@link MissingCausalParent} construction — kept inside the `Effect.tx` below, which must stay pure. */
		type ParentProblem =
			| { readonly _tag: "Missing"; readonly id: string }
			| {
					readonly _tag: "Mismatch"
					readonly key: string
					readonly targetId: string
					readonly actualTag: string
					readonly expectedTags: ReadonlyArray<string>
			  }

		const insertReplicatedEvent = (
			event: FetchEventResponse
		): Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag> =>
			Effect.gen(function* () {
				const now = yield* DateTime.now
				const parentIds = Object.values(event.backlinks as Record<string, string>)

				// Either, not a two-shape union: `"missing" in x` does not narrow an
				// inferred union of object literals reliably, and a mis-narrowing
				// here would silently store a partial closure. Existence and tag are
				// checked together, per parent, since both read the same node.
				const derived = yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.map((state): Result.Result<ReadonlyArray<string>, ParentProblem> => {
							const closure = new Set<string>(parentIds)
							for (const [key, parentId] of Object.entries(
								event.backlinks as Record<string, string>
							)) {
								const index = HashMap.get(state.idToIndex, parentId)
								if (Option.isNone(index)) return Result.fail({ _tag: "Missing", id: parentId })
								const parent = Graph.getNode(state.graph, index.value)
								if (Option.isNone(parent)) return Result.fail({ _tag: "Missing", id: parentId })
								const expectedTags = backlinkTagMismatch(
									eventRegistry,
									event.tag,
									key,
									parent.value.tag
								)
								if (expectedTags !== undefined) {
									return Result.fail({
										_tag: "Mismatch",
										key,
										targetId: parentId,
										actualTag: parent.value.tag,
										expectedTags,
									})
								}
								for (const id of parent.value.flatIds) closure.add(id)
							}
							return Result.succeed([...closure])
						})
					)
				)

				if (Result.isFailure(derived)) {
					const problem = derived.failure
					return yield* Effect.fail(
						problem._tag === "Missing"
							? new MissingCausalParent({ id: problem.id })
							: new InvalidBacklinkTag({
									eventTag: event.tag,
									backlinkKey: problem.key,
									targetId: problem.targetId,
									actualTag: problem.actualTag,
									expectedTags: problem.expectedTags,
								})
					)
				}
				const closure = derived.success

				yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.flatMap((state) => {
							// Skip if already exists
							if (Option.isSome(HashMap.get(state.idToIndex, event.id))) {
								return Effect.void
							}

							const mutable = Graph.beginMutation(state.graph)
							const nodeIndex = Graph.addNode(mutable, {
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
								isReplicated: true,
								isSynced: true,
							})
							const newGraph = Graph.endMutation(mutable)

							return TxRef.set(stateRef, {
								graph: newGraph,
								idToIndex: HashMap.set(state.idToIndex, event.id, nodeIndex),
								nextSequence: state.nextSequence + 1,
							}).pipe(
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
				// failures are the explicit `MissingCausalParent`/`InvalidBacklinkTag`
				// above, and wrapping them in `PersistedStorageError` would hide
				// both behind one tag.
			})

		const markEventsSynced = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<void, PersistedStorageError> => {
			if (eventIds.length === 0) return Effect.void

			const idsSet = new Set(eventIds)

			return Effect.tx(
				TxRef.get(stateRef).pipe(
					Effect.flatMap((state) => {
						const mutable = Graph.beginMutation(state.graph)

						for (const [nodeIndex, nodeData] of state.graph) {
							// A local-only event was never sent, so it cannot have been synced.
							if (idsSet.has(nodeData.id) && !localOnly.has(nodeData.tag)) {
								Graph.updateNode(mutable, nodeIndex, () => ({
									...nodeData,
									isSynced: true,
								}))
							}
						}

						const newGraph = Graph.endMutation(mutable)
						return TxRef.set(stateRef, {
							...state,
							graph: newGraph,
						})
					})
				)
			).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))
		}

		/** Parents first, so every insert can derive its own closure. */
		const replicateFromRemote = (
			eventId: string
		): Effect.Effect<
			ReplicationResult,
			PersistedStorageError | ContentAddressMismatch | MissingCausalParent | InvalidBacklinkTag,
			Fetcher
		> =>
			Effect.gen(function* () {
				// Check if already exists locally
				const state = yield* Effect.tx(TxRef.get(stateRef))
				const existing = HashMap.get(state.idToIndex, eventId)

				if (Option.isSome(existing)) {
					const nodeOpt = Graph.getNode(state.graph, existing.value)
					if (Option.isSome(nodeOpt)) {
						const node = nodeOpt.value
						return {
							_tag: "AlreadyExists" as const,
							event: {
								id: node.id,
								tag: node.tag,
								payload: node.payload,
								occurredAt: node.occurredAt,
								persistedAt: node.persistedAt,
								backlinks: node.backlinks,
							} as FetchEventResponse,
						}
					}
				}

				// Fetch from remote (untrusted)
				const fetcher = yield* Fetcher
				const fetchedEvent = (yield* fetcher.fetchEvent(eventId)) as FetchEventResponse

				// Trust boundary: the remote is untrusted. Recompute the content
				// address from the received content and require it to equal the
				// requested id. On mismatch, reject — store nothing. The fetched
				// payload is already in canonical (Schema-encoded) wire form, so it
				// hashes identically to how it was minted at the origin.
				const computed = hashEvent({
					tag: fetchedEvent.tag,
					payload: fetchedEvent.payload,
					occurredAt: fetchedEvent.occurredAt,
					backlinks: fetchedEvent.backlinks,
				})
				if (computed !== eventId) {
					return yield* Effect.fail(new ContentAddressMismatch({ requested: eventId, computed }))
				}

				yield* Effect.forEach(
					Object.values(fetchedEvent.backlinks as Record<string, string>),
					(parentId) => replicateFromRemote(parentId),
					{ concurrency: 1, discard: true }
				)

				yield* insertReplicatedEvent(fetchedEvent)

				return {
					_tag: "Fetched" as const,
					event: fetchedEvent,
				}
			}).pipe(
				// Remote-origin fetch errors are wrapped as storage errors. Our own
				// ContentAddressMismatch and PersistedStorageError pass through untouched.
				Effect.catchTags({
					EventNotFoundInRemoteError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					ChainValidationError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					MissingParentError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					PendingDependencyError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					DuplicateChainError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					SyncPersistenceError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					AuthorizationError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					ChainTooLargeError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
					BacklinkTagMismatchError: (e) => Effect.fail(new PersistedStorageError({ cause: e })),
				})
			)

		// ================================================================
		// Append
		// ================================================================

		const checkConflicts = <F extends Record<string, FilterExpr<Reg>>>(
			context: FineGrainedContext<Reg, F>,
			state: StoreState,
			/**
			 * Content-addressed ids of the chain being appended. They are excluded
			 * from the conflict scan: if a previous attempt of this very append
			 * already landed them, they sit above `atSequence` and would otherwise
			 * make an identical retry fail against its own prior work. Concurrent
			 * writes by *other* actors have different ids and still conflict.
			 */
			chainIds: ReadonlySet<string>
		): Effect.Effect<void, OptimisticLockError> => {
			// Only the pinned filters: an advisory read never conflicts. With no
			// filters the scan below finds nothing, so `none` and an empty list agree.
			const pinned: ReadonlyArray<FilterExpr<Reg>> = Option.getOrElse(
				pinnedFilters<Reg>(context.filters),
				() => []
			)
			// Each pinned expression on its own (the reference matcher), windows
			// left out as before: the window half of the conflict rule is B39 (T21).
			const matchers = pinned.map((f) => filterMatcher(withoutWindows(f)))

			// Find if any events matching our filters exist AFTER our snapshot
			const matchingNodes: EventNode[] = []
			for (const [, nodeData] of state.graph) {
				if (nodeData.sequenceNumber <= context.atSequence) continue
				if (chainIds.has(nodeData.id)) continue
				const event = matchable(nodeData)
				if (matchers.some((matches) => matches(event))) matchingNodes.push(nodeData)
			}

			if (matchingNodes.length > 0) {
				const maxSeq = Math.max(...matchingNodes.map((n) => n.sequenceNumber))
				return Effect.fail(
					new OptimisticLockError({
						expectedSequence: context.atSequence,
						actualSequence: maxSeq,
					})
				)
			}

			return Effect.void
		}

		const append = <
			R extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<R, Defined, Required>,
			options?: {
				readonly validatedAgainst?: FineGrainedContext<R>
			}
		): keyof Required extends never
			? Effect.Effect<
					AppendResult<R, Defined>,
					OptimisticLockError | GraphStoreError | ChainExecutionError
				>
			: never =>
			Effect.gen(function* () {
				yield* ensureEmittable(
					eventRegistry,
					chain.nodes.map((n) => n.tag)
				)

				// Content-addressed IDs are derived, not allocated. An event's id is
				// hashEvent(tag, canonical payload, occurredAt, resolved backlinks).
				// Because a child's backlinks resolve to earlier nodes' already-computed
				// hashes, and the chain is topologically ordered (refs point backward),
				// we can compute each id inside the single resolution pass below.
				//
				// occurredAt is part of the hash and must equal the stored value, so we
				// resolve `occurredAt ?? now` ONCE here and reuse it for both.
				const now = yield* DateTime.now
				const occurredAts = chain.nodes.map((n) => n.occurredAt ?? now)

				// Canonically encode each payload via its declared Schema before hashing,
				// so DateTime/HashSet/etc. normalize identically across every store.
				const encodedPayloads = yield* Effect.all(
					chain.nodes.map((node) => {
						// A payload that failed to decode when the chain was built fails the
						// append here (`add` does not throw on it).
						const decodeFailure = decodeFailureOf(node)
						if (decodeFailure !== undefined) {
							return Effect.fail(
								new ChainExecutionError({
									refName: node.name ?? node.tag,
									message: `Payload decoding failed for node "${node.name ?? node.tag}": ${decodeFailure}`,
								})
							)
						}
						return Schema.encodeEffect(eventRegistry.events[node.tag].payload)(node.payload).pipe(
							Effect.mapError(
								(e) =>
									new ChainExecutionError({
										refName: node.name ?? node.tag,
										message: `Payload encoding failed for node "${node.name ?? node.tag}": ${String(e)}`,
									})
							)
						)
					})
				)

				// Resolve NodeRefs to actual IDs, compute content-addressed ids, and
				// build namedIds map — all in one topological pass.
				const ids: string[] = []
				const namedIds: Record<string, string> = {}
				const nameToId = new Map<string, string>()
				const resolvedNodes: Array<{
					name: string | null
					tag: string
					payload: unknown
					resolvedBacklinks: Record<string, string>
				}> = []

				for (let i = 0; i < chain.nodes.length; i++) {
					const node = chain.nodes[i]

					// Resolve backlinks
					const resolvedBacklinks: Record<string, string> = {}
					for (const [key, value] of Object.entries(node.backlinks)) {
						if (isNodeRef(value)) {
							const resolvedId = nameToId.get(value.name)
							if (!resolvedId) {
								return yield* Effect.fail(
									new ChainExecutionError({
										refName: value.name,
										message:
											`Cannot resolve reference to "${value.name}" in node "${node.name}". ` +
											`The referenced node must be defined earlier in the chain.`,
									})
								)
							}
							resolvedBacklinks[key] = resolvedId
						} else if (isInputSlot(value)) {
							return yield* Effect.fail(
								new ChainExecutionError({
									refName: value.name,
									message:
										`Unsatisfied input slot "${value.name}" in node "${node.name}". ` +
										`Use provide() or compose() to satisfy all inputs before appending.`,
								})
							)
						} else if (value == null) {
							return yield* Effect.fail(
								new ChainExecutionError({
									refName: key,
									message:
										`Backlink "${key}" in node "${node.name ?? node.tag}" resolved to null. ` +
										`This usually means a ctx.refs reference pointed to a non-existent name.`,
								})
							)
						} else {
							// It's an existing EventIdBrand (string)
							resolvedBacklinks[key] = value as string
						}
					}

					// Now that backlinks (and thus the full closure) are resolved, the
					// content-addressed id is fully determined.
					const nodeId = hashEvent({
						tag: node.tag,
						payload: encodedPayloads[i],
						occurredAt: occurredAts[i],
						backlinks: resolvedBacklinks,
					})
					ids.push(nodeId)

					if (node.name !== null) {
						nameToId.set(node.name, nodeId)
						namedIds[node.name] = nodeId
					}

					resolvedNodes.push({
						name: node.name,
						tag: node.tag,
						payload: node.payload,
						resolvedBacklinks,
					})
				}

				// 3. Read current state for external lookups and conflict check
				const currentState = yield* Effect.tx(TxRef.get(stateRef))

				const inChainIds = new Set(ids)

				// Conflict check (the chain's own ids are exempt — see checkConflicts)
				if (options?.validatedAgainst) {
					yield* checkConflicts(
						options.validatedAgainst as FineGrainedContext<Reg>,
						currentState,
						inChainIds
					)
				}

				// 4. Compute flat_ids for all nodes
				const flatIdsPerNode: string[][] = []
				const backlinkPathsPerNode: Array<Record<string, unknown>> = []

				// Collect all external parent IDs
				const externalParentIds = new Set<string>()
				for (const node of resolvedNodes) {
					for (const parentId of Object.values(node.resolvedBacklinks)) {
						if (!inChainIds.has(parentId)) {
							externalParentIds.add(parentId)
						}
					}
				}

				// Lookup external parent flat_ids and backlink_paths from state
				const externalFlatIds = new Map<string, ReadonlyArray<string>>()
				const externalParentMeta = new Map<
					string,
					{ tag: string; backlinkPaths: Record<string, unknown> }
				>()

				for (const parentId of externalParentIds) {
					const indexOpt = HashMap.get(currentState.idToIndex, parentId)
					if (Option.isSome(indexOpt)) {
						const nodeOpt = Graph.getNode(currentState.graph, indexOpt.value)
						if (Option.isSome(nodeOpt)) {
							externalFlatIds.set(parentId, nodeOpt.value.flatIds)
							externalParentMeta.set(parentId, {
								tag: nodeOpt.value.tag,
								backlinkPaths: nodeOpt.value.backlinkPaths,
							})
						}
					}
				}

				// Compute flat_ids for each node in order
				for (let i = 0; i < resolvedNodes.length; i++) {
					const node = resolvedNodes[i]
					const parentIds = Object.values(node.resolvedBacklinks)

					let flatIds: string[] = [...parentIds]

					for (const parentId of parentIds) {
						if (inChainIds.has(parentId)) {
							const parentIndex = ids.indexOf(parentId)
							if (parentIndex >= 0 && parentIndex < i) {
								flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
							}
						} else {
							const parentFlat = externalFlatIds.get(parentId) ?? []
							flatIds = [...flatIds, ...parentFlat]
						}
					}

					flatIdsPerNode.push(Array.from(new Set(flatIds)))

					// Compute backlink_paths for this node
					const backlinkPaths: Record<string, unknown> = {}
					for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
						let parentTag: string
						let parentBP: Record<string, unknown>

						if (inChainIds.has(parentId)) {
							const parentIndex = ids.indexOf(parentId)
							parentTag = resolvedNodes[parentIndex].tag
							parentBP =
								parentIndex >= 0 && parentIndex < i
									? (backlinkPathsPerNode[parentIndex] as Record<string, unknown>)
									: {}
						} else {
							const meta = externalParentMeta.get(parentId)
							parentTag = meta?.tag ?? ""
							parentBP = (meta?.backlinkPaths ?? {}) as Record<string, unknown>
						}

						backlinkPaths[key] = backlinkPathEntry(
							eventRegistry.events[node.tag]?.backlinks[key],
							parentId,
							parentTag,
							parentBP
						)
					}
					backlinkPathsPerNode.push(backlinkPaths)
				}

				// Rules see the backlinks reads will present: an added key the
				// writer omitted is derived first.
				const effectiveBacklinks = yield* migrator.derivePending(
					resolvedNodes.map((node, i) => ({
						id: ids[i],
						tag: node.tag,
						encodedPayload: encodedPayloads[i],
						encodedBacklinks: node.resolvedBacklinks,
						occurredAt: occurredAts[i],
						ancestorClosure: flatIdsPerNode[i],
					}))
				)
				const commutativityNodes = resolvedNodes.map((node, i) => ({
					id: ids[i],
					tag: node.tag,
					backlinks: effectiveBacklinks[i],
					backlinkPaths: backlinkPathsPerNode[i],
					ancestorClosure: flatIdsPerNode[i],
				}))
				// A real id of the wrong tag (2026-11-08 incident), before 4b
				// bothers walking commutativity paths over it.
				yield* enforceBacklinkTags(eventRegistry, commutativityNodes, commutativityReader)
				// 4b. Enforce commutativity rules
				yield* enforceCommutativity(eventRegistry, commutativityNodes, commutativityReader)

				// 6. Atomic state update + notify in one transaction (Effect.tx)
				// (now, occurredAts, and encodedPayloads were computed up front so the
				// stored occurredAt matches the value folded into each content-address.)
				//
				// Idempotence: an id that already exists is the same event by
				// construction, so it is skipped entirely — no node, no sequence
				// number consumed, no notification. The existence check and the
				// write share one transaction, so no concurrent append can
				// interleave between them and double-insert.
				const { insertedIds, lastSeq } = yield* Effect.tx(
					TxRef.get(stateRef).pipe(
						Effect.flatMap((state) => {
							const mutable = Graph.beginMutation(state.graph)
							let updatedIdToIndex = state.idToIndex
							let seqNum = state.nextSequence
							// id -> node index, for wiring in-chain backlink edges. Covers
							// both nodes inserted here and ones that already existed.
							const indexById = new Map<string, Graph.NodeIndex>()
							const inserted: Array<{ id: string; sequenceNumber: number }> = []
							// Sequence numbers of chain events that were already present,
							// so lastSequenceNumber spans the whole chain.
							const existingSequences: number[] = []

							for (let i = 0; i < resolvedNodes.length; i++) {
								const existingIndex = HashMap.get(updatedIdToIndex, ids[i])
								if (Option.isSome(existingIndex)) {
									indexById.set(ids[i], existingIndex.value)
									const existingNode = Graph.getNode(state.graph, existingIndex.value)
									if (Option.isSome(existingNode)) {
										existingSequences.push(existingNode.value.sequenceNumber)
									}
									continue
								}

								const eventNode: EventNode = {
									id: ids[i],
									tag: resolvedNodes[i].tag,
									payload: encodedPayloads[i],
									backlinks: resolvedNodes[i].resolvedBacklinks,
									flatIds: flatIdsPerNode[i],
									backlinkPaths: backlinkPathsPerNode[i],
									sequenceNumber: seqNum,
									occurredAt: occurredAts[i],
									persistedAt: now,
									syncedAt: now,
									isReplicated: false,
									isSynced: false,
								}

								const nodeIndex = Graph.addNode(mutable, eventNode)
								indexById.set(ids[i], nodeIndex)
								updatedIdToIndex = HashMap.set(updatedIdToIndex, ids[i], nodeIndex)
								inserted.push({ id: ids[i], sequenceNumber: seqNum })

								// Add edges for backlinks
								for (const [backlinkKey, parentId] of Object.entries(
									resolvedNodes[i].resolvedBacklinks
								)) {
									const parentIndexOpt = inChainIds.has(parentId)
										? Option.fromNullishOr(indexById.get(parentId))
										: HashMap.get(state.idToIndex, parentId)

									if (Option.isSome(parentIndexOpt)) {
										Graph.addEdge(mutable, parentIndexOpt.value, nodeIndex, backlinkKey)
									}
								}

								seqNum++
							}

							const newGraph = Graph.endMutation(mutable)

							// Max over the whole chain — inserted and pre-existing alike.
							const chainSequences = [
								...existingSequences,
								...inserted.map((e) => e.sequenceNumber),
							]
							const chainMax =
								chainSequences.length > 0
									? Math.max(...chainSequences)
									: Math.max(0, state.nextSequence - 1)

							// Set new state
							return TxRef.set(stateRef, {
								graph: newGraph,
								idToIndex: updatedIdToIndex,
								nextSequence: seqNum,
							}).pipe(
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
		 * reads every node's ancestor set (`flatIds`), not the graph's edges —
		 * replicated inserts add no edges. Bound: the store's size; this store
		 * holds tests and the training world only.
		 */
		const deleteEvents = (
			eventIds: ReadonlyArray<string>
		): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> =>
			Effect.tx(
				TxRef.get(stateRef).pipe(
					Effect.flatMap((state) => {
						const deleting = new Set(eventIds)
						const found = [...deleting].flatMap((id) =>
							Option.match(
								Option.flatMap(HashMap.get(state.idToIndex, id), (index) =>
									Option.map(Graph.getNode(state.graph, index), (node) => ({ index, node }))
								),
								{ onNone: () => [], onSome: (hit) => [hit] }
							)
						)
						const withDescendants = new Set(
							Array.from(state.graph)
								.filter(([, node]) => !deleting.has(node.id))
								.flatMap(([, node]) => node.flatIds.filter((id) => deleting.has(id)))
						)
						const refusal = refusalOf(
							found.map(({ node }) => ({
								id: node.id,
								tag: node.tag,
								pending: !node.isReplicated && !node.isSynced && !localOnly.has(node.tag),
							})),
							withDescendants
						)
						if (refusal !== null) return Effect.fail(refusal)
						if (found.length === 0) return Effect.succeed(0)

						const mutable = Graph.beginMutation(state.graph)
						Graph.removeNodes(
							mutable,
							found.map(({ index }) => index)
						)
						return TxRef.set(stateRef, {
							...state,
							graph: Graph.endMutation(mutable),
							idToIndex: found.reduce(
								(map, { node }) => HashMap.remove(map, node.id),
								state.idToIndex
							),
						}).pipe(Effect.as(found.length))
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
						for (const [, node] of state.graph) {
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
 * backed by an in-memory graph with transactional (Effect.tx) concurrency.
 */
export const InMemoryStoreLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) => {
	const base = Layer.effect(EventStore, make(registry, options))
	const reader = projectLayer(base, EventStore, EventStoreReader, (store) => ({
		registry: store.registry,
		getLatestSequenceNumber: store.getLatestSequenceNumber,
		getById: store.getById,
		queryStream: store.queryStream,
		queryEncodedStream: store.queryEncodedStream,
		queryCount: store.queryCount,
		subscribe: store.subscribe,
		subscribeToLatestSequence: store.subscribeToLatestSequence,
		captureContext: store.captureContext,
		getPendingLocalEvents: store.getPendingLocalEvents,
		getPendingChains: store.getPendingChains,
	}))
	return Layer.mergeAll(
		base,
		reader,
		projectLayer(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}))
	)
}

/**
 * Standalone read-side layer backed by in-memory store.
 */
export const InMemoryReaderLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})
	)

/**
 * Standalone write-side layer backed by in-memory store.
 */
export const InMemoryWriterLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreWriter,
		(store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})
	)
