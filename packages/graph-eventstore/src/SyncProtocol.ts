/**
 * SyncProtocol Module
 *
 * Defines the RPC contract between sync client and server.
 * Includes error types, request/response schemas, and protocol utilities.
 *
 * @module
 */
import { Schema as S } from "effect"

import { EventChainSchema } from "./EventChain.js"
import { EventIdSchema } from "./EventHash.js"

// ============================================================================
// Error Types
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
 * The whole SubmitBatch was refused for its size: its chains' encoding is
 * `bytes`, over the server's `maxBytes` (a Lambda request is at most 6 MB).
 * Nothing was persisted. A client splits the batch and sends the halves; a
 * batch of one chain is {@link ChainTooLargeError}.
 */
export class BatchTooLargeError extends S.TaggedError<BatchTooLargeError>()("BatchTooLargeError", {
	bytes: S.Number,
	maxBytes: S.Number,
	chains: S.Number,
}) {}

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
// Batch size
// ============================================================================

/**
 * The largest SubmitBatch, in bytes of its chains' JSON encoding: 4 MiB, under
 * Lambda's 6 MB request limit with room for the envelope. The server refuses
 * more with {@link BatchTooLargeError}; clients split their batches below it.
 */
export const SYNC_MAX_BATCH_BYTES = 4 * 1024 * 1024

const encodeChain = S.encodeSync(EventChainSchema)

/** UTF-8 length of a string without encoding it (Hermes has no `Buffer`). */
const utf8Length = (text: string): number =>
	text.length +
	(text.match(/[\u0080-\u07FF]/g)?.length ?? 0) +
	2 * (text.match(/[\u0800-\uD7FF\uE000-\uFFFF]/g)?.length ?? 0) +
	// A surrogate pair is two UTF-16 units and four bytes.
	2 * (text.match(/[\uD800-\uDBFF]/g)?.length ?? 0)

/** A chain's size on the wire: the UTF-8 bytes of its JSON encoding. */
export const encodedChainBytes = (chain: typeof EventChainSchema.Type): number =>
	utf8Length(JSON.stringify(encodeChain(chain)))

/** A batch's size on the wire: its chains, plus the array's commas and brackets. */
export const encodedBatchBytes = (chains: ReadonlyArray<typeof EventChainSchema.Type>): number =>
	chains.reduce((total, chain) => total + encodedChainBytes(chain), 0) + chains.length + 1

/** A chain with its measured size, as {@link splitByBytes} groups them. */
export interface SizedChain<C> {
	readonly chain: C
	readonly index: number
	readonly bytes: number
}

/**
 * Groups chains, in order, into batches of at most `maxBytes` (each chain's
 * bytes plus one separator, plus the brackets). A chain that alone exceeds the
 * cap goes to `oversized` instead: no batch can carry it. `index` is the
 * chain's position in the input, so results can be put back in order.
 */
export const splitByBytes = <C>(
	chains: ReadonlyArray<C>,
	maxBytes: number,
	bytesOf: (chain: C) => number
): {
	readonly batches: ReadonlyArray<ReadonlyArray<SizedChain<C>>>
	readonly oversized: ReadonlyArray<SizedChain<C>>
} => {
	const sized = chains.map((chain, index) => ({ chain, index, bytes: bytesOf(chain) + 1 }))
	const fits = (c: SizedChain<C>) => c.bytes + 1 <= maxBytes
	const grouped = sized.filter(fits).reduce<{
		readonly done: ReadonlyArray<ReadonlyArray<SizedChain<C>>>
		readonly open: ReadonlyArray<SizedChain<C>>
		readonly openBytes: number
	}>((acc, c) => (acc.open.length > 0 && acc.openBytes + c.bytes > maxBytes ? { done: [...acc.done, acc.open], open: [c], openBytes: 1 + c.bytes } : { done: acc.done, open: [...acc.open, c], openBytes: acc.openBytes + c.bytes }), { done: [], open: [], openBytes: 1 })
	return {
		batches: grouped.open.length > 0 ? [...grouped.done, grouped.open] : grouped.done,
		oversized: sized.filter((c) => !fits(c)).map((c) => ({ ...c, bytes: c.bytes - 1 })),
	}
}

// ============================================================================
// Request Schemas
// ============================================================================

/**
 * Request to submit a single chain for synchronization.
 */
export const SubmitChainRequestSchema = S.Struct({
	chain: EventChainSchema,
	clientSequence: S.Number,
}).annotate({
	identifier: "SubmitChainRequest",
	title: "Submit Chain Request",
	description: "Request to synchronize a single event chain to the server",
})

export type SubmitChainRequest = typeof SubmitChainRequestSchema.Type

/**
 * Request to submit multiple chains as a batch.
 *
 * Batch submission allows the server to handle cross-chain dependencies
 * within the batch by processing chains in topological order.
 */
/**
 * Authorization metadata attached to sync requests.
 *
 * This is an opaque bag at the protocol level - the application
 * defines the concrete schema and uses it in both client enricher
 * and server gatekeeper.
 */
export const AuthzMetadataSchema = S.Record(S.String, S.Unknown).annotate({
	identifier: "AuthzMetadata",
	title: "Authorization Metadata",
	description: "Opaque authorization metadata attached by client, validated by server",
})

export type AuthzMetadata = typeof AuthzMetadataSchema.Type

export const SubmitBatchRequestSchema = S.Struct({
	chains: S.Array(EventChainSchema),
	deviceId: S.Trimmed.check(S.isNonEmpty()),
	authzMetadata: S.optional(AuthzMetadataSchema),
	pendingEventCount: S.optional(S.Number),
	lastSyncedAt: S.optional(S.DateTimeUtcFromString),
}).annotate({
	identifier: "SubmitBatchRequest",
	title: "Submit Batch Request",
	description: "Request to synchronize multiple event chains to the server",
})

export type SubmitBatchRequest = typeof SubmitBatchRequestSchema.Type

// ============================================================================
// Response Schemas
// ============================================================================

/**
 * Acknowledgment for a successfully persisted chain.
 */
export const ChainAckSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	serverSequence: S.Number,
	persistedAt: S.DateTimeUtcFromString,
	eventCount: S.Number,
}).annotate({
	identifier: "ChainAck",
	title: "Chain Acknowledgment",
	description: "Confirmation that a chain was successfully persisted",
})

export type ChainAck = typeof ChainAckSchema.Type

/**
 * Result of processing a single chain (either ACK or error).
 */
export const ChainResultSchema = S.Union([
	S.Struct({
		_tag: S.Literal("Ack"),
		ack: ChainAckSchema,
	}),
	S.Struct({
		_tag: S.Literal("Error"),
		error: SyncErrorSchema,
	}),
]).annotate({
	identifier: "ChainResult",
	title: "Chain Result",
	description: "Result of processing a single chain submission",
})

export type ChainResult = typeof ChainResultSchema.Type

/**
 * Response to a batch submission.
 */
export const SubmitBatchResponseSchema = S.Struct({
	results: S.Array(ChainResultSchema),
	serverTime: S.DateTimeUtcFromString,
}).annotate({
	identifier: "SubmitBatchResponse",
	title: "Submit Batch Response",
	description: "Response containing results for all chains in a batch",
})

export type SubmitBatchResponse = typeof SubmitBatchResponseSchema.Type

// ============================================================================
// FetchEvent Schemas
// ============================================================================

/**
 * Request to fetch a single event by ID from a remote store.
 */
export const FetchEventRequestSchema = S.Struct({
	eventId: EventIdSchema,
}).annotate({
	identifier: "FetchEventRequest",
	title: "Fetch Event Request",
	description: "Request to fetch a single event from a remote store",
})

export type FetchEventRequest = typeof FetchEventRequestSchema.Type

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
}).annotate({
	identifier: "FetchEventResponse",
	title: "Fetch Event Response",
	description: "Full event data from remote store",
})

export type FetchEventResponse = typeof FetchEventResponseSchema.Type

// ============================================================================
// Protocol Utilities
// ============================================================================

/**
 * Utilities for working with sync protocol types.
 */
// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers/utilities
export namespace SyncProtocol {
	/**
	 * Create a successful chain result.
	 */
	export const ack = (ack: ChainAck): ChainResult => ({
		_tag: "Ack",
		ack,
	})

	/**
	 * Create a failed chain result.
	 */
	export const error = (error: SyncError): ChainResult => ({
		_tag: "Error",
		error,
	})

	/**
	 * Check if a chain result is successful.
	 */
	export const isAck = (result: ChainResult): result is { _tag: "Ack"; ack: ChainAck } =>
		result._tag === "Ack"

	/**
	 * Check if a chain result is an error.
	 */
	export const isError = (result: ChainResult): result is { _tag: "Error"; error: SyncError } =>
		result._tag === "Error"

	/**
	 * Extract all successful ACKs from batch results.
	 */
	export const getAcks = (results: readonly ChainResult[]): ChainAck[] =>
		results.filter(isAck).map((r) => r.ack)

	/**
	 * Extract all errors from batch results.
	 */
	export const getErrors = (results: readonly ChainResult[]): SyncError[] =>
		results.filter(isError).map((r) => r.error)

	/**
	 * Check if an error is retryable.
	 */
	export const isRetryable = (error: SyncError): boolean => {
		switch (error._tag) {
			case "SyncPersistenceError":
				return error.retryable
			case "PendingDependencyError":
				return true
			case "ChainValidationError":
			case "MissingParentError":
			case "BacklinkTagMismatchError":
			case "DuplicateChainError":
			case "AuthorizationError":
			case "EventNotFoundInRemoteError":
			case "ChainTooLargeError":
				return false
		}
	}

	/**
	 * Get suggested retry delay for an error (in milliseconds).
	 * Returns undefined for non-retryable errors.
	 */
	export const getRetryDelay = (error: SyncError): number | undefined => {
		switch (error._tag) {
			case "PendingDependencyError":
				return error.retryAfterMs
			case "SyncPersistenceError":
				return error.retryable ? 1000 : undefined
			default:
				return undefined
		}
	}
}

// ============================================================================
// Data Constructors (for convenience)
// ============================================================================

/**
 * Construct a ChainValidationError.
 */
export const chainValidationError = (params: {
	chainId: string
	message: string
	eventIndex?: number
	eventId?: string
	backlinkKey?: string
}): ChainValidationError =>
	new ChainValidationError({
		chainId: params.chainId,
		message: params.message,
		eventIndex: params.eventIndex,
		eventId: params.eventId === undefined ? undefined : EventIdSchema.make(params.eventId),
		backlinkKey: params.backlinkKey,
	})

/**
 * Construct a MissingParentError.
 */
export const missingParentError = (params: {
	chainId: string
	eventId: string
	backlinkKey: string
	missingParentId: string
}): MissingParentError =>
	new MissingParentError({
		chainId: params.chainId,
		eventId: EventIdSchema.make(params.eventId),
		backlinkKey: params.backlinkKey,
		missingParentId: EventIdSchema.make(params.missingParentId),
	})

/**
 * Construct a SyncPersistenceError.
 */
export const syncPersistenceError = (params: {
	chainId: string
	message: string
	retryable: boolean
}): SyncPersistenceError =>
	new SyncPersistenceError({
		chainId: params.chainId,
		message: params.message,
		retryable: params.retryable,
	})
