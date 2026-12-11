import { Context, Data, Effect, Layer } from "effect"

import { EventTagMismatchError, StoredPayloadUndecodable } from "./StoreErrors.js"

import type { Delivered, Position, PositionFromAnotherInstance, QueryBounds, SubscribeOptions } from "./Position.js"
import type { ChainExecutionError, DraftEventChain } from "./DraftEventChain.js"
import type { EventChain } from "./EventChain.js"
import type { PayloadNotCanonical } from "./EventHash.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { CaptureOptions, ReadContext } from "./ReadContext.js"
import type { StoreLayout } from "./Migrations.js"
import type { EventIdBrand, LiveEventNode, LiveEventNodeSingle } from "./GraphNode.js"
import type { FilterExpr, RegistryOfFilter, TagsOfFilter } from "./LineageEventFilter.js"
import type {
	ContentAddressMismatch,
	EventNotFoundError,
	GraphStoreError,
	InvalidBacklinkTag,
	MissingCausalParent,
	OptimisticLockError,
	PersistedStorageError,
	UnregisteredEventTag,
} from "./StoreErrors.js"
import type { Fetcher, FetchEventResponse, LocalTagStats, ReplicationResult } from "./SyncPorts.js"
import type { DateTime, Scope, Stream } from "effect"

/**
 * Result of appending events to the store.
 *
 * @template Reg - The event registry type
 * @template Defined - The defined node names (from DraftEventChain) or never for raw arrays
 *
 * **Determinism contract**: event IDs are content-addressed — the hash of each
 * event's canonical `(tag, payload, occurredAt, backlinks)`. Appending the same
 * chain to any store (Postgres, SQLite, memory) yields the *same* `ids` and
 * `namedIds`. IDs are derived, not allocated.
 *
 * **Idempotence contract**: because an ID *is* the content, appending an event
 * that already exists is a no-op rather than an error. Every store skips such
 * events on write. `ids`/`namedIds` therefore always describe the *whole* chain
 * — they are pure functions of the content and do not depend on what the store
 * already held. `insertedIds` is the subset actually written by this call.
 *
 * Same ID means same content by construction, so a skipped event is not
 * "deduplicated" — it is *convergence*: two writers independently recording a
 * bit-identical fact arrive at the same event, which is the correct outcome.
 * Stores do not re-read and compare stored content on collision; a mismatch
 * there would mean the hash itself is broken.
 */
export type AppendResult<
	Reg extends SealedEventRegistry,
	Defined extends Record<string, string> = Record<string, never>,
> = {
	/**
	 * All content-addressed event IDs in chain (topological) order, whether or
	 * not this call is what wrote them.
	 */
	readonly ids: ReadonlyArray<EventIdBrand<keyof Reg["events"] & string>>
	/** Named event IDs (only populated when appending a DraftEventChain) */
	readonly namedIds: {
		readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]>
	}
	/**
	 * The subset of `ids` this call actually persisted, in chain order. IDs in
	 * `ids` but absent here already existed in the store and were skipped.
	 * An empty array means the entire chain had already converged.
	 */
	readonly insertedIds: ReadonlyArray<EventIdBrand<keyof Reg["events"] & string>>
	/**
	 * The store position after the chain: past *all* of its events — newly
	 * inserted and pre-existing alike. Reading it as "the store is at least
	 * this far along for this chain" holds regardless of how much converged.
	 * As a read's `from`, it reads what came after the chain.
	 */
	readonly position: Position
}


/**
 * Why a stored row could not be read: its tag is not in this build's registry
 * (`UNKNOWN_TAG`), it records a payload revision newer than the registry knows
 * (`NEWER_REVISION`, `evolution.md` §2 rule 2), or its payload does not decode
 * with the registry's schema (`PAYLOAD`). Every store reports these three the
 * same way. `READ` is the projector runtime's:
 * the event decodes, but a read its handler made (an ancestor's `fetch`) hit a
 * row that does not, so the event is skipped under its own sequence.
 */
export type UndecodableReason = "UNKNOWN_TAG" | "NEWER_REVISION" | "PAYLOAD" | "READ"

/**
 * One stored row this build cannot read, reported per event instead of failing
 * the whole read (owner's decision (a), projector runtime plan, 2026-10-15).
 *
 * A read reports it only to a caller that asks (`QueryOptions.onUndecodable`,
 * `SubscribeOptions.onUndecodable`): the projector runtimes, which record it,
 * skip it and continue. Every other read (commands' requirement reads,
 * `getById`, a ghost `fetch`) still fails, with the named defect
 * {@link StoredPayloadUndecodable}: a requirement read over a history with a
 * hole could pass a requirement it should fail.
 */
export class UndecodableEvent extends Data.TaggedClass("UndecodableEvent")<{
	readonly sequenceNumber: number
	readonly eventId: string
	readonly tag: string
	readonly reason: UndecodableReason
	readonly detail: string
}> {
	/** The named defect a read raises when its caller did not ask for per-event reports. */
	toDefect(): StoredPayloadUndecodable {
		return new StoredPayloadUndecodable({
			eventId: this.eventId,
			tag: this.tag,
			detail: `${this.reason} at sequence ${this.sequenceNumber}: ${this.detail}`,
		})
	}
}

/**
 * Called, in stream order, for each stored row the read cannot decode; the
 * row is then left out of the stream and the read continues. Without it the
 * read fails with {@link StoredPayloadUndecodable} (a defect).
 */
export type OnUndecodable = (event: UndecodableEvent) => Effect.Effect<void>

/** Options of `query` that decodes (the default): its bounds, and what to do with a row that does not decode. */
export interface QueryOptions extends QueryBounds {
	readonly decode?: true
	/** Report and skip rows that do not decode instead of failing the read. */
	readonly onUndecodable?: OnUndecodable
}

/** Options of `query` with `decode: false`: its bounds; nothing is decoded, so nothing is undecodable. */
export interface EncodedQueryOptions extends QueryBounds {
	readonly decode: false
}

/** Read options that carry no bound: the read cannot fail {@link PositionFromAnotherInstance}. */
export interface Unbounded {
	readonly from?: undefined
	readonly upTo?: undefined
}

/**
 * A stored event as `query` with `decode: false` returns it: identity, timing and the
 * payload and backlinks exactly as stored, never decoded by the registry.
 *
 * The fields mean what the same-named fields of `LiveEventNodeSingle` mean
 * (`encodedPayload` is the canonical JSON form the id was hashed from).
 * Backlinks added by `EventRegistry.addBacklink` are NOT derived here, and a
 * revised payload is NOT upcast: the reader decodes the part it needs with its
 * own (narrow) schema.
 */
export interface EncodedEventNode<Tag extends string = string> {
	readonly id: EventIdBrand<Tag>
	readonly tag: Tag
	readonly encodedPayload: unknown
	readonly encodedBacklinks: Readonly<Record<string, string>>
	/** Where the store placed the event in its order. */
	readonly sequenceNumber: number
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	readonly syncedAt: DateTime.Utc
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * stored beside the event and outside its id's preimage; absent for an event
	 * stored before revisions were recorded.
	 */
	readonly rev?: number | undefined
}


/**
 * Derives one service from another a layer provides (v3's `Layer.project`):
 * the stores build `EventStore` once and expose `EventStoreReader` /
 * `EventStoreWriter` as views over the same instance.
 */
export const projectLayer = <A, E, R, I extends A, S, I2, S2>(
	self: Layer.Layer<A, E, R>,
	from: Context.Key<I, S>,
	to: Context.Key<I2, S2>,
	f: (service: S) => S2
): Layer.Layer<I2, E, R> =>
	Layer.flatMap(self, (context) => Layer.succeed(to, f(Context.get(context, from))))

/** `getById`: by id alone, or by id and the tag the caller expects. */
export interface GetById {
	/** The stored event with this id; fails {@link EventNotFoundError} when the store holds none. */
	<Reg extends SealedEventRegistry, T extends keyof Reg["events"] & string>(
		id: string
	): Effect.Effect<LiveEventNode<Reg, T>, EventNotFoundError | PersistedStorageError>
	/**
	 * The stored event with this id, of tag `tag`; fails
	 * {@link EventNotFoundError} when the store holds none and
	 * {@link EventTagMismatchError} when the event it holds has another tag.
	 */
	<Reg extends SealedEventRegistry, T extends keyof Reg["events"] & string>(
		id: string,
		tag: T
	): Effect.Effect<
		LiveEventNodeSingle<Reg, T>,
		EventNotFoundError | EventTagMismatchError | PersistedStorageError
	>
}

/**
 * The core store service: what every store implements. A store's layer
 * provides it with its reader and writer views and with each capability the
 * store implements (`Sequenced`, `Prunable`: `StoreCapabilities.ts`), so a
 * program that needs a capability a store does not have fails to compile
 * against that store's layer instead of failing when it runs.
 *
 * The sync members (`replicateFromRemote` through `getPendingChains`) stay
 * here until the sync ports take them (T28, part 3).
 */
export class EventStore extends Context.Service<
	EventStore,
	{
		/** The registry the store was opened with: it decodes every read, and the store refuses tags it does not declare. */
		readonly registry: SealedEventRegistry

		/**
		 * The store's layout: the version of its stored structure after its
		 * numbered migration steps, and its id format version (MG01). A store
		 * refuses to open a layout newer than its code (`StoreLayoutTooNew`).
		 */
		readonly layout: StoreLayout

		/**
		 * Appends a chain whose input slots are all satisfied (`Required` is
		 * `{}`; otherwise the call does not compile), all or nothing.
		 *
		 * Ids are content addresses ({@link AppendResult}): an event the store
		 * already holds is skipped, not written again. With `validatedAgainst`,
		 * fails {@link OptimisticLockError} when an event a pinned filter of
		 * that context matches was stored after the context's position, and
		 * {@link PositionFromAnotherInstance} when another store instance
		 * captured the context. Every backlink names a stored event or an
		 * earlier event of the chain ({@link MissingCausalParent}) of a tag the
		 * registry declares for that key ({@link InvalidBacklinkTag}).
		 */
		readonly append: <
			Reg extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<Reg, Defined, Required>,
			options?: {
				readonly validatedAgainst?: ReadContext<Reg>
				/**
				 * The command run's 32-byte seed (`docs/spec/event-id.md` §4.1): an
				 * occurrence tag's `$nonce` is derived from it, so a retry with the same
				 * seed appends the same ids. Drawn for this append when absent.
				 */
				readonly seed?: Uint8Array
			}
		) => keyof Required extends never
			? Effect.Effect<
					AppendResult<Reg, Defined>,
					| OptimisticLockError
					| PositionFromAnotherInstance
					| GraphStoreError
					| ChainExecutionError
				>
			: never

		/**
		 * Matching events as they are held: the backlog, then arrivals.
		 *
		 * Delivers new events only; a rewrite of an event already held (sync
		 * bookkeeping) is never delivered. It attaches before returning, so a
		 * write after this resolves is delivered however late the stream is
		 * first pulled, and the backlog/tail seam neither drops nor repeats an
		 * event. The backlog puts parents before children; arrivals come in
		 * arrival order. See `SubscribeOptions` and `Delivered` for `from`,
		 * `until` and the cursor contract.
		 */
		readonly subscribe: <
			Reg extends SealedEventRegistry,
			Tag extends keyof Reg["events"] & string,
			Filters extends FilterExpr<Reg, Tag>,
		>(
			filter: Filters,
			options?: SubscribeOptions
		) => Effect.Effect<
			Stream.Stream<
				Delivered<LiveEventNode<Reg, TagsOfFilter<Filters>>>,
				PersistedStorageError
			>,
			PersistedStorageError,
			Scope.Scope
		>

		/** One stored event by id, optionally of an expected tag ({@link GetById}). */
		readonly getById: GetById

		/**
		 * A snapshot for a command: the store's current position (`at`, issued
		 * by this store) and, per named filter, the matching events up to and
		 * including `at`. Each stream reads the snapshot however late it is
		 * consumed, and each can be consumed on its own.
		 *
		 * Passed to `append` as `validatedAgainst`, it makes the append fail
		 * when an event one of its filters matches was stored after `at`. A
		 * read named in `options.advisory` is read like any other but left out
		 * of that check ({@link CaptureOptions}).
		 */
		readonly captureContext: <
			Reg extends SealedEventRegistry,
			F extends Record<string, FilterExpr<Reg>>,
		>(
			filters: F,
			options?: CaptureOptions<F>
		) => Effect.Effect<ReadContext<Reg, F>, PersistedStorageError, never>

		/**
		 * The stored events a filter expression matches, in the store's order,
		 * within the options' bounds when given (after `from`, up to and
		 * including `upTo`); a bound another store instance issued fails
		 * {@link PositionFromAnotherInstance}.
		 *
		 * Decoded by the registry by default (added backlinks derived, revised
		 * payloads upcast): a stored event that does not decode fails the read
		 * (the defect {@link StoredPayloadUndecodable}) unless `onUndecodable`
		 * is given, which is told of it instead and the read goes on. With
		 * `decode: false`, each event as stored ({@link EncodedEventNode}), so
		 * a caller decodes only the part it needs.
		 */
		readonly query: {
			/** Every matching event, as stored. */
			<F extends FilterExpr<SealedEventRegistry, string>>(
				filter: F,
				options: EncodedQueryOptions & Unbounded
			): Effect.Effect<
				Stream.Stream<EncodedEventNode<TagsOfFilter<F>>, PersistedStorageError>,
				PersistedStorageError
			>
			/** The matching events within the bounds, as stored. */
			<F extends FilterExpr<SealedEventRegistry, string>>(
				filter: F,
				options: EncodedQueryOptions
			): Effect.Effect<
				Stream.Stream<EncodedEventNode<TagsOfFilter<F>>, PersistedStorageError>,
				PersistedStorageError | PositionFromAnotherInstance
			>
			/** Every matching event, decoded. */
			<F extends FilterExpr<SealedEventRegistry, string>, Reg extends SealedEventRegistry = RegistryOfFilter<F>>(
				filter: F,
				options?: QueryOptions & Unbounded
			): Effect.Effect<
				Stream.Stream<LiveEventNode<Reg, TagsOfFilter<F>>, PersistedStorageError>,
				PersistedStorageError
			>
			/** The matching events within the bounds, decoded. */
			<F extends FilterExpr<SealedEventRegistry, string>, Reg extends SealedEventRegistry = RegistryOfFilter<F>>(
				filter: F,
				options: QueryOptions
			): Effect.Effect<
				Stream.Stream<LiveEventNode<Reg, TagsOfFilter<F>>, PersistedStorageError>,
				PersistedStorageError | PositionFromAnotherInstance
			>
		}

		/**
		 * How many events `query` would return for the same filter and
		 * bounds, without reading or decoding them.
		 */
		readonly count: {
			/** Every matching event. */
			<F extends FilterExpr<SealedEventRegistry, string>>(
				filter: F,
				options?: Unbounded
			): Effect.Effect<number, PersistedStorageError>
			<F extends FilterExpr<SealedEventRegistry, string>>(
				filter: F,
				options: QueryBounds
			): Effect.Effect<number, PersistedStorageError | PositionFromAnotherInstance>
		}

		// ================================================================
		// Sync members (move to the sync ports in T28, part 3)
		// ================================================================

		/**
		 * Holds the event `eventId` locally: `AlreadyExists` when the store
		 * holds it, else `Fetched` after the `Fetcher` fetched it and
		 * `insertReplicatedEvent` stored it (with that member's checks).
		 */
		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<
			ReplicationResult,
			| PersistedStorageError
			| PayloadNotCanonical
			| ContentAddressMismatch
			| UnregisteredEventTag
			| MissingCausalParent
			| InvalidBacklinkTag,
			Fetcher
		>

		/**
		 * Stores an event received from a remote, which is untrusted. Fails,
		 * storing nothing, with {@link PayloadNotCanonical} when the event
		 * breaks the canonical-form rules (`docs/spec/event-id.md` §6),
		 * {@link ContentAddressMismatch} when its content does not hash to its
		 * id, {@link UnregisteredEventTag} when the registry does not declare
		 * its tag, {@link MissingCausalParent} when a parent is not stored, and
		 * {@link InvalidBacklinkTag} when a parent's tag is not one the
		 * registry declares for that backlink key; these checks run before the
		 * "already held" shortcut. The event's ancestors are derived from its
		 * parents, never taken from the sender.
		 */
		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<
			void,
			| PersistedStorageError
			| PayloadNotCanonical
			| ContentAddressMismatch
			| UnregisteredEventTag
			| MissingCausalParent
			| InvalidBacklinkTag
		>

		/** Events authored here, not replicated, not local-only and not yet marked synced, in the store's order. */
		readonly getPendingLocalEvents: <Reg extends SealedEventRegistry>() => Effect.Effect<
			ReadonlyArray<LiveEventNode<Reg>>,
			PersistedStorageError
		>

		/** Marks these events synced: they leave `getPendingLocalEvents` and `getPendingChains`. */
		readonly markEventsSynced: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<void, PersistedStorageError>

		/**
		 * What the store holds, per event tag, by sync state, counted without
		 * reading any payload.
		 */
		readonly localStats: () => Effect.Effect<ReadonlyArray<LocalTagStats>, PersistedStorageError>

		/**
		 * The pending events (`getPendingLocalEvents`) as chains ready to send:
		 * each chain is causally closed over its pending ancestors and lists
		 * its events in topological order. `options` bounds the selection by a
		 * time window and a batch budget ({@link PendingChainsOptions}).
		 */
		readonly getPendingChains: (
			deviceId: string,
			options?: PendingChainsOptions
		) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
	}
>()("EventStore") {}

/** Every member of {@link EventStore}: what a store layer puts in the core service. */
const coreMembers = [
	"registry",
	"layout",
	"append",
	"subscribe",
	"getById",
	"captureContext",
	"query",
	"count",
	"replicateFromRemote",
	"insertReplicatedEvent",
	"getPendingLocalEvents",
	"markEventsSynced",
	"localStats",
	"getPendingChains",
] as const satisfies ReadonlyArray<keyof EventStore["Service"]>

/**
 * The members of {@link EventStore} a reader sees: reads, subscriptions and the
 * pending-work queries. {@link EventStoreReader}'s shape is exactly this pick.
 */
const readerMembers = [
	"registry",
	"subscribe",
	"getById",
	"captureContext",
	"query",
	"count",
	"getPendingLocalEvents",
	"getPendingChains",
] as const satisfies ReadonlyArray<keyof EventStore["Service"]>

/**
 * The members of {@link EventStore} a writer sees: append and the replication
 * writes. {@link EventStoreWriter}'s shape is exactly this pick.
 */
const writerMembers = [
	"registry",
	"append",
	"replicateFromRemote",
	"insertReplicatedEvent",
	"markEventsSynced",
] as const satisfies ReadonlyArray<keyof EventStore["Service"]>

/**
 * Read-only view of the EventStore: a `Pick` of its members.
 * Use this for consumers that only need to query/subscribe (e.g. projectors).
 * Each store's layer provides it from the same instance as `EventStore` (B9).
 */
export class EventStoreReader extends Context.Service<
	EventStoreReader,
	Pick<EventStore["Service"], (typeof readerMembers)[number]>
>()("EventStoreReader") {}

/**
 * Write-only view of the EventStore: a `Pick` of its members.
 * Use this for consumers that only need to append events (e.g. command handlers).
 * Each store's layer provides it from the same instance as `EventStore` (B9).
 */
export class EventStoreWriter extends Context.Service<
	EventStoreWriter,
	Pick<EventStore["Service"], (typeof writerMembers)[number]>
>()("EventStoreWriter") {}

/** The named members of `store` that it defines (an optional member it leaves out stays out). */
export const pickMembers = <S extends object, K extends keyof S>(
	store: S,
	keys: ReadonlyArray<K>
): Pick<S, K> => {
	const view: Partial<Pick<S, K>> = {}
	for (const key of keys) {
		if (store[key] !== undefined) view[key] = store[key]
	}
	return view as Pick<S, K>
}

/** The core service of a store instance: its {@link coreMembers}, the same functions. */
export const coreOf = (store: EventStore["Service"]): EventStore["Service"] =>
	pickMembers(store, coreMembers)

/** The reader view of a store instance: its {@link readerMembers}, the same functions. */
export const readerOf = (store: EventStore["Service"]): EventStoreReader["Service"] =>
	pickMembers(store, readerMembers)

/** The writer view of a store instance: its {@link writerMembers}, the same functions. */
export const writerOf = (store: EventStore["Service"]): EventStoreWriter["Service"] =>
	pickMembers(store, writerMembers)

/**
 * `getById` with the optional expected tag, over a store's by-id lookup:
 * each store implements the lookup, and this adds the tag check every store
 * shares.
 */
export const getByIdWithTag = (
	lookup: (
		id: string
	) => Effect.Effect<
		LiveEventNode<SealedEventRegistry, string>,
		EventNotFoundError | PersistedStorageError
	>
): GetById =>
	((id: string, tag?: string) =>
		tag === undefined
			? lookup(id)
			: Effect.flatMap(lookup(id), (node) =>
					node.tag === tag
						? Effect.succeed(node)
						: Effect.fail(new EventTagMismatchError({ id, expectedTag: tag, actualTag: node.tag }))
				).pipe(
					Effect.withSpan("graph_eventstore.getByIdAndTag", {
						attributes: { "eventstore.event_id": id, "eventstore.expected_tag": tag },
					})
				)) as GetById

/**
 * @internal. A store's `query` over its decoding read
 * `(filter, bounds, options)` and its stored-form read `(filter, bounds)`:
 * `decode: false` takes the second. TS limitation: an implementation cannot
 * be checked against an overloaded type, so the stores' reads are taken
 * loosely and the result is cast to the member's overloads.
 */
export const queryOf = (
	decoded: (filter: never, bounds?: never, options?: never) => unknown,
	encoded: (filter: never, bounds?: never) => unknown
): EventStore["Service"]["query"] =>
	((filter: never, options?: QueryOptions | EncodedQueryOptions) =>
		options?.decode === false
			? encoded(filter, options as never)
			: decoded(filter, options as never, options as never)) as EventStore["Service"]["query"]
