/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, Option, SubscriptionRef } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import { readSetupRecord } from "../ProjectorSetup.js"
import type { SetupRecord } from "../ProjectorSetup.js"
import type { ProjectorDeclaration } from "./Declaration.js"
import * as Diff from "./Diff.js"
import type { BuiltRuntimeProjector, RuntimePhase } from "./Runtime.js"
import { dryRun } from "./Setup.js"
import * as SmartTags from "./SmartTags.js"

export interface DeclarationView {
	readonly tables: ReadonlyArray<{
		readonly name: string
		readonly comment: string
		readonly primaryKey: ReadonlyArray<string>
		readonly lww: ReadonlyArray<string>
		readonly restated: ReadonlyArray<string>
		readonly touch: string | null
		readonly undoLog: boolean
		readonly columns: ReadonlyArray<{
			readonly name: string
			readonly type: string
			readonly nullable: boolean
			readonly generated: boolean
			readonly comment: string | null
		}>
	}>
	readonly indexes: ReadonlyArray<{
		readonly name: string
		readonly table: string
		readonly columns: ReadonlyArray<string>
		readonly predicate: string | null
		readonly unique: boolean
		readonly method: string
	}>
	readonly views: ReadonlyArray<{
		readonly name: string
		readonly dependsOn: ReadonlyArray<string>
	}>
	readonly enums: ReadonlyArray<{ readonly name: string; readonly values: ReadonlyArray<string> }>
}

/** The declaration, as JSON for the page. */
export const declarationView = (d: ProjectorDeclaration): DeclarationView => ({
	tables: Arr.map(d.tables, (t) => ({
		name: t.name,
		comment: SmartTags.render(t),
		primaryKey: t.primaryKey,
		lww: t.lww,
		restated: t.restated,
		touch: t.touch ?? null,
		undoLog: t.deltas?.undo === true,
		columns: Arr.map(t.columns, (c) => ({
			name: c.name,
			type: c.pgType,
			nullable: c.nullable,
			generated: c.generated !== undefined,
			comment: Option.getOrNull(SmartTags.renderColumn(c)),
		})),
	})),
	indexes: Arr.map(d.indexes, (i) => ({
		name: i.name,
		table: i.table,
		columns: i.columns,
		predicate: i.predicate ?? null,
		unique: i.unique,
		method: i.method,
	})),
	views: Arr.map(d.views, (v) => ({ name: v.name, dependsOn: v.dependsOn })),
	enums: Arr.map(d.enums, (e) => ({ name: e.name, values: e.values })),
})

export interface CatalogStats {
	readonly tables: ReadonlyArray<{
		readonly name: string
		readonly liveRows: number
		readonly sizeBytes: number
	}>
	readonly indexes: ReadonlyArray<{
		readonly name: string
		readonly table: string
		readonly valid: boolean
		readonly sizeBytes: number
	}>
	/** What the catalog diff would do now (empty: the schema is the declaration). */
	readonly drift: ReadonlyArray<string>
	/** Drift the diff cannot apply (the projector would stop), when there is some. */
	readonly blocked: ReadonlyArray<string>
	readonly undeclared: ReadonlyArray<string>
}

export interface LeaseView {
	readonly held: boolean
	readonly pid: number | null
	readonly since: string | null
	readonly applicationName: string | null
	readonly epoch: number | null
}

/** Live rows (`n_live_tup`), sizes, index validity, and the diff's plan against the live schema. */
export const catalogStats = (
	schema: string,
	projectorId: string,
	declaration: ProjectorDeclaration
): Effect.Effect<CatalogStats, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const tables = yield* sql<{ name: string; live_rows: string | number; size: string | number }>`
			SELECT c.relname AS name, COALESCE(s.n_live_tup, 0) AS live_rows,
			       pg_total_relation_size(c.oid) AS size
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
			WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
			ORDER BY c.relname
		`.withoutTransform
		const indexes = yield* sql<{
			name: string
			tbl: string
			valid: boolean
			size: string | number
		}>`
			SELECT i.relname AS name, t.relname AS tbl, ix.indisvalid AS valid, pg_relation_size(i.oid) AS size
			FROM pg_index ix
			JOIN pg_class i ON i.oid = ix.indexrelid
			JOIN pg_class t ON t.oid = ix.indrelid
			JOIN pg_namespace n ON n.oid = t.relnamespace
			WHERE n.nspname = ${schema}
			ORDER BY i.relname
		`.withoutTransform
		const plan = yield* dryRun({ schema, projectorId, declaration }).pipe(
			Effect.map((p) => ({
				drift: Diff.describe(p),
				blocked: [] as ReadonlyArray<string>,
				undeclared: p.undeclared,
			})),
			Effect.catchTags({
				DeclarationDriftError: (e) =>
					Effect.succeed({ drift: [], blocked: e.drift, undeclared: [] }),
				DdlParseError: (e) => Effect.succeed({ drift: [], blocked: [e.reason], undeclared: [] }),
			})
		)
		return {
			tables: Arr.map(tables, (t) => ({
				name: t.name,
				liveRows: Number(t.live_rows),
				sizeBytes: Number(t.size),
			})),
			indexes: Arr.map(indexes, (i) => ({
				name: i.name,
				table: i.tbl,
				valid: i.valid,
				sizeBytes: Number(i.size),
			})),
			...plan,
		}
	})

/** Who holds the projector's lease (`pg_locks`), and the checkpoint row's epoch. */
export const leaseView = (
	schema: string,
	projectorId: string,
	leaseKey: string
): Effect.Effect<LeaseView, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const [holder] = yield* sql<{ pid: number; since: string; application_name: string | null }>`
			WITH k AS (SELECT hashtextextended(${leaseKey}, 0) AS key)
			SELECT l.pid, a.backend_start::text AS since, a.application_name
			FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid, k
			WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
			  AND l.classid = ((k.key >> 32) & 4294967295)::oid
			  AND l.objid = (k.key & 4294967295)::oid
		`.withoutTransform
		const [present] = yield* sql<{ present: boolean }>`
			SELECT to_regclass(format('%I.projection_checkpoints', ${schema}::text)) IS NOT NULL AS present
		`.withoutTransform
		const epoch =
			present?.present === true
				? yield* sql<{ owner_epoch: string | number }>`
						SELECT owner_epoch FROM ${sql(schema)}.projection_checkpoints WHERE projection_id = ${projectorId}
					`.withoutTransform.pipe(Effect.map((rows) => Option.fromNullishOr(rows[0]?.owner_epoch)))
				: Option.none()
		return {
			held: holder !== undefined,
			pid: holder?.pid ?? null,
			since: holder?.since ?? null,
			applicationName: holder?.application_name ?? null,
			epoch: Option.getOrNull(Option.map(epoch, Number)),
		}
	})

export interface ProjectorMetadata {
	readonly runtime: "declared"
	readonly id: string
	readonly name: string
	readonly description: string
	readonly schema: string
	readonly version: number
	readonly phase: RuntimePhase
	readonly eventTags: ReadonlyArray<string>
	/** This process's last setup: whether it ran, replayed, and its plan. */
	readonly setup: {
		readonly ran: boolean
		readonly replay: boolean
		readonly plan: ReadonlyArray<string>
		readonly durationMs: number
	} | null
	/** The last setup recorded in the schema (any process). */
	readonly record: SetupRecord | null
	readonly declaration: DeclarationView | null
	readonly declarationError: string | null
}

/** The declaration-side metadata of a projector (cheap; the catalog part is {@link catalogStats}). */
export const describeProjector = (
	projector: BuiltRuntimeProjector
): Effect.Effect<ProjectorMetadata, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const status = yield* SubscriptionRef.get(projector.status)
		const declared = yield* Effect.result(projector.declaration)
		const record = yield* readSetupRecord(projector.schema, projector.id)
		return {
			runtime: "declared" as const,
			id: projector.id,
			name: projector.name,
			description: projector.description,
			schema: projector.schema,
			version: projector.version,
			phase: status.phase,
			eventTags: projector.eventTags,
			setup: Option.getOrNull(
				Option.map(status.setup, (s) => ({
					ran: s.ran,
					replay: s.replay,
					plan: s.plan,
					durationMs: s.durationMs,
				}))
			),
			record: Option.getOrNull(record),
			declaration: declared._tag === "Success" ? declarationView(declared.success) : null,
			declarationError: declared._tag === "Failure" ? declared.failure.detail : null,
		}
	})
