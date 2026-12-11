/**
 * The ports the stores share with sync: what a store needs to name to take part
 * in replication, without loading the sync client, the push scheduler or the
 * replication stream.
 *
 * Moved here from `SyncClient.ts`, `SyncProtocol.ts` and
 * `EventStore.ts` (T16) so the store contract no longer imports the
 * sync modules, which import the store: no store entry point reaches the sync
 * client. Pure moves; every signature is as it was.
 *
 * @module
 */
import { Context, Schema as S } from "effect"

import { EventIdSchema } from "./EventHash.js"

import type { Effect } from "effect"

import type { PayloadNotCanonical } from "./EventHash.js"
import type { EventChain } from "./EventChain.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type {
	ContentAddressMismatch,
	InvalidBacklinkTag,
	MissingCausalParent,
	PersistedStorageError,
	UnregisteredEventTag,
} from "./StoreErrors.js"

// ============================================================================
// Sync errors
// ============================================================================

/**
 * Chain failed internal validation (malformed structure).
 *
 * This error indicates the chain itself is structurally invalid,
 * such as having backlinks that reference events appearing later in the chain.
 */
export class ChainValidationError extends S.TaggedError<ChainValidationError>()(
	"ChainValidationError",
	{
		chainId: S.String.check(S.isUUID()),
		message: S.String,
		eventIndex: S.optional(S.Number),
		eventId: S.optional(EventIdSchema),
		backlinkKey: S.optional(S.String),
	}
) {}

/**
 * External backlink references a non-existent event in the target store.
 *
 * This error indicates that one of the chain's root events has a backlink
 * pointing to an event that doesn't exist in the server's event store.
 * The client should ensure the dependency is synced first.
 */
export class MissingParentError extends S.TaggedError<MissingParentError>()("MissingParentError", {
	chainId: S.String.check(S.isUUID()),
	eventId: EventIdSchema,
	backlinkKey: S.String,
	missingParentId: EventIdSchema,
}) {}

/**
 * A backlink names an event that exists, but of the wrong tag.
 *
 * Distinct from {@link MissingParentError}: that is "no such event here
 * yet"; this is "the event is here, and it is not the kind of event this
 * backlink key may point at." 2026-11-08: a `RespondentRefused` carried a
 * `scheduledSurveyAssignment` backlink (declared target
 * `ScheduledSurveyAssignedToFR`) whose id actually named a
 * `QuestionnaireSurveyScheduled` — nothing on the way in checked, and the
 * `questionnaire_responses` projector died on it every run. Final, like
 * `ChainValidationError`: the event is malformed, not merely early.
 */
export class BacklinkTagMismatchError extends S.TaggedError<BacklinkTagMismatchError>()(
	"BacklinkTagMismatchError",
	{
		chainId: S.String.check(S.isUUID()),
		eventId: EventIdSchema,
		backlinkKey: S.String,
		targetId: EventIdSchema,
		actualTag: S.String,
		expectedTags: S.Array(S.String),
	}
) {}

/**
 * Chain depends on another chain in the same batch that hasn't been persisted yet.
 *
 * This error occurs during batch processing when chains have cross-chain
 * dependencies. The client should retry after the dependency is acknowledged.
 */
export class PendingDependencyError extends S.TaggedError<PendingDependencyError>()(
	"PendingDependencyError",
	{
		chainId: S.String.check(S.isUUID()),
		dependsOnChainId: S.String.check(S.isUUID()),
		retryAfterMs: S.Number,
	}
) {}

/**
 * Chain was already processed (idempotent handling).
 *
 * This is not strictly an error - it indicates the chain was already
 * successfully processed. The client should treat this as success.
 */
export class DuplicateChainError extends S.TaggedError<DuplicateChainError>()(
	"DuplicateChainError",
	{
		chainId: S.String.check(S.isUUID()),
		originalAckTime: S.DateTimeUtcFromString,
	}
) {}

/**
 * Server-side persistence failure.
 *
 * This error indicates a transient or permanent failure during persistence.
 * Check the `retryable` flag to determine if the client should retry.
 */
export class SyncPersistenceError extends S.TaggedError<SyncPersistenceError>()(
	"SyncPersistenceError",
	{
		chainId: S.String.check(S.isUUID()),
		message: S.String,
		retryable: S.Boolean,
	}
) {}

/**
 * Authorization error when gatekeeper rejects a request.
 */
export class AuthorizationError extends S.TaggedError<AuthorizationError>()("AuthorizationError", {
	reason: S.String,
	// JSON values, not Unknown: v4's JSON serializer refuses to encode Unknown
	// ("Expected JSON value", even for a string), which turned this typed error
	// into a Defect on the wire. Same encoded shape as on v3.
	metadata: S.optional(S.Record(S.String, S.Json)),
}) {}

/**
 * Error when requested event doesn't exist in remote store.
 */
export class EventNotFoundInRemoteError extends S.TaggedError<EventNotFoundInRemoteError>()(
	"EventNotFoundInRemoteError",
	{
		eventId: EventIdSchema,
	}
) {}


/**
 * One chain is larger than a batch may be, so no batch can carry it: a chain
 * is never split. The client's verdict (never sent by the server), and final:
 * the chain is parked like a refused one instead of being retried forever.
 */
export class ChainTooLargeError extends S.TaggedError<ChainTooLargeError>()("ChainTooLargeError", {
	chainId: S.String.check(S.isUUID()),
	bytes: S.Number,
	maxBytes: S.Number,
}) {}

/**
 * Union of all sync error types.
 */
export type SyncError =
	| ChainValidationError
	| MissingParentError
	| BacklinkTagMismatchError
	| PendingDependencyError
	| DuplicateChainError
	| SyncPersistenceError
	| AuthorizationError
	| EventNotFoundInRemoteError
	| ChainTooLargeError

/**
 * Schema for decoding any SyncError from wire format.
 */
export const SyncErrorSchema = S.Union([
	ChainValidationError,
	MissingParentError,
	BacklinkTagMismatchError,
	PendingDependencyError,
	DuplicateChainError,
	SyncPersistenceError,
	AuthorizationError,
	EventNotFoundInRemoteError,
	ChainTooLargeError,
])


// ============================================================================
// Fetched events
// ============================================================================


/**
 * Response containing a single event's full data.
 */
/**
 * One event as received from a remote.
 *
 * **No ancestor closure.** It used to carry one, and the receiver stored it
 * verbatim — which made every local lineage query a restatement of a remote's
 * claim about reachability, and reachability is what scopes are built on. The
 * receiver derives its own closure from parents it already holds, so what
 * crosses the wire is only what the event *is*: its content, and the immediate
 * backlinks that content hashes over.
 *
 * Where a caller needs the closure of a *result set* — to know what it is
 * missing before fetching — `FetchByFilter` answers that once for the whole
 * page rather than repeating it per event.
 */
export const FetchEventResponseSchema = S.Struct({
	id: EventIdSchema,
	tag: S.Trimmed.check(S.isNonEmpty()),
	payload: S.Unknown,
	occurredAt: S.DateTimeUtcFromString,
	persistedAt: S.DateTimeUtcFromString,
	backlinks: S.Record(S.String, EventIdSchema),
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * outside the id's preimage; absent for events stored before it was recorded.
	 */
	rev: S.optional(S.Number),
}).annotate({
	identifier: "FetchEventResponse",
	title: "Fetch Event Response",
	description: "Full event data from remote store",
})

export type FetchEventResponse = typeof FetchEventResponseSchema.Type

// ============================================================================
// Fetcher port
// ============================================================================

/**
 * Fetcher: pulls events from the remote store.
 * Used by EventStore.insertReplicatedEvent to replicate server-owned events locally.
 */
export interface RemoteEventFetcher {
	/**
	 * Fetch a single event by ID from the remote store.
	 */
	readonly fetchEvent: (
		eventId: string
	) => Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | SyncError>
}

/**
 * Context tag for the remote event fetcher (inbound).
 */
export class Fetcher extends Context.Service<Fetcher, RemoteEventFetcher>()(
	"@graph-eventstore/RemoteEventFetcher"
) {}

// ============================================================================
// Store-side sync views
// ============================================================================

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
 * Result of replicateFromRemote — indicates whether the event was fetched
 * from the remote store or already existed locally.
 */
export type ReplicationResult =
	| { readonly _tag: "Fetched"; readonly event: FetchEventResponse }
	| { readonly _tag: "AlreadyExists"; readonly event: FetchEventResponse }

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

// ============================================================================
// Sync ports: the sync members of a store (T28, part 3)
// ============================================================================

/**
 * What became of events a device sent. In 0.1 the one outcome a store records
 * is `Synced` (the hub acknowledged them); rejection and retry are recorded
 * by nothing yet, and come with the sync redesign (0.2).
 */
export type SyncOutcome = { readonly _tag: "Synced" }

/** Why a store refuses an event received from a remote. */
export type ReplicatedEventRefused =
	| PayloadNotCanonical
	| ContentAddressMismatch
	| UnregisteredEventTag
	| MissingCausalParent
	| InvalidBacklinkTag

/**
 * The outbound queue: the events authored here that are still to be sent, as
 * chains, and the record of what became of those sent. A store's layer
 * provides it when the store keeps such a queue (Postgres only with
 * `trackPending: true`).
 */
export class SyncQueue extends Context.Service<
	SyncQueue,
	{
		/**
		 * The pending events (authored here, not received from a remote, not
		 * local-only, and not yet recorded `Synced`) as chains ready to send:
		 * each chain is causally closed over its pending ancestors and lists
		 * its events in topological order. `options` bounds the selection by a
		 * time window and a batch budget ({@link PendingChainsOptions}).
		 */
		readonly getPendingChains: (
			deviceId: string,
			options?: PendingChainsOptions
		) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>

		/**
		 * Records the outcome of sending these events. `Synced`: they leave the
		 * pending events. An id the store does not hold, or of a local-only
		 * event, is ignored.
		 */
		readonly recordSyncOutcome: (
			eventIds: ReadonlyArray<string>,
			outcome: SyncOutcome
		) => Effect.Effect<void, PersistedStorageError>
	}
>()("SyncQueue") {}

/** The inbound side: events received from a remote, checked before they are held. */
export class SyncInbox extends Context.Service<
	SyncInbox,
	{
		/**
		 * Holds the event `eventId` locally: `AlreadyExists` when the store
		 * holds it, else `Fetched` after the {@link Fetcher} fetched it, its
		 * parents first, and `insertReplicatedEvent` stored it (with that
		 * member's checks).
		 */
		readonly replicateFromRemote: (
			eventId: string
		) => Effect.Effect<ReplicationResult, PersistedStorageError | ReplicatedEventRefused, Fetcher>

		/**
		 * Stores an event received from a remote, which is untrusted. Fails,
		 * storing nothing, with `PayloadNotCanonical` when the event breaks the
		 * canonical-form rules (`docs/spec/event-id.md` §6),
		 * `ContentAddressMismatch` when its content does not hash to its id,
		 * `UnregisteredEventTag` when the registry does not declare its tag,
		 * `MissingCausalParent` when a parent is not held, and
		 * `InvalidBacklinkTag` when a parent's tag is not one the registry
		 * declares for that backlink key; these checks run before the "already
		 * held" shortcut. The event's ancestors are derived from its parents,
		 * never taken from the sender.
		 */
		readonly insertReplicatedEvent: (
			event: FetchEventResponse
		) => Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused>
	}
>()("SyncInbox") {}

/** What the store holds by sync state. */
export class SyncStatus extends Context.Service<
	SyncStatus,
	{
		/**
		 * What the store holds, per event tag, by sync state
		 * ({@link LocalTagStats}), counted without reading any payload.
		 */
		readonly syncProgress: () => Effect.Effect<ReadonlyArray<LocalTagStats>, PersistedStorageError>
	}
>()("SyncStatus") {}

/** Every sync port, as one object: what a store that implements all three builds. */
export type SyncPortsInstance = SyncQueue["Service"] & SyncInbox["Service"] & SyncStatus["Service"]

/** The {@link SyncQueue} service of a store instance: its members, the same functions. */
export const syncQueueOf = (store: SyncQueue["Service"]): SyncQueue["Service"] => ({
	getPendingChains: store.getPendingChains,
	recordSyncOutcome: store.recordSyncOutcome,
})

/** The {@link SyncInbox} service of a store instance. */
export const syncInboxOf = (store: SyncInbox["Service"]): SyncInbox["Service"] => ({
	replicateFromRemote: store.replicateFromRemote,
	insertReplicatedEvent: store.insertReplicatedEvent,
})

/** The {@link SyncStatus} service of a store instance. */
export const syncStatusOf = (store: SyncStatus["Service"]): SyncStatus["Service"] => ({
	syncProgress: store.syncProgress,
})
