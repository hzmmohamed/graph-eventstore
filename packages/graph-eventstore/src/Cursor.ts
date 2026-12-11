import { Option, Schema } from "effect"

import type { OnUndecodable } from "./GraphEventStoreClient.js"

/**
 * An opaque resume position. Only the store that issued it can read it.
 *
 * Consumers get a token with each delivered event, save it, and hand it back;
 * they never build or read one. The contents (a sequence number, a per-writer
 * vector) are the issuing store's private, versioned encoding.
 *
 * Contract: resuming from a token never skips an event the holder hasn't
 * received. A token from another store instance, in an older format, or just
 * garbage, replays from the beginning instead (at-least-once delivery).
 */
export const CursorToken = Schema.String.pipe(Schema.brand("CursorToken"))
export type CursorToken = typeof CursorToken.Type

const SeqEnvelope = Schema.Struct({
	v: Schema.Literal(1),
	kind: Schema.Literal("seq"),
	/** Omitted only by `sequenceCursor`: trusted, store-specific construction. */
	instance: Schema.optional(Schema.String),
	seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

const KVEnvelope = Schema.Struct({
	v: Schema.Literal(1),
	kind: Schema.Literal("kv"),
	instance: Schema.String,
	/** The highest per-writer counter the holder has passed. */
	heads: Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})

/** @internal: stores only. */
export const CursorEnvelope = Schema.Union([SeqEnvelope, KVEnvelope])
export type CursorEnvelope = typeof CursorEnvelope.Type

const EnvelopeJson = Schema.fromJsonString(CursorEnvelope)

/** @internal: stores only. */
export const encodeCursor = (envelope: CursorEnvelope): CursorToken =>
	CursorToken.make(Schema.encodeSync(EnvelopeJson)(envelope))

/** @internal: stores only. None means unreadable; the store answers by replaying. */
export const decodeCursor = (token: CursorToken): Option.Option<CursorEnvelope> =>
	Schema.decodeUnknownOption(EnvelopeJson)(token)

/**
 * A sequence-store position AFTER `seq`. Exported only from the Postgres,
 * SQLite and memory entry points, so that store-specific code can build its own
 * store's tokens. The relational projectors need this, because the
 * read-your-writes protocol depends on their integer checkpoints. Generic
 * consumers never build tokens.
 */
export const sequenceCursor = (seq: number): CursorToken => encodeCursor({ v: 1, kind: "seq", seq })

/** Where a subscription starts. */
export type SubscribeFrom = CursorToken | "beginning" | "now"

export interface SubscribeOptions {
	/** Default `"beginning"`. */
	readonly from?: SubscribeFrom
	/**
	 * An event id. The stream completes once that event is held: at the end of
	 * the backlog if it's already there, otherwise when it arrives. It doesn't
	 * have to match the filters.
	 */
	readonly until?: string
	/**
	 * Report and skip stored rows that do not decode (per event, in stream
	 * order) instead of failing the stream. Postgres and memory; SQLite
	 * ignores it (T24). See `UndecodableEvent`.
	 */
	readonly onUndecodable?: OnUndecodable
}

/** One delivered event and the position after it. Save the cursor with your writes. */
export interface Delivered<N> {
	readonly event: N
	readonly cursor: CursorToken
}

/**
 * @internal. For sequence stores: deliver events whose sequence number is
 * greater than the result. Foreign or unreadable tokens replay from 0.
 */
export const sequenceStart = (
	from: SubscribeFrom | undefined,
	instanceId: string,
	cutoff: number
): number => {
	if (from === undefined || from === "beginning") return 0
	if (from === "now") return cutoff
	return Option.match(decodeCursor(from), {
		onNone: () => 0,
		onSome: (env) =>
			env.kind === "seq" && (env.instance === undefined || env.instance === instanceId)
				? env.seq
				: 0,
	})
}

/** @internal */
export const seqCursorFor =
	(instanceId: string) =>
	(seq: number): CursorToken =>
		encodeCursor({ v: 1, kind: "seq", instance: instanceId, seq })
