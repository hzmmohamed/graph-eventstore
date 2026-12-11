/**
 * SyncServer Module
 *
 * Server-side service for receiving, validating, and persisting event chains.
 * Handles external backlink validation, cross-chain dependencies, and idempotency.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Sequenced } from "./StoreCapabilities.js"
import { Context, DateTime, Effect, Option, Result, Layer, Ref, Stream } from "effect"

import { EventChain, type EventChain as EventChainType } from "./EventChain.js"
import {
	EventIdSchema,
	PayloadNotCanonical,
	checkCanonical,
	hashEvent,
	toWireBacklinks,
	toWireEventId,
	toWireEventIds,
} from "./EventHash.js"
import { or } from "./Filter.js"
import { EventStore } from "./EventStore.js"
import type { EncodedEventNode } from "./EventStore.js"
import { InvalidBacklinkTag, PersistedStorageError } from "./StoreErrors.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { EventIdBrand } from "./GraphNode.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import { decodePosition, sequenceOf, sequencePosition } from "./Position.js"
import type { Position, QueryBounds } from "./Position.js"
import type {
	ChainAck,
	FetchEventRequest,
	SubmitBatchRequest,
	SubmitChainRequest,
} from "./SyncProtocol.js"
import {
	type AuthorizationError,
	BacklinkTagMismatchError,
	ChainValidationError,
	DuplicateChainError,
	EventNotFoundInRemoteError,
	type FetchEventResponse,
	MissingParentError,
	PendingDependencyError,
	type SyncError,
	SyncInbox,
	SyncPersistenceError,
} from "./SyncPorts.js"

// ============================================================================
// Authorization Hooks
// ============================================================================

/** What a gate sees of a stored event when deciding whether to serve it. */
export interface GateReadableNode {
	readonly id: string
	readonly tag: string
	readonly ancestors: ReadonlyArray<string>
}

/**
 * One caller's authorization, for the length of one RPC. The application
 * decides what it means (membership, designations, actor binding); this
 * package only asks.
 */
export interface SyncCallerGate {
	/**
	 * Refuse one chain of a SubmitBatch. A refused chain fails (and the chains
	 * that depend on it); the batch's other chains still go through.
	 * `SyncPersistenceError` (retryable) when the decision itself couldn't be
	 * made, e.g. a lookup failed.
	 */
	readonly authorizeChain: (
		chain: EventChainType
	) => Effect.Effect<void, AuthorizationError | SyncPersistenceError>
	/**
	 * Of the events about to be served, which this caller may see, in order.
	 * An unreadable event is answered as not found (FetchEvent) or left out of
	 * the page (FetchByFilter).
	 */
	readonly canRead: (
		nodes: ReadonlyArray<GateReadableNode>,
		via: "FetchEvent" | "FetchByFilter"
	) => Effect.Effect<ReadonlyArray<boolean>, PersistedStorageError>
}

/**
 * Server-side hook, injected by the application layer: the authorization of
 * the signed-in caller (`CurrentUser`, from the auth middleware). Absent, the
 * server authorizes nothing beyond authentication.
 */
export class SyncGatekeeper extends Context.Service<
	SyncGatekeeper,
	{
		readonly forCaller: (caller: {
			readonly sub: string
			readonly email?: string | undefined
		}) => Effect.Effect<SyncCallerGate>
	}
>()("@graph-eventstore/SyncGatekeeper") {}

// ============================================================================
// Dependency Graph Types
// ============================================================================

/**
 * Represents dependencies between chains in a batch.
 */
interface DependencyGraph {
	/** Map from event ID to the chain that creates it */
	readonly eventToChain: Map<string, string>
	/** Map from chain ID to the set of chain IDs it depends on */
	readonly dependencies: Map<string, Set<string>>
}

// ============================================================================
// Service Interface
// ============================================================================

/**
 * Server-side sync service interface.
 */
export interface SyncServerService {
	/**
	 * Process a single chain submission.
	 * Validates external backlinks, persists events, returns ACK.
	 */
	readonly processChain: (request: SubmitChainRequest) => Effect.Effect<ChainAck, SyncError>

	/**
	 * Process multiple chains, handling cross-chain dependencies.
	 * Chains are processed in topological order based on dependencies.
	 * With a `gate`, each chain is authorized before it is processed.
	 */
	readonly processBatch: (
		request: SubmitBatchRequest,
		gate?: SyncCallerGate
	) => Effect.Effect<readonly Result.Result<ChainAck, SyncError>[]>

	/**
	 * Check if a chain has already been processed.
	 */
	readonly isProcessed: (chainId: string) => Effect.Effect<boolean>

	/**
	 * Get the timestamp when a chain was processed, if any.
	 */
	readonly getProcessedTime: (chainId: string) => Effect.Effect<DateTime.Utc | undefined>

	/**
	 * Fetch a single event by ID from this store.
	 * Used by other stores to replicate events.
	 */
	readonly fetchEvent: (
		request: FetchEventRequest,
		gate?: SyncCallerGate
	) => Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError>

	/**
	 * Fetch events matching filters with pagination.
	 * Used by mobile clients to replicate server-owned events.
	 * With a `gate`, events the caller may not read are left out of the page.
	 */
	readonly fetchByFilter: (
		request: {
			readonly filters: ReadonlyArray<{
				readonly eventTag: string
				readonly payloadPredicate: unknown
				readonly tracesTo: Record<string, ReadonlyArray<string>>
			}>
			readonly limit: number
			readonly cursor?: string
		},
		gate?: SyncCallerGate
	) => Effect.Effect<
		{
			readonly events: ReadonlyArray<FetchEventResponse>
			/**
			 * The closure of this page, deduplicated once and with the page itself
			 * subtracted — what the caller must hold before it can insert any of
			 * these.
			 */
			readonly ancestorIds: ReadonlyArray<FetchEventResponse["id"]>
			readonly totalCount: number
			readonly nextCursor?: string
		},
		PersistedStorageError
	>
}

/**
 * Context tag for the sync server service.
 */
export class SyncServer extends Context.Service<SyncServer, SyncServerService>()(
	"@graph-eventstore/SyncServer"
) {}

// ============================================================================
// Dependency Graph Utilities
// ============================================================================

/**
 * Build a dependency graph from a batch of chains.
 *
 * A chain A depends on chain B if any event in A has a backlink
 * that points to an event created by chain B.
 */
const buildDependencyGraph = (chains: readonly EventChainType[]): DependencyGraph => {
	const eventToChain = new Map<string, string>()
	const dependencies = new Map<string, Set<string>>()

	// First pass: map all events to their chains
	for (const chain of chains) {
		dependencies.set(chain.chainId, new Set())
		for (const event of chain.events) {
			eventToChain.set(event.id, chain.chainId)
		}
	}

	// Second pass: find cross-chain dependencies
	for (const chain of chains) {
		const internalIds = EventChain.getInternalIds(chain)

		for (const event of chain.events) {
			for (const targetId of Object.values(event.backlinks)) {
				// Check if this backlink points to another chain in the batch
				if (internalIds.has(targetId)) continue
				const depChainId = eventToChain.get(targetId)
				if (depChainId === undefined || depChainId === chain.chainId) continue
				const chainDeps = dependencies.get(chain.chainId)
				// Every chain got a Set in the first pass above, keyed by the same chainId.
				if (chainDeps === undefined) continue
				chainDeps.add(depChainId)
			}
		}
	}

	return { eventToChain, dependencies }
}

/**
 * Topologically sort chains by their dependencies.
 *
 * Returns chains in an order such that if chain A depends on chain B,
 * chain B appears before chain A.
 *
 * Throws if a cycle is detected.
 */
const topologicalSort = (chains: readonly EventChainType[]): readonly EventChainType[] => {
	const graph = buildDependencyGraph(chains)
	const sorted: EventChainType[] = []
	const visited = new Set<string>()
	const visiting = new Set<string>()
	const chainMap = new Map(chains.map((c) => [c.chainId, c]))

	const visit = (chainId: string): void => {
		if (visited.has(chainId)) return
		if (visiting.has(chainId)) {
			throw new Error(`Cycle detected involving chain ${chainId}`)
		}

		visiting.add(chainId)

		for (const depId of graph.dependencies.get(chainId) ?? []) {
			visit(depId)
		}

		visiting.delete(chainId)
		visited.add(chainId)

		const chain = chainMap.get(chainId)
		if (chain) {
			sorted.push(chain)
		}
	}

	for (const chain of chains) {
		visit(chain.chainId)
	}

	return sorted
}

// ============================================================================
// Layer Implementation
// ============================================================================

/** The {@link PayloadNotCanonical} refusal of a pushed event, if it breaks the canonical-form rules. */
const canonicalRefusal = (event: Parameters<typeof checkCanonical>[0]): PayloadNotCanonical | undefined => {
	try {
		checkCanonical(event)
		return undefined
	} catch (e) {
		if (e instanceof PayloadNotCanonical) return e
		throw e
	}
}

/** A stored event as served to a peer: its stored form, as the id was hashed from it. */
type ServedNode = EncodedEventNode

/**
 * Create the SyncServer service.
 */
export const make = Effect.gen(function* () {
	const eventStore = yield* EventStore
	const inbox = yield* SyncInbox
	const sequenced = yield* Sequenced

	// Track processed chains for idempotency (chainId -> processedAt)
	const processedRef = yield* Ref.make<Map<string, DateTime.Utc>>(new Map())

	/**
	 * Validate that all external backlinks exist in the event store.
	 */
	const validateExternalBacklinks = (
		chain: EventChainType
	): Effect.Effect<void, MissingParentError> =>
		Effect.gen(function* () {
			const externalBacklinks = EventChain.getExternalBacklinks(chain)

			for (const ext of externalBacklinks) {
				const exists = yield* eventStore.getById(ext.targetId).pipe(
					Effect.map(() => true),
					Effect.catchTag("EventNotFoundError", () => Effect.succeed(false)),
					Effect.catchTag("PersistedStorageError", () => Effect.succeed(false))
				)

				if (!exists) {
					return yield* Effect.fail(
						new MissingParentError({
							chainId: chain.chainId,
							eventId: EventIdSchema.make(ext.eventId),
							backlinkKey: ext.backlinkKey,
							missingParentId: EventIdSchema.make(ext.targetId),
						})
					)
				}
			}
		}).pipe(
			Effect.withSpan("sync_server.validate_external_backlinks", {
				attributes: {
					"chain.id": chain.chainId,
					"chain.external_backlink_count": EventChain.getExternalBacklinks(chain).length,
				},
			})
		)

	/**
	 * Persist a chain to the event store.
	 *
	 * Preserves client wire-format IDs. Idempotent via `ON CONFLICT DO NOTHING`.
	 *
	 * **No longer recomputes ancestor closures here.** It used to, in about sixty
	 * lines that walked in-chain and external parents and folded their closures
	 * together — necessary back when a closure could be supplied over the wire
	 * and had to be distrusted. `insertReplicatedEvent` now derives it in the
	 * store, so this would be the same derivation written twice, in two places
	 * free to disagree.
	 *
	 * That works because the loop below is sequential in chain order and a chain
	 * is topologically sorted by contract, so an event's in-chain parents are
	 * already persisted when its turn comes. Where the old code silently used an
	 * empty closure for an external parent it could not find — quietly storing a
	 * wrong answer — the store now refuses the insert.
	 */
	const persistChain = (
		chain: EventChainType
	): Effect.Effect<ChainAck, SyncPersistenceError | BacklinkTagMismatchError> =>
		Effect.catchTags(
			Effect.gen(function* () {
				const now = yield* DateTime.now
				const events = chain.events

				// Insert each event using insertReplicatedEvent (idempotent via ON CONFLICT DO NOTHING)
				for (const event of events) {
					yield* inbox
						.insertReplicatedEvent({
							id: event.id,
							tag: event.tag,
							payload: event.payload,
							backlinks: event.backlinks,
							occurredAt: event.occurredAt ?? now,
							persistedAt: now,
							...(event.rev === undefined ? {} : { rev: event.rev }),
						})
						.pipe(
							// `InvalidBacklinkTag` is a verdict, not a transient failure —
							// surfaced as its own final SyncError rather than folded into
							// the generic retryable one, so a permanently-wrong-tag event
							// is never retried forever (2026-11-08 incident: the same
							// flattening already once hid `MissingParentError` behind a
							// `retryable: true` persistence error — see
							// `apps/observer/core/session/transport.ts`). `catchTags`
							// rather than `catchTag` + `mapError` so the mismatch verdict
							// isn't itself re-wrapped by a mapError running after it.
							Effect.catchTags({
								InvalidBacklinkTag: (e: InvalidBacklinkTag) =>
									Effect.fail(
										new BacklinkTagMismatchError({
											chainId: chain.chainId,
											eventId: EventIdSchema.make(event.id),
											backlinkKey: e.backlinkKey,
											targetId: EventIdSchema.make(e.targetId),
											actualTag: e.actualTag,
											expectedTags: e.expectedTags,
										})
									),
								// The event itself is wrong (it breaks the canonical-form
								// rules, its content does not hash to its id, or its tag is
								// unknown here): final, never retried.
								PayloadNotCanonical: (e) =>
									Effect.fail(
										new SyncPersistenceError({
											chainId: chain.chainId,
											message: String(e),
											retryable: false,
										})
									),
								ContentAddressMismatch: (e) =>
									Effect.fail(
										new SyncPersistenceError({
											chainId: chain.chainId,
											message: String(e),
											retryable: false,
										})
									),
								UnregisteredEventTag: (e) =>
									Effect.fail(
										new SyncPersistenceError({
											chainId: chain.chainId,
											message: String(e),
											retryable: false,
										})
									),
								MissingCausalParent: (e) =>
									Effect.fail(
										new SyncPersistenceError({
											chainId: chain.chainId,
											message: String(e),
											retryable: true,
										})
									),
								PersistedStorageError: (e) =>
									Effect.fail(
										new SyncPersistenceError({
											chainId: chain.chainId,
											message: String(e),
											retryable: true,
										})
									),
							})
						)
				}

				// Record as processed
				yield* Ref.update(processedRef, (m) => {
					const updated = new Map(m)
					updated.set(chain.chainId, now)
					return updated
				})

				// Get the latest sequence number after insertion
				const serverSeq = yield* sequenced.head.current

				return {
					chainId: chain.chainId,
					serverSequence: serverSeq,
					persistedAt: now,
					eventCount: chain.events.length,
				} satisfies ChainAck
			}).pipe(
				Effect.withSpan("sync_server.persist_chain", {
					attributes: {
						"chain.id": chain.chainId,
						"chain.event_count": chain.events.length,
					},
				})
			),
			{
				PersistedStorageError: () =>
					Effect.die(new Error("TODO: catchTags() not implemented for PersistedStorageError")),
			}
		)

	/**
	 * Process a single chain.
	 */
	const processChain = (request: SubmitChainRequest): Effect.Effect<ChainAck, SyncError> =>
		Effect.gen(function* () {
			const { chain } = request

			// 1. Check for duplicate (idempotency)
			const processed = yield* Ref.get(processedRef)
			const existingTime = processed.get(chain.chainId)
			if (existingTime) {
				return yield* Effect.fail(
					new DuplicateChainError({
						chainId: chain.chainId,
						originalAckTime: existingTime,
					})
				)
			}

			// 2. Validate internal structure
			const validation = EventChain.validateInternal(chain)
			if (validation._tag === "Invalid") {
				return yield* Effect.fail(
					new ChainValidationError({
						chainId: chain.chainId,
						message: validation.reason,
						eventIndex: validation.eventIndex,
						eventId:
							validation.eventId === undefined ? undefined : EventIdSchema.make(validation.eventId),
						backlinkKey: validation.backlinkKey,
					})
				)
			}

			// 3a. Every event keeps the canonical-form rules (`docs/spec/event-id.md`
			// §6), checked before it is hashed: a string the hub's `jsonb` cannot
			// hold, or one not NFC, is refused here rather than at the insert.
			for (const [eventIndex, event] of chain.events.entries()) {
				const refusal = canonicalRefusal(event)
				if (refusal !== undefined) {
					return yield* Effect.fail(
						new ChainValidationError({
							chainId: chain.chainId,
							message: refusal.message,
							eventIndex,
							eventId: EventIdSchema.make(event.id),
						})
					)
				}
			}

			// 3. Every id must be the content address of what was sent. This is the
			// trust boundary: once stored, an event that does not re-hash to its id
			// fails every replica that pulls it, and nothing short of rewriting
			// history repairs it. A device once shipped twenty such events (hashed
			// over a sub-millisecond occurredAt the wire cannot carry) and they were
			// stored as-is, because nothing on this path checked.
			const forged = chain.events.findIndex(
				(event) =>
					hashEvent({
						tag: event.tag,
						payload: event.payload,
						occurredAt: event.occurredAt,
						backlinks: event.backlinks,
					}) !== event.id
			)
			const forgedEvent = forged >= 0 ? chain.events[forged] : undefined
			if (forgedEvent !== undefined) {
				const event = forgedEvent
				return yield* Effect.fail(
					new ChainValidationError({
						chainId: chain.chainId,
						message: `content address mismatch: ${event.tag} ${event.id} does not hash to its id`,
						eventIndex: forged,
						eventId: event.id,
					})
				)
			}

			// 4. Validate external backlinks
			yield* validateExternalBacklinks(chain)

			// 5. Persist and return ACK
			return yield* persistChain(chain)
		}).pipe(
			Effect.withSpan("sync_server.process_chain", {
				attributes: {
					"chain.id": request.chain.chainId,
					"chain.event_count": request.chain.events.length,
				},
			})
		)

	/**
	 * Process a batch of chains with dependency handling and authorization.
	 */
	const processBatch = (
		request: SubmitBatchRequest,
		gate?: SyncCallerGate
	): Effect.Effect<readonly Result.Result<ChainAck, SyncError>[]> =>
		Effect.gen(function* () {
			const { chains } = request

			if (chains.length === 0) {
				return []
			}

			// Sort chains by dependencies
			let sorted: readonly EventChainType[]
			try {
				sorted = topologicalSort(chains)
			} catch (e) {
				// Cycle detected - return error for all chains
				return chains.map((chain) =>
					Result.fail(
						new ChainValidationError({
							chainId: chain.chainId,
							message: `Dependency cycle detected in batch: ${String(e)}`,
						})
					)
				)
			}

			const results: Result.Result<ChainAck, SyncError>[] = []
			const persistedChainIds = new Set<string>()
			const failedChainIds = new Set<string>()
			const graph = buildDependencyGraph(chains)

			for (const chain of sorted) {
				// Check if any dependency failed
				const deps = graph.dependencies.get(chain.chainId) ?? new Set()
				const failedDep = Array.from(deps).find((d) => failedChainIds.has(d))
				const missingDep = Array.from(deps).find(
					(d) => !persistedChainIds.has(d) && !failedChainIds.has(d)
				)

				if (failedDep) {
					// Dependency failed - this chain fails too
					results.push(
						Result.fail(
							new PendingDependencyError({
								chainId: chain.chainId,
								dependsOnChainId: failedDep,
								retryAfterMs: 0, // Don't retry - dependency failed
							})
						)
					)
					failedChainIds.add(chain.chainId)
					continue
				}

				if (missingDep) {
					// Dependency not yet processed (shouldn't happen with topological sort)
					results.push(
						Result.fail(
							new PendingDependencyError({
								chainId: chain.chainId,
								dependsOnChainId: missingDep,
								retryAfterMs: 1000,
							})
						)
					)
					continue
				}

				// Authorize, then process the chain. A refusal fails this chain
				// only (and, below, the chains that depend on it).
				const result = yield* (gate === undefined ? Effect.void : gate.authorizeChain(chain)).pipe(
					Effect.andThen(processChain({ chain, clientSequence: 0 })),
					Effect.result
				)

				if (result._tag === "Success") {
					results.push(Result.succeed(result.success))
					persistedChainIds.add(chain.chainId)
				} else {
					results.push(Result.fail(result.failure))
					failedChainIds.add(chain.chainId)
				}
			}

			return results
		}).pipe(
			Effect.withSpan("sync_server.process_batch", {
				attributes: {
					"batch.chain_count": request.chains.length,
					"batch.has_authz_metadata": request.authzMetadata !== undefined,
					"batch.pending_count": request.pendingEventCount ?? 0,
				},
			})
		)

	/**
	 * Fetch a single event by ID from this store.
	 * Used by other stores to replicate events.
	 *
	 * Content-address audit — no path re-encodes a decoded stored payload:
	 * - append paths encode NEW current-shape payloads, then hash them;
	 * - replicate paths hash the payload exactly as received over the wire;
	 * - push paths (`getPendingChains` → `persistChain`) send raw stored payloads;
	 * - serve paths (`fetchEvent`, `fetchByFilter`) send the node's `encodedPayload`.
	 */
	const fetchEvent = (
		request: FetchEventRequest,
		gate?: SyncCallerGate
	): Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | PersistedStorageError> =>
		Effect.gen(function* () {
			const found = yield* eventStore.getById(request.eventId).pipe(
				Effect.mapError((e) => {
					if (e._tag === "EventNotFoundError") {
						return new EventNotFoundInRemoteError({
							eventId: request.eventId,
						})
					}
					return e as PersistedStorageError
				})
			)
			// The stored form, which a read event does not carry: the same event,
			// read by its tag and id without decoding.
			const node: ServedNode = yield* eventStore
				.query(
					makeLineageEventFilter(eventStore.registry, found.tag, {
						tracesTo: {},
						ids: [found.id],
					}),
					{ decode: false }
				)
				.pipe(
					Effect.flatMap(Stream.runHead),
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.fail(new EventNotFoundInRemoteError({ eventId: request.eventId })),
							onSome: Effect.succeed,
						})
					)
				)

			// An event the caller may not read is answered as absent: whether it
			// exists is not theirs to learn.
			const readable = gate === undefined ? [true] : yield* gate.canRead([node], "FetchEvent")
			if (readable[0] !== true) {
				return yield* new EventNotFoundInRemoteError({ eventId: request.eventId })
			}

			// Send the payload and backlinks exactly as stored: the id was hashed
			// from them. Re-encoding the decoded `payload` is not equivalent —
			// decoding may upcast a revised payload shape — nor is a read
			// event's `parents`, which carries read-time migrated backlinks. The
			// receiver's content-address check would reject either.
			return {
				id: toWireEventId(node.id),
				tag: node.tag,
				payload: node.encodedPayload,
				occurredAt: node.occurredAt,
				persistedAt: node.stored.persistedAt,
				backlinks: toWireBacklinks(node.parents as Record<string, EventIdBrand>),
				...(node.rev === undefined ? {} : { rev: node.rev }),
			} satisfies FetchEventResponse
		}).pipe(
			Effect.withSpan("sync_server.fetch_event", {
				attributes: {
					"event.id": request.eventId,
				},
			})
		)

	/**
	 * Fetch events matching filters with pagination.
	 */
	const fetchByFilter = (
		request: {
			readonly filters: ReadonlyArray<{
				readonly eventTag: string
				readonly payloadPredicate: unknown
				readonly tracesTo: Record<string, ReadonlyArray<string>>
			}>
			readonly limit: number
			readonly cursor?: string
		},
		gate?: SyncCallerGate
	): Effect.Effect<
		{
			readonly events: ReadonlyArray<FetchEventResponse>
			/**
			 * The closure of this page, deduplicated once and with the page itself
			 * subtracted — what the caller must hold before it can insert any of
			 * these.
			 */
			readonly ancestorIds: ReadonlyArray<FetchEventResponse["id"]>
			readonly totalCount: number
			readonly nextCursor?: string
		},
		PersistedStorageError
	> =>
		Effect.gen(function* () {
			// 1. Parse cursor: an encoded store position (the one `nextCursor`
			// returned). One that does not decode is refused here; one another
			// store instance issued is refused by the read.
			const from =
				request.cursor === undefined || request.cursor === ""
					? undefined
					: Option.map(decodePosition(request.cursor as Position), () => request.cursor as Position)
			if (from !== undefined && Option.isNone(from)) {
				return yield* new PersistedStorageError({
					message: `Invalid cursor: "${request.cursor}" is not a store position`,
				})
			}
			const bounds: QueryBounds = from === undefined ? {} : { from: from.value }

			// 2. Validate filters
			if (request.filters.length === 0) {
				return yield* new PersistedStorageError({
					message: "FetchByFilter requires at least one filter",
				})
			}

			const filterTags = request.filters.map((f) => f.eventTag)
			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: tags=[${filterTags.join(", ")}], limit=${request.limit}, cursor=${request.cursor ?? "none"}`
			)

			const filters = request.filters.map((f) => ({
				_tag: "LineageEventFilter" as const,
				eventTag: f.eventTag,
				payloadPredicate: f.payloadPredicate ?? true,
				tracesTo: f.tracesTo ?? {},
			}))

			// TS limitation, confirmed by removing the cast (TS2345, then TS2352 for
			// a direct `as`): `filters` is built at runtime from the wire request
			// (any registry, any tag, any JsonLogic predicate), but
			// `count`/`query` each infer their own `Reg`/`T` per call
			// from a statically-known filter array — there is no `Reg` this dynamic
			// construction can name. Same "registry generic narrowing requires
			// cast" family the store clients already carry (takes 2/3): "Types of
			// property 'payloadPredicate' are incompatible… Type '{}' is not
			// assignable to type 'TypedRulesLogic<any>'," and the two types don't
			// overlap enough for a direct `as` (TS2352), hence `as unknown as`.
			type AnyLineageFilters = ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>

			// 3. Count matching events
			const totalCount = yield* eventStore
				.count(or(...(filters as unknown as AnyLineageFilters)), bounds)
				.pipe(
					Effect.catch(
						(e) =>
							new PersistedStorageError({
								message: `count failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
								cause: e,
							})
					)
				)

			// 4. Stream matching events up to limit
			const stream = yield* eventStore
				.query(or(...(filters as unknown as AnyLineageFilters)), { ...bounds, decode: false })
				.pipe(
					Effect.catch(
						(e) =>
							new PersistedStorageError({
								message: `query failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
								cause: e,
							})
					)
				)

			const matched: ReadonlyArray<ServedNode> = yield* stream.pipe(
				Stream.take(request.limit),
				Stream.runCollect,
				Effect.map((chunk) => Array.from(chunk)),
				Effect.catch((e) =>
					Effect.fail(
						new PersistedStorageError({
							message: `Stream collection failed for tags=[${filterTags.join(", ")}]: ${String(e)}`,
							cause: e,
						})
					)
				)
			)

			// 5. Leave out what the caller may not read. The cursor below still
			// follows `matched`, so a page thinned by the gate doesn't end the
			// paging early. `totalCount` stays the unfiltered count: clients use
			// it only to notice change.
			const readable =
				gate === undefined ? undefined : yield* gate.canRead(matched, "FetchByFilter")
			const nodes =
				readable === undefined ? matched : matched.filter((_, i) => readable[i] === true)

			// 6. Map to response format — payloads and backlinks go out exactly as
			// stored (see fetchEvent), never re-encoded from the decoded view.
			const events = nodes.map(
				(node) =>
					({
						id: toWireEventId(node.id),
						tag: node.tag,
						payload: node.encodedPayload,
						occurredAt: node.occurredAt,
						persistedAt: node.stored.persistedAt,
						backlinks: toWireBacklinks(node.parents as Record<string, EventIdBrand>),
						...(node.rev === undefined ? {} : { rev: node.rev }),
					}) satisfies FetchEventResponse
			)

			// The closure of the page, deduplicated and with the page subtracted:
			// a seed is replicated in its own right, so naming it as its own
			// ancestor would just make the caller subtract it again.
			const pageIds = new Set(events.map((event) => String(event.id)))
			const ancestorIds = new Set<string>()
			for (const node of nodes) {
				for (const id of node.ancestors) {
					if (!pageIds.has(String(id))) ancestorIds.add(String(id))
				}
			}

			const lastEvent = matched[matched.length - 1]
			const lastSeq = lastEvent === undefined ? undefined : sequenceOf(lastEvent)
			const nextCursor =
				matched.length >= request.limit && lastSeq ? sequencePosition(lastSeq) : undefined

			yield* Effect.logInfo(
				`[SyncServer] fetchByFilter: returning ${events.length}/${totalCount} events, nextCursor=${nextCursor ?? "none"}`
			)

			return {
				events,
				totalCount,
				nextCursor,
				ancestorIds: toWireEventIds(ancestorIds as Iterable<EventIdBrand>),
			}
		}).pipe(
			Effect.catchCause((cause) =>
				Effect.gen(function* () {
					yield* Effect.logError(`[SyncServer] fetchByFilter failed`, { cause })
					return yield* new PersistedStorageError({
						message: `fetchByFilter internal error: ${cause}`,
						cause,
					})
				})
			),
			Effect.withSpan("sync_server.fetch_by_filter", {
				attributes: {
					"filter.count": request.filters.length,
					"filter.tags": request.filters.map((f) => f.eventTag).join(","),
					"request.limit": request.limit,
				},
			})
		)

	return {
		processChain,
		processBatch,
		isProcessed: (chainId: string) => Ref.get(processedRef).pipe(Effect.map((m) => m.has(chainId))),
		getProcessedTime: (chainId: string) =>
			Ref.get(processedRef).pipe(Effect.map((m) => m.get(chainId))),
		fetchEvent,
		fetchByFilter,
	} satisfies SyncServerService
})

/**
 * Layer that provides the SyncServer service.
 */
export const SyncServerLive: Layer.Layer<SyncServer, never, EventStore | Sequenced | SyncInbox> = Layer.effect(
	SyncServer,
	make
)

// ============================================================================
// Namespace with Utilities
// ============================================================================

/**
 * Utilities for working with the SyncServer.
 */
// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers/utilities
export namespace SyncServer {
	/**
	 * Build a dependency graph from chains.
	 */
	export const buildDependencies = buildDependencyGraph

	/**
	 * Sort chains topologically by dependencies.
	 */
	export const sortByDependencies = topologicalSort

	/**
	 * Check if chains have circular dependencies.
	 */
	export const hasCycles = (chains: readonly EventChainType[]): boolean => {
		try {
			topologicalSort(chains)
			return false
		} catch {
			return true
		}
	}

	/**
	 * Get chains that have no dependencies (can be processed first).
	 */
	export const getRoots = (chains: readonly EventChainType[]): readonly EventChainType[] => {
		const graph = buildDependencyGraph(chains)
		return chains.filter((c) => {
			const deps = graph.dependencies.get(c.chainId)
			return !deps || deps.size === 0
		})
	}

	/**
	 * Partition batch results into ACKs and errors.
	 */
	export const partitionResults = (
		results: readonly Result.Result<ChainAck, SyncError>[]
	): { acks: ChainAck[]; errors: SyncError[] } => {
		const acks: ChainAck[] = []
		const errors: SyncError[] = []

		for (const result of results) {
			if (Result.isSuccess(result)) {
				acks.push(result.success)
			} else {
				errors.push(result.failure)
			}
		}

		return { acks, errors }
	}
}
