/**
 * The parser on the statement shapes of F§4.2 (projector runtime plan P0.1).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { ddl } from "../../projector/Ddl.js"
import { parseDeclaration } from "../../projector/Parse.js"
import type { DdlText } from "../../projector/Ddl.js"

const accepts = (text: DdlText, kind: string, name: string) =>
	Effect.gen(function* () {
		const parsed = yield* parseDeclaration(text)
		expect(parsed.kind).toBe(kind)
		expect(parsed.name).toBe(name)
	})

const refuses = (text: DdlText, kind: "NOT_A_CREATE" | "SYNTAX", reason: RegExp) =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(parseDeclaration(text))
		expect(error._tag).toBe("DdlParseError")
		expect(error.kind).toBe(kind)
		expect(error.reason).toMatch(reason)
	})

describe("parseDeclaration: accepted shapes", () => {
	it.effect("demand_periods: day_of_week[], TIME, GENERATED ALWAYS AS … STORED, enum columns", () =>
		accepts(
			ddl`
				CREATE TABLE demand_periods (
					id TEXT PRIMARY KEY,
					days_of_week day_of_week[] NOT NULL,
					start_time TIME NOT NULL,
					end_time TIME NOT NULL,
					runs_past_midnight BOOLEAN GENERATED ALWAYS AS (end_time < start_time) STORED,
					basis demand_period_basis NOT NULL
				)`,
			"table",
			"demand_periods"
		)
	)

	it.effect("GEOMETRY(Point, 4326)", () =>
		accepts(
			ddl`CREATE TABLE terminals (id TEXT PRIMARY KEY, centroid GEOMETRY(Point, 4326))`,
			"table",
			"terminals"
		)
	)

	it.effect("geography(Point, 4326)", () =>
		accepts(
			ddl`CREATE TABLE pings (id TEXT PRIMARY KEY, at geography(Point, 4326))`,
			"table",
			"pings"
		)
	)

	it.effect("PARTITION BY LIST", () =>
		accepts(
			ddl`CREATE TABLE rows_by_shard (shard_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (shard_id, id)) PARTITION BY LIST (shard_id)`,
			"table",
			"rows_by_shard"
		)
	)

	it.effect("EXCLUDE USING gist", () =>
		accepts(
			ddl`CREATE TABLE windows (id TEXT PRIMARY KEY, span tstzrange NOT NULL, EXCLUDE USING gist (span WITH &&))`,
			"table",
			"windows"
		)
	)

	it.effect("a partial index", () =>
		accepts(
			ddl`CREATE INDEX idx_demand_periods_active ON demand_periods (network_model_id) WHERE archived_at IS NULL`,
			"index",
			"idx_demand_periods_active"
		)
	)

	it.effect("a GIST expression index", () =>
		accepts(
			ddl`CREATE INDEX idx_stops_buffer ON stops USING gist ((ST_Buffer(geom::geography, 50)::geometry))`,
			"index",
			"idx_stops_buffer"
		)
	)

	it.effect("a unique expression index", () =>
		accepts(
			ddl`CREATE UNIQUE INDEX idx_alias_lower ON aliases ((lower(alias)))`,
			"index",
			"idx_alias_lower"
		)
	)

	it.effect("a view with window functions", () =>
		accepts(
			ddl`
				CREATE VIEW coverage_history AS
				SELECT act_id, LAG(count) OVER (PARTITION BY assertion_id ORDER BY at, act_id) AS before_count
				FROM coverage_acts`,
			"view",
			"coverage_history"
		)
	)

	it.effect("a materialized view", () =>
		accepts(
			ddl`CREATE MATERIALIZED VIEW totals AS SELECT count(*) FROM rows`,
			"materialized_view",
			"totals"
		)
	)

	it.effect("an enum", () =>
		accepts(
			ddl`CREATE TYPE demand_period_basis AS ENUM ('STARTING_GUESS', 'BACKED_BY_DATA', 'REVISED_BY_DATA')`,
			"enum",
			"demand_period_basis"
		)
	)
})

describe("parseDeclaration: refused", () => {
	it.effect("COMMENT ON", () =>
		refuses(
			ddl`COMMENT ON TABLE demand_periods IS E'@omit\nPeriods'`,
			"NOT_A_CREATE",
			/CommentStmt is not a CREATE/
		)
	)

	it.effect("DO $$ … $$ (an escape-hatch statement)", () =>
		refuses(
			ddl`DO $$ BEGIN CREATE TYPE mood AS ENUM ('A'); EXCEPTION WHEN duplicate_object THEN null; END $$`,
			"NOT_A_CREATE",
			/DoStmt/
		)
	)

	it.effect("ALTER TABLE … ADD COLUMN IF NOT EXISTS", () =>
		refuses(
			ddl`ALTER TABLE coverage_blocks ADD COLUMN IF NOT EXISTS towards_terminal_id TEXT`,
			"NOT_A_CREATE",
			/AlterTableStmt/
		)
	)

	it.effect("two statements", () =>
		refuses(
			ddl`CREATE TABLE a (id TEXT); CREATE TABLE b (id TEXT)`,
			"NOT_A_CREATE",
			/exactly one statement expected, found 2/
		)
	)

	it.effect("IF NOT EXISTS", () =>
		refuses(ddl`CREATE TABLE IF NOT EXISTS a (id TEXT)`, "NOT_A_CREATE", /IF NOT EXISTS/)
	)

	it.effect("an index IF NOT EXISTS", () =>
		refuses(ddl`CREATE INDEX IF NOT EXISTS idx_a ON a (id)`, "NOT_A_CREATE", /IF NOT EXISTS/)
	)

	it.effect("OR REPLACE (with window functions)", () =>
		refuses(
			ddl`CREATE OR REPLACE VIEW v AS SELECT id, row_number() OVER (ORDER BY id) FROM a`,
			"NOT_A_CREATE",
			/OR REPLACE/
		)
	)

	it.effect("a schema-qualified table", () =>
		refuses(ddl`CREATE TABLE demand_periods.a (id TEXT)`, "NOT_A_CREATE", /schema-qualified/)
	)

	it.effect("an index on a schema-qualified table", () =>
		refuses(ddl`CREATE INDEX idx_a ON other.a (id)`, "NOT_A_CREATE", /schema-qualified/)
	)

	it.effect("a schema-qualified enum", () =>
		refuses(ddl`CREATE TYPE public.day_of_week AS ENUM ('SUN')`, "NOT_A_CREATE", /schema-qualified/)
	)

	it.effect("CONCURRENTLY", () =>
		refuses(ddl`CREATE INDEX CONCURRENTLY idx_a ON a (id)`, "NOT_A_CREATE", /CONCURRENTLY/)
	)

	it.effect("an unnamed index", () =>
		refuses(ddl`CREATE INDEX ON a (id)`, "NOT_A_CREATE", /unnamed index/)
	)

	it.effect("CREATE TABLE AS", () =>
		refuses(ddl`CREATE TABLE a AS SELECT 1`, "NOT_A_CREATE", /CreateTableAsStmt is not a CREATE/)
	)

	it.effect("a syntax error", () => refuses(ddl`CREATE TABLE (`, "SYNTAX", /syntax error/))
})
