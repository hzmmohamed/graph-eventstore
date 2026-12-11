/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Option, Schema as S } from "effect"
import * as Arr from "effect/Array"

import { ProjectorLeaseLostError } from "../ProjectorLease.js"

/** The advisory-lock key of one projector in one schema (the checkpoint row's identity). */
export const leaseKey = (schema: string, projectorId: string): string =>
	`projector:${schema}.${projectorId}`

/** The checkpoint table with its fencing column, unqualified (run with `search_path` set). */
export const CHECKPOINT_TABLE_DDL: ReadonlyArray<string> = [
	`CREATE TABLE IF NOT EXISTS projection_checkpoints (
		projection_id TEXT PRIMARY KEY,
		last_sequence_number BIGINT NOT NULL
	)`,
	`ALTER TABLE projection_checkpoints
		ADD COLUMN IF NOT EXISTS owner_epoch BIGINT NOT NULL DEFAULT 0`,
	// Freshness (freshness SLA §1.1): written by the declared runtime on the
	// shared feed; NULL elsewhere. The exporter computes the current latency as
	// COALESCE(now() - oldest_pending_persisted_at, 0) without the runner.
	`ALTER TABLE projection_checkpoints
		ADD COLUMN IF NOT EXISTS advanced_at TIMESTAMPTZ,
		ADD COLUMN IF NOT EXISTS oldest_pending_persisted_at TIMESTAMPTZ,
		ADD COLUMN IF NOT EXISTS requirement_ms INTEGER,
		ADD COLUMN IF NOT EXISTS paused BOOLEAN`,
	`COMMENT ON TABLE projection_checkpoints IS E'@omit'`,
]

export interface Claim {
	readonly checkpoint: number
	readonly epoch: number
}

/**
 * Called once the lease is held: bumps the row's `owner_epoch` and returns it
 * with the checkpoint to resume from. The bump waits for any in-flight
 * checkpoint write of a previous holder (row lock), and every later write by
 * that holder is fenced off by {@link advanceCheckpoint}.
 */
export const claimCheckpointEpoch = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ last_sequence_number: string | number; owner_epoch: string | number }>`
			INSERT INTO ${sql(schema)}.projection_checkpoints (projection_id, last_sequence_number, owner_epoch)
			VALUES (${projectorId}, 0, 1)
			ON CONFLICT (projection_id) DO UPDATE
				SET owner_epoch = projection_checkpoints.owner_epoch + 1
			RETURNING last_sequence_number, owner_epoch
		`.withoutTransform
	).pipe(
		Effect.map(
			(rows): Claim => ({
				checkpoint: Number(rows[0]?.last_sequence_number ?? 0),
				epoch: Number(rows[0]?.owner_epoch ?? 1),
			})
		)
	)

/**
 * Advances the checkpoint only if `epoch` is still current; otherwise fails
 * with {@link ProjectorLeaseLostError}, which rolls back the enclosing
 * transaction: a stale holder cannot commit. Never moves it backwards.
 */
export const advanceCheckpoint = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly leaseKey: string
	readonly epoch: number
	readonly sequenceNumber: number
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			INSERT INTO ${sql(options.schema)}.projection_checkpoints (projection_id, last_sequence_number, owner_epoch)
			VALUES (${options.projectorId}, ${options.sequenceNumber}, ${options.epoch})
			ON CONFLICT (projection_id) DO UPDATE
				SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number)
				WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch
			RETURNING projection_id
		`.withoutTransform
	).pipe(
		Effect.filterOrFail(
			(rows) => rows.length > 0,
			() =>
				new ProjectorLeaseLostError({
					leaseKey: options.leaseKey,
					reason: `checkpoint fenced: another instance holds a newer epoch than ${options.epoch}`,
				})
		),
		Effect.asVoid
	)

/**
 * {@link advanceCheckpoint} with the freshness columns (freshness SLA §1.1,
 * §3.5): `advanced_at` and the returned commit time are the database's
 * `clock_timestamp()`; `oldest_pending_persisted_at` is the persisted_at of
 * the first event of the projector's tags still to apply (NULL when none).
 * Returns the commit time in epoch milliseconds.
 */
export const advanceCheckpointMeasured = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly leaseKey: string
	readonly epoch: number
	readonly sequenceNumber: number
	readonly oldestPendingPersistedAtMs: number | null
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ committed_at_ms: string | number }>`
			INSERT INTO ${sql(options.schema)}.projection_checkpoints
				(projection_id, last_sequence_number, owner_epoch, advanced_at, oldest_pending_persisted_at)
			VALUES (
				${options.projectorId}, ${options.sequenceNumber}, ${options.epoch}, clock_timestamp(),
				to_timestamp(${options.oldestPendingPersistedAtMs}::float8 / 1000.0)
			)
			ON CONFLICT (projection_id) DO UPDATE
				SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number),
				    advanced_at = EXCLUDED.advanced_at,
				    oldest_pending_persisted_at = EXCLUDED.oldest_pending_persisted_at
				WHERE projection_checkpoints.owner_epoch = EXCLUDED.owner_epoch
			RETURNING (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS committed_at_ms
		`.withoutTransform
	).pipe(
		Effect.flatMap((rows) =>
			Arr.match(rows, {
				onEmpty: () =>
					Effect.fail(
						new ProjectorLeaseLostError({
							leaseKey: options.leaseKey,
							reason: `checkpoint fenced: another instance holds a newer epoch than ${options.epoch}`,
						})
					),
				onNonEmpty: (ne) => Effect.succeed(Number(Arr.headNonEmpty(ne).committed_at_ms)),
			})
		)
	)

/** The declared requirement and the paused flag on the checkpoint row (gql-api and the exporter read them). */
export const markFreshness = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly requirementMs: number
	readonly paused: boolean
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			UPDATE ${sql(options.schema)}.projection_checkpoints
			SET requirement_ms = ${options.requirementMs}, paused = ${options.paused}
			WHERE projection_id = ${options.projectorId}
		`.withoutTransform
	).pipe(Effect.asVoid)

/**
 * Pauses or resumes a projector's row: the backfill pauses it for a
 * `.version` replay (steps elsewhere report `Paused`, read-your-writes stops
 * waiting on it) and resumes it once caught up (inline projections design §8).
 */
export const setPaused = (schema: string, projectorId: string, paused: boolean) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			INSERT INTO ${sql(schema)}.projection_checkpoints (projection_id, last_sequence_number, paused)
			VALUES (${projectorId}, 0, ${paused})
			ON CONFLICT (projection_id) DO UPDATE SET paused = EXCLUDED.paused
		`.withoutTransform
	).pipe(Effect.asVoid)

/** Tells gql-api's read-your-writes waiter that `schema` reached `sequence` (delivered on commit). */
export const notifyAdvanced = (schema: string, sequence: number) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			SELECT pg_notify('projection_checkpoint_advanced', ${JSON.stringify({ schema, sequence })})
		`.withoutTransform
	).pipe(Effect.asVoid)

/** The stored checkpoint, 0 when there is none. */
export const readCheckpoint = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ last_sequence_number: string | number }>`
			SELECT last_sequence_number FROM ${sql(schema)}.projection_checkpoints
			WHERE projection_id = ${projectorId}
		`.withoutTransform
	).pipe(Effect.map((rows) => Number(rows[0]?.last_sequence_number ?? 0)))

// ============================================================================
// The step's checkpoint (inline projections design §5.2, `CatchUp.ts`)
// ============================================================================

/** The checkpoint row as a step reads it, in its locked transaction. */
export const CheckpointState = S.Struct({ checkpoint: S.Finite, paused: S.Boolean })
export type CheckpointState = typeof CheckpointState.Type

const decodeCheckpointState = S.decodeUnknownEffect(CheckpointState)

/** The row's checkpoint and paused flag; None when the projector has no row yet. */
export const readCheckpointState = (schema: string, projectorId: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			SELECT last_sequence_number::float8 AS checkpoint, COALESCE(paused, false) AS paused
			FROM ${sql(schema)}.projection_checkpoints
			WHERE projection_id = ${projectorId}
		`.withoutTransform
	).pipe(
		Effect.flatMap((rows) =>
			Option.match(Arr.head(rows), {
				onNone: () => Effect.succeedNone,
				onSome: (row) => Effect.asSome(decodeCheckpointState(row)),
			})
		)
	)

const StepAdvance = S.Struct({ checkpoint: S.Finite, committed_at_ms: S.Finite })
const decodeStepAdvance = S.decodeUnknownEffect(S.NonEmptyArray(StepAdvance))

/**
 * A step's checkpoint write: never backwards (`GREATEST`), and NOT fenced:
 * the step holds the projector's lock for its transaction instead of an
 * epoch, so `owner_epoch` is left as it is (a new row starts at 0) and a
 * long-running holder elsewhere is never fenced by it. `advanced_at` is the
 * database's clock; `oldest_pending_persisted_at` is kept when the row was
 * already ahead. Returns the row's checkpoint after the write and the
 * database's time of it (epoch ms).
 */
export const advanceCheckpointStep = (options: {
	readonly schema: string
	readonly projectorId: string
	readonly sequenceNumber: number
	readonly oldestPendingPersistedAtMs: number | null
}) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql`
			INSERT INTO ${sql(options.schema)}.projection_checkpoints
				(projection_id, last_sequence_number, advanced_at, oldest_pending_persisted_at)
			VALUES (
				${options.projectorId}, ${options.sequenceNumber}, clock_timestamp(),
				to_timestamp(${options.oldestPendingPersistedAtMs}::float8 / 1000.0)
			)
			ON CONFLICT (projection_id) DO UPDATE
				SET last_sequence_number = GREATEST(projection_checkpoints.last_sequence_number, EXCLUDED.last_sequence_number),
				    advanced_at = EXCLUDED.advanced_at,
				    oldest_pending_persisted_at = CASE
				        WHEN EXCLUDED.last_sequence_number >= projection_checkpoints.last_sequence_number
				        THEN EXCLUDED.oldest_pending_persisted_at
				        ELSE projection_checkpoints.oldest_pending_persisted_at
				    END
			RETURNING last_sequence_number::float8 AS checkpoint,
			          (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS committed_at_ms
		`.withoutTransform
	).pipe(
		Effect.flatMap(decodeStepAdvance),
		Effect.map(([row]) => ({ checkpoint: row.checkpoint, committedAtMs: row.committed_at_ms }))
	)
