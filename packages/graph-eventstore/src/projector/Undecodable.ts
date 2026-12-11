/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import type { Sequenced } from "../StoreCapabilities.js"
import { DateTime, Effect, Metric, Option, Ref } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"
import type { Context } from "effect"

import type { EventStoreReader, UndecodableEvent } from "../EventStore.js"

/** The log table, in the projector's schema beside `projection_checkpoints`. */
export const TABLE = "projection_undecodable_events"

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

/** Creates the log table when it is missing (a race with another projector of the schema is harmless). */
export const ensureTable = (schema: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql.unsafe(`
			DO $undecodable$ BEGIN
				IF to_regclass('${quote(schema)}.${TABLE}') IS NULL THEN
					CREATE TABLE ${quote(schema)}.${TABLE} (
						projection_id TEXT NOT NULL,
						sequence_number BIGINT NOT NULL,
						event_id TEXT NOT NULL,
						tag TEXT NOT NULL,
						reason TEXT NOT NULL,
						detail TEXT NOT NULL,
						skipped_at TIMESTAMPTZ NOT NULL DEFAULT now(),
						PRIMARY KEY (projection_id, sequence_number)
					);
					COMMENT ON TABLE ${quote(schema)}.${TABLE} IS E'@omit\\nEvents this schema''s projectors skipped because the store could not decode them.';
				END IF;
			EXCEPTION WHEN duplicate_table OR unique_violation THEN NULL;
			END $undecodable$
		`).withoutTransform
	).pipe(Effect.asVoid)

/** Records one skipped event (idempotent: a replay records it once). Run inside the skip's transaction. */
export const record = (schema: string, projectorId: string, event: UndecodableEvent) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
				INSERT INTO ${sql(schema)}.${sql(TABLE)}
					(projection_id, sequence_number, event_id, tag, reason, detail)
				VALUES (${projectorId}, ${event.sequenceNumber}, ${event.eventId}, ${event.tag}, ${event.reason}, ${event.detail})
				ON CONFLICT (projection_id, sequence_number) DO NOTHING
			`.withoutTransform
	).pipe(Effect.asVoid)

export interface RecordedRow {
	readonly sequenceNumber: number
	readonly eventId: string
	readonly tag: string
	readonly reason: string
	readonly detail: string
	readonly skippedAt: string
}

/** The recorded skips of a projector, newest first (none when the table does not exist). */
export const list = (
	schema: string,
	projectorId: string,
	limit = 50
): Effect.Effect<ReadonlyArray<RecordedRow>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const present = yield* sql<{ present: boolean }>`
			SELECT to_regclass(format('%I.%I', ${schema}::text, ${TABLE}::text)) IS NOT NULL AS present
		`.withoutTransform
		if (present[0]?.present !== true) return []
		const rows = yield* sql<{
			sequence_number: string | number
			event_id: string
			tag: string
			reason: string
			detail: string
			skipped_at: string
		}>`
			SELECT sequence_number, event_id, tag, reason, detail, skipped_at::text AS skipped_at
			FROM ${sql(schema)}.${sql(TABLE)}
			WHERE projection_id = ${projectorId}
			ORDER BY sequence_number DESC
			LIMIT ${limit}
		`.withoutTransform
		return Arr.map(
			rows,
			(r): RecordedRow => ({
				sequenceNumber: Number(r.sequence_number),
				eventId: r.event_id,
				tag: r.tag,
				reason: r.reason,
				detail: r.detail,
				skippedAt: r.skipped_at,
			})
		)
	})

// ============================================================================
// This process's count, for the metadata and the metric
// ============================================================================

export interface Skipped {
	readonly sequenceNumber: number
	readonly eventId: string
	readonly tag: string
	readonly reason: string
	readonly detail: string
	readonly at: string
}

/** What `/api/projectors` shows: the skips since this process started. */
export interface Summary {
	readonly total: number
	readonly byTag: Readonly<Record<string, number>>
	readonly last: Skipped | null
}

export const emptySummary: Summary = { total: 0, byTag: {}, last: null }

export const counter = Metric.counter("projector_undecodable_events_total", {
	description: "Events a projector skipped because the store could not decode them",
	incremental: true,
})

export interface Tracker {
	readonly summary: Effect.Effect<Summary>
	/** Logs at error level, bumps the metric and the summary. */
	readonly note: (event: UndecodableEvent, action: string) => Effect.Effect<void>
}

/** One per built projector (it survives lease hand-offs, as the checkpoint mailbox does). */
export const makeTracker = (projector: { readonly id: string; readonly name: string }): Tracker => {
	const ref = Ref.makeUnsafe<Summary>(emptySummary)
	return {
		summary: Ref.get(ref),
		note: (event, action) =>
			Effect.gen(function* () {
				const at = DateTime.formatIso(yield* DateTime.now)
				yield* Metric.update(
					Metric.withAttributes(counter, {
						projector_name: projector.name,
						projector_id: projector.id,
						tag: event.tag,
					}),
					1
				)
				yield* Ref.update(
					ref,
					(s): Summary => ({
						total: s.total + 1,
						byTag: { ...s.byTag, [event.tag]: (s.byTag[event.tag] ?? 0) + 1 },
						last: {
							sequenceNumber: event.sequenceNumber,
							eventId: event.eventId,
							tag: event.tag,
							reason: event.reason,
							detail: event.detail,
							at,
						},
					})
				)
				yield* Effect.logError(
					`Projector ${projector.name}: skipped unreadable event ${event.tag} seq=${event.sequenceNumber} id=${event.eventId} (${event.reason}); ${action}`,
					event.detail
				)
			}),
	}
}

/** The summary of a projector that may not have a tracker (billing, …). */
export const summaryOf = (projector: {
	readonly getUndecodable?: Effect.Effect<Summary>
}): Effect.Effect<Summary> =>
	Option.match(Option.fromNullishOr(projector.getUndecodable), {
		onNone: () => Effect.succeed(emptySummary),
		onSome: (get) => get,
	})

/**
 * Says so when a checkpoint advance passes events of tags this registry does
 * not know (no read delivers them, so neither runtime ever sees them): one
 * warning per advance, per tag its count and last sequence. A store that
 * cannot count them (memory) says nothing.
 */
export const warnUnregistered = (
	sequenced: Sequenced["Service"],
	projectorName: string,
	after: number,
	upTo: number
): Effect.Effect<void> =>
	Option.match(Option.fromNullishOr(sequenced.unregisteredTagsBetween), {
		onNone: () => Effect.void,
		onSome: (count) =>
			count(after, upTo).pipe(
				Effect.flatMap((tags) =>
					Arr.isReadonlyArrayNonEmpty(tags)
						? Effect.logWarning(
								`Projector ${projectorName}: checkpoint advanced past ${Arr.reduce(tags, 0, (n, t) => n + t.count)} events of tags this registry does not know, in (${after}, ${upTo}]: ${Arr.map(tags, (t) => `${t.tag} ×${t.count} (last seq ${t.lastSequenceNumber})`).join(", ")}`
							)
						: Effect.void
				),
				Effect.catch((e) =>
					Effect.logWarning(
						`Projector ${projectorName}: could not count events of unknown tags in (${after}, ${upTo}]: ${e.message}`
					)
				)
			),
	})
