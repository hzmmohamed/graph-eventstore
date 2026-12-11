/**
 * The builder, the catalog diff and `.version` replay against Postgres
 * (projector runtime plan P0.7). Runs with `GES_PG_URL` set.
 *
 * The toy declares an enum, a table with two LWW groups, a restated group, a
 * touch column, a default and a generated column, a table stamped by columns
 * of its own names, an insert-only table, a partial index, two views and an
 * escape.
 */
import { Sequenced } from "../../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, Fiber, Option, Schedule, Schema as S, SubscriptionRef } from "effect"
import * as Arr from "effect/Array"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore } from "../../../../graph-eventstore/src/EventStore.js"
import { Projector } from "../../../../graph-eventstore/src/projector/Builder.js"
import { Freshness } from "../../../../graph-eventstore/src/projector/Freshness.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import type { DdlText } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Diff from "../../../../graph-eventstore/src/projector/Diff.js"
import * as Metadata from "../../../../graph-eventstore/src/projector/Metadata.js"
import { insert, restate, stamp, upsert } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { Intent } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { AnyEvent } from "../../../../graph-eventstore/src/projector/Lookup.js"
import * as Runtime from "../../../../graph-eventstore/src/projector/Runtime.js"
import * as Setup from "../../../../graph-eventstore/src/projector/Setup.js"
import { RelationalProjector } from "../../../../graph-eventstore/src/RelationalProjector.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const registry = new EventRegistry()
	.add("ThingDefined", {
		domain: "Toy",
		payload: S.Struct({ name: S.String, size: S.Number }),
		backlinks: {},
	})
	.add("ThingRenamed", {
		domain: "Toy",
		payload: S.Struct({ name: S.String }),
		backlinks: { thing: "ThingDefined" },
	})

const backlink = (e: AnyEvent, key: string) => (e.parents as Readonly<Record<string, string>>)[key] ?? ""

const thingsDdl = ddl`
	CREATE TABLE things (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		size INTEGER NOT NULL DEFAULT 0,
		is_big BOOLEAN GENERATED ALWAYS AS (size > 10) STORED,
		label TEXT,
		created_at TIMESTAMPTZ NOT NULL,
		updated_at TIMESTAMPTZ NOT NULL
	)`

const labelled = (id: string) =>
	restate("things", { id }, ({ sql }) =>
		Effect.map(
			sql<{ name: string }>`SELECT name FROM things WHERE id = ${id}`.withoutTransform,
			(rows) =>
				Arr.map(rows, (row) =>
					upsert(
						"things",
						{ id },
						{ label: row.name.toUpperCase() },
						{ at: DateTime.makeUnsafe(0), event: "" },
						{ group: "label" }
					)
				)
		)
	)

const toy = (
	options: {
		readonly things?: DdlText
		readonly comment?: string
		readonly version?: number
		readonly index?: boolean
		readonly batchSize?: number
	} = {}
) =>
	Projector.for(registry)
		.withId("toy")
		.withName("Toy")
		.withSchema("toy")
		.freshness(Freshness.ANALYTIC)
		.version(options.version ?? 0)
		.batchSize(options.batchSize ?? 1000)
		.enum("thing_kind", ["SMALL", "LARGE"], { comment: "Kinds of things." })
		.table("things", options.things ?? thingsDdl, {
			lww: ["name", "size"],
			restated: ["label"],
			touch: "updated_at",
			comment: options.comment ?? "Things.",
			tags: { omit: ["create", "update", "delete"] },
			columns: { label: "The name, upper case (restated)." },
		})
		.table(
			"renames",
			ddl`CREATE TABLE renames (
				thing_id TEXT PRIMARY KEY,
				latest TEXT NOT NULL,
				renamed_at TIMESTAMPTZ NOT NULL,
				rename_event TEXT NOT NULL
			)`,
			{ lww: [{ group: "rename", at: "renamed_at", event: "rename_event" }], tags: { omit: true } }
		)
		.table("seen", ddl`CREATE TABLE seen (id TEXT PRIMARY KEY, thing_id TEXT NOT NULL)`)
		.index(ddl`CREATE INDEX idx_things_size ON things (size) WHERE is_big`)
		.index(
			options.index === true
				? ddl`CREATE INDEX idx_things_name ON things (lower(name))`
				: ddl`CREATE INDEX idx_seen_thing ON seen (thing_id)`
		)
		.view("big_things", ddl`CREATE VIEW big_things AS SELECT id, name FROM things WHERE is_big`, {
			comment: "Big things.",
		})
		.view("big_names", ddl`CREATE VIEW big_names AS SELECT name FROM big_things ORDER BY name`)
		.escape((sql) => sql`CREATE TABLE IF NOT EXISTS escape_marker (x INTEGER)`)
		.events(["ThingDefined", "ThingRenamed"])
		.on("ThingDefined", (e) =>
			Effect.succeed<ReadonlyArray<Intent>>([
				upsert("things", { id: e.id }, { name: e.payload.name }, stamp(e), {
					group: "name",
					insert: { created_at: e.occurredAt },
				}),
				upsert("things", { id: e.id }, { size: e.payload.size }, stamp(e), { group: "size" }),
				insert("seen", { id: e.id }, { thing_id: e.id }, stamp(e)),
				labelled(e.id),
			])
		)
		.on("ThingRenamed", (e) =>
			Effect.succeed<ReadonlyArray<Intent>>([
				upsert("things", { id: backlink(e, "thing") }, { name: e.payload.name }, stamp(e), {
					group: "name",
				}),
				upsert(
					"renames",
					{ thing_id: backlink(e, "thing") },
					{ latest: e.payload.name },
					stamp(e),
					{
						group: "rename",
						insert: {},
					}
				),
				labelled(backlink(e, "thing")),
			])
		)
		.build()

const base = DateTime.makeUnsafe("2026-10-01T00:00:00Z")
const at = (seconds: number) => DateTime.add(base, { seconds })

const define = (name: string, size: number, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingDefined",
		payload: { name, size },
		backlinks: {},
		occurredAt: at(t),
	})

const rename = (thing: string, name: string, t: number) =>
	DraftEventChain.create(registry).add({
		tag: "ThingRenamed",
		payload: { name },
		backlinks: { thing: thing as never },
		occurredAt: at(t),
	})

const append = (chains: ReadonlyArray<DraftEventChain<typeof registry, {}, {}, any>>) =>
	Effect.flatMap(EventStore, (store) =>
		Effect.map(
			store.append(DraftEventChain.concat(chains)),
			(r) => r.ids as ReadonlyArray<string>
		)
	)

/** A history: two things, renames out of stamp order, in separate appends. */
const history = Effect.gen(function* () {
	const [a, b] = yield* append([define("a", 3, 1), define("b", 30, 2)])
	yield* append([rename(a!, "a-late", 50), rename(a!, "a-early", 20), rename(b!, "b2", 40)])
	return [a!, b!] as const
})

/** The same projector (a changed declaration, say) in the harness's schema. */
const sameSchema = (h: ProjectorTesting.Harness, projector: Runtime.BuiltRuntimeProjector) =>
	Runtime.make({
		...projector.spec,
		schema: h.schema,
		lint: { ...projector.spec.lint, schema: "toy" },
	})

const setupOf = (projector: Runtime.BuiltRuntimeProjector) =>
	Effect.map(SubscriptionRef.get(projector.status), (s) => Option.getOrThrow(s.setup))

const columnsOf = (schema: string, table: string) =>
	Effect.flatMap(
		SqlClient.SqlClient,
		(sql) =>
			sql<{ name: string; type: string }>`
			SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
			WHERE a.attrelid = to_regclass(format('%I.%I', ${schema}::text, ${table}::text))
			  AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum
		`.withoutTransform
	)

describePg("builder, catalog diff, .version", () => {
	it.effect(
		"first start creates the declaration and records it; a second start runs no DDL; the real catalog then diffs to nothing",
		() =>
			Effect.scoped(
				Effect.flatMap(ProjectorTesting.memoryStore(registry), (store) =>
					ProjectorTesting.withBuilt(toy(), store, (h) =>
						Effect.gen(function* () {
							const sql = yield* SqlClient.SqlClient
							yield* h.run
							const first = yield* setupOf(h.projector)
							expect(first.ran).toBe(true)
							expect(first.replay).toBe(false)
							const [record] = yield* sql<{
								version: number
								model_hash: string
								details: { plan: ReadonlyArray<string> }
							}>`
								SELECT version, model_hash, details FROM ${sql(h.schema)}.projection_setup WHERE projection_id = 'toy'
							`.withoutTransform
							expect(record?.version).toBe(0)
							expect(record?.model_hash).toBe(Setup.modelHash(yield* h.projector.declaration))
							expect(record?.details.plan).toContain("create table things")
							expect(yield* columnsOf(h.schema, "escape_marker")).toHaveLength(1)
							yield* h.run
							expect((yield* setupOf(h.projector)).ran).toBe(false)
							const plan = yield* Setup.dryRun({
								schema: h.schema,
								projectorId: "toy",
								declaration: yield* h.projector.declaration,
							})
							expect(Diff.describe(plan)).toEqual([])
							expect(plan.undeclared).toEqual(["escape_marker"])
						})
					)
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"metadata: the declaration, the setup record, the catalog stats with no drift, the lease",
		() =>
			Effect.scoped(
				Effect.flatMap(ProjectorTesting.memoryStore(registry), (store) =>
					ProjectorTesting.withBuilt(toy(), store, (h) =>
						Effect.gen(function* () {
							yield* h.withStore(history)
							yield* h.run
							const described = yield* Metadata.describeProjector(h.projector)
							expect({
								runtime: described.runtime,
								version: described.version,
								phase: described.phase,
								tables: Arr.map(described.declaration?.tables ?? [], (t) => t.name),
								setupRan: described.setup?.ran,
								recordVersion: described.record?.version,
							}).toEqual({
								runtime: "declared",
								version: 0,
								phase: "live",
								tables: ["things", "renames", "seen"],
								setupRan: true,
								recordVersion: 0,
							})
							const stats = yield* Metadata.catalogStats(
								h.schema,
								"toy",
								yield* h.projector.declaration
							)
							expect([stats.drift, stats.blocked, stats.undeclared]).toEqual([
								[],
								[],
								["escape_marker"],
							])
							expect(Arr.map(stats.indexes, (i) => [i.name, i.valid])).toEqual(
								expect.arrayContaining([["idx_things_size", true]])
							)
							const leaseKey = `projector:${h.schema}.toy`
							const free = yield* Metadata.leaseView(h.schema, "toy", leaseKey)
							expect(free).toEqual({
								held: false,
								pid: null,
								since: null,
								applicationName: null,
								epoch: 1,
							})
							// Running under its lease: the holder shows, with the next epoch.
							const fiber = yield* Effect.forkChild(h.withStore(h.projector.execute))
							const held = yield* Metadata.leaseView(h.schema, "toy", leaseKey).pipe(
								Effect.filterOrFail((l) => l.held && l.epoch === 2),
								Effect.retry(Schedule.spaced("50 millis")),
								Effect.timeout("8 seconds")
							)
							yield* Fiber.interrupt(fiber)
							expect([held.held, typeof held.pid, held.epoch]).toEqual([true, "number", 2])
						})
					)
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"old vs new: an old RelationalProjector and a declared one give the same rows (withOldProjector, diffSchemas)",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* Effect.provide(history, store)
					const old = (schema: string) =>
						RelationalProjector.for(registry)
							.withId("toy_old")
							.withName("Toy (old)")
							.withSchema(schema)
							.events(["ThingDefined", "ThingRenamed"])
							.setup((_sql, schemaSql) =>
								Effect.asVoid(
									schemaSql`CREATE TABLE IF NOT EXISTS renames (
										thing_id TEXT PRIMARY KEY, latest TEXT NOT NULL,
										renamed_at TIMESTAMPTZ NOT NULL, rename_event TEXT NOT NULL
									)`
								)
							)
							.handle("ThingDefined", () => Effect.void)
							.handle(
								"ThingRenamed",
								(e, _sql, schemaSql) => schemaSql`
									INSERT INTO renames (thing_id, latest, renamed_at, rename_event)
									VALUES (${backlink(e, "thing")}, ${e.payload.name}, ${e.occurredAt}, ${e.id})
									ON CONFLICT (thing_id) DO UPDATE SET latest = EXCLUDED.latest,
										renamed_at = EXCLUDED.renamed_at, rename_event = EXCLUDED.rename_event
									WHERE (renames.renamed_at, renames.rename_event COLLATE "C")
										< (EXCLUDED.renamed_at, EXCLUDED.rename_event COLLATE "C")
								`
							)
							.build()
					const diff = yield* ProjectorTesting.withOldProjector("toy", old, store, (o) =>
						Effect.gen(function* () {
							const checkpoint = yield* o.run
							const head = yield* Effect.provide(
								Effect.flatMap(Sequenced, (s) => s.head.current),
								store
							)
							expect(checkpoint).toBe(head)
							return yield* ProjectorTesting.withBuilt(toy(), store, (h) =>
								Effect.andThen(h.run, ProjectorTesting.diffSchemas(o.schema, h.schema, ["renames"]))
							)
						})
					)
					expect(Arr.map(diff, (d) => [d.table, d.onlyInA, d.onlyInB])).toEqual([["renames", 0, 0]])
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		120_000
	)

	it.effect(
		"rows: two LWW groups and a touch column, a restated group, stamps under their own names, an insert-only table; batches of 1 and of 1,000 agree",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					const [a, b] = yield* Effect.provide(history, store)
					const read = (batchSize: number) =>
						ProjectorTesting.withBuilt(toy({ batchSize }), store, (h) =>
							Effect.gen(function* () {
								yield* h.run
								return {
									things: yield* h.rows("things"),
									renames: yield* h.rows("renames"),
									seen: yield* h.rows("seen"),
								}
							})
						)
					const big = yield* read(1000)
					const small = yield* read(1)
					expect(small).toEqual(big)
					const thing = (id: string) => Arr.findFirst(big.things, (r) => r["id"] === id)
					expect(
						Option.map(thing(a), (r) => [r["name"], r["label"], r["is_big"], r["updated_at"]])
					).toEqual(Option.some(["a-late", "A-LATE", false, "2026-10-01T00:00:50+00:00"]))
					expect(
						Option.map(thing(b), (r) => [r["name"], r["label"], r["is_big"], r["created_at"]])
					).toEqual(Option.some(["b2", "B2", true, "2026-10-01T00:00:02+00:00"]))
					expect(Arr.map(big.renames, (r) => [r["latest"], r["renamed_at"]])).toEqual(
						expect.arrayContaining([
							["a-late", "2026-10-01T00:00:50+00:00"],
							["b2", "2026-10-01T00:00:40+00:00"],
						])
					)
					expect(big.seen).toHaveLength(2)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		"a changed declaration: a nullable column is added, a comment re-applied (comments only), an index built on a table with rows and the undeclared one dropped",
		() =>
			Effect.scoped(
				Effect.flatMap(ProjectorTesting.memoryStore(registry), (store) =>
					ProjectorTesting.withBuilt(toy(), store, (h) =>
						Effect.gen(function* () {
							yield* h.withStore(history)
							yield* h.run
							const commented = sameSchema(h, toy({ comment: "Things, renamed." }))
							yield* h.withStore(commented.runUntilCaughtUp)
							const comments = yield* setupOf(commented)
							expect(comments.plan).toEqual(["comment table things"])
							const widened = sameSchema(
								h,
								toy({
									things: ddl`
										CREATE TABLE things (
											id TEXT PRIMARY KEY,
											name TEXT NOT NULL,
											size INTEGER NOT NULL DEFAULT 0,
											is_big BOOLEAN GENERATED ALWAYS AS (size > 10) STORED,
											label TEXT,
											created_at TIMESTAMPTZ NOT NULL,
											updated_at TIMESTAMPTZ NOT NULL,
											colour TEXT
										)`,
									index: true,
								})
							)
							yield* h.withStore(widened.runUntilCaughtUp)
							// The comment goes back to the default: re-applied too.
							expect((yield* setupOf(widened)).plan).toEqual([
								"add column things.colour",
								"comment table things",
								"[concurrent] drop index idx_seen_thing",
								"[concurrent] create index idx_things_name",
							])
							expect(Arr.map(yield* columnsOf(h.schema, "things"), (c) => c.name)).toContain(
								"colour"
							)
							const sql = yield* SqlClient.SqlClient
							const indexes = yield* sql<{ name: string; valid: boolean }>`
								SELECT i.relname AS name, ix.indisvalid AS valid FROM pg_index ix
								JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_namespace n ON n.oid = i.relnamespace
								WHERE n.nspname = ${h.schema} ORDER BY 1
							`.withoutTransform
							expect(Arr.map(indexes, (i) => [i.name, i.valid])).toEqual(
								expect.arrayContaining([["idx_things_name", true]])
							)
							expect(Arr.some(indexes, (i) => i.name === "idx_seen_thing")).toBe(false)
							expect((yield* h.rows("things")).length).toBe(2)
						})
					)
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		120_000
	)

	it.effect(
		"a column type change stops the projector with DeclarationDriftError, applying nothing",
		() =>
			Effect.scoped(
				Effect.flatMap(ProjectorTesting.memoryStore(registry), (store) =>
					ProjectorTesting.withBuilt(toy(), store, (h) =>
						Effect.gen(function* () {
							yield* h.run
							const retyped = sameSchema(
								h,
								toy({
									things: ddl`
									CREATE TABLE things (
										id TEXT PRIMARY KEY,
										name TEXT NOT NULL,
										size BIGINT NOT NULL DEFAULT 0,
										is_big BOOLEAN GENERATED ALWAYS AS (size > 10) STORED,
										label TEXT,
										created_at TIMESTAMPTZ NOT NULL,
										updated_at TIMESTAMPTZ NOT NULL
									)`,
								})
							)
							const error = yield* Effect.flip(h.withStore(retyped.runUntilCaughtUp))
							expect(error._tag).toBe("DeclarationDriftError")
							expect(error._tag === "DeclarationDriftError" ? error.drift : []).toEqual([
								"column things.size: type integer → bigint",
							])
							expect(
								Arr.findFirst(yield* columnsOf(h.schema, "things"), (c) => c.name === "size").pipe(
									Option.map((c) => c.type)
								)
							).toEqual(Option.some("integer"))
						})
					)
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.effect(
		".version(2) truncates the tables and resets the checkpoint; the runtime replays from 0",
		() =>
			Effect.scoped(
				Effect.flatMap(ProjectorTesting.memoryStore(registry), (store) =>
					ProjectorTesting.withBuilt(toy(), store, (h) =>
						Effect.gen(function* () {
							yield* h.withStore(history)
							const head = yield* h.run
							const before = yield* h.rows("things")
							expect(before).toHaveLength(2)
							const bumped = sameSchema(h, toy({ version: 2 }))
							const tenure = yield* Effect.scoped(
								Effect.gen(function* () {
									const t = yield* h.withStore(bumped.openTenure)
									return { checkpoint: yield* t.checkpoint, rows: yield* h.rows("things") }
								})
							)
							expect(tenure).toEqual({ checkpoint: 0, rows: [] })
							const outcome = yield* setupOf(bumped)
							expect([outcome.replay, Option.getOrNull(outcome.fromVersion)]).toEqual([true, 0])
							expect((yield* SubscriptionRef.get(bumped.status)).phase).toBe("replaying")
							expect(yield* h.withStore(bumped.runUntilCaughtUp)).toBe(head)
							expect(yield* h.rows("things")).toEqual(before)
							expect((yield* SubscriptionRef.get(bumped.status)).phase).toBe("live")
							const again = sameSchema(h, toy({ version: 2 }))
							yield* h.withStore(again.runUntilCaughtUp)
							expect((yield* setupOf(again)).ran).toBe(false)
						})
					)
				)
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)
})
