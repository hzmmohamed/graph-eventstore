/**
 * The catalog diff against a fake catalog (projector runtime plan P0.7): one
 * case per row of F§4.4. The fake catalog is the declaration as applied
 * (`applied`), then changed the way each case needs.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, HashMap, Option } from "effect"
import * as Arr from "effect/Array"

import type {
	CatalogModel,
	CatalogTable,
	CatalogView,
	RenderedView,
} from "../../projector/Catalog.js"
import { ddl } from "../../projector/Ddl.js"
import * as Declaration from "../../projector/Declaration.js"
import type { DeclarationItem, ProjectorDeclaration } from "../../projector/Declaration.js"
import * as Diff from "../../projector/Diff.js"
import type { DdlPlan } from "../../projector/Diff.js"
import { normaliseExpression } from "../../projector/Parse.js"
import * as SmartTags from "../../projector/SmartTags.js"

const items: ReadonlyArray<DeclarationItem> = [
	Declaration.enumType("kind", ["A", "B"], { comment: "Kinds." }),
	Declaration.table(
		"things",
		ddl`CREATE TABLE things (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			kind kind,
			note TEXT,
			n INTEGER NOT NULL DEFAULT 0
		)`,
		{
			lww: ["name"],
			comment: "Things.",
			tags: { omit: ["create", "update", "delete"] },
			columns: { note: "A note." },
		}
	),
	Declaration.index(ddl`CREATE INDEX idx_things_kind ON things (kind) WHERE note IS NULL`),
	Declaration.view("thing_names", ddl`CREATE VIEW thing_names AS SELECT id, name FROM things`, {
		comment: "Names.",
	}),
	Declaration.view("named", ddl`CREATE VIEW named AS SELECT id FROM thing_names`),
]

const declared = Declaration.declare(items)

const text = (s: string) => (s === "" ? Option.none() : Option.some(s))

/** The catalog of a schema the declaration was applied to; views render to their own text. */
const applied = (d: ProjectorDeclaration): Effect.Effect<CatalogModel> =>
	Effect.gen(function* () {
		const tables = yield* Effect.forEach(d.tables, (t) =>
			Effect.gen(function* () {
				const columns = yield* Effect.forEach(t.columns, (c) =>
					Effect.gen(function* () {
						const def =
							c.default === undefined
								? Option.none()
								: Option.some(yield* normaliseExpression(c.default))
						const gen =
							c.generated === undefined
								? Option.none()
								: Option.some(yield* normaliseExpression(c.generated))
						return {
							name: c.name,
							pgType: c.pgType,
							nullable: c.nullable,
							default: def,
							generated: gen,
							comment: SmartTags.renderColumn(c),
						}
					})
				)
				return {
					name: t.name,
					columns,
					primaryKey: t.primaryKey,
					uniques: t.uniques,
					comment: text(SmartTags.render(t)),
				} satisfies CatalogTable
			})
		)
		const indexes = yield* Effect.forEach(d.indexes, (i) =>
			Effect.gen(function* () {
				return {
					name: i.name,
					table: i.table,
					columns: i.columns,
					opclass: i.opclass,
					predicate:
						i.predicate === undefined
							? Option.none()
							: Option.some(yield* normaliseExpression(i.predicate)),
					unique: i.unique,
					method: i.method,
					valid: true,
					constraint: false,
				}
			})
		)
		const views = Arr.map(
			d.views,
			(v): CatalogView => ({
				name: v.name,
				materialized: v.materialized,
				definition: v.text,
				columns: [{ name: "id", pgType: "text" }],
				comment: text(SmartTags.render(v)),
				columnComments: HashMap.empty(),
			})
		)
		return {
			tables: HashMap.fromIterable(Arr.map(tables, (t) => [t.name, t] as const)),
			indexes: HashMap.fromIterable(Arr.map(indexes, (i) => [i.name, i] as const)),
			views: HashMap.fromIterable(Arr.map(views, (v) => [v.name, v] as const)),
			enums: HashMap.fromIterable(
				Arr.map(
					d.enums,
					(e) =>
						[
							e.name,
							{ name: e.name, values: e.values, comment: Option.fromNullishOr(e.comment) },
						] as const
				)
			),
		}
	})

const renderedAs = (
	catalog: CatalogModel,
	overrides: Record<string, Option.Option<RenderedView>> = {}
) =>
	HashMap.fromIterable(
		Arr.map(
			Arr.fromIterable(HashMap.values(catalog.views)),
			(v) =>
				[
					v.name,
					overrides[v.name] ?? Option.some({ definition: v.definition, columns: v.columns }),
				] as const
		)
	)

const planOf = (d: ProjectorDeclaration, catalog: CatalogModel, rendered = renderedAs(catalog)) =>
	Diff.plan({ projectorId: "toy", schema: "toy", declaration: d, catalog, rendered })

const kinds = (plan: DdlPlan) =>
	Arr.map(plan.steps, (s) => `${s.phase === "concurrent" ? "~" : ""}${s.kind} ${s.object}`)

const withTable = (
	catalog: CatalogModel,
	name: string,
	f: (t: CatalogTable) => CatalogTable
): CatalogModel => ({
	...catalog,
	tables: HashMap.modify(catalog.tables, name, f),
})

describe("Diff.plan", () => {
	it.effect("an empty schema: everything is created in the transaction, indexes plainly", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const empty: CatalogModel = {
				tables: HashMap.empty(),
				indexes: HashMap.empty(),
				views: HashMap.empty(),
				enums: HashMap.empty(),
			}
			const plan = yield* planOf(d, empty, HashMap.empty())
			expect(kinds(plan)).toEqual([
				"create enum kind",
				"create table things",
				"create column things.name_at",
				"create column things.name_event",
				"create index idx_things_kind",
				"create view thing_names",
				"create view named",
				"comment enum kind",
				"comment table things",
				"comment column things.note",
				"comment column things.name_at",
				"comment column things.name_event",
				"comment view thing_names",
				"comment view named",
			])
		})
	)

	it.effect("the declaration as applied: no steps", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const plan = yield* planOf(d, yield* applied(d))
			expect(plan.steps).toEqual([])
		})
	)

	it.effect("a comment or smart tag that differs is re-applied, and nothing else", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const catalog = withTable(yield* applied(d), "things", (t) => ({
				...t,
				comment: Option.some("@omit\nThings."),
				columns: Arr.map(t.columns, (c) =>
					c.name === "note" ? { ...c, comment: Option.none() } : c
				),
			}))
			const plan = yield* planOf(d, catalog)
			expect(kinds(plan)).toEqual(["comment table things", "comment column things.note"])
			expect(Diff.isCommentsOnly(plan)).toBe(true)
			expect(plan.steps[0]?.sql).toBe(
				`COMMENT ON TABLE "toy"."things" IS E'@omit create,update,delete\\nThings.'`
			)
		})
	)

	it.effect(
		"a nullable column the schema lacks is added; one it has and the declaration lacks is dropped, and the views reading the table are rebuilt",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const added = yield* planOf(
					d,
					withTable(base, "things", (t) => ({
						...t,
						columns: Arr.filter(t.columns, (c) => c.name !== "note"),
					}))
				)
				expect(kinds(added)).toEqual(["add column things.note", "comment column things.note"])
				expect(added.steps[0]?.sql).toBe(`ALTER TABLE "things" ADD COLUMN "note" text`)
				const extra = {
					name: "old",
					pgType: "text",
					nullable: true,
					default: Option.none(),
					generated: Option.none(),
					comment: Option.none(),
				}
				const dropped = yield* planOf(
					d,
					withTable(base, "things", (t) => ({ ...t, columns: [...t.columns, extra] }))
				)
				expect(kinds(dropped)).toEqual([
					"drop view named",
					"drop view thing_names",
					"drop column things.old",
					"create view thing_names",
					"create view named",
					"comment view thing_names",
					"comment view named",
				])
			})
	)

	it.effect(
		"a column with a default is added with it; a changed default and a dropped NOT NULL are altered",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const added = yield* planOf(
					d,
					withTable(base, "things", (t) => ({
						...t,
						columns: Arr.filter(t.columns, (c) => c.name !== "n"),
					}))
				)
				expect(added.steps[0]?.sql).toBe(
					`ALTER TABLE "things" ADD COLUMN "n" integer DEFAULT 0 NOT NULL`
				)
				const altered = yield* planOf(
					d,
					withTable(base, "things", (t) => ({
						...t,
						columns: Arr.map(t.columns, (c) =>
							c.name === "n"
								? { ...c, default: Option.some("1") }
								: c.name === "note"
									? { ...c, nullable: false }
									: c
						),
					}))
				)
				expect(Arr.map(altered.steps, (s) => s.sql)).toEqual([
					`ALTER TABLE "things" ALTER COLUMN "note" DROP NOT NULL`,
					`ALTER TABLE "things" ALTER COLUMN "n" SET DEFAULT 0`,
				])
			})
	)

	it.effect(
		"drift: a type change, NOT NULL tightened, a NOT NULL column without a default, a key change, an enum value removed",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const drifted = withTable(base, "things", (t) => ({
					...t,
					primaryKey: ["id", "name"],
					columns: Arr.filter(
						Arr.map(t.columns, (c) =>
							c.name === "note"
								? { ...c, pgType: "integer" }
								: c.name === "name_at"
									? { ...c, nullable: true }
									: c
						),
						(c) => c.name !== "name"
					),
				}))
				const withEnum: CatalogModel = {
					...drifted,
					enums: HashMap.modify(drifted.enums, "kind", (e) => ({ ...e, values: ["A", "C", "B"] })),
				}
				const error = yield* Effect.flip(planOf(d, withEnum))
				expect(error._tag).toBe("DeclarationDriftError")
				expect(new Set(error._tag === "DeclarationDriftError" ? error.drift : [])).toEqual(
					new Set([
						"enum kind: values (A, C, B) are not a prefix of the declared (A, B): a value was removed or reordered",
						"column things.name: a NOT NULL column without a default cannot be added to existing rows",
						"table things: primary key (id,name) → (id)",
						"column things.name_at: NOT NULL added to an existing column",
						"column things.note: type integer → text",
					])
				)
			})
	)

	it.effect("an enum value appended is added", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const base = yield* applied(d)
			const plan = yield* planOf(d, {
				...base,
				enums: HashMap.modify(base.enums, "kind", (e) => ({ ...e, values: ["A"] })),
			})
			expect(Arr.map(plan.steps, (s) => s.sql)).toEqual([
				`ALTER TYPE "toy"."kind" ADD VALUE IF NOT EXISTS 'B'`,
			])
		})
	)

	it.effect(
		"indexes on an existing table: missing → built concurrently; changed or invalid → dropped and rebuilt; undeclared → dropped",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const missing = yield* planOf(d, { ...base, indexes: HashMap.empty() })
				expect(kinds(missing)).toEqual(["~create index idx_things_kind"])
				expect(missing.steps[0]?.sql).toBe(
					"CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_things_kind ON toy.things (kind) WHERE note IS NULL"
				)
				expect(missing.steps[0]?.index?.plain).toBe(
					"CREATE INDEX IF NOT EXISTS idx_things_kind ON toy.things (kind) WHERE note IS NULL"
				)
				const changed = yield* planOf(d, {
					...base,
					indexes: HashMap.modify(base.indexes, "idx_things_kind", (i) => ({
						...i,
						predicate: Option.none(),
					})),
				})
				expect(kinds(changed)).toEqual([
					"~drop index idx_things_kind",
					"~create index idx_things_kind",
				])
				const invalid = yield* planOf(d, {
					...base,
					indexes: HashMap.modify(base.indexes, "idx_things_kind", (i) => ({ ...i, valid: false })),
				})
				expect(kinds(invalid)).toEqual([
					"~drop index idx_things_kind",
					"~create index idx_things_kind",
				])
				const stray = {
					name: "idx_stray",
					table: "things",
					columns: ["name"],
					opclass: [null],
					predicate: Option.none(),
					unique: false,
					method: "btree",
					valid: true,
					constraint: false,
				}
				const undeclared = yield* planOf(d, {
					...base,
					indexes: HashMap.set(base.indexes, "idx_stray", stray),
				})
				expect(kinds(undeclared)).toEqual(["~drop index idx_stray"])
				expect(undeclared.steps[0]?.sql).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "toy"."idx_stray"`)
				// A constraint's index (a primary key) is the table's, never dropped.
				const pkey = yield* planOf(d, {
					...base,
					indexes: HashMap.set(base.indexes, "things_pkey", {
						...stray,
						name: "things_pkey",
						columns: ["id"],
						unique: true,
						constraint: true,
					}),
				})
				expect(pkey.steps).toEqual([])
			})
	)

	it.effect(
		"views: appended columns → CREATE OR REPLACE; otherwise drop with dependents (dependents first) and recreate in order",
		() =>
			Effect.gen(function* () {
				const d = yield* declared
				const base = yield* applied(d)
				const appended = yield* planOf(
					d,
					base,
					renderedAs(base, {
						thing_names: Option.some({
							definition: "other",
							columns: [
								{ name: "id", pgType: "text" },
								{ name: "name", pgType: "text" },
							],
						}),
					})
				)
				expect(kinds(appended)).toEqual(["replace view thing_names"])
				const reshaped = yield* planOf(
					d,
					base,
					renderedAs(base, {
						thing_names: Option.some({
							definition: "other",
							columns: [{ name: "name", pgType: "text" }],
						}),
					})
				)
				expect(kinds(reshaped)).toEqual([
					"drop view named",
					"drop view thing_names",
					"create view thing_names",
					"create view named",
					"comment view thing_names",
					"comment view named",
				])
				const unrenderable = yield* planOf(d, base, renderedAs(base, { named: Option.none() }))
				expect(kinds(unrenderable)).toEqual([
					"drop view named",
					"create view named",
					"comment view named",
				])
			})
	)

	it.effect("relations the declaration does not name are left alone and reported", () =>
		Effect.gen(function* () {
			const d = yield* declared
			const base = yield* applied(d)
			const other = {
				name: "legacy",
				columns: [],
				primaryKey: [],
				uniques: [],
				comment: Option.none(),
			}
			const plan = yield* planOf(d, {
				...base,
				tables: HashMap.set(HashMap.set(base.tables, "legacy", other), "projection_checkpoints", {
					...other,
					name: "projection_checkpoints",
				}),
			})
			expect(plan.steps).toEqual([])
			expect(plan.undeclared).toEqual(["legacy"])
		})
	)
})
