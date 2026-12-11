import { Effect, Option, Result, Schema } from "effect"

import type { OnUndecodable } from "./EventStore.js"

/**
 * An opaque store position (`docs/architecture/queries.md` §4): where a
 * context was captured (`ReadContext.at`), where an append left the store
 * (`AppendResult.position`), the bounds of a read (`QueryBounds`) and where a
 * subscription resumes (`Delivered.position`).
 *
 * Callers never build or read one; they get it from the store and hand it
 * back. The contents are the issuing store's private, versioned encoding: on a
 * store with a total order, its sequence number with the store instance id.
 * Positions are ordered within one store instance and comparable only there: a
 * store refuses a position another instance issued
 * ({@link PositionFromAnotherInstance}) rather than compare it. The numeric
 * view stays the `Sequenced` capability's (contract rule 2).
 */
export const Position = Schema.String.pipe(Schema.brand("Position"))
export type Position = typeof Position.Type

const SeqEnvelope = Schema.Struct({
	v: Schema.Literal(1),
	kind: Schema.Literal("seq"),
	/** Omitted only by `sequencePosition`: trusted, store-specific construction. */
	instance: Schema.optional(Schema.String),
	seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

/** @internal: stores only. A position's encoding (`seq` only in 0.1). */
export const PositionEnvelope = SeqEnvelope
export type PositionEnvelope = typeof PositionEnvelope.Type

const EnvelopeJson = Schema.fromJsonString(PositionEnvelope)

/** @internal: stores only. */
export const encodePosition = (envelope: PositionEnvelope): Position =>
	Position.make(Schema.encodeSync(EnvelopeJson)(envelope))

/** @internal: stores only. None means unreadable. */
export const decodePosition = (position: Position): Option.Option<PositionEnvelope> =>
	Schema.decodeUnknownOption(EnvelopeJson)(position)

/**
 * A position from another store instance, or one no store issued, handed to a
 * read or to `append({ validatedAgainst })`. Positions are comparable only
 * within the instance that issued them; a store's instance id changes when it
 * is restored from a backup, so a position from before the restore is refused
 * here rather than silently compared.
 */
export class PositionFromAnotherInstance extends Schema.TaggedError<PositionFromAnotherInstance>()(
	"PositionFromAnotherInstance",
	{
		/** The instance id of the store that refused it. */
		storeInstance: Schema.String,
		/** The instance the position names; absent when it does not decode. */
		positionInstance: Schema.optional(Schema.String),
	}
) {
	get message() {
		return this.positionInstance === undefined
			? `a position this store (instance ${this.storeInstance}) cannot read`
			: `a position from store instance ${this.positionInstance}, not this one (${this.storeInstance})`
	}
}

/**
 * A read-your-writes token naming a position past the store's head
 * (`docs/architecture/queries.md` §4): a position this store has not reached,
 * so not one it issued (a forged token, or one from a store restored to an
 * earlier point). Refused at once, never waited on.
 */
export class PositionAhead extends Schema.TaggedError<PositionAhead>()("PositionAhead", {
	/** The position the token names. */
	position: Position,
	/** The store's head when the token was refused. */
	head: Position,
}) {
	get message() {
		return "a read-your-writes token names a position past this store's head"
	}
}

/**
 * @internal. Whether `position` is at or before `head`, a position the store
 * just issued for its head: fails with {@link PositionAhead} when it is past
 * it, and with {@link PositionFromAnotherInstance} when it names another
 * store instance or does not decode (a source this store does not know). A
 * position without an instance (`sequencePosition`) is read as the head's own.
 */
export const positionAtOrBefore = (
	position: Position,
	head: Position
): Result.Result<void, PositionAhead | PositionFromAnotherInstance> => {
	const own = decodePosition(head)
	if (Option.isNone(own)) throw new Error(`a store issued a head position it cannot read: ${head}`)
	const storeInstance = own.value.instance ?? ""
	return Result.flatMap(positionSequence(position, storeInstance), (seq) =>
		seq <= own.value.seq ? Result.void : Result.fail(new PositionAhead({ position, head }))
	)
}

/**
 * A sequence store's position AFTER `seq`: the `Sequenced` capability's way
 * back from a number to a position. Exported only from the Postgres, SQLite
 * and memory entry points, so that store-specific code can build its own
 * store's positions; the relational projectors need it, because the
 * read-your-writes protocol depends on their integer checkpoints. Generic
 * consumers never build positions.
 */
export const sequencePosition = (seq: number): Position => encodePosition({ v: 1, kind: "seq", seq })

/**
 * @internal. For sequence stores: the number inside `position`, refused when
 * another instance issued it or it does not decode. A position without an
 * instance (`sequencePosition`) is this store's numeric view and is read as is.
 */
export const positionSequence = (
	position: Position,
	instanceId: string
): Result.Result<number, PositionFromAnotherInstance> =>
	Option.match(decodePosition(position), {
		onNone: () => Result.fail(new PositionFromAnotherInstance({ storeInstance: instanceId })),
		onSome: (env) =>
			env.instance === undefined || env.instance === instanceId
				? Result.succeed(env.seq)
				: Result.fail(
						new PositionFromAnotherInstance({
							storeInstance: instanceId,
							positionInstance: env.instance,
						})
					),
	})

/**
 * The bounds of a read, as positions: events after `from` (exclusive) and at
 * or before `upTo` (inclusive). `captureContext`'s `at` as `upTo` reads the
 * snapshot; an `AppendResult.position` as `from` reads what came after it.
 * A position another instance issued is refused (`PositionFromAnotherInstance`).
 */
export interface QueryBounds {
	readonly from?: Position
	readonly upTo?: Position
}

/**
 * @internal. For sequence stores: a read's bounds as inclusive sequence
 * numbers (`{ to, from }`).
 */
export const sequenceBounds = (
	bounds: QueryBounds | undefined,
	instanceId: string
): Result.Result<{ readonly to?: number; readonly from?: number }, PositionFromAnotherInstance> => {
	if (bounds === undefined) return Result.succeed({})
	const read = (position: Position | undefined) =>
		position === undefined
			? Result.succeed(undefined)
			: positionSequence(position, instanceId)
	return Result.flatMap(read(bounds.upTo), (to) =>
		Result.map(read(bounds.from), (after) => ({
			to,
			from: after === undefined ? undefined : after + 1,
		}))
	)
}

/** Where a subscription starts. */
export type SubscribeFrom = Position | "beginning" | "now"

export interface SubscribeOptions {
	/**
	 * Default `"beginning"`. A position another store instance issued, or one
	 * that does not decode, replays from the beginning: delivery is at least
	 * once, and a replay is not a comparison.
	 */
	readonly from?: SubscribeFrom
	/**
	 * An event id. The stream completes once that event is held: at the end of
	 * the backlog if it's already there, otherwise when it arrives. It doesn't
	 * have to match the filters.
	 */
	readonly until?: string
	/**
	 * Report and skip stored rows that do not decode (per event, in stream
	 * order) instead of failing the stream. See `UndecodableEvent`.
	 */
	readonly onUndecodable?: OnUndecodable
}

/** One delivered event and the position after it. Save the position with your writes. */
export interface Delivered<N> {
	readonly event: N
	readonly position: Position
}

/**
 * @internal. For sequence stores: deliver events whose sequence number is
 * greater than the result. Foreign or unreadable positions replay from 0.
 */
export const sequenceStart = (
	from: SubscribeFrom | undefined,
	instanceId: string,
	cutoff: number
): number => {
	if (from === undefined || from === "beginning") return 0
	if (from === "now") return cutoff
	return Result.getOrElse(positionSequence(from, instanceId), () => 0)
}

/**
 * @internal. For code that keeps integer checkpoints on a sequence store (the
 * relational projectors, the sync hub's paging): the sequence number inside a
 * stored event's position (an `UndecodableEvent` carries its number). A
 * sequence store's own positions always decode.
 */
export const sequenceOf = (
	event: { readonly stored: { readonly position: Position } } | { readonly sequenceNumber: number }
): number => {
	if ("sequenceNumber" in event) return event.sequenceNumber
	const envelope = decodePosition(event.stored.position)
	if (Option.isNone(envelope)) throw new Error(`a store issued a position it cannot read: ${event.stored.position}`)
	return envelope.value.seq
}

/** @internal */
export const seqPositionFor =
	(instanceId: string) =>
	(seq: number): Position =>
		encodePosition({ v: 1, kind: "seq", instance: instanceId, seq })

/**
 * @internal. For code that keeps integer checkpoints on a `Sequenced` store
 * (the relational projectors, the sync hub's paging): the bounds of a read
 * after the sequence number `after` (exclusive) and up to `upTo` (inclusive),
 * as the instance-less positions of {@link sequencePosition}. An `after` of 0
 * or below reads from the beginning.
 */
export const sequenceRange = (range: { readonly after?: number; readonly upTo?: number }): QueryBounds => ({
	...(range.after === undefined || range.after <= 0 ? {} : { from: sequencePosition(range.after) }),
	...(range.upTo === undefined ? {} : { upTo: sequencePosition(range.upTo) }),
})

/**
 * @internal. A read bounded only by {@link sequencePosition}'s instance-less
 * positions, which a sequence store reads as its own: its refusal
 * (`PositionFromAnotherInstance`) cannot happen, so one is a defect.
 */
export const ownPositions = <A, E, R>(
	read: Effect.Effect<A, E | PositionFromAnotherInstance, R>
): Effect.Effect<A, Exclude<E, PositionFromAnotherInstance>, R> =>
	Effect.catchIf(
		read,
		(e): e is PositionFromAnotherInstance => e instanceof PositionFromAnotherInstance,
		(e) => Effect.die(e)
	) as Effect.Effect<A, Exclude<E, PositionFromAnotherInstance>, R>
