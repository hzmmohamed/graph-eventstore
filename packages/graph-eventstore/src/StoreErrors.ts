/**
 * The errors the store service and its capabilities fail with, and the union
 * `append` fails with ({@link GraphStoreError}).
 */
import { Data, Schema } from "effect"

/**
 * A backlink names an event that is neither stored nor earlier in the same
 * chain (contract rule 1). `id` is that parent; `append` also names the event
 * (`tag`) and the backlink key (`backlink`) that point at it. No store accepts
 * such an append and stores a shortened lineage.
 */
export class MissingCausalParent extends Schema.TaggedError<MissingCausalParent>()(
	"MissingCausalParent",
	{
		id: Schema.String,
		tag: Schema.optional(Schema.String),
		backlink: Schema.optional(Schema.String),
	}
) {}

/**
 * A backlink names a stored event of a tag the registry does not declare for
 * that backlink key (`backlinkTargets`). `MissingCausalParent` says a parent
 * is there; this says it is the wrong kind. No store accepts such an append or
 * replicated insert.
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

export class PersistedStorageError extends Schema.TaggedError<PersistedStorageError>()(
	"PersistedStorageError",
	{
		message: Schema.String.pipe(Schema.optional),
		cause: Schema.Unknown.pipe(Schema.optional),
	}
) {}

/**
 * Why a store would not delete an event (`Prunable.deleteEvents`).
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
 * A store opened with `migrate: false` found the event table's layout missing
 * or older than its code's, and no owner service migrated it in time.
 */
export class EventStoreSchemaPendingError extends Data.TaggedError("EventStoreSchemaPendingError")<{
	readonly table: string
	readonly expectedLayout: number
}> {
	get message() {
		return `Event store table "${this.table}" is not at layout ${this.expectedLayout} — waiting for a service that owns it to migrate`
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
 * StoreRegistryMismatch - `EventStore.for(registry)` (or a view's `for`) was
 * given a registry with an event the store's registry does not declare, or
 * declares with another definition.
 *
 * A bug in the program's wiring: the typed store's reads would not be what
 * its types say, so it is raised as a defect instead of handing out the store.
 */
export class StoreRegistryMismatch extends Schema.TaggedError<StoreRegistryMismatch>()(
	"StoreRegistryMismatch",
	{
		service: Schema.String,
	}
) {
	get message() {
		return `${this.service}.for(registry): the store's registry does not declare every event of the given registry (with the same definition)`
	}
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

/**
 * A replicated event (`insertReplicatedEvent`, `replicateFromRemote`) whose
 * tag this store's registry does not declare. The store refuses it rather
 * than hold an event no read can decode (T19).
 */
export class UnregisteredEventTag extends Schema.TaggedError<UnregisteredEventTag>()(
	"UnregisteredEventTag",
	{
		id: Schema.String,
		tag: Schema.String,
	}
) {
	get message() {
		return `Replicated event ${this.id} has tag ${this.tag}, which the registry does not declare`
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

export type GraphStoreError =
	| MissingCausalParent
	| InvalidBacklinkTag
	| PersistedStorageError
	| EventNotFoundError
	| CommutativityViolationError
	| DeprecatedEventEmitted
