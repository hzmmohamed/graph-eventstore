/** A stored Postgres row as a node: the row schemas and the decoders every read shares. */
import { Effect, Result, Metric, Option, SchemaTransformation } from "effect"
import * as Schema from "effect/Schema"
import type { Position } from "../Position.js"
import { EventTagSchema } from "../EventRegistry.js"
import { EventIdSchema } from "../EventHash.js"
import { buildStoredEvent, decodeStoredPayload, reportUndecodable } from "../Event.js"
import { UndecodableEvent } from "../EventStore.js"
import type { OnUndecodable } from "../EventStore.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { RawEventRecord, StoredEvent } from "../Event.js"

/**
 * `sequence_number` is a Postgres BIGINT: the driver decodes it as a native
 * `bigint`, not the string node-postgres used to hand back. Values are safe
 * integers in practice (the sequence never reaches 2^53), so this narrows to
 * `number` the way the string/number branches already did.
 */
const NumberFromBigInt = Schema.BigInt.pipe(
	Schema.decodeTo(
		Schema.Number,
		SchemaTransformation.transform({
			decode: (b) => Number(b),
			encode: (n) => globalThis.BigInt(n),
		})
	)
)

export const EntrySql = Schema.Struct({
	id: EventIdSchema, // content-addressed event id
	tag: EventTagSchema, // Event Tag
	payload: Schema.Any, // JSONB payload
	// payload: Schema.Record({ key: Schema.String, value: Schema.Any }), // JSONB payload
	backlinks: Schema.Record(Schema.String, EventIdSchema), // JSONB Record<string, EventId>
	flat_ids: Schema.Array(EventIdSchema), // JSONB Array of ancestor ids
	/**
	 * The date parsing issue here is interesting because there is a bit of discrepancy between two different pathways with which events reach the projectors. The first one is from the initial catchup stream that is streamed from the, starting from the projection checkpoint. This is a normal query that is just a normal select from the database. In that case, the returned date is actually, sometimes it's sometimes a string. One of the two cases is either a string or a date. That's why there's a discrepancy between them. One schema cannot really handle both. The other path, which is the notifying one, the event update is sent as a text notification. I'm not sure really if we can just pass it, if we can create the JSON object and then not cast it to a text, I'm not sure. But this was the recommended thing. Anyway, I just fixed it with the schemas now.
	 */
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	/** The payload revision (`docs/spec/event-id.md` §2); NULL for rows written before it was stored. */
	rev: Schema.optional(Schema.NullOr(Schema.Number)),
	synced_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number, NumberFromBigInt]),
})

export const decodeEntry = Schema.decodeUnknownEffect(EntrySql)

/** The columns `replicateFromRemote` reads of an event it already holds. */
const ReplicateRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: EventTagSchema,
	payload: Schema.Unknown,
	backlinks: Schema.Record(Schema.String, EventIdSchema),
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	/** The payload revision (`docs/spec/event-id.md` §2); NULL for rows written before it was stored. */
	rev: Schema.optional(Schema.NullOr(Schema.Number)),
})
export const decodeReplicateRow = Schema.decodeUnknownSync(ReplicateRowSql)

/**
 * A stored row as a node, for the reads that can report per event
 * ({@link reportUndecodable}).
 */
export const decodeOrReport = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type,
	positionOf: (seq: number) => Position,
	onUndecodable: OnUndecodable | undefined
): Effect.Effect<Option.Option<StoredEvent<Reg, Tag>>> =>
	reportUndecodable(decodeStoredEvent<Reg, Tag>(registry, row, positionOf), onUndecodable)

export const liveNodesCreatedTotal = Metric.counter(
	"graph_eventstore_live_node_instances_created_total"
)

/** A decoded row as the store-agnostic raw record, at its position in this store. */
export const rawOfRow = (row: typeof EntrySql.Type, positionOf: (seq: number) => Position): RawEventRecord => ({
	id: row.id,
	tag: row.tag,
	backlinks: row.backlinks,
	position: positionOf(row.sequence_number),
	occurredAt: row.occurred_at,
	persistedAt: row.persisted_at,
	ancestorClosure: row.flat_ids ?? [],
	rev: row.rev ?? undefined,
})

/**
 * A stored row as a {@link StoredEvent}, or the {@link UndecodableEvent} that
 * says why it cannot be one ({@link decodeStoredPayload}, shared by every
 * store). Pure apart from the node-creation metric.
 */
export const decodeStoredEvent = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type,
	positionOf: (seq: number) => Position
): Result.Result<StoredEvent<Reg, Tag>, UndecodableEvent> =>
	Result.map(
		decodeStoredPayload(registry, {
			id: row.id,
			tag: row.tag,
			sequenceNumber: row.sequence_number,
			payload: row.payload,
			rev: row.rev ?? undefined,
		}),
		(payload) => {
			// Track node creation (synchronously to avoid Effect context issues)
			Effect.runSync(
				Effect.gen(function* () {
					yield* Metric.update(liveNodesCreatedTotal, 1)
					yield* Effect.logDebug("Creating StoredEvent", {
						eventId: row.id,
						tag: row.tag,
						sequenceNumber: row.sequence_number,
					})
				}).pipe(Effect.orDie)
			)
			return buildStoredEvent<Reg, Tag>(registry, rawOfRow(row, positionOf), payload)
		}
	)

/**
 * {@link decodeStoredEvent} for reads that cannot report per event: a row
 * that does not decode is the named defect `StoredPayloadUndecodable`.
 */
export const toStoredEvent = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type,
	positionOf: (seq: number) => Position
): StoredEvent<Reg, Tag> =>
	Result.getOrThrowWith(decodeStoredEvent<Reg, Tag>(registry, row, positionOf), (u) => u.toDefect())
