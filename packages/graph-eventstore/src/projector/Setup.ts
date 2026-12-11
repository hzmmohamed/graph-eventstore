/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Clock, Data, Effect, Option } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import { hashDdl } from "../internal/DdlHash.js"
import { lockForSetup, readSetupRecord, recordSetup } from "../ProjectorSetup.js"
import * as Catalog from "./Catalog.js"
import { CHECKPOINT_TABLE_DDL } from "./Checkpoint.js"
import type { ProjectorDeclaration } from "./Declaration.js"
import * as Diff from "./Diff.js"
import type { DdlPlan, DeclarationDriftError, Step } from "./Diff.js"
import { appliedLogName, quoteIdent } from "./Emit.js"
import type { FreshnessRecord } from "./Freshness.js"
import type { DdlParseError } from "./Parse.js"

const SETUP_VERSION = "projector-declared-setup/v1"

export interface Migration {
	/** Runs when upgrading from this version (or an older one) to a newer. */
	readonly from: number
	readonly sql: string
}

export interface Escape {
	/** Hashed: a change re-runs the setup. */
	readonly text: string
	readonly run: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>
}

export interface SetupSpec {
	readonly schema: string
	readonly projectorId: string
	readonly declaration: ProjectorDeclaration
	readonly version: number
	readonly escapes: ReadonlyArray<Escape>
	readonly migrations: ReadonlyArray<Migration>
	/** The declared latency requirement: a change is a recorded setup change, not a replay. */
	readonly freshness?: FreshnessRecord
}

export interface SetupOutcome {
	/** Whether the DDL ran (false: the declaration was unchanged). */
	readonly ran: boolean
	/** Whether a version bump truncated the tables and reset the checkpoint. */
	readonly replay: boolean
	readonly fromVersion: Option.Option<number>
	readonly plan: ReadonlyArray<string>
	readonly durationMs: number
}

/** The model's hash: what the declaration says, without the version and escapes. */
export const modelHash = (declaration: ProjectorDeclaration): string =>
	hashDdl([
		JSON.stringify({
			tables: declaration.tables,
			indexes: declaration.indexes,
			views: declaration.views,
			enums: declaration.enums,
		}),
	])

/** The gate's hash: the model, the version, the escapes, the migrations, the checkpoint DDL. */
export const setupHash = (spec: SetupSpec): string =>
	hashDdl([
		SETUP_VERSION,
		spec.schema,
		spec.projectorId,
		modelHash(spec.declaration),
		String(spec.version),
		...Arr.map(spec.escapes, (e) => e.text),
		...Arr.map(spec.migrations, (m) => `${m.from}:${m.sql}`),
		...CHECKPOINT_TABLE_DDL,
		...(spec.freshness === undefined ? [] : [`freshness:${JSON.stringify(spec.freshness)}`]),
	])

const run = (statement: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement).withoutTransform)

/** Reads the catalog and plans; inside a transaction with `search_path` set. */
export const planFor = (
	spec: Pick<SetupSpec, "schema" | "projectorId" | "declaration">
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const catalog = yield* Catalog.read(spec.schema)
		const rendered = yield* Catalog.renderViews(spec.declaration.views)
		return yield* Diff.plan({
			projectorId: spec.projectorId,
			schema: spec.schema,
			declaration: spec.declaration,
			catalog,
			rendered,
		})
	})

const setSearchPath = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql`SET LOCAL search_path TO ${sql.literal(quoteIdent(schema))}, public`.pipe(Effect.asVoid)
	)

/** Carries a dry run's plan out of the transaction it rolls back. */
class RolledBack extends Data.TaggedError("RolledBack")<{ readonly plan: DdlPlan }> {}

/**
 * The plan the declaration would run against `schema` now, read in a
 * transaction that is rolled back (the view rendering makes temporary views).
 * Writes nothing: what a port checks against dev before it is switched on.
 */
export const dryRun = (
	spec: Pick<SetupSpec, "schema" | "projectorId" | "declaration">
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.withTransaction(
				Effect.andThen(setSearchPath(spec.schema), planFor(spec)).pipe(
					Effect.flatMap((plan) => Effect.fail(new RolledBack({ plan })))
				)
			)
			.pipe(Effect.catchTag("RolledBack", (r) => Effect.succeed(r.plan)))
	)

const isEmpty = (schema: string, table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{
				empty: boolean
			}>(`SELECT NOT EXISTS (SELECT 1 FROM ${quoteIdent(schema)}.${quoteIdent(table)}) AS empty`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.empty === true))
	)

const indexValid = (schema: string, name: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ valid: boolean | null }>`
			SELECT (SELECT ix.indisvalid FROM pg_index ix
			        WHERE ix.indexrelid = to_regclass(format('%I.%I', ${schema}::text, ${name}::text))) AS valid
		`.withoutTransform.pipe(Effect.map((rows) => rows[0]?.valid === true))
	)

/** A concurrent step: an index drop, or a build checked valid (rebuilt once if not). */
const runConcurrent = (schema: string, s: Step) =>
	Option.match(Option.fromNullishOr(s.index), {
		onNone: () => Effect.asVoid(run(s.sql)),
		onSome: (index) =>
			Effect.gen(function* () {
				const build = (yield* isEmpty(schema, index.table)) ? index.plain : s.sql
				yield* run(build)
				if (yield* indexValid(schema, index.name)) return
				yield* Effect.logWarning(
					`Index ${schema}.${index.name} is invalid after its build (a failed earlier build?); rebuilding it`
				)
				yield* run(
					`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(schema)}.${quoteIdent(index.name)}`
				)
				yield* run(build)
				if (!(yield* indexValid(schema, index.name))) {
					return yield* Effect.die(
						new Error(`index ${schema}.${index.name} is still invalid after a rebuild`)
					)
				}
			}),
	})

/** Runs the declared setup when the declaration changed. */
export const runSetup = (
	spec: SetupSpec
): Effect.Effect<
	SetupOutcome,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const hash = setupHash(spec)
		const start = yield* Clock.currentTimeMillis
		const unchanged = (record: Option.Option<{ readonly hash: string }>) =>
			Option.exists(record, (r) => r.hash === hash)
		const skipped: SetupOutcome = {
			ran: false,
			replay: false,
			fromVersion: Option.none(),
			plan: [],
			durationMs: 0,
		}
		if (unchanged(yield* readSetupRecord(spec.schema, spec.projectorId))) {
			yield* Effect.logDebug(
				`Setup of ${spec.schema}.${spec.projectorId} unchanged; skipping its DDL`
			)
			return skipped
		}

		const applied = yield* Effect.gen(function* () {
			yield* lockForSetup()
			const record = yield* readSetupRecord(spec.schema, spec.projectorId)
			if (unchanged(record)) return Option.none()
			if (spec.schema !== "public") yield* sql`CREATE SCHEMA IF NOT EXISTS ${sql(spec.schema)}`
			yield* setSearchPath(spec.schema)
			yield* Effect.forEach(CHECKPOINT_TABLE_DDL, run, { discard: true })

			const fromVersion = Option.map(record, (r) => r.version)
			const replay = Option.exists(fromVersion, (v) => v < spec.version)
			if (Option.exists(fromVersion, (v) => v > spec.version)) {
				yield* Effect.logWarning(
					`${spec.schema}.${spec.projectorId}: declared version ${spec.version} is below the recorded ${Option.getOrThrow(fromVersion)}; no replay`
				)
			}
			if (replay) {
				const from = Option.getOrElse(fromVersion, () => 0)
				yield* Effect.forEach(
					Arr.filter(spec.migrations, (m) => m.from >= from && m.from < spec.version),
					(m) => run(m.sql),
					{ discard: true }
				)
			}

			// Escapes first: a type or extension they create (an enum in `public`)
			// may be used by the declared tables the plan creates.
			yield* Effect.forEach(spec.escapes, (e) => e.run, { discard: true })
			const plan = yield* planFor(spec)
			yield* Effect.forEach(
				Arr.filter(plan.steps, (s) => s.phase === "transaction"),
				(s) => run(s.sql),
				{ discard: true }
			)

			if (replay) {
				const tables = [
					...Arr.map(spec.declaration.tables, (t) => t.name),
					...Arr.map(
						Arr.filter(spec.declaration.tables, (t) => t.deltas?.undo === true),
						(t) => appliedLogName(t.name)
					),
				]
				if (tables.length > 0) {
					yield* run(
						`TRUNCATE ${Arr.map(tables, (t) => `${quoteIdent(spec.schema)}.${quoteIdent(t)}`).join(", ")}`
					)
				}
				yield* sql`
					UPDATE ${sql(spec.schema)}.projection_checkpoints
					SET last_sequence_number = 0
					WHERE projection_id = ${spec.projectorId}
				`
			}
			const concurrent = Arr.filter(plan.steps, (s) => s.phase === "concurrent")
			const described = Diff.describe(plan)
			yield* recordSetup(spec.schema, spec.projectorId, {
				// Recorded once the concurrent steps are done, so an interrupted
				// build is redone at the next start.
				hash: concurrent.length === 0 ? hash : "",
				version: spec.version,
				modelHash: modelHash(spec.declaration),
				details: {
					plan: described,
					undeclared: plan.undeclared,
					replay,
					fromVersion: Option.getOrNull(fromVersion),
					toVersion: spec.version,
				},
			})
			yield* Effect.logInfo(
				`Setup of ${spec.schema}.${spec.projectorId} applied: ${described.length === 0 ? "nothing to change" : described.join("; ")}${replay ? `; version ${Option.getOrNull(fromVersion)} → ${spec.version}: tables truncated, checkpoint reset` : ""}`
			)
			return Option.some({ concurrent, replay, fromVersion, plan: described })
		}).pipe(sql.withTransaction)

		return yield* Option.match(applied, {
			onNone: () => Effect.succeed(skipped),
			onSome: (done) =>
				Effect.gen(function* () {
					yield* Effect.forEach(done.concurrent, (s) => runConcurrent(spec.schema, s), {
						discard: true,
					})
					if (done.concurrent.length > 0) {
						yield* sql`
							UPDATE ${sql(spec.schema)}.projection_setup SET setup_hash = ${hash}
							WHERE projection_id = ${spec.projectorId}
						`
					}
					return {
						ran: true,
						replay: done.replay,
						fromVersion: done.fromVersion,
						plan: done.plan,
						durationMs: (yield* Clock.currentTimeMillis) - start,
					}
				}),
		})
	}).pipe(
		Effect.withSpan("projector.setup", {
			attributes: { "projector.schema": spec.schema, "projector.id": spec.projectorId },
		})
	)

/**
 * Brings `schema` to `declaration` without the gate, the record or the
 * version: plan against the catalog and run every step (concurrent ones
 * plainly). For tests and the harness, inside a transaction with
 * `search_path` set to the schema.
 */
export const install = (
	schema: string,
	declaration: ProjectorDeclaration,
	projectorId = "install"
): Effect.Effect<
	DdlPlan,
	DeclarationDriftError | DdlParseError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.gen(function* () {
		const plan = yield* planFor({ schema, projectorId, declaration })
		yield* Effect.forEach(
			plan.steps,
			(s) => run(s.phase === "concurrent" && s.index !== undefined ? s.index.plain : s.sql),
			{ discard: true }
		)
		return plan
	})
