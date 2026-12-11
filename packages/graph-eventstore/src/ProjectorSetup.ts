/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Duration, Effect, Option } from "effect"

import { hashDdl } from "./internal/DdlHash.js"
import type * as SqlError from "effect/sql/SqlError"

/**
 * Bump to re-run every projector's setup once, e.g. when the gate itself
 * changes what it creates.
 */
const SETUP_GATE_VERSION = "projector-setup/v1"

/**
 * Advisory-lock key shared by every projector's setup, in every process: at
 * most one setup runs DDL at a time, so two setups never take their locks in
 * opposite orders against each other.
 */
const SETUP_LOCK_KEY = "projector-setup"

/**
 * How long one DDL statement of a setup waits for a table lock before giving
 * up with 55P03 (lock_not_available). An `ALTER TABLE` waiting for ACCESS
 * EXCLUSIVE also queues every later reader of that table behind it, so the
 * wait is kept short and the whole setup is retried with backoff instead
 * (see retryTransient).
 */
const DEFAULT_LOCK_TIMEOUT = Duration.seconds(5)

/** The fingerprint of a setup: what it is for and the text of what it runs. */
export const projectorSetupHash = (parts: {
	readonly schema: string
	readonly projectorId: string
	/** Source text of the setup, normally `setupFn.toString()`. */
	readonly setupSource: string
	/** DDL the builder adds around the setup (checkpoint table). */
	readonly builderDdl: string
}): string =>
	hashDdl([
		SETUP_GATE_VERSION,
		parts.schema,
		parts.projectorId,
		parts.builderDdl,
		parts.setupSource,
	])

/** What the last completed setup of a projector recorded. */
export interface SetupRecord {
	readonly hash: string
	/** The declared `.version(n)` it ran for; 0 for the old builders. */
	readonly version: number
	/**
	 * The declared model's hash (`Setup.modelHash`: the declaration's DDL text,
	 * the same in every bundle), when the new builder recorded one; null for
	 * the old builders.
	 */
	readonly modelHash: string | null
	readonly appliedAt: string
	/** What the setup did (the new builder's catalog plan), when it said. */
	readonly details: unknown
}

/**
 * The record of the last setup that completed for this projector, or None
 * when there is none (a fresh database, or its schema was dropped). Reads the
 * row as JSON, so a table from before the `version` and `details` columns
 * reads too. Takes no lock stronger than ACCESS SHARE on `projection_setup`.
 */
export const readSetupRecord = (schema: string, projectorId: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			const [present] = yield* sql<{ present: boolean }>`
				SELECT to_regclass(format('%I.projection_setup', ${schema}::text)) IS NOT NULL AS present
			`
			if (present?.present !== true) return Option.none<SetupRecord>()
			const rows = yield* sql<{ row: Record<string, unknown> }>`
				SELECT to_jsonb(s) AS row FROM ${sql(schema)}.projection_setup s
				WHERE projection_id = ${projectorId}
			`.withoutTransform
			return Option.map(
				Option.fromNullishOr(rows[0]?.row),
				(row): SetupRecord => ({
					hash: String(row["setup_hash"] ?? ""),
					version: Number(row["version"] ?? 0),
					modelHash: typeof row["model_hash"] === "string" ? row["model_hash"] : null,
					appliedAt: String(row["applied_at"] ?? ""),
					details: row["details"] ?? null,
				})
			)
		})
	)

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

const readStoredSetupHash = (schema: string, projectorId: string) =>
	Effect.map(
		readSetupRecord(schema, projectorId),
		Option.map((r) => r.hash)
	)

/**
 * Inside a setup transaction: waits for every other setup (process- and
 * instance-wide advisory lock), then caps each statement's wait for a table
 * lock (`lock_timeout`).
 */
export const lockForSetup = (lockTimeout: Duration.Input = DEFAULT_LOCK_TIMEOUT) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${SETUP_LOCK_KEY}, 0))`
			// After the advisory lock: waiting for another setup is fine, waiting
			// on a table lock behind readers is not.
			const ms = Math.max(1, Math.round(Duration.toMillis(lockTimeout)))
			yield* sql.unsafe(`SET LOCAL lock_timeout = '${String(ms)}ms'`)
		})
	)

/**
 * Records a completed setup in `<schema>.projection_setup` (created, or given
 * its newer columns, on the way). `version` and `details` are left as they
 * were when not given (the old builders give neither).
 */
export const recordSetup = (
	schema: string,
	projectorId: string,
	record: {
		readonly hash: string
		readonly version?: number
		readonly modelHash?: string
		readonly details?: unknown
	}
) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.gen(function* () {
			yield* sql`
				CREATE TABLE IF NOT EXISTS ${sql(schema)}.projection_setup (
					projection_id TEXT PRIMARY KEY,
					setup_hash TEXT NOT NULL,
					applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
				)
			`
			const [columns] = yield* sql<{ n: number }>`
				SELECT count(*)::int AS n FROM pg_attribute
				WHERE attrelid = to_regclass(format('%I.projection_setup', ${schema}::text))
				  AND attname IN ('version', 'model_hash', 'details') AND NOT attisdropped
			`
			// Only when missing: ADD COLUMN IF NOT EXISTS takes ACCESS EXCLUSIVE anyway.
			if ((columns?.n ?? 0) < 3) {
				yield* sql`
					ALTER TABLE ${sql(schema)}.projection_setup
						ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 0,
						ADD COLUMN IF NOT EXISTS model_hash TEXT,
						ADD COLUMN IF NOT EXISTS details JSONB
				`
			}
			yield* sql`COMMENT ON TABLE ${sql(schema)}.projection_setup IS E'@omit\nThe setup DDL last applied per projector (hash, declared version, what it did), so unchanged setups are skipped at start'`
			const version = record.version ?? null
			const details = record.details === undefined ? null : JSON.stringify(record.details)
			yield* sql`
				INSERT INTO ${sql(schema)}.projection_setup (projection_id, setup_hash, version, model_hash, details)
				VALUES (${projectorId}, ${record.hash}, COALESCE(${version}::int, 0), ${record.modelHash ?? null}, ${details}::jsonb)
				ON CONFLICT (projection_id) DO UPDATE
					SET setup_hash = EXCLUDED.setup_hash,
						applied_at = now(),
						version = COALESCE(${version}::int, projection_setup.version),
						model_hash = COALESCE(EXCLUDED.model_hash, projection_setup.model_hash),
						details = COALESCE(EXCLUDED.details, projection_setup.details)
			`
		})
	)

export interface GatedSetupOptions<E, R> {
	readonly schema: string
	readonly projectorId: string
	/** From {@link projectorSetupHash}. */
	readonly setupHash: string
	/**
	 * The DDL to run, with `search_path` already set to the schema. Runs in
	 * the gate's transaction.
	 */
	readonly apply: Effect.Effect<void, E, R>
	/** Per-statement lock wait; default 5 seconds. */
	readonly lockTimeout?: Duration.Input
	/**
	 * An old builder's replay generation (`SetupIdentity.replay`), recorded
	 * as the setup's `version`. When the recorded one is lower (an old
	 * builder records 0), the setup also truncates `tables` and resets the
	 * checkpoint, in the same transaction: a replay from the first event,
	 * as a declared projector's `.version` bump does (`projector/Setup.ts`).
	 * No record (a fresh schema) is no replay: there is nothing to redo.
	 * `apply` must create `projection_checkpoints` (the old builders' does).
	 */
	readonly replay?: {
		readonly generation: number
		/** The setup's tables, unqualified (all of them: a replay truncates every one). */
		readonly tables: ReadonlyArray<string>
		/**
		 * The unit's lease key (`projector/Checkpoint.ts` `leaseKey`): before
		 * truncating, the replay waits (under `lock_timeout`) for the lock every
		 * step try-locks and a runner holds as its session lease, so no step that
		 * read the old checkpoint commits rows or a checkpoint after the reset.
		 * Left out by a caller that holds that lease itself (the runner's tenure).
		 */
		readonly leaseKey?: string
	}
}

/** What a gated setup did. */
export interface GatedSetupOutcome {
	/** Whether the DDL ran (false: the setup was unchanged). */
	readonly ran: boolean
	/** Whether a raised replay generation truncated the tables and reset the checkpoint. */
	readonly replay: boolean
}

/**
 * Runs a projector's schema setup only when it changed.
 *
 * Setups are written as idempotent DDL (`CREATE TABLE IF NOT EXISTS`,
 * `ALTER TABLE … ADD COLUMN IF NOT EXISTS`, `CREATE OR REPLACE VIEW`,
 * `COMMENT ON …`), but idempotent is not lock-free: `ADD COLUMN IF NOT
 * EXISTS` takes ACCESS EXCLUSIVE on its table even when the column exists.
 * Run on every start against tables that a read API queries and other
 * projectors' restates read, that deadlocks.
 *
 * So:
 * - Common case, nothing changed: one catalog lookup and one read of
 *   `<schema>.projection_setup` (ACCESS SHARE). No DDL, no exclusive lock.
 * - Changed (or first run): one transaction that takes a process- and
 *   instance-wide advisory lock (setups never interleave), sets a short
 *   `lock_timeout`, re-checks the hash, runs the DDL and records the hash.
 *   A deadlock or lock timeout rolls it all back and fails transiently; the
 *   projector's retry runs it again with backoff.
 *
 * The record lives in the projector's own schema, so dropping the schema
 * (a rebuild) also forgets it and the next start runs the setup again.
 *
 * Returns whether the DDL ran, and whether it set up a replay
 * ({@link GatedSetupOptions.replay}).
 */
export const runGatedSetup = <E, R>(
	options: GatedSetupOptions<E, R>
): Effect.Effect<GatedSetupOutcome, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const { schema, projectorId, setupHash } = options
		const isCurrent = Option.contains(setupHash)

		const unchanged: GatedSetupOutcome = { ran: false, replay: false }

		if (isCurrent(yield* readStoredSetupHash(schema, projectorId))) {
			yield* Effect.logDebug(`Setup of ${schema}.${projectorId} unchanged; skipping its DDL`)
			return unchanged
		}

		return yield* Effect.gen(function* () {
			yield* lockForSetup(options.lockTimeout)

			// Another instance may have run this very setup while we waited.
			const record = yield* readSetupRecord(schema, projectorId)
			if (isCurrent(Option.map(record, (r) => r.hash))) {
				yield* Effect.logInfo(
					`Setup of ${schema}.${projectorId} already applied by another instance`
				)
				return unchanged
			}

			yield* Effect.logInfo(`Setup of ${schema}.${projectorId} changed; applying its DDL`)
			if (schema !== "public") {
				yield* sql`CREATE SCHEMA IF NOT EXISTS ${sql(schema)}`
			}
			yield* sql`SET LOCAL search_path TO ${sql.literal(schema)}, public`

			yield* options.apply

			const replayOf = Option.fromNullishOr(options.replay)
			const replay = Option.exists(replayOf, (r) =>
				Option.exists(record, (recorded) => recorded.version < r.generation)
			)
			if (
				Option.exists(replayOf, (r) =>
					Option.exists(record, (recorded) => recorded.version > r.generation)
				)
			) {
				yield* Effect.logWarning(
					`${schema}.${projectorId}: declared replay generation is below the recorded one; no replay`
				)
			}
			if (replay) {
				const leaseKey = Option.flatMapNullishOr(replayOf, (r) => r.leaseKey)
				if (Option.isSome(leaseKey)) {
					yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${leaseKey.value}, 0))`
				}
				const tables = Option.match(replayOf, { onNone: () => [], onSome: (r) => r.tables })
				if (tables.length > 0) {
					yield* sql.unsafe(
						`TRUNCATE ${tables.map((t) => `${quoteIdent(schema)}.${quoteIdent(t)}`).join(", ")}`
					)
				}
				yield* sql`
					UPDATE ${sql(schema)}.projection_checkpoints
					SET last_sequence_number = 0
					WHERE projection_id = ${projectorId}
				`
			}

			yield* recordSetup(schema, projectorId, {
				hash: setupHash,
				...Option.match(replayOf, {
					onNone: () => ({}),
					onSome: (r) => ({ version: r.generation }),
				}),
			})
			yield* Effect.logInfo(
				`Setup of ${schema}.${projectorId} applied${replay ? "; replay generation raised: tables truncated, checkpoint reset" : ""}`
			)
			return { ran: true, replay }
		}).pipe(sql.withTransaction)
	}).pipe(
		Effect.withSpan("projector.setup", {
			attributes: { "projector.schema": options.schema, "projector.id": options.projectorId },
		})
	)
