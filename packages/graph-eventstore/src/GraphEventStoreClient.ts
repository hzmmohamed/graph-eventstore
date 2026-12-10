import { Context, Data, Effect, Layer, Schema } from "effect"

import type { Delivered, SubscribeOptions } from "./Cursor.js"
import type { ChainExecutionError, DraftEventChain } from "./DraftEventChain.js"
import type { EventChain } from "./EventChain.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { SealedEventRegistry, WritePayloadEncoded } from "./EventRegistry.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { EventIdBrand, LiveEventNode, LiveEventNodeSingle } from "./GraphNode.js"
import type { LineageEventFilter, TagsFromFilters } from "./LineageEventFilter.js"
import type { Fetcher } from "./SyncClient.js"
import type { FetchEventResponse } from "./SyncProtocol.js"
import type { DateTime, Scope, Stream } from "effect"

// Define a schema for the branded type
export const SequenceNumberSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
	Schema.brand("SequenceNumber")
)
export type SequenceNumber = Schema.Schema.Type<typeof SequenceNumberSchema>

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
	 * The highest sequence number across *all* events in the chain — newly
	 * inserted and pre-existing alike. Reading it as "the store is at least
	 * this far along for this chain" holds regardless of how much converged.
	 */
	readonly lastSequenceNumber: SequenceNumber
}

export type DraftRegistryEventUnionWithNow<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = {
	[K in keyof Reg["events"] & string]: {
		readonly tag: K
		readonly payload: WritePayloadEncoded<Reg["events"][K]>
		readonly occurredAt: DateTime.Utc
		readonly backlinks: {
			readonly [K in keyof Reg["events"][Tag]["backlinks"] &
				string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
				? EventIdBrand<Reg["events"][Tag]["backlinks"][K][number] & string>
				: EventIdBrand<Reg["events"][Tag]["backlinks"][K] & string>
		}
	}
}[keyof Reg["events"] & string]

export class MissingCausalParent extends Schema.TaggedError<MissingCausalParent>()(
	"MissingCausalParent",
	{ id: Schema.String }
) {}

/**
 * A backlink resolved to an event that exists — of the wrong tag.
 *
 * `MissingCausalParent` proves a parent is *there*; it says nothing about
 * what it is. The registry declares, per event tag and backlink key, which
 * tag(s) the target may carry (`backlinkTargets`); this is the check that
 * the target's actual tag is one of them. Incident, 2026-11-08: a
 * `RespondentRefused` carried a `scheduledSurveyAssignment` backlink
 * (declared target `ScheduledSurveyAssignedToFR`) whose id was actually a
 * `QuestionnaireSurveyScheduled` — a real id, the wrong kind — and it passed
 * every DAG and invariant check on the way into the store because none of
 * them looks at the target's tag.
 */
export class InvalidBacklinkTag extends Schema.TaggedError<InvalidBacklinkTag>()(
	"InvalidBacklinkTag",
	{
		eventTag: Schema.String,
		backlinkKey: Schema.String,
		targetId: Schema.String,
		actualTag: Schema.String,
		expectedTags: Schema.Array(Schema.String),
	}
) {
	get message() {
		return `backlink "${this.backlinkKey}" on ${this.eventTag} names ${this.targetId}, tagged ${this.actualTag}, but only [${this.expectedTags.join(", ")}] is declared for that key`
	}
}

export class CycleDetected extends Schema.TaggedError<CycleDetected>()("CycleDetected", {
	eventTags: Schema.Array(Schema.String),
}) {}

export class PersistedStorageError extends Schema.TaggedError<PersistedStorageError>()(
	"PersistedStorageError",
	{
		message: Schema.String.pipe(Schema.optional),
		cause: Schema.Unknown.pipe(Schema.optional),
	}
) {}

/**
 * Why a store would not delete an event (`EventStore.deleteEvents`).
 *
 * - `HAS_DESCENDANTS`: another stored event, outside the ids being deleted,
 *   has it in its causal past. Deleting it would leave that event pointing
 *   at nothing — the DAG's one guarantee (a backlink's parent is there) would
 *   break for every read, rule check and sync of it.
 * - `PENDING`: authored here and not yet synced (and not local-only). It
 *   exists nowhere else, so deleting it would lose data.
 */
export const DeletionRefusalReason = Schema.Literals(["HAS_DESCENDANTS", "PENDING"])
export type DeletionRefusalReason = Schema.Schema.Type<typeof DeletionRefusalReason>

/**
 * `deleteEvents` refused the call, and deleted nothing. Lists every refused
 * id with its reason, so a caller can drop them and try the rest again.
 */
export class EventDeletionRefused extends Schema.TaggedError<EventDeletionRefused>()(
	"EventDeletionRefused",
	{
		refused: Schema.Array(Schema.Struct({ id: Schema.String, reason: DeletionRefusalReason })),
	}
) {
	get message() {
		return `refused to delete ${this.refused.length} event(s): ${this.refused
			.slice(0, 5)
			.map((r) => `${r.id} (${r.reason})`)
			.join(", ")}`
	}
}

/**
 * An event this device has stopped trying to send, and why.
 *
 * Parking **propagates but does not spread**. If `P` is parked and `C` is an
 * unsynced descendant, submitting `C` earns a `MissingParentError` forever, so
 * discovery must skip it — but `C` is not parked: it is not at fault, it has
 * its own attempt count of zero, and it unblocks the instant `P` resolves.
 * Recording the block on `C` would make an unrelated server hiccup look like a
 * hundred broken events.
 */
export interface ParkedEvent {
	readonly id: string
	readonly tag: string
	readonly occurredAt: number
	readonly attempts: number
	readonly lastError: string
	readonly parkedAt: number
}

/**
 * One selector in a progress request: a lineage scope, optionally narrowed to a
 * span.
 *
 * Time is here rather than in the scope for the reason the scope grammar
 * requires: a scope must be closed under ancestors, and `occurredAt > T` is
 * not. A selector is the pairing, and it is what a *unit of work* is made of —
 * a survey's observations reach by lineage, its GPS trail only by when it
 * happened.
 */
export interface ScopeSelector {
	readonly scope: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
	/** Epoch millis, inclusive. Omit for no lower bound. */
	readonly from?: number
	/** Epoch millis, inclusive. Omit for no upper bound. */
	readonly to?: number
}

/** A named group of selectors — one row on a sync surface. */
export interface ScopeProgressRequest {
	readonly key: string
	readonly selectors: ReadonlyArray<ScopeSelector>
}

export interface ScopeProgress {
	/** Locally authored events in this bucket, sent or not. */
	readonly total: number
	readonly sent: number
	readonly pending: number
	/** Pending events parked, or held behind a parked ancestor. */
	readonly blocked: number
	/**
	 * `occurredAt` of the oldest pending event, or `null` when nothing pends.
	 *
	 * What the deadline floor is measured against, so a row can say *when* work
	 * will leave rather than only that it eventually will. Same axis the
	 * scheduler's `olderThan` uses, so the two cannot disagree about which
	 * events have crossed the line.
	 */
	readonly oldestPendingAt: number | null
}

export interface ScopeProgressResult {
	readonly buckets: ReadonlyMap<string, ScopeProgress>
	/**
	 * Everything locally authored that matched **no** request.
	 *
	 * Exact set subtraction, computed in the same pass — never a `NOT` filter,
	 * which the scope grammar makes inexpressible by construction (Heyting, not
	 * Boolean) and should stay that way.
	 *
	 * Its meaning is only as good as the request list: pass every unit and this
	 * is the true residual; pass a filtered subset and it silently absorbs the
	 * units you left out. Callers that render it must enumerate exhaustively.
	 */
	readonly unmatched: ScopeProgress
}

/**
 * OptimisticLockError - Context changed during append
 *
 * This error is thrown when CCC validation detects that the event stream
 * has changed between context capture and append, indicating a concurrent
 * modification.
 *
 * @example
 * try {
 *   yield* store.append(events, { validatedAgainst: context })
 * } catch (error) {
 *   if (error instanceof OptimisticLockError) {
 *     // Handle concurrent modification
 *   }
 * }
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
	readonly expectedSequence: number
	readonly actualSequence: number
}> {
	get message() {
		return `Expected ${this.expectedSequence} sequence number but got ${this.actualSequence}`
	}
}

/**
 * A store opened with `migrate: false` found the event table's schema missing
 * or at an older DDL hash, and no owner service migrated it in time.
 */
export class EventStoreSchemaPendingError extends Data.TaggedError("EventStoreSchemaPendingError")<{
	readonly table: string
	readonly expectedHash: string
}> {
	get message() {
		return `Event store table "${this.table}" is not at schema ${this.expectedHash} — waiting for a service that owns it to migrate`
	}
}

// We define a specialized error for the cache/lookup
export class EventNotFoundError extends Data.TaggedError("EventNotFoundError")<{
	readonly id: string
}> {}

export class EventTagMismatchError extends Data.TaggedError("EventTagMismatchError")<{
	readonly id: string
	readonly expectedTag: string
	readonly actualTag: string
}> {}

/**
 * StoredPayloadUndecodable - A stored event's payload does not decode with the
 * registry this build carries.
 *
 * Never a user mistake: it means a release changed an event's schema in a way
 * its stored rows no longer satisfy (an in-place edit where a `revisePayload`
 * was needed). Raised as a defect so it cannot be mistaken for "no data", and
 * named so whoever catches it can say which event and why.
 */
export class StoredPayloadUndecodable extends Schema.TaggedError<StoredPayloadUndecodable>()(
	"StoredPayloadUndecodable",
	{
		eventId: Schema.String,
		tag: Schema.String,
		detail: Schema.String,
	}
) {
	get message() {
		return `Stored ${this.tag} ${this.eventId} does not decode with this build's schema: ${this.detail}`
	}
}

/**
 * Why a stored row could not be read: its tag is not in this build's registry
 * (`UNKNOWN_TAG`), or its payload does not decode with the registry's schema
 * (`PAYLOAD`). The stores report these two. `READ` is the projector runtime's:
 * the event decodes, but a read its handler made (an ancestor's `fetch`) hit a
 * row that does not, so the event is skipped under its own sequence.
 */
export type UndecodableReason = "UNKNOWN_TAG" | "PAYLOAD" | "READ"

/**
 * One stored row this build cannot read, reported per event instead of failing
 * the whole read (owner's decision (a), projector runtime plan, 2026-10-15).
 *
 * A read reports it only to a caller that asks (`ReadOptions.onUndecodable`,
 * `SubscribeOptions.onUndecodable`): the projector runtimes, which record it,
 * skip it and continue. Every other read (commands' precondition reads,
 * `getById`, a ghost `fetch`) still fails, with the named defect
 * {@link StoredPayloadUndecodable}: a precondition read over a history with a
 * hole could pass an invariant it should fail.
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

/** Options of the reads that materialise nodes (`queryStream`). */
export interface ReadOptions {
	/** Report and skip rows that do not decode instead of failing the read. Postgres only: the other stores ignore it. */
	readonly onUndecodable?: OnUndecodable
}

/**
 * A stored event as `queryEncodedStream` returns it: identity, timing and the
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
	/** 0 in the KV store, which has no sequence numbers. */
	readonly sequenceNumber: number
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	readonly syncedAt: DateTime.Utc
}

/**
 * One stored row of a range read (`readRange`): the node, or the marker of a
 * row this build cannot decode, with an estimate of its stored size.
 */
export interface RangeItem {
	readonly item: LiveEventNode<SealedEventRegistry, string> | UndecodableEvent
	/** Stored size of the row's JSON columns (payload, backlinks, flat_ids), in bytes. */
	readonly storedBytes: number
}

/** What `readRange` returns: the rows in sequence order, and how far the read is complete. */
export interface RangeRead {
	readonly items: ReadonlyArray<RangeItem>
	/**
	 * Every stored row (of the asked tags) in `(after, complete]` is in `items`:
	 * `upTo` when the read returned fewer than `limit` rows, else the last row's
	 * sequence.
	 */
	readonly complete: number
}

/** Options of `readRange`. */
export interface RangeReadOptions {
	readonly after: number
	readonly upTo: number
	/** Only these tags; every tag the registry knows when absent (rows of unknown tags are left out). */
	readonly tags?: ReadonlyArray<string>
	readonly limit: number
}

/** Events of tags the registry does not know, between two sequence numbers (`unregisteredTagsBetween`). */
export interface UnregisteredTagCount {
	readonly tag: string
	readonly count: number
	readonly lastSequenceNumber: number
}

/**
 * ContentAddressMismatch - A replicated event's content does not hash to its ID.
 *
 * With content-addressed event IDs, an event's ID *is* the hash of its canonical
 * content. When pulling an event from a remote (untrusted) peer, we recompute
 * the hash from the received content and require it to equal the requested ID.
 * A mismatch means the peer sent tampered or corrupted data — the event is
 * rejected rather than stored.
 *
 * This is the trust boundary: local reads trust the store, but data crossing
 * the network is cryptographically verified against its own address.
 */
export class ContentAddressMismatch extends Schema.TaggedError<ContentAddressMismatch>()(
	"ContentAddressMismatch",
	{
		requested: Schema.String,
		computed: Schema.String,
	}
) {
	get message() {
		return `Content-address mismatch: requested ${this.requested} but content hashes to ${this.computed}`
	}
}

export class CommutativityViolationError extends Data.TaggedError("CommutativityViolationError")<{
	readonly violations: ReadonlyArray<{
		readonly eventTag: string
		readonly pathA: string
		readonly pathB: string
		readonly resolvedA: string
		readonly resolvedB: string
	}>
}> {
	get message() {
		const details = this.violations
			.map((v) => `${v.eventTag}: ${v.pathA} (${v.resolvedA}) ≠ ${v.pathB} (${v.resolvedB})`)
			.join("; ")
		return `Commutativity violation: ${details}`
	}
}

/**
 * An append tried to emit an event whose tag the registry has deprecated
 * (`EventRegistry.deprecate`). Deprecated events stay readable — stored and
 * replicated ones decode, and projectors still subscribe to them — but nothing
 * may write a new one. The type level already rejects the tag in
 * `DraftEventChain` and `.emits([...])`; this is the runtime backstop for
 * chains built around the types.
 */
export class DeprecatedEventEmitted extends Schema.TaggedError<DeprecatedEventEmitted>()(
	"DeprecatedEventEmitted",
	{
		tag: Schema.String,
		reason: Schema.String,
		supersededBy: Schema.Array(Schema.String),
	}
) {
	get message() {
		const instead =
			this.supersededBy.length > 0 ? ` Emit ${this.supersededBy.join(" or ")} instead.` : ""
		return `${this.tag} is deprecated and can no longer be emitted: ${this.reason}.${instead}`
	}
}

/**
 * A backlink added by `EventRegistry.addBacklink` could not be derived for a
 * stored event that predates it: its `migrate` failed, returned an id outside
 * the event's causal past, or returned an event of the wrong tag. Raised at
 * read time; reads surface it as the `cause` of a `PersistedStorageError`.
 */
export class BacklinkMigrationError extends Schema.TaggedError<BacklinkMigrationError>()(
	"BacklinkMigrationError",
	{
		eventId: Schema.String,
		tag: Schema.String,
		key: Schema.String,
		detail: Schema.String,
	}
) {
	get message() {
		return `Backlink "${this.key}" of ${this.tag} ${this.eventId} could not be migrated: ${this.detail}`
	}
}

/**
 * Result of replicateFromRemote — indicates whether the event was fetched
 * from the remote store or already existed locally.
 */
export type ReplicationResult =
	| { readonly _tag: "Fetched"; readonly event: FetchEventResponse }
	| { readonly _tag: "AlreadyExists"; readonly event: FetchEventResponse }

/**
 * AnyEmittableEvent - Represents an event that can be sent to the Event Store.
 * * It extracts the valid Tags from the registry and ensures the payload matches
 * the schema defined for that specific tag.
 */
export type AnyEmittableEvent<Reg extends SealedEventRegistry> = {
	[Tag in keyof Reg["events"] & string]: {
		/** The unique string identifier for the event type */
		readonly tag: Tag

		/** The business data, typed according to the registry definition */
		readonly payload: Schema.Schema.Type<Reg["events"][Tag]["payload"]>

		/** * Optional causal backlinks.
		 * These are IDs of previous events that this event "traces back" to.
		 */
		readonly backlinks?: Reg["events"][Tag] extends { backlinks: infer B } ? B : never
	}
}[keyof Reg["events"] & string]

export type GraphStoreError =
	| MissingCausalParent
	| InvalidBacklinkTag
	| CycleDetected
	| PersistedStorageError
	| EventNotFoundError
	| CommutativityViolationError
	| DeprecatedEventEmitted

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

// Declaring a tag for the Config service
export class EventStore extends Context.Service<
	EventStore,
	{
		/** The event registry this store was created with. */
		readonly registry: SealedEventRegistry

		readonly getLatestSequenceNumber: Effect.Effect<number, PersistedStorageError>

		/**
		 * The safe frontier, when the store has one (Postgres): every sequence
		 * number at or below it is committed or will never appear, so nothing
		 * can still be inserted below it. Stores that commit synchronously
		 * (memory) leave it out; their head is already safe.
		 */
		readonly safeFrontier?: Effect.Effect<number, PersistedStorageError>

		/**
		 * Events of tags this registry does not know, per tag, in `(after, upTo]`,
		 * when the store can count them (Postgres). No read delivers them; the
		 * projector runtimes call it when they advance past such a range, to say so.
		 */
		readonly unregisteredTagsBetween?: (
			after: number,
			upTo: number
		) => Effect.Effect<ReadonlyArray<UnregisteredTagCount>, PersistedStorageError>

		/**
		 * The safe frontier as it advances (the live tracker's changes; the
		 * current value first), when the store has one (Postgres). The shared
		 * feed (`projector/Feed.ts`) wakes on it.
		 */
		readonly safeFrontierChanges?: Stream.Stream<number>

		/**
		 * Rows in `(after, upTo]`, ascending by sequence, at most `limit`, decoded
		 * as `subscribe` decodes them (added backlinks migrated). A row that does
		 * not decode is its marker, in its place. Never reads past `upTo`; the
		 * caller passes a sequence at or below the safe frontier. Postgres only.
		 */
		readonly readRange?: (
			options: RangeReadOptions
		) => Effect.Effect<RangeRead, PersistedStorageError>

		/**
		 * Appends a DraftEventChain to the store.
		 *
		 * The chain must have all input slots satisfied (Required = {}).
		 * If inputs remain unsatisfied, the return type resolves to `never`
		 * and the call cannot compile.
		 *
		 * @example
		 * ```typescript
		 * yield* store.append(readyChain)           // ✅ Required = {}
		 * yield* store.append(unsatisfiedChain)     // ❌ Type 'never' is not assignable...
		 * ```
		 */
		readonly append: <
			Reg extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<Reg, Defined, Required>,
			options?: { readonly validatedAgainst?: FineGrainedContext<Reg> }
		) => keyof Required extends never
			? Effect.Effect<
					AppendResult<Reg, Defined>,
					OptimisticLockError | GraphStoreError | ChainExecutionError
				>
			: never

		/**
		 * Matching events as they are held: the backlog, then arrivals.
		 *
		 * Delivers NEW events only; a rewrite of an event already held (sync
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
			Filters extends ReadonlyArray<LineageEventFilter<Reg, Tag>>,
		>(
			filters: Filters,
			options?: SubscribeOptions
		) => Effect.Effect<
			Stream.Stream<
				Delivered<LiveEventNode<Reg, TagsFromFilters<Reg, Filters>>>,
				PersistedStorageError
			>,
			PersistedStorageError,
			Scope.Scope
		>

		/**
		 * Fetch a specific node by ID.
		 * Essential for the lazy-loading 'parent' calls.
		 */
		readonly getById: <Reg extends SealedEventRegistry, T extends keyof Reg["events"] & string>(
			id: string
		) => Effect.Effect<LiveEventNode<Reg, T>, EventNotFoundError | PersistedStorageError, never>

		/**
		 * Captures a point-in-time snapshot of the event stream for optimistic concurrency control.
		 *
		 * **Purpose**: Creates a FineGrainedContext representing the state of filtered event streams
		 * at the current moment (latest sequence number). This context is used with `append()` to
		 * detect concurrent modifications between context capture and event append operations.
		 *
		 * **How it works**:
		 * 1. Captures the current latest sequence number as a "consistency fence"
		 * 2. For each named filter in the record, creates a separate queryStream up to that sequence
		 * 3. Returns a FineGrainedContext with:
		 *    - `atSequence`: The sequence number at capture time
		 *    - `streams`: A record of named streams, one per filter
		 *    - `filters`: The original filters for validation
		 *
		 * **Use case**: Optimistic concurrency control (detect concurrent writes)
		 *
		 * @example
		 * ```typescript
		 * // Capture current state
		 * const context = yield* store.captureContext({
		 *   existingTrips: makeLineageEventFilter(registry, "TripCreated", { tracesTo: {} })
		 * })
		 *
		 * // Read from context streams to validate business rules
		 * const existingTrips = yield* context.streams.existingTrips.pipe(Stream.runCollect)
		 *
		 * // Later, append with validation - will fail if events matching filters were added
		 * yield* store.append(newTripChain, { validatedAgainst: context })
		 * ```
		 *
		 * **Implementation notes**:
		 * - Uses `maxSequenceNumber` on queryStream to pin to the captured sequence
		 * - Optimized using Postgres JSONB operators (@>) for lineage filtering
		 * - Each stream in the context is independent and can be consumed separately
		 * - A filter marked `advisory` is read like any other but left out of the
		 *   conflict check at append (`pinnedFilters`): an event it matches landing
		 *   after the snapshot does not fail the append
		 */
		readonly captureContext: <
			Reg extends SealedEventRegistry,
			F extends Record<string, LineageEventFilter<Reg>>,
		>(
			filters: F
		) => Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never>

		/**
		 * Queries the event store and returns a stream of events matching the provided filters.
		 *
		 * **Purpose**: Efficiently retrieve filtered events from storage as a stream, with optional
		 * sequence number bounds for time-range queries or point-in-time snapshots.
		 *
		 * **How it works**:
		 * 1. Applies all filters (event tag, payload predicates, lineage) in a single SQL query
		 * 2. Returns events in sequence number order (ascending)
		 * 3. Decodes payloads lazily as events are consumed from the stream
		 * 4. Optionally bounds results by sequence number range
		 *
		 * **Filtering capabilities**:
		 * - **Event tag**: Only events matching `filter.eventTag`
		 * - **Payload predicates**: JsonLogic rules on event payload (converted to SQL WHERE)
		 * - **Lineage (tracesTo)**: Only events that trace back to specified ancestors (JSONB @> operator)
		 * - **Sequence bounds**: Optional min/max sequence number constraints
		 *
		 * **Use cases**:
		 * - Building read models by replaying historical events
		 * - Point-in-time queries (set `maxSequenceNumber`)
		 * - Range queries (set both `fromSequenceNumber` and `maxSequenceNumber`)
		 * - Full history replay (no bounds)
		 *
		 * @param filters - Array of LineageEventFilter specifying which events to retrieve
		 * @param maxSequenceNumber - Optional upper bound (inclusive) - limits query to events ≤ this sequence
		 * @param fromSequenceNumber - Optional lower bound (inclusive) - limits query to events ≥ this sequence
		 *
		 * @example
		 * ```typescript
		 * // Query all trips for a specific network model
		 * const tripFilter = makeLineageEventFilter(registry, "TripCreated", {
		 *   tracesTo: { networkModel: networkModelId }
		 * })
		 * const tripStream = yield* store.queryStream([tripFilter])
		 * const trips = yield* tripStream.pipe(Stream.runCollect)
		 *
		 * // Point-in-time query: all trips up to sequence 1000
		 * const historicalTrips = yield* store.queryStream([tripFilter], 1000)
		 *
		 * // Range query: trips between sequence 100 and 500
		 * const rangeTrips = yield* store.queryStream([tripFilter], 500, 100)
		 * ```
		 *
		 * **Performance notes**:
		 * - Optimized with GIN index on `flat_ids` for fast lineage filtering
		 * - Payload predicates use JSONB operators for efficient filtering
		 * - Stream processing allows handling large result sets without loading all into memory
		 */
		readonly queryStream: <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			Reg extends SealedEventRegistry = F extends ReadonlyArray<
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- infer requires any in conditional type
				LineageEventFilter<infer R, any>
			>
				? R
				: SealedEventRegistry,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number,
			readOptions?: ReadOptions
		) => Effect.Effect<
			Stream.Stream<LiveEventNode<Reg, TagsFromFilters<Reg, F>>, PersistedStorageError>,
			PersistedStorageError
		>

		/**
		 * `queryStream` without the payload decode: the same filters (tag,
		 * payload predicates over the stored payload, lineage, windows, ids),
		 * sequence bounds and order, but each event comes back as stored
		 * ({@link EncodedEventNode}). For reads that need a few fields of a
		 * payload whose decode is expensive — a published questionnaire version
		 * decodes by compiling its XLSForm — so the caller decodes only those.
		 */
		readonly queryEncodedStream: <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			Reg extends SealedEventRegistry = F extends ReadonlyArray<
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- infer requires any in conditional type
				LineageEventFilter<infer R, any>
			>
				? R
				: SealedEventRegistry,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsFromFilters<Reg, F>>, PersistedStorageError>,
			PersistedStorageError
		>

		/**
		 * Efficiently counts events matching the provided filters without materializing a stream.
		 *
		 * **Purpose**: Returns the count of events matching filters by executing a `SELECT COUNT(*)`
		 * query directly in the database, avoiding the overhead of streaming and decoding events.
		 *
		 * **How it works**:
		 * 1. Constructs the same WHERE clause as `queryStream` (tag, payload, lineage, sequence bounds)
		 * 2. Executes `SELECT COUNT(*)` instead of selecting event data
		 * 3. Returns the count as a number
		 *
		 * **Why use this instead of `queryStream` + `Stream.runCount`**:
		 * - **Performance**: Database can count rows without fetching/decoding payloads
		 * - **Memory**: No event data loaded into memory
		 * - **Network**: Only the count (single integer) is transferred
		 *
		 * **Filtering capabilities** (same as queryStream):
		 * - Event tag matching
		 * - Payload predicates (JsonLogic → SQL WHERE)
		 * - Lineage filtering (JSONB @> operator)
		 * - Sequence number bounds
		 *
		 * **Use cases**:
		 * - Pagination: "How many total results for this filter?"
		 * - Existence checks: "Are there any events matching this criteria?"
		 * - Metrics/stats: "How many trips were created today?"
		 * - Validation: "Ensure exactly N events exist before proceeding"
		 *
		 * @param filters - Array of LineageEventFilter specifying which events to count
		 * @param maxSequenceNumber - Optional upper bound (inclusive)
		 * @param fromSequenceNumber - Optional lower bound (inclusive)
		 *
		 * @example
		 * ```typescript
		 * // Count all trips for a network model
		 * const tripFilter = makeLineageEventFilter(registry, "TripCreated", {
		 *   tracesTo: { networkModel: networkModelId }
		 * })
		 * const tripCount = yield* store.queryCount([tripFilter])
		 * console.log(`Found ${tripCount} trips`)
		 *
		 * // Count trips created in a specific sequence range (e.g., today's batch)
		 * const todayCount = yield* store.queryCount([tripFilter], endSeq, startSeq)
		 *
		 * // Check existence (more efficient than queryStream when you only need boolean)
		 * const hasTrips = (yield* store.queryCount([tripFilter])) > 0
		 * ```
		 *
		 * **Performance notes**:
		 * - Database can use index-only scans for COUNT queries
		 * - No payload deserialization overhead
		 * - Minimal network transfer (single integer)
		 */
		readonly queryCount: <
			Reg extends SealedEventRegistry,
			T extends keyof Reg["events"] & string,
			F extends ReadonlyArray<LineageEventFilter<Reg, T>>,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<number, PersistedStorageError>

		/**
		 * Returns a stream of the latest sequence numbers as events are appended, starting with the current latest sequence number as the first item in the stream.
		 * This uses PG NOTIFY to efficiently push sequence numbers without polling.
		 * The stream emits the sequence number of each event as it is appended.
		 *
		 * Useful for projectors that need to track their "last seen" position
		 * independent of which events they actually process.
		 */
		readonly subscribeToLatestSequence: Effect.Effect<
			Stream.Stream<number, PersistedStorageError>,
			PersistedStorageError
		>

		// ================================================================
		// Distributed Sync Capabilities
		// ================================================================

		/**
		 * Replicate an event from the remote store into the local store.
		 *
		 * Returns a discriminated result:
		 * - `{ _tag: "Fetched", event }` — event was fetched from remote and stored locally
		 * - `{ _tag: "AlreadyExists", event }` — event already existed locally, no fetch needed
		 *
		 * The remote is untrusted: the fetched event's content is re-hashed and
		 * must equal the requested `eventId`, else the call fails with
		 * `ContentAddressMismatch` and nothing is stored. This is the network
		 * trust boundary — local reads do not re-verify.
		 *
		 * Requires a `Fetcher` in context.
		 */
		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<
			ReplicationResult,
			PersistedStorageError | ContentAddressMismatch | MissingCausalParent | InvalidBacklinkTag,
			Fetcher
		>

		/**
		 * Insert a pre-fetched replicated event into the local store.
		 *
		 * @deprecated Use `replicateFromRemote` instead — it handles fetching,
		 * local dedup, and insertion in a single call. This method requires
		 * callers to manually fetch and construct the event, which is error-prone.
		 */
		/**
		 * Insert an event received from a remote.
		 *
		 * Fails {@link MissingCausalParent} when a parent is not local, and
		 * {@link InvalidBacklinkTag} when a parent is local but of a tag the
		 * registry does not declare for that backlink key (2026-11-08
		 * incident). The ancestor closure is DERIVED from those parents rather
		 * than taken from the sender — reachability is what scopes are built
		 * on, so a store that restated a remote's claim about it would let a
		 * peer place an event in scopes it does not belong to, and out of ones
		 * it does.
		 */
		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag>

		/**
		 * Get all local events that have not yet been synced to remotes.
		 * Returns locally originated (non-replicated) events not yet marked
		 * synced, ordered by sequence number ascending.
		 */
		readonly getPendingLocalEvents: <Reg extends SealedEventRegistry>() => Effect.Effect<
			ReadonlyArray<LiveEventNode<Reg>>,
			PersistedStorageError
		>

		/**
		 * Mark the given events as successfully synced to remotes.
		 * Matching event IDs no longer appear in `getPendingLocalEvents`.
		 */
		readonly markEventsSynced: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<void, PersistedStorageError>

		/**
		 * Record that the hub refused these events, and park them once they have
		 * failed `parkAfter` times.
		 *
		 * Without this there is no backoff at all: an event the server
		 * *permanently* rejects — broken lineage, an authz refusal — is retried
		 * every idle interval forever, logged at warn level, invisible to the FR.
		 * Worse, it sits in every batch and head-of-line blocks the backlog behind
		 * it, which turns the deadline promise into a lie.
		 *
		 * Parking is local bookkeeping and is never hashed, same rule as
		 * `is_synced`: it is a fact about *this device's* attempts to send, not
		 * about the event.
		 */
		readonly recordSyncFailure: (
			eventIds: ReadonlyArray<string>,
			error: string,
			parkAfter?: number
		) => Effect.Effect<void, PersistedStorageError>

		/**
		 * The events this device has given up on, with why — the input to the
		 * sync screen's `blocked` row.
		 */
		readonly getParkedEvents: () => Effect.Effect<ReadonlyArray<ParkedEvent>, PersistedStorageError>

		/**
		 * Clear parking so discovery picks these up again. The manual "try again"
		 * path, and the only way out of `blocked` short of the event becoming
		 * sendable on its own.
		 */
		readonly unparkEvents: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<void, PersistedStorageError>

		/**
		 * Count locally authored events into named buckets — sent, pending and
		 * blocked per bucket, plus everything that matched nothing.
		 *
		 * **One pass over many buckets, deliberately.** The caller is a dated list
		 * of surveys; asking per row would re-scan the index on every scroll. Each
		 * event is assigned to at most one bucket, so the counts partition rather
		 * than overlap and the residual is exact by construction rather than by
		 * arithmetic on possibly-overlapping sums.
		 *
		 * Replicated events are excluded entirely. They arrived *from* the hub and
		 * were never ours to send, so counting them would drift every bar toward
		 * 100% for reasons having nothing to do with this device.
		 */
		readonly scopeProgress: (
			requests: ReadonlyArray<ScopeProgressRequest>
		) => Effect.Effect<ScopeProgressResult, PersistedStorageError>

		/**
		 * What this store holds, per event tag, by sync state — the device's
		 * "what is on my phone" breakdown. Counted from metadata only; no
		 * payload is read, so it is cheap enough to show on a settings screen.
		 */
		readonly localStats: () => Effect.Effect<ReadonlyArray<LocalTagStats>, PersistedStorageError>

		/**
		 * Delete stored events, all or none. The one way an event leaves a
		 * store: a device bounding its own growth (the Observer prunes synced
		 * location fixes and the drafts of closed interviews). Never a domain
		 * act — what happened is never un-happened, and the hub never deletes.
		 *
		 * Refused, with nothing deleted ({@link EventDeletionRefused}), when an
		 * id is `PENDING` (authored here, unsynced and not local-only: it exists
		 * nowhere else) or `HAS_DESCENDANTS` (a stored event outside `eventIds`
		 * has it in its causal past). Ids are content addresses, so deleting an
		 * event changes no other event's id; with no stored descendant, no read
		 * of a remaining event changes either. A replicated event may go: the
		 * hub holds it.
		 *
		 * Ids not in the store are ignored (a retry is a no-op). Returns how
		 * many events were deleted. Local bookkeeping (sync and parking state)
		 * goes with the event.
		 */
		readonly deleteEvents: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<number, EventDeletionRefused | PersistedStorageError>

		/**
		 * Discover ready-to-sync chains from unsynced local events.
		 *
		 * Builds a DAG from all unsynced non-replicated events, finds roots
		 * (events whose backlinks all point to synced or external events),
		 * and traverses forward to form independent chains in topological order.
		 *
		 * @param deviceId - Device identifier for the EventChain wire format
		 * @param scope - Optional selector restricting which pending events to
		 *   package. See the note below: this is a PRIORITISATION selector, and
		 *   it is always widened by the unsynced-ancestor closure.
		 * @returns Array of EventChain objects ready for submission
		 *
		 * **On `scope`.** Intentional sync needs to choose *which* pending work
		 * goes first — the active survey before last week's backlog. That is a
		 * selector over a queue, not a scope in the replication sense, and it
		 * cannot be applied naively: selecting by lineage can cut a causal chain
		 * (a survey observation is in the survey's scope, its `userLogin`
		 * ancestor is not), and pushing the child first earns a
		 * `MissingParentError` forever. So a scoped selection is always closed
		 * over its still-unsynced ancestors, regardless of the selector.
		 *
		 * Chain granularity cannot substitute for this, which is worth recording
		 * because it looks like it should: a chain is already a causally-closed
		 * component, so "send chains that intersect the scope" would give the
		 * closure for free — except that a locally-appended `UserLoggedInOnDevice`
		 * starts unsynced and everything descends from it, so on a device that
		 * has not synced the entire pending set is ONE component and the
		 * selection degenerates to all-or-nothing.
		 *
		 * `options` bounds the selection — a time window and a batch budget —
		 * so a caller that will send one batch does not pay to materialise the
		 * whole backlog (see {@link PendingChainsOptions}).
		 */
		readonly getPendingChains: (
			deviceId: string,
			scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
			options?: PendingChainsOptions
		) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
	}
>()("EventStore") {}

/**
 * One event tag's share of a store, by sync state. The five counts partition
 * the tag's events: every event is exactly one of them.
 */
export interface LocalTagStats {
	readonly tag: string
	/** Authored here and acknowledged by the hub. */
	readonly uploaded: number
	/** Authored here, not yet acknowledged, and sendable. */
	readonly pending: number
	/**
	 * Authored here and not sendable: parked after repeated rejection, or
	 * waiting behind a parked ancestor.
	 */
	readonly blocked: number
	/** Arrived from another store — never this device's to upload. */
	readonly received: number
	/** Authored here and kept here: a local-only tag, never sent (`LocalOnlyOptions`). */
	readonly localOnly: number
}

/**
 * Read-only subset of the EventStore.
 * Use this for consumers that only need to query/subscribe (e.g. projectors).
 */
export class EventStoreReader extends Context.Service<
	EventStoreReader,
	{
		readonly registry: SealedEventRegistry

		readonly getLatestSequenceNumber: Effect.Effect<number, PersistedStorageError>

		/**
		 * The safe frontier, when the store has one (Postgres): every sequence
		 * number at or below it is committed or will never appear, so nothing
		 * can still be inserted below it. Stores that commit synchronously
		 * (memory) leave it out; their head is already safe.
		 */
		readonly safeFrontier?: Effect.Effect<number, PersistedStorageError>

		/**
		 * Events of tags this registry does not know, per tag, in `(after, upTo]`,
		 * when the store can count them (Postgres). No read delivers them; the
		 * projector runtimes call it when they advance past such a range, to say so.
		 */
		readonly unregisteredTagsBetween?: (
			after: number,
			upTo: number
		) => Effect.Effect<ReadonlyArray<UnregisteredTagCount>, PersistedStorageError>

		/**
		 * The safe frontier as it advances (the live tracker's changes; the
		 * current value first), when the store has one (Postgres). The shared
		 * feed (`projector/Feed.ts`) wakes on it.
		 */
		readonly safeFrontierChanges?: Stream.Stream<number>

		/**
		 * Rows in `(after, upTo]`, ascending by sequence, at most `limit`, decoded
		 * as `subscribe` decodes them (added backlinks migrated). A row that does
		 * not decode is its marker, in its place. Never reads past `upTo`; the
		 * caller passes a sequence at or below the safe frontier. Postgres only.
		 */
		readonly readRange?: (
			options: RangeReadOptions
		) => Effect.Effect<RangeRead, PersistedStorageError>

		/**
		 * Matching events as they are held: the backlog, then arrivals.
		 *
		 * Delivers NEW events only; a rewrite of an event already held (sync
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
			Filters extends ReadonlyArray<LineageEventFilter<Reg, Tag>>,
		>(
			filters: Filters,
			options?: SubscribeOptions
		) => Effect.Effect<
			Stream.Stream<
				Delivered<LiveEventNode<Reg, TagsFromFilters<Reg, Filters>>>,
				PersistedStorageError
			>,
			PersistedStorageError,
			Scope.Scope
		>

		readonly getById: <Reg extends SealedEventRegistry, T extends keyof Reg["events"] & string>(
			id: string
		) => Effect.Effect<LiveEventNode<Reg, T>, EventNotFoundError | PersistedStorageError, never>

		readonly captureContext: <
			Reg extends SealedEventRegistry,
			F extends Record<string, LineageEventFilter<Reg>>,
		>(
			filters: F
		) => Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never>

		readonly queryStream: <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			Reg extends SealedEventRegistry = F extends ReadonlyArray<
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- infer requires any in conditional type
				LineageEventFilter<infer R, any>
			>
				? R
				: SealedEventRegistry,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number,
			readOptions?: ReadOptions
		) => Effect.Effect<
			Stream.Stream<LiveEventNode<Reg, TagsFromFilters<Reg, F>>, PersistedStorageError>,
			PersistedStorageError
		>

		readonly queryEncodedStream: <
			F extends ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
			Reg extends SealedEventRegistry = F extends ReadonlyArray<
				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- infer requires any in conditional type
				LineageEventFilter<infer R, any>
			>
				? R
				: SealedEventRegistry,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<
			Stream.Stream<EncodedEventNode<TagsFromFilters<Reg, F>>, PersistedStorageError>,
			PersistedStorageError
		>

		readonly queryCount: <
			Reg extends SealedEventRegistry,
			T extends keyof Reg["events"] & string,
			F extends ReadonlyArray<LineageEventFilter<Reg, T>>,
		>(
			filters: F,
			maxSequenceNumber?: number,
			fromSequenceNumber?: number
		) => Effect.Effect<number, PersistedStorageError>

		readonly subscribeToLatestSequence: Effect.Effect<
			Stream.Stream<number, PersistedStorageError>,
			PersistedStorageError
		>

		readonly getPendingLocalEvents: <Reg extends SealedEventRegistry>() => Effect.Effect<
			ReadonlyArray<LiveEventNode<Reg>>,
			PersistedStorageError
		>

		readonly getPendingChains: (
			deviceId: string
		) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
	}
>()("EventStoreReader") {}

/**
 * Write-only subset of the EventStore.
 * Use this for consumers that only need to append events (e.g. command handlers).
 */
export class EventStoreWriter extends Context.Service<
	EventStoreWriter,
	{
		readonly registry: SealedEventRegistry

		readonly append: <
			Reg extends SealedEventRegistry,
			Defined extends Record<string, string>,
			Required extends Record<string, string>,
		>(
			chain: DraftEventChain<Reg, Defined, Required>,
			options?: { readonly validatedAgainst?: FineGrainedContext<Reg> }
		) => keyof Required extends never
			? Effect.Effect<
					AppendResult<Reg, Defined>,
					OptimisticLockError | GraphStoreError | ChainExecutionError
				>
			: never

		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<
			ReplicationResult,
			PersistedStorageError | ContentAddressMismatch | MissingCausalParent | InvalidBacklinkTag,
			Fetcher
		>

		/**
		 * Insert an event received from a remote.
		 *
		 * Fails {@link MissingCausalParent} when a parent is not local, and
		 * {@link InvalidBacklinkTag} when a parent is local but of a tag the
		 * registry does not declare for that backlink key. The ancestor
		 * closure is DERIVED from those parents rather than taken from the
		 * sender — reachability is what scopes are built on, so a store that
		 * restated a remote's claim about it would let a peer place an event in
		 * scopes it does not belong to, and out of ones it does.
		 */
		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag>

		readonly markEventsSynced: (
			eventIds: ReadonlyArray<string>
		) => Effect.Effect<void, PersistedStorageError>
	}
>()("EventStoreWriter") {}

/**
 * Creates a registry-scoped `getByIdAndTag` function that provides
 * intellisense for event tags.
 *
 * Pass your concrete registry to capture its event tags, then call
 * the returned function with an id and tag to get a narrowed
 * `LiveEventNodeSingle`.
 *
 * @example
 * ```typescript
 * const getByIdAndTag = makeGetByIdAndTag(routeLabEventsRegistry)
 * const node = yield* getByIdAndTag(someId, "UserAccountCreated")
 * //                                        ^ autocomplete for all tags
 * // node is LiveEventNodeSingle<Reg, "UserAccountCreated">
 * ```
 */
export const makeGetByIdAndTag =
	<Reg extends SealedEventRegistry>(_registry: Reg) =>
	<T extends keyof Reg["events"] & string>(
		id: string,
		tag: T
	): Effect.Effect<
		LiveEventNodeSingle<Reg, T>,
		EventNotFoundError | EventTagMismatchError | PersistedStorageError,
		EventStoreReader
	> =>
		Effect.gen(function* () {
			const store = yield* EventStoreReader
			const node = yield* store.getById(id)

			if (node.tag !== tag) {
				return yield* Effect.fail(
					new EventTagMismatchError({
						id,
						expectedTag: tag,
						actualTag: node.tag,
					})
				)
			}

			return node as LiveEventNodeSingle<Reg, T>
		}).pipe(
			Effect.withSpan("graph_eventstore.getByIdAndTag", {
				attributes: {
					"eventstore.event_id": id,
					"eventstore.expected_tag": tag,
				},
			})
		)
