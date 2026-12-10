/**
 * The emitter's SQL (projector runtime plan P0.4): snapshots of the rendered
 * statements for the DemandPeriods shape (two LWW groups) and a composite-key
 * delta table, plus the refusals. The SQL runs in `Emit.pg.test.ts`.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, HashMap } from "effect"
import * as Arr from "effect/Array"

import { combine } from "../../projector/Combine.js"
import type { BatchItem } from "../../projector/Combine.js"
import { ddl } from "../../projector/Ddl.js"
import * as Declaration from "../../projector/Declaration.js"
import * as Emit from "../../projector/Emit.js"
import { del, delta, undo, upsert } from "../../projector/Intent.js"
import type { Stamp } from "../../projector/Intent.js"

const at = (seconds: number, event: string): Stamp => ({
	at: DateTime.makeUnsafe(seconds * 1000),
	event,
})

const declared = Effect.map(
	Declaration.declare([
		Declaration.table(
			"demand_periods",
			ddl`CREATE TABLE demand_periods (
				id TEXT PRIMARY KEY,
				network_model_id TEXT NOT NULL,
				name TEXT NOT NULL,
				days_of_week TEXT[] NOT NULL,
				basis TEXT,
				created_at TIMESTAMPTZ NOT NULL,
				defined_by TEXT NOT NULL
			)`,
			{ lww: ["name", "basis"] }
		),
		Declaration.table(
			"stop_activity",
			ddl`CREATE TABLE stop_activity (
				stop_area_id TEXT NOT NULL,
				direction_id TEXT NOT NULL,
				bucket TIMESTAMPTZ NOT NULL,
				boardings INTEGER NOT NULL DEFAULT 0,
				alightings INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (stop_area_id, direction_id, bucket)
			)`,
			{ deltas: { undo: false } }
		),
		Declaration.table(
			"counts",
			ddl`CREATE TABLE counts (id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)`,
			{ deltas: { undo: true } }
		),
	]),
	(d) => HashMap.fromIterable(Arr.map(d.tables, (t) => [t.name, t] as const))
)

const render = (items: ReadonlyArray<BatchItem>) =>
	Effect.map(declared, (tables) => {
		const [segment] = combine(items)
		return Emit.render(tables, segment?._tag === "Data" ? segment.tables : HashMap.empty())
	})

const texts = (rendered: Result.Result<ReadonlyArray<Emit.Rendered>, Emit.EmitError>) =>
	Result.map(
		rendered,
		Arr.map((r) => ({ kind: r.kind, table: r.table, text: r.text, rows: r.rows }))
	)

describe("emit: rendering", () => {
	it.effect("DemandPeriods: definitions (insert form) and renames (update form)", () =>
		Effect.gen(function* () {
			const rendered = yield* render([
				upsert(
					"demand_periods",
					{ id: "dp1" },
					{ name: "AM peak", network_model_id: "nm", days_of_week: ["MONDAY"] },
					at(1, "e1"),
					{ group: "name", insert: { created_at: at(1, "e1").at, defined_by: "u1" } }
				),
				upsert("demand_periods", { id: "dp1" }, { basis: "observed" }, at(1, "e1"), {
					group: "basis",
				}),
				upsert("demand_periods", { id: "dp0" }, { name: "Renamed" }, at(2, "e2"), {
					group: "name",
				}),
				del("demand_periods", { id: "dp9" }, at(3, "e3")),
			])
			expect(Result.isSuccess(rendered)).toBe(true)
			expect(texts(rendered)).toMatchSnapshot()
		})
	)

	it.effect("a composite-key delta table, and a logged one with an undo", () =>
		Effect.gen(function* () {
			const bucket = "2026-10-15T07:00:00Z"
			const rendered = yield* render([
				delta(
					"stop_activity",
					{ stop_area_id: "s", direction_id: "d", bucket },
					{ boardings: 2 },
					"e1"
				),
				delta(
					"stop_activity",
					{ stop_area_id: "s", direction_id: "d", bucket },
					{ boardings: 1, alightings: 3 },
					"e2"
				),
				delta("counts", { id: "c1" }, { n: 5 }, "e3"),
				undo("counts", { id: "c1" }, "e0"),
			])
			expect(
				Result.map(
					rendered,
					Arr.map((r) => [r.table, r.kind, r.rows])
				)
			).toEqual(
				Result.succeed([
					["counts", "undo", 1],
					["counts", "delta", 1],
					["stop_activity", "delta", 1],
				])
			)
			expect(texts(rendered)).toMatchSnapshot()
		})
	)

	it.effect("refuses an undeclared group, a wrong key, an undo on a table without a log", () =>
		Effect.gen(function* () {
			const reasons = yield* Effect.forEach(
				[
					[upsert("demand_periods", { id: "x" }, { name: "n" }, at(1, "e"), { group: "nope" })],
					[upsert("demand_periods", { other: "x" }, { name: "n" }, at(1, "e"), { group: "name" })],
					[undo("stop_activity", { stop_area_id: "s", direction_id: "d", bucket: 1 }, "e")],
					[upsert("missing_table", { id: "x" }, { name: "n" }, at(1, "e"))],
				],
				(items) =>
					Effect.map(
						render(items),
						Result.match({ onFailure: (e) => e.reason, onSuccess: () => "ok" })
					)
			)
			expect(reasons).toEqual([
				"UNDECLARED_GROUP",
				"KEY_MISMATCH",
				"UNDO_WITHOUT_LOG",
				"UNDECLARED_TABLE",
			])
		})
	)
})
