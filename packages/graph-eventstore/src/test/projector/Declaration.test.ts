/**
 * The declaration model, the lint and the smart tags on real projector DDL
 * (projector runtime plan P0.2): DemandPeriodsProjector's and
 * CoverageTargetsProjector's `setup`, written as declarations.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Option } from "effect"
import * as Arr from "effect/Array"

import { ddl } from "../../projector/Ddl.js"
import * as Declaration from "../../projector/Declaration.js"
import type {
	ColumnSpec,
	DeclarationItem,
	ProjectorDeclaration,
} from "../../projector/Declaration.js"
import * as Lint from "../../projector/Lint.js"
import type { LintOptions } from "../../projector/Lint.js"
import * as SmartTags from "../../projector/SmartTags.js"

/** The external tables (auth, geo) the runner's declared projectors may read, as far as these projectors need it. */
const knownExternalTables = [
	"auth.organization",
	"auth.user",
	"network_model.projects",
	"network_model.network_models",
	"network_model.routes",
	"network_model.terminals",
]

const mutationOmit = ["create", "update", "delete"]

// ============================================================================
// DemandPeriodsProjector (apps/projectors-runner/src/DemandPeriodsProjector.ts)
// ============================================================================

const demandPeriodsComment =
	"Network-scoped demand periods: the hypothesis of when a level of demand recurs (days + time window). Shared by every project observing the network."

const demandPeriodsColumns: Readonly<Record<string, string>> = {
	id: "Demand period identity (DemandPeriodDefined event ID).",
	network_model_id: "Network model that owns this period (NetworkModelCreated event ID).",
	name: 'Name (e.g. "Weekday morning peak").',
	days_of_week: "Days this period applies to (a night period: the days it starts on).",
	start_time: "Window start (network-local time).",
	end_time: "Window end (network-local time). Before start_time = the next day.",
	runs_past_midnight: "True when the period ends the next day (end_time before start_time).",
	basis: "The basis of the latest act on the period (define, revise, confirm, archive, restore).",
	basis_evidence_note:
		'What data the basis rests on, in words (e.g. "212 departures from 9 surveys").',
	archived_at: "When archived (NULL if active).",
	defined_by: "User who defined this period (UserAccountCreated event ID).",
	name_at: "Stamp of the act that set the name.",
	name_event: "Stamp of the act that set the name.",
	schedule_at: "Stamp of the act that set the times.",
	schedule_event: "Stamp of the act that set the times.",
	days_at: "Stamp of the act that set the days.",
	days_event: "Stamp of the act that set the days.",
	basis_at: "Stamp of the act that set the basis.",
	basis_event: "Stamp of the act that set the basis.",
	archive_at: "Stamp of the latest archive or restore.",
	archive_event: "Stamp of the latest archive or restore.",
}

const demandPeriodsOptions = {
	lww: ["name", "schedule", "days", "basis", "archive"],
	comment: demandPeriodsComment,
	tags: {
		omit: mutationOmit,
		foreignKey: [
			{ columns: ["network_model_id"], references: "network_model.network_models (id)" },
		],
	},
	columns: demandPeriodsColumns,
}

/** As the projector's setup declares it today: the stamp columns written out. */
const demandPeriodsAsToday = ddl`
	CREATE TABLE demand_periods (
		id TEXT PRIMARY KEY,
		network_model_id TEXT NOT NULL,

		name TEXT NOT NULL,
		days_of_week day_of_week[] NOT NULL,
		start_time TIME NOT NULL,
		end_time TIME NOT NULL,
		runs_past_midnight BOOLEAN GENERATED ALWAYS AS (end_time < start_time) STORED,

		basis demand_period_basis NOT NULL,
		basis_evidence_note TEXT,

		archived_at TIMESTAMPTZ,

		defined_by TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL,
		updated_at TIMESTAMPTZ NOT NULL,

		name_at TIMESTAMPTZ NOT NULL,
		name_event TEXT NOT NULL,
		schedule_at TIMESTAMPTZ NOT NULL,
		schedule_event TEXT NOT NULL,
		days_at TIMESTAMPTZ NOT NULL,
		days_event TEXT NOT NULL,
		basis_at TIMESTAMPTZ NOT NULL,
		basis_event TEXT NOT NULL,
		archive_at TIMESTAMPTZ NOT NULL,
		archive_event TEXT NOT NULL
	)`

/** As F§4.7 writes it: `lww` adds the stamp columns. */
const demandPeriodsLww = ddl`
	CREATE TABLE demand_periods (
		id TEXT PRIMARY KEY,
		network_model_id TEXT NOT NULL,
		name TEXT NOT NULL,
		days_of_week day_of_week[] NOT NULL,
		start_time TIME NOT NULL,
		end_time TIME NOT NULL,
		runs_past_midnight BOOLEAN GENERATED ALWAYS AS (end_time < start_time) STORED,
		basis demand_period_basis NOT NULL,
		basis_evidence_note TEXT,
		archived_at TIMESTAMPTZ,
		defined_by TEXT NOT NULL,
		created_at TIMESTAMPTZ NOT NULL,
		updated_at TIMESTAMPTZ NOT NULL
	)`

const demandPeriodsItems = (table: typeof demandPeriodsAsToday): ReadonlyArray<DeclarationItem> => [
	Declaration.enumType(
		"demand_period_basis",
		["STARTING_GUESS", "BACKED_BY_DATA", "REVISED_BY_DATA"],
		{
			comment:
				"What a demand period rests on: a starting guess, backed by survey data, or revised by survey data.",
		}
	),
	Declaration.table("demand_periods", table, demandPeriodsOptions),
	Declaration.index(
		ddl`CREATE INDEX idx_demand_periods_network ON demand_periods (network_model_id)`
	),
	Declaration.index(
		ddl`CREATE INDEX idx_demand_periods_active ON demand_periods (network_model_id) WHERE archived_at IS NULL`
	),
]

const demandPeriodsLint: LintOptions = {
	schema: "demand_periods",
	knownExternalTables,
	// Created by `.escape` in `public`, shared across schemas.
	knownTypes: ["day_of_week"],
}

// ============================================================================
// CoverageTargetsProjector (apps/projectors-runner/src/CoverageTargetsProjector.ts)
// ============================================================================

const directionForeignKeys = (routeFieldName?: string) => [
	{ columns: ["project_id"], references: "network_model.projects (id)" },
	{
		columns: ["route_id"],
		references: "network_model.routes (id)",
		...(routeFieldName === undefined ? {} : { fieldName: routeFieldName }),
	},
	{
		columns: ["towards_terminal_id"],
		references: "network_model.terminals (id)",
		fieldName: "towardsTerminal",
	},
]

const coverageItems: ReadonlyArray<DeclarationItem> = [
	// `towards_terminal_id` is folded into the statement: today's setup adds it
	// with ALTER TABLE … ADD COLUMN IF NOT EXISTS.
	Declaration.table(
		"active_assertions",
		ddl`
			CREATE TABLE active_assertions (
				id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				module TEXT NOT NULL,               -- 'ONBOARD' | 'FREQUENCY'
				day_of_week day_of_week NOT NULL,   -- exploded: one row per day
				start_min SMALLINT NOT NULL,        -- 0..1439
				end_min SMALLINT NOT NULL,          -- 1..1440 exclusive
				count INTEGER NOT NULL,
				observation_duration_seconds INTEGER,  -- frequency only
				route_id TEXT,                      -- null = project-level
				reason TEXT,                        -- non-null for route rows
				seq BIGINT NOT NULL,                -- epoch-ms of occurredAt; solver tie-break
				towards_terminal_id TEXT,
				PRIMARY KEY (id, day_of_week)
			)`,
		{
			comment:
				"Live (non-retracted) coverage assertions, one row per day. The id is what RetractCoverageAssertion targets. A route assertion targets a direction (route_id, towards_terminal_id); both NULL = project level.",
			tags: { omit: mutationOmit, foreignKey: directionForeignKeys() },
			columns: {
				towards_terminal_id:
					"The terminal the asserted direction heads towards (NULL for project-level rows).",
			},
		}
	),
	Declaration.index(
		ddl`CREATE INDEX idx_active_assertions_direction_scope ON active_assertions(project_id, module, day_of_week, route_id, towards_terminal_id)`
	),
	Declaration.table(
		"count_revisions",
		ddl`
			CREATE TABLE count_revisions (
				assertion_id TEXT PRIMARY KEY,
				count INTEGER NOT NULL,
				revised_at TIMESTAMPTZ NOT NULL,
				revision_event TEXT NOT NULL
			)`,
		{
			comment:
				"Latest CoverageAssertionCountRevised per assertion, by (occurred_at, event id). active_assertions.count already reflects it.",
			tags: { omit: true },
		}
	),
	Declaration.table(
		"coverage_blocks",
		ddl`
			CREATE TABLE coverage_blocks (
				block_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				module TEXT NOT NULL,
				day_of_week day_of_week NOT NULL,
				route_id TEXT,                      -- null = project-level
				binding_assertion_id TEXT NOT NULL,
				total INTEGER NOT NULL,
				observation_duration_seconds INTEGER,
				towards_terminal_id TEXT
			)`,
		{
			comment:
				"Solved coverage blocks (specificity-wins, total-preserving) reconciled from active assertions. One block per binding assertion per (project, module, day, direction); direction = (route_id, towards_terminal_id), both NULL = project level. block_id = project:module:day:_:binder (project) or project:module:day:route:towards:binder (direction). Progress lives in sampling_target_progress, keyed by the same block_id.",
			tags: { omit: mutationOmit, foreignKey: directionForeignKeys() },
			columns: {
				total: "Preserved budget for this block (binder count minus nested carve-outs).",
				observation_duration_seconds:
					"Intensive frequency-watch duration inherited from the binding assertion (null for onboard).",
			},
		}
	),
	Declaration.index(
		ddl`CREATE INDEX idx_coverage_blocks_direction_scope ON coverage_blocks(project_id, module, day_of_week, route_id, towards_terminal_id)`
	),
	Declaration.table(
		"coverage_block_segments",
		ddl`
			CREATE TABLE coverage_block_segments (
				block_id TEXT NOT NULL,
				seg_start_min SMALLINT NOT NULL,
				seg_end_min SMALLINT NOT NULL,
				PRIMARY KEY (block_id, seg_start_min)
			)`,
		{
			comment:
				"Contiguous time segments of a solved coverage block. A block may own several disjoint segments when a nested pin punches a hole.",
			tags: {
				omit: mutationOmit,
				foreignKey: [
					{
						columns: ["block_id"],
						references: "coverage_targets.coverage_blocks (block_id)",
						fieldName: "block",
					},
				],
			},
		}
	),
	Declaration.view(
		"scope_targets",
		ddl`
			CREATE VIEW scope_targets AS
				WITH per_assertion AS (
					SELECT project_id, module, route_id, towards_terminal_id,
					       binding_assertion_id, MAX(total) AS target
					FROM coverage_blocks
					GROUP BY project_id, module, route_id, towards_terminal_id, binding_assertion_id
				)
				SELECT project_id, module, route_id, SUM(target)::INTEGER AS target,
				       towards_terminal_id
				FROM per_assertion
				GROUP BY project_id, module, route_id, towards_terminal_id`,
		{
			comment:
				"Survey target per (project, module, scope): (route_id, towards_terminal_id) is a direction with its own coverage (target 0 when all of it is 0, or the direction is descoped), or both NULL for the project default that directions without their own inherit.",
			tags: { omit: mutationOmit, foreignKey: directionForeignKeys("route") },
		}
	),
	Declaration.table(
		"descopes",
		ddl`
			CREATE TABLE descopes (
				descope_id TEXT PRIMARY KEY,
				project_id TEXT NOT NULL,
				route_id TEXT NOT NULL,
				towards_terminal_id TEXT NOT NULL,
				reason TEXT NOT NULL,
				descoped_at TIMESTAMPTZ NOT NULL
			)`,
		{
			comment:
				"DirectionDescopedFromProject events, retracted or not (see descope_retractions); read through direction_coverage.",
			tags: { omit: true },
		}
	),
	Declaration.index(
		ddl`CREATE INDEX idx_descopes_direction ON descopes(project_id, route_id, towards_terminal_id)`
	),
	Declaration.table(
		"coverage_acts",
		ddl`
			CREATE TABLE coverage_acts (
				act_id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				project_id TEXT,
				assertion_id TEXT,
				descope_id TEXT,
				module TEXT,
				route_id TEXT,
				towards_terminal_id TEXT,
				days TEXT,
				start_min SMALLINT,
				end_min SMALLINT,
				count INTEGER,
				observation_duration_seconds INTEGER,
				reason TEXT,
				at TIMESTAMPTZ NOT NULL,
				actor_name TEXT NOT NULL,
				actor_auth_id TEXT
			)`,
		{
			comment: "Every coverage act, insert-only; read through coverage_history.",
			tags: { omit: true },
		}
	),
	Declaration.index(ddl`CREATE INDEX idx_coverage_acts_assertion ON coverage_acts(assertion_id)`),
	Declaration.view(
		"coverage_history",
		ddl`
			CREATE VIEW coverage_history AS
				WITH counted AS (
					SELECT act_id, assertion_id,
					       LAG(count) OVER (PARTITION BY assertion_id ORDER BY at, act_id) AS before_count
					FROM coverage_acts
					WHERE kind IN ('ASSERTED', 'REVISED')
				)
				SELECT a.act_id, a.kind, a.at, a.actor_name, a.actor_auth_id,
				       COALESCE(a.project_id, base.project_id, ds.project_id) AS project_id,
				       a.assertion_id,
				       COALESCE(a.descope_id) AS descope_id,
				       COALESCE(a.module, base.module) AS module,
				       COALESCE(a.route_id, base.route_id, ds.route_id) AS route_id,
				       COALESCE(a.towards_terminal_id, base.towards_terminal_id, ds.towards_terminal_id) AS towards_terminal_id,
				       COALESCE(a.days, base.days) AS days,
				       COALESCE(a.start_min, base.start_min) AS start_min,
				       COALESCE(a.end_min, base.end_min) AS end_min,
				       COALESCE(a.count, base.count) AS count,
				       c.before_count,
				       COALESCE(a.observation_duration_seconds, base.observation_duration_seconds) AS observation_duration_seconds,
				       COALESCE(a.reason, base.reason, ds.reason) AS reason
				FROM coverage_acts a
				LEFT JOIN coverage_acts base ON base.kind = 'ASSERTED' AND base.act_id = a.assertion_id
				LEFT JOIN counted c ON c.act_id = a.act_id AND a.kind = 'REVISED'
				LEFT JOIN descopes ds ON ds.descope_id = a.descope_id`,
		{
			comment:
				"Every act on a project's sampling targets and scope, newest last by at: ASSERTED, REVISED (with before_count), RETRACTED, DESCOPED, DESCOPE_RETRACTED, each with what it touched and who.",
			tags: { omit: mutationOmit, foreignKey: directionForeignKeys("route") },
		}
	),
]

const coverageLint: LintOptions = {
	schema: "coverage_targets",
	knownExternalTables,
	knownTypes: ["day_of_week"],
}

const tableOf = (declaration: ProjectorDeclaration, name: string) =>
	Option.getOrThrow(Arr.findFirst(declaration.tables, (t) => t.name === name))

const viewOf = (declaration: ProjectorDeclaration, name: string) =>
	Option.getOrThrow(Arr.findFirst(declaration.views, (v) => v.name === name))

const kinds = (items: ReadonlyArray<DeclarationItem>, options: LintOptions = {}) =>
	Effect.map(Declaration.declare(items), (d) => Arr.map(Lint.lint(d, options), (x) => x.kind))

// ============================================================================
// The model
// ============================================================================

describe("declare: DemandPeriods", () => {
	it.effect("reads columns, types, nullability, the primary key and the generated column", () =>
		Effect.gen(function* () {
			const d = yield* Declaration.declare(demandPeriodsItems(demandPeriodsAsToday))
			const t = tableOf(d, "demand_periods")
			expect(t.primaryKey).toEqual(["id"])
			expect(t.lww).toEqual(["name", "schedule", "days", "basis", "archive"])
			expect(
				Arr.map(t.columns.slice(0, 13), (c) => [c.name, c.pgType, c.nullable, c.generated ?? null])
			).toEqual([
				["id", "text", false, null],
				["network_model_id", "text", false, null],
				["name", "text", false, null],
				["days_of_week", "day_of_week[]", false, null],
				["start_time", "time without time zone", false, null],
				["end_time", "time without time zone", false, null],
				["runs_past_midnight", "boolean", true, "end_time < start_time"],
				["basis", "demand_period_basis", false, null],
				["basis_evidence_note", "text", true, null],
				["archived_at", "timestamp with time zone", true, null],
				["defined_by", "text", false, null],
				["created_at", "timestamp with time zone", false, null],
				["updated_at", "timestamp with time zone", false, null],
			])
			expect(d.indexes).toMatchObject([
				{
					name: "idx_demand_periods_network",
					table: "demand_periods",
					columns: ["network_model_id"],
					unique: false,
					method: "btree",
				},
				{
					name: "idx_demand_periods_active",
					columns: ["network_model_id"],
					predicate: "archived_at IS NULL",
				},
			])
			expect(d.enums).toMatchObject([
				{
					name: "demand_period_basis",
					values: ["STARTING_GUESS", "BACKED_BY_DATA", "REVISED_BY_DATA"],
				},
			])
		})
	)

	it.effect("lww adds the stamp columns the DDL leaves out: either way the model is the same", () =>
		Effect.gen(function* () {
			const today = tableOf(
				yield* Declaration.declare(demandPeriodsItems(demandPeriodsAsToday)),
				"demand_periods"
			)
			const lww = tableOf(
				yield* Declaration.declare(demandPeriodsItems(demandPeriodsLww)),
				"demand_periods"
			)
			expect(lww.columns).toEqual(today.columns)
			expect(Arr.findFirst(lww.columns, (c) => c.name === "archive_event")).toEqual(
				Option.some({
					name: "archive_event",
					pgType: "text",
					nullable: false,
					omit: true,
					comment: "Stamp of the latest archive or restore.",
				})
			)
		})
	)

	it.effect("lints clean", () =>
		Effect.gen(function* () {
			expect(
				Lint.lint(
					yield* Declaration.declare(demandPeriodsItems(demandPeriodsLww)),
					demandPeriodsLint
				)
			).toEqual([])
		})
	)
})

describe("declare: CoverageTargets", () => {
	it.effect("reads composite keys, smallints and the views' range tables", () =>
		Effect.gen(function* () {
			const d = yield* Declaration.declare(coverageItems)
			expect(tableOf(d, "active_assertions").primaryKey).toEqual(["id", "day_of_week"])
			expect(tableOf(d, "coverage_block_segments").primaryKey).toEqual([
				"block_id",
				"seg_start_min",
			])
			expect(
				Arr.findFirst(tableOf(d, "active_assertions").columns, (c) => c.name === "start_min")
			).toEqual(Option.some({ name: "start_min", pgType: "smallint", nullable: false }))
			// The CTEs (per_assertion, counted) are not relations.
			expect(viewOf(d, "scope_targets").dependsOn).toEqual(["coverage_blocks"])
			expect(viewOf(d, "coverage_history").dependsOn).toEqual(["coverage_acts", "descopes"])
		})
	)

	it.effect("lints clean", () =>
		Effect.gen(function* () {
			expect(Lint.lint(yield* Declaration.declare(coverageItems), coverageLint)).toEqual([])
		})
	)
})

// ============================================================================
// Smart tags, byte for byte against the strings the projectors write today
// ============================================================================

describe("SmartTags", () => {
	it.effect("demand_periods: the table comment of DemandPeriodsProjector.ts:118", () =>
		Effect.gen(function* () {
			const t = tableOf(
				yield* Declaration.declare(demandPeriodsItems(demandPeriodsLww)),
				"demand_periods"
			)
			expect(SmartTags.literal(SmartTags.render(t))).toBe(
				String.raw`E'@omit create,update,delete\n@foreignKey (network_model_id) references network_model.network_models (id)\nNetwork-scoped demand periods: the hypothesis of when a level of demand recurs (days + time window). Shared by every project observing the network.'`
			)
		})
	)

	it.effect("demand_periods: the column comments, stamps omitted", () =>
		Effect.gen(function* () {
			const t = tableOf(
				yield* Declaration.declare(demandPeriodsItems(demandPeriodsLww)),
				"demand_periods"
			)
			const statements = SmartTags.statements("demand_periods", { kind: "table", table: t })
			expect(statements).toContain(
				String.raw`COMMENT ON COLUMN "demand_periods"."demand_periods"."name_at" IS E'@omit\nStamp of the act that set the name.'`
			)
			expect(statements).toContain(
				String.raw`COMMENT ON COLUMN "demand_periods"."demand_periods"."id" IS E'Demand period identity (DemandPeriodDefined event ID).'`
			)
			// created_at and updated_at have no comment today, and get none.
			expect(Arr.some(statements, (s) => s.includes('"created_at"'))).toBe(false)
		})
	)

	it.effect("coverage_block_segments: the table comment of CoverageTargetsProjector.ts:565", () =>
		Effect.gen(function* () {
			const t = tableOf(yield* Declaration.declare(coverageItems), "coverage_block_segments")
			expect(SmartTags.literal(SmartTags.render(t))).toBe(
				String.raw`E'@omit create,update,delete\n@foreignKey (block_id) references coverage_targets.coverage_blocks (block_id)|@fieldName block\nContiguous time segments of a solved coverage block. A block may own several disjoint segments when a nested pin punches a hole.'`
			)
		})
	)

	it.effect("coverage_history: a view comment with a quote and three foreign keys", () =>
		Effect.gen(function* () {
			const v = viewOf(yield* Declaration.declare(coverageItems), "coverage_history")
			expect(SmartTags.statements("coverage_targets", { kind: "view", view: v })).toEqual([
				String.raw`COMMENT ON VIEW "coverage_targets"."coverage_history" IS E'@omit create,update,delete\n@foreignKey (project_id) references network_model.projects (id)\n@foreignKey (route_id) references network_model.routes (id)|@fieldName route\n@foreignKey (towards_terminal_id) references network_model.terminals (id)|@fieldName towardsTerminal\nEvery act on a project''s sampling targets and scope, newest last by at: ASSERTED, REVISED (with before_count), RETRACTED, DESCOPED, DESCOPE_RETRACTED, each with what it touched and who.'`,
			])
		})
	)

	it.effect("count_revisions: @omit alone", () =>
		Effect.gen(function* () {
			const t = tableOf(yield* Declaration.declare(coverageItems), "count_revisions")
			expect(SmartTags.literal(SmartTags.render(t))).toBe(
				String.raw`E'@omit\nLatest CoverageAssertionCountRevised per assertion, by (occurred_at, event id). active_assertions.count already reflects it.'`
			)
		})
	)

	it.effect("a column with @name and no comment", () =>
		Effect.sync(() => {
			const spec: ColumnSpec = { rename: "towardsTerminal" }
			expect(SmartTags.renderColumn(spec)).toEqual(Option.some("@name towardsTerminal"))
			expect(SmartTags.renderColumn({})).toEqual(Option.none())
		})
	)
})

// ============================================================================
// One fixture per lint kind
// ============================================================================

describe("lint", () => {
	it.effect("NOT_A_CREATE: IF NOT EXISTS, COMMENT ON, and a statement in the wrong slot", () =>
		Effect.gen(function* () {
			expect(
				yield* kinds([
					Declaration.table("a", ddl`CREATE TABLE IF NOT EXISTS a (id TEXT PRIMARY KEY)`),
					Declaration.index(ddl`COMMENT ON TABLE a IS 'x'`),
					Declaration.table("b", ddl`CREATE INDEX idx_b ON b (id)`),
					Declaration.view("c", ddl`CREATE TABLE c (id TEXT)`),
				])
			).toEqual(["NOT_A_CREATE", "NOT_A_CREATE", "NOT_A_CREATE", "NOT_A_CREATE"])
		})
	)

	it.effect(
		"NAME_MISMATCH: a renamed statement, an index on an undeclared table, a cross-schema read",
		() =>
			Effect.gen(function* () {
				const d = yield* Declaration.declare([
					Declaration.table("rows", ddl`CREATE TABLE other_rows (id TEXT PRIMARY KEY)`),
					Declaration.index(ddl`CREATE INDEX idx_x ON elsewhere (id)`),
					Declaration.view(
						"v",
						ddl`CREATE VIEW v AS SELECT r.id FROM other_rows r JOIN network_model.routes n ON n.id = r.id`
					),
				])
				expect(Arr.map(Lint.lint(d), (x) => [x.kind, x.declaration, x.detail])).toEqual([
					["NAME_MISMATCH", "rows", "declared as rows, but the statement creates other_rows"],
					["NAME_MISMATCH", "idx_x", "indexes elsewhere, which this projector does not declare"],
					[
						"NAME_MISMATCH",
						"v",
						"reads other_rows, which this projector does not declare (a projector reads only its own schema)",
					],
					[
						"NAME_MISMATCH",
						"v",
						"reads network_model.routes, which this projector does not declare (a projector reads only its own schema)",
					],
				])
			})
	)

	it.effect(
		"UNKNOWN_FK_TARGET: an unknown external table, an undeclared own table, a malformed reference",
		() =>
			Effect.gen(function* () {
				expect(
					yield* kinds(
						[
							Declaration.table(
								"a",
								ddl`CREATE TABLE a (id TEXT PRIMARY KEY, b TEXT, c TEXT, d TEXT)`,
								{
									tags: {
										foreignKey: [
											{ columns: ["b"], references: "network_model.nowhere (id)" },
											{ columns: ["c"], references: "s.missing (id)" },
											{ columns: ["d"], references: "not a reference" },
											{ columns: ["id"], references: "network_model.projects (id)" },
											{ columns: ["id"], references: "s.a (id)" },
										],
									},
								}
							),
						],
						{ schema: "s", knownExternalTables }
					)
				).toEqual(["UNKNOWN_FK_TARGET", "UNKNOWN_FK_TARGET", "UNKNOWN_FK_TARGET"])
			})
	)

	it.effect("UNTYPED_COLUMN: a type with no carrier; enums and unchecked tables pass", () =>
		Effect.gen(function* () {
			const d = yield* Declaration.declare([
				Declaration.enumType("mood", ["UP", "DOWN"]),
				Declaration.table(
					"a",
					ddl`CREATE TABLE a (id TEXT PRIMARY KEY, doc tsvector, m mood, ms mood[], n numeric(10, 2))`
				),
				Declaration.table("b", ddl`CREATE TABLE b (id TEXT PRIMARY KEY, doc tsvector)`, {
					unchecked: true,
				}),
			])
			expect(Arr.map(Lint.lint(d), (x) => [x.kind, x.detail])).toEqual([
				[
					"UNTYPED_COLUMN",
					"a.doc is tsvector, which the emitter has no carrier for (declare it with .enum or knownTypes, or mark the table unchecked)",
				],
			])
		})
	)

	it.effect("VIEW_ORDER: views in dependency order; a cycle is an error", () =>
		Effect.gen(function* () {
			const ordered = yield* Declaration.declare([
				Declaration.table("t", ddl`CREATE TABLE t (id TEXT PRIMARY KEY)`),
				Declaration.view("top", ddl`CREATE VIEW top AS SELECT id FROM middle`),
				Declaration.view("middle", ddl`CREATE VIEW middle AS SELECT id FROM base`),
				Declaration.view("base", ddl`CREATE VIEW base AS SELECT id FROM t`),
			])
			expect(
				Result.map(
					Lint.orderViews(ordered.views),
					Arr.map((v) => v.name)
				)
			).toEqual(Result.succeed(["base", "middle", "top"]))
			expect(Lint.lint(ordered)).toEqual([])

			const cyclic = yield* Declaration.declare([
				Declaration.view("p", ddl`CREATE VIEW p AS SELECT id FROM q`),
				Declaration.view("q", ddl`CREATE VIEW q AS SELECT id FROM p`),
			])
			expect(Arr.map(Lint.lint(cyclic), (x) => [x.kind, x.detail])).toEqual([
				["VIEW_ORDER", "views read each other in a cycle: p → q → p"],
			])
		})
	)

	it.effect("LWW_COLUMNS: a stamp column of the wrong type, or nullable", () =>
		Effect.gen(function* () {
			const d = yield* Declaration.declare([
				Declaration.table(
					"a",
					ddl`CREATE TABLE a (id TEXT PRIMARY KEY, name TEXT, name_at TEXT NOT NULL, basis TEXT, basis_event TEXT)`,
					{ lww: ["name", "basis"] }
				),
			])
			expect(Arr.map(Lint.lint(d), (x) => [x.kind, x.detail])).toEqual([
				[
					"LWW_COLUMNS",
					"a.name_at stamps the name group and must be TIMESTAMP WITH TIME ZONE NOT NULL, not text",
				],
				[
					"LWW_COLUMNS",
					"a.basis_event stamps the basis group and must be TEXT NOT NULL, not text (nullable)",
				],
			])
		})
	)
})
