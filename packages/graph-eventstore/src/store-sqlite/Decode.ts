/** A stored SQLite row as a node: the row schemas, JSON columns, and the decoders every read shares. */
import { Effect, Metric, Result } from "effect"
import * as Schema from "effect/Schema"
import type { Position } from "../Position.js"
import { EventTagSchema } from "../EventRegistry.js"
import { EventIdSchema } from "../EventHash.js"
import { buildStoredEvent, decodeStoredPayload } from "../Event.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { UndecodableEvent } from "../EventStore.js"
import type { RawEventRecord, StoredEvent } from "../Event.js"

export const EntrySql = Schema.Struct({
	id: EventIdSchema, // content-addressed event id
	tag: EventTagSchema, // Event Tag
	payload: Schema.Any, // JSON payload (stored as TEXT in SQLite)
	backlinks: Schema.Record(Schema.String, EventIdSchema), // JSON Record<string, EventId>
	flat_ids: Schema.Array(EventIdSchema), // JSON Array of ancestor ids
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	/** The payload revision (`docs/spec/event-id.md` §2); NULL for rows written before it was stored. */
	rev: Schema.optional(Schema.NullOr(Schema.Number)),
	synced_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number]),
	is_replicated: Schema.Union([Schema.NumberFromString, Schema.Number]).pipe(
		Schema.withDecodingDefaultType(Effect.succeed(0))
	),
	is_synced: Schema.Union([Schema.NumberFromString, Schema.Number]).pipe(
		Schema.withDecodingDefaultType(Effect.succeed(0))
	),
})

export const decodeEntry = Schema.decodeUnknownEffect(EntrySql)

/**
 * Row shapes for the three `sql.unsafe` queries below that read only a few
 * columns rather than the full `EntrySql` set — each decoded once instead of
 * read through individual `row as any` + per-field casts. SQLite returns
 * every JSON column as TEXT, same as `EntrySql`'s `payload`/`backlinks`, so
 * each JSON column decodes via `Schema.fromJsonString`.
 */
const ReplicateRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: EventTagSchema,
	payload: Schema.fromJsonString(Schema.Unknown),
	backlinks: Schema.fromJsonString(Schema.Record(Schema.String, EventIdSchema)),
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	/** The payload revision (`docs/spec/event-id.md` §2); NULL for rows written before it was stored. */
	rev: Schema.optional(Schema.NullOr(Schema.Number)),
})
export const decodeReplicateRow = Schema.decodeUnknownSync(ReplicateRowSql)

/**
 * `flat_ids` is read back already-parsed by some test doubles, TEXT by the
 * real driver — same tolerance `EntrySql`'s own callers apply via
 * `parseJsonFields`. `tag` rides along so `append`'s one batched external-
 * parent read also answers the backlink-tag check (2026-11-08 incident) —
 * no second query.
 */
const FlatIdsRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: Schema.String,
	flat_ids: Schema.Union([
		Schema.fromJsonString(Schema.Array(EventIdSchema)),
		Schema.Array(EventIdSchema),
	]),
})
export const decodeFlatIdsRow = Schema.decodeUnknownSync(FlatIdsRowSql)

const SeqRowSql = Schema.Struct({
	id: EventIdSchema,
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number]),
})
export const decodeSeqRow = Schema.decodeUnknownSync(SeqRowSql)

/**
 * SQLite stores JSON as TEXT. This helper parses JSON fields from raw rows.
 */
export const parseJsonFields = (row: Record<string, unknown>): Record<string, unknown> => {
	const result = { ...row }

	// Parse JSON text fields
	if (typeof result.payload === "string") {
		result.payload = JSON.parse(result.payload)
	}
	if (typeof result.backlinks === "string") {
		result.backlinks = JSON.parse(result.backlinks)
	}
	if (typeof result.flat_ids === "string") {
		result.flat_ids = JSON.parse(result.flat_ids)
	}

	return result
}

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
 * A stored row as a {@link StoredEvent}, its payload decoded with the
 * registry's schema (contract rule 4, `revisePayload` upcasts included) by the
 * shared {@link decodeStoredPayload}, or the {@link UndecodableEvent} that says
 * why it cannot be one.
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
			// Track node creation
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
 * that does not decode throws the named defect `StoredPayloadUndecodable`.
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
