/**
 * T06 (B6): every object a Postgres store owns is named for its table, so two
 * stores share a database without sharing a notify function, a NOTIFY channel
 * or an index name; layout 2 migrates a table the layout-1 DDL created.
 */
import { Sequenced } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Fiber, Layer, Schedule, Stream } from "effect"
import { SqlClient } from "effect/sql"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { notifyChannelOf, notifyFunctionOf, notifyTriggerOf, POSTGRES_LAYOUT_VERSION, postgresStoreSchema } from "../Schema.js"
import { PostgresStoreLayer } from "../Layers.js"
import { layoutRegistry } from "../../../graph-eventstore/src/test/layoutContract.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

import type { PostgresStoreObject } from "../Schema.js"

const dropStore = (table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe(
			`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_schema_meta" CASCADE`
		)
	)

/** Builds a store on `table` in the current scope. */
const openStore = (table: string) =>
	Layer.build(PostgresStoreLayer(layoutRegistry, { tableName: table })).pipe(
		Effect.map((context) => ({ ...Context.get(context, EventStore), ...Context.get(context, Sequenced) }))
	)

const appendThing = (store: Context.Service.Shape<typeof EventStore>, name: string) =>
	store.append(
		DraftEventChain.create(layoutRegistry).add("t", { tag: "Thing", payload: { name }, backlinks: {} })
	)

/** Every number `head.changes` emits, collected in the background. */
const watchSequence = (store: Context.Service.Shape<typeof Sequenced>) =>
	Effect.gen(function* () {
		const seen: Array<number> = []
		const numbers = store.head.changes
		const fiber = yield* Stream.runForEach(numbers, (n) => Effect.sync(() => void seen.push(n))).pipe(
			Effect.forkScoped
		)
		// The head comes first: the stream is subscribed once it is there.
		yield* Effect.sync(() => seen.length > 0).pipe(
			Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
			Effect.timeout("5 seconds")
		)
		return { seen, fiber }
	})

/** Whether each object of a store's schema is in the database. */
const missingObjects = (objects: ReadonlyArray<PostgresStoreObject>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const missing: Array<string> = []
		for (const object of objects) {
			const rows =
				object.kind === "table" || object.kind === "index" || object.kind === "sequence"
					? yield* sql`SELECT 1 FROM pg_class WHERE relname = ${object.name}
						AND (${object.on ?? null}::text IS NULL OR oid IN (
							SELECT indexrelid FROM pg_index WHERE indrelid = to_regclass(quote_ident(${object.on ?? ""}))))`
					: object.kind === "function"
						? yield* sql`SELECT 1 FROM pg_proc WHERE proname = ${object.name}`
						: object.kind === "trigger"
							? yield* sql`SELECT 1 FROM pg_trigger WHERE tgname = ${object.name}
								AND tgrelid = to_regclass(quote_ident(${object.on ?? ""}))`
							: // A channel is no catalog object: the function must name it.
								yield* sql`SELECT 1 FROM pg_proc WHERE prosrc LIKE ${`%'${object.name}'%`}`
			if (rows.length === 0) missing.push(`${object.kind} ${object.name}`)
		}
		return missing
	})

describe("postgresStoreSchema (T06)", () => {
	it("names every object for its table, so two stores share none", () => {
		const a = postgresStoreSchema({ tableName: "a_events" })
		const b = postgresStoreSchema({ tableName: "b_events" })
		const names = (s: typeof a) => s.objects.map((o) => o.name)
		expect(names(a).filter((name) => names(b).includes(name))).toEqual([])
		expect(names(a).every((name) => name.startsWith("a_events"))).toBe(true)
		expect(a.objects).toContainEqual({ kind: "channel", name: notifyChannelOf("a_events") })
		expect(a.layout).toBe(POSTGRES_LAYOUT_VERSION)
	})

	it("hashes the structure: payload indexes and the table change it, nothing else does", () => {
		const plain = postgresStoreSchema({ tableName: "a_events" })
		expect(postgresStoreSchema({ tableName: "a_events" }).ddlHash).toBe(plain.ddlHash)
		expect(postgresStoreSchema({ tableName: "b_events" }).ddlHash).not.toBe(plain.ddlHash)
		const indexed = postgresStoreSchema({
			tableName: "a_events",
			payloadIndexes: [{ tag: "Thing", field: "name" }],
		})
		expect(indexed.ddlHash).not.toBe(plain.ddlHash)
		expect(indexed.objects).toContainEqual({ kind: "index", name: "a_events_thing_name_idx", on: "a_events" })
		expect(postgresStoreSchema().table).toBe("events")
	})
})

describePg("Postgres: two stores in one database (T06, B6)", () => {
	const tableA = "per_table_a_events"
	const tableB = "per_table_b_events"

	it.live(
		"an append to one store wakes only its own subscribers; both tables have every object",
		() =>
			Effect.gen(function* () {
				yield* dropStore(tableA)
				yield* dropStore(tableB)
				const a = yield* openStore(tableA)
				const b = yield* openStore(tableB)
				expect(a.layout.version).toBe(POSTGRES_LAYOUT_VERSION)

				const onA = yield* watchSequence(a)
				const onB = yield* watchSequence(b)
				yield* appendThing(a, "only in a")
				yield* Effect.sync(() => onA.seen.length > 1).pipe(
					Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
					Effect.timeout("5 seconds")
				)
				// Well past a NOTIFY's round trip: B heard nothing.
				yield* Effect.sleep("1 second")
				expect(onA.seen).toEqual([0, 1])
				expect(onB.seen).toEqual([0])
				yield* Fiber.interrupt(onA.fiber)
				yield* Fiber.interrupt(onB.fiber)

				expect(yield* missingObjects(postgresStoreSchema({ tableName: tableA }).objects)).toEqual([])
				expect(yield* missingObjects(postgresStoreSchema({ tableName: tableB }).objects)).toEqual([])
			}).pipe(Effect.scoped, Effect.provide(TestSqlLayer)),
		120_000
	)
})

describePg("Postgres: layout 2 migrates a layout-1 table (T06)", () => {
	const tableA = "layout1_a_events"
	const tableB = "layout1_b_events"

	/** What the layout-1 build left: the shared-name indexes, function, channel and trigger, and the view. */
	const createLayout1 = (table: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* dropStore(table)
			for (const statement of [
				`CREATE TABLE "${table}" (
					id TEXT PRIMARY KEY,
					sequence_number BIGINT GENERATED ALWAYS AS IDENTITY,
					tag TEXT NOT NULL,
					payload JSONB NOT NULL,
					backlinks JSONB NOT NULL,
					flat_ids JSONB NOT NULL,
					occurred_at TIMESTAMPTZ NOT NULL,
					persisted_at TIMESTAMPTZ NOT NULL,
					synced_at TIMESTAMPTZ NOT NULL,
					backlink_paths JSONB NOT NULL DEFAULT '{}'
				)`,
				// Shared names: the second table's are silently skipped (B6).
				`CREATE INDEX IF NOT EXISTS idx_tag ON "${table}" (tag)`,
				`CREATE INDEX IF NOT EXISTS idx_synced_at ON "${table}" (synced_at)`,
				`CREATE INDEX IF NOT EXISTS idx_lineage ON "${table}" USING GIN (flat_ids)`,
				`CREATE OR REPLACE FUNCTION notify_event_inserted() RETURNS TRIGGER AS $$
				BEGIN
					PERFORM pg_notify('event_updates', json_build_object('id', NEW.id, 'sequence_number', NEW.sequence_number)::text);
					RETURN NEW;
				END;
				$$ LANGUAGE plpgsql`,
				`CREATE OR REPLACE TRIGGER trg_event_inserted AFTER INSERT ON "${table}"
				FOR EACH ROW EXECUTE FUNCTION notify_event_inserted()`,
				`CREATE TABLE "${table}_sync_status" (event_id TEXT PRIMARY KEY REFERENCES "${table}" (id) ON DELETE CASCADE)`,
				`CREATE TABLE "${table}_backlink_migrations" (
					event_id TEXT NOT NULL, key TEXT NOT NULL, tag TEXT NOT NULL, target_id TEXT,
					PRIMARY KEY (event_id, key)
				)`,
				`CREATE VIEW "${table}_effective_backlinks" AS SELECT e.id, e.backlinks FROM "${table}" e`,
				`CREATE TABLE "${table}_schema_meta" (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
				`INSERT INTO "${table}_schema_meta" (key, value) VALUES
					('instance_id', gen_random_uuid()::text),
					('layout_version', '1'),
					('id_format_version', '1'),
					('migration:1', '{"name":"baseline"}')`,
				`INSERT INTO "${table}" (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
				VALUES ('kept-' || '${table}', 'Thing', '{"name":"kept"}', '{}', '[]', now(), now(), now())`,
			])
				yield* sql.unsafe(statement)
		})

	const indexesOn = (table: string) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql<{ name: string }>`
				SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
				WHERE i.indrelid = to_regclass(quote_ident(${table}))
			`.pipe(Effect.map((rows) => rows.map((r) => r.name)))
		)
	const triggersOn = (table: string) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql<{ name: string }>`
				SELECT tgname AS name FROM pg_trigger WHERE tgrelid = to_regclass(quote_ident(${table})) AND NOT tgisinternal
			`.pipe(Effect.map((rows) => rows.map((r) => r.name)))
		)
	const sharedFunction = Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ fn: string | null; users: number }>`
			SELECT to_regprocedure('notify_event_inserted()')::text AS fn,
				(SELECT count(*)::int FROM pg_trigger WHERE tgfoid = to_regprocedure('notify_event_inserted()')) AS users
		`.pipe(Effect.map((rows) => rows[0]!))
	)
	const metaValue = (table: string, key: string) =>
		Effect.flatMap(SqlClient.SqlClient, (sql) =>
			sql<{ value: string }>`SELECT value FROM ${sql(`${table}_schema_meta`)} WHERE key = ${key}`.pipe(
				Effect.map((rows) => rows[0]?.value)
			)
		)

	it.live(
		"per-table objects replace the shared ones; the shared function goes with its last user; re-runnable",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* createLayout1(tableA)
				yield* createLayout1(tableB)
				// The shared names went to A, or to a table an older build left in
				// this database (a fresh one, as in CI: A); never to B.
				expect(yield* indexesOn(tableB)).not.toContain("idx_tag")

				// A migrates; B is still at layout 1 and still uses the shared function.
				yield* Effect.scoped(
					Effect.gen(function* () {
						const a = yield* openStore(tableA)
						expect(a.layout.version).toBe(POSTGRES_LAYOUT_VERSION)
						expect(yield* metaValue(tableA, "layout_version")).toBe(String(POSTGRES_LAYOUT_VERSION))
						expect(JSON.parse((yield* metaValue(tableA, "migration:2")) ?? "{}")).toMatchObject({
							name: "per-table object names",
						})
						expect(yield* triggersOn(tableA)).toEqual([notifyTriggerOf(tableA)])
						const indexes = yield* indexesOn(tableA)
						for (const gone of ["idx_tag", "idx_synced_at", "idx_lineage"])
							expect(indexes).not.toContain(gone)
						expect(yield* missingObjects(postgresStoreSchema({ tableName: tableA }).objects)).toEqual([])
						const [view] = yield* sql<{ view: string | null }>`
							SELECT to_regclass(${`${tableA}_effective_backlinks`})::text AS view`
						expect(view?.view).toBeNull()
						const shared = yield* sharedFunction
						expect(shared.fn).not.toBeNull()
						expect(yield* triggersOn(tableB)).toEqual(["trg_event_inserted"])

						// The row is kept, and the per-table channel wakes A's subscribers.
						expect(yield* a.head.current).toBe(1)
						const onA = yield* watchSequence(a)
						yield* appendThing(a, "after the migration")
						yield* Effect.sync(() => onA.seen.length > 1).pipe(
							Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
							Effect.timeout("5 seconds")
						)
						expect(onA.seen).toEqual([1, 2])
						yield* Fiber.interrupt(onA.fiber)
					})
				)

				// B migrates: the shared function goes once no trigger uses it (other
				// layout-1 tables in this database may still).
				yield* Effect.scoped(openStore(tableB))
				expect(yield* triggersOn(tableB)).toEqual([notifyTriggerOf(tableB)])
				expect(yield* missingObjects(postgresStoreSchema({ tableName: tableB }).objects)).toEqual([])
				const shared = yield* sharedFunction
				expect(shared.fn === null).toBe(shared.users === 0)

				// Re-runnable: step 2 again over a migrated table changes nothing.
				yield* sql`DELETE FROM ${sql(`${tableA}_schema_meta`)} WHERE key = 'migration:2'`
				yield* sql`UPDATE ${sql(`${tableA}_schema_meta`)} SET value = '1' WHERE key = 'layout_version'`
				yield* Effect.scoped(openStore(tableA))
				expect(yield* metaValue(tableA, "layout_version")).toBe(String(POSTGRES_LAYOUT_VERSION))
				expect(yield* triggersOn(tableA)).toEqual([notifyTriggerOf(tableA)])
				const [fn] = yield* sql<{ n: number }>`
					SELECT count(*)::int AS n FROM pg_proc WHERE proname = ${notifyFunctionOf(tableA)}`
				expect(fn?.n).toBe(1)
			}).pipe(Effect.provide(TestSqlLayer)),
		240_000
	)
})
