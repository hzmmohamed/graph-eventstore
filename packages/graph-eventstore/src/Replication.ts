/**
 * Replication shared by the three stores (T19, first half).
 *
 * Every store used to carry its own `replicateFromRemote` (the Postgres store
 * died instead) and its own replicated-insert checks, each in a slightly
 * different order. They live here once:
 *
 * - {@link checkReplicated}: the checks a replicated event passes before a
 *   store holds it, in one order on every store: its content keeps the
 *   canonical-form rules (`docs/spec/event-id.md` §6), its content hashes to its
 *   id, its tag is registered, every parent is stored (contract rule 1), every
 *   parent has a tag its backlink declares; then its ancestor closure is
 *   derived from the parents, never taken from the sender. A store runs it
 *   before its "already held" shortcut, so an event the store holds is not a
 *   way around the checks.
 * - {@link replicateFromRemote}: fetch one event, parents first, over a store's
 *   {@link ReplicationInbox} and the {@link Fetcher} port.
 *
 * @module
 */
import { Effect, Option, Result } from "effect"

import { PayloadNotCanonical, checkCanonical, hashEvent } from "./EventHash.js"
import { backlinkTagMismatch } from "./EventRegistry.js"
import {
	ContentAddressMismatch,
	InvalidBacklinkTag,
	MissingCausalParent,
	PersistedStorageError,
	UnregisteredEventTag,
} from "./GraphEventStoreClient.js"
import { Fetcher } from "./SyncPorts.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FetchEventResponse, ReplicationResult } from "./SyncPorts.js"

/** Why a store refuses a replicated event. */
export type ReplicatedEventRefused =
	| PayloadNotCanonical
	| ContentAddressMismatch
	| UnregisteredEventTag
	| MissingCausalParent
	| InvalidBacklinkTag

/** What {@link checkReplicated} reads of a stored parent. */
export interface ReplicatedParent {
	readonly tag: string
	/** Its ancestor closure (`flat_ids`). */
	readonly flatIds: Iterable<string>
}

/**
 * The checks a replicated event passes, in order: its content keeps the
 * canonical-form rules (`PayloadNotCanonical`, `docs/spec/event-id.md` §6:
 * NFC strings, no U+0000 or lone surrogate, whole-millisecond `occurredAt`,
 * well-formed `$personal` commitments, a `rev` that is a revision index); its
 * content hashes to its id (`ContentAddressMismatch`); its tag is registered (`UnregisteredEventTag`);
 * every backlink names a stored parent (`MissingCausalParent`, the first
 * missing one by backlink order); every parent has a tag declared for its
 * backlink key (`InvalidBacklinkTag`). On success, the event's ancestor
 * closure: its parents, then each parent's closure, without repeats.
 *
 * `parents` holds the stored events among the event's backlink targets, by id;
 * a target absent from it is missing. Pure, so the memory store can run it
 * inside its transaction.
 */
export const checkReplicated = (
	registry: SealedEventRegistry,
	event: FetchEventResponse,
	parents: ReadonlyMap<string, ReplicatedParent>
): Result.Result<ReadonlyArray<string>, ReplicatedEventRefused> => {
	const backlinks = event.backlinks as Record<string, string>
	try {
		checkCanonical(event)
	} catch (e) {
		if (e instanceof PayloadNotCanonical) return Result.fail(e)
		throw e
	}
	const computed = hashEvent({
		tag: event.tag,
		payload: event.payload,
		occurredAt: event.occurredAt,
		backlinks,
	})
	if (computed !== event.id) {
		return Result.fail(new ContentAddressMismatch({ requested: event.id, computed }))
	}
	if (registry.events[event.tag] === undefined) {
		return Result.fail(new UnregisteredEventTag({ id: event.id, tag: event.tag }))
	}
	const entries = Object.entries(backlinks)
	const missing = entries.find(([, parentId]) => !parents.has(parentId))
	if (missing !== undefined) {
		return Result.fail(new MissingCausalParent({ id: missing[1] }))
	}
	const closure = new Set<string>(entries.map(([, parentId]) => parentId))
	for (const [key, parentId] of entries) {
		const parent = parents.get(parentId)!
		const expectedTags = backlinkTagMismatch(registry, event.tag, key, parent.tag)
		if (expectedTags !== undefined) {
			return Result.fail(
				new InvalidBacklinkTag({
					eventTag: event.tag,
					backlinkKey: key,
					targetId: parentId,
					actualTag: parent.tag,
					expectedTags,
				})
			)
		}
		for (const id of parent.flatIds) closure.add(id)
	}
	return Result.succeed([...closure])
}

/** What {@link replicateFromRemote} needs of a store. */
export interface ReplicationInbox {
	/** The event as held, or none. */
	readonly has: (
		eventId: string
	) => Effect.Effect<Option.Option<FetchEventResponse>, PersistedStorageError>
	/** The store's `insertReplicatedEvent`: {@link checkReplicated}, then the write. */
	readonly insertReplicated: (
		event: FetchEventResponse
	) => Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused>
}

/**
 * Replicate one event from the remote behind {@link Fetcher}: nothing when the
 * store holds it (`AlreadyExists`); otherwise fetch it, refuse it unless its
 * content hashes to the requested id (the remote is untrusted, so a tampered
 * event is refused before any of its parents is fetched), replicate its
 * parents depth-first, one at a time, and insert it (`Fetched`). A failure of
 * the fetch itself is a `PersistedStorageError` whose cause is the remote's
 * error.
 */
export const replicateFromRemote = (
	inbox: ReplicationInbox,
	eventId: string
): Effect.Effect<ReplicationResult, PersistedStorageError | ReplicatedEventRefused, Fetcher> =>
	Effect.gen(function* () {
		const held = yield* inbox.has(eventId)
		if (Option.isSome(held)) {
			return { _tag: "AlreadyExists" as const, event: held.value }
		}

		const fetcher = yield* Fetcher
		const fetched = yield* fetcher.fetchEvent(eventId).pipe(
			Effect.mapError(
				(e) => new PersistedStorageError({ message: `Remote fetch failed: ${String(e)}`, cause: e })
			)
		)

		yield* Effect.try({
			try: () => checkCanonical(fetched),
			catch: (e) => e as PayloadNotCanonical,
		})
		const computed = hashEvent({
			tag: fetched.tag,
			payload: fetched.payload,
			occurredAt: fetched.occurredAt,
			backlinks: fetched.backlinks as Record<string, string>,
		})
		if (computed !== eventId) {
			return yield* Effect.fail(new ContentAddressMismatch({ requested: eventId, computed }))
		}

		yield* Effect.forEach(
			Object.values(fetched.backlinks as Record<string, string>),
			(parentId) => replicateFromRemote(inbox, parentId),
			{ concurrency: 1, discard: true }
		)
		yield* inbox.insertReplicated(fetched)
		return { _tag: "Fetched" as const, event: fetched }
	}).pipe(
		Effect.withSpan("graph_eventstore.replicate_from_remote", {
			attributes: { "event.id": eventId },
		})
	)
