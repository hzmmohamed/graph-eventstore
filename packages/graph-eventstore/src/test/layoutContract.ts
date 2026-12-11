import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema as S } from "effect"
import { SqlClient } from "effect/sql"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { runMigrations, StoreLayoutTooNew } from "../Migrations.js"

import type { Layer } from "effect"

/**
 * Store layouts and the migration runner (MG01), the same on every SQL store:
 * a fresh store lands at its newest layout; a store a hash-gated build left at
 * today's DDL hash gets there without a baseline statement; a newer recorded layout is
 * refused, naming both versions; the runner applies each step once, in a
 * transaction of its own.
 */

export const layoutRegistry = new EventRegistry()
	.add("Thing", { identity: { key: ["name"] }, domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.seal()

export interface LayoutContractOptions {
	/** The events table the tests use. */
	readonly table: string
	/** The newest layout the store's code knows (its last migration step); default 1. */
	readonly latest?: number
	/**
	 * One database for the whole test: `store` opens a store on it, `db` gives
	 * the client alone. Each test starts from `clean`.
	 */
	readonly store: () => Layer.Layer<EventStore | SqlClient.SqlClient, unknown>
	readonly db: () => Layer.Layer<SqlClient.SqlClient, unknown>
	/** Drops the store's tables. */
	readonly clean: Effect.Effect<void, unknown, SqlClient.SqlClient>
	/**
	 * The `ddl_hash` the last hash-gated build (main at 0eed428) stored for
	 * `table`: the baseline step must recognise it.
	 */
	readonly legacyDdlHash: string
	/**
	 * Something only the baseline DDL creates, to tell whether it ran: `drop`
	 * removes it, `exists` says whether it is there.
	 */
	readonly marker: {
		readonly drop: Effect.Effect<void, unknown, SqlClient.SqlClient>
		readonly exists: Effect.Effect<boolean, unknown, SqlClient.SqlClient>
	}
}

export const describeLayoutContract = (name: string, options: LayoutContractOptions) => {
	const { table, legacyDdlHash, marker } = options
	const latest = options.latest ?? 1
	const meta = `${table}_schema_meta`

	const metaValue = (key: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const rows = yield* sql<{ value: string }>`SELECT value FROM ${sql(meta)} WHERE key = ${key}`
			return rows[0]?.value
		})

	const setMeta = (key: string, value: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql`
				INSERT INTO ${sql(meta)} (key, value) VALUES (${key}, ${value})
				ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`
		})

	/** Rewinds a store to what the hash-gated build left: no layout record, a ddl_hash. */
	const asLegacy = (ddlHash: string) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(meta)} WHERE key IN ('layout_version', 'id_format_version') OR key LIKE 'migration:%'`
			yield* setMeta("ddl_hash", ddlHash)
		})

	const appendThing = Effect.gen(function* () {
		const store = yield* EventStore
		yield* store.append(
			DraftEventChain.create(layoutRegistry).add("t", {
				tag: "Thing",
				payload: { name: "kept" },
				backlinks: {},
			})
		)
	})

	const countThings = Effect.gen(function* () {
		const store = yield* EventStore
		return yield* store.queryCount(makeLineageEventFilter(layoutRegistry, "Thing"))
	})

	const withDb = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
		Effect.provide(effect, options.db())
	const withStore = <A, E>(effect: Effect.Effect<A, E, EventStore | SqlClient.SqlClient>) =>
		Effect.provide(effect, options.store())

	describe(`${name}: layout version and migrations (MG01)`, () => {
		it.effect(`a fresh store lands at layout ${latest} with id format 1`, () =>
			Effect.gen(function* () {
				yield* withDb(options.clean)
				const layout = yield* withStore(Effect.map(Effect.gen(function* () { return yield* EventStore }), (s) => s.layout))
				expect(layout).toEqual({ version: latest, idFormat: 1 })
				expect(yield* withDb(metaValue("layout_version"))).toBe(String(latest))
				expect(yield* withDb(metaValue("id_format_version"))).toBe("1")
				const step = yield* withDb(metaValue("migration:1"))
				expect(JSON.parse(step ?? "{}")).toMatchObject({ name: "baseline" })
				expect(yield* withDb(marker.exists)).toBe(true)
			})
		)

		it.effect(`a store left at today's DDL hash reaches layout ${latest} without a baseline statement or a data change`, () =>
			Effect.gen(function* () {
				yield* withDb(options.clean)
				yield* withStore(appendThing)
				yield* withDb(
					Effect.gen(function* () {
						yield* asLegacy(legacyDdlHash)
						yield* marker.drop
					})
				)

				const count = yield* withStore(countThings)
				expect(count).toBe(1)
				expect(yield* withDb(metaValue("layout_version"))).toBe(String(latest))
				expect(yield* withDb(metaValue("migration:1"))).toBeDefined()
				// The baseline DDL did not run: what it would create is still gone.
				expect(yield* withDb(marker.exists)).toBe(false)
			})
		)

		it.effect("a store left at an older DDL hash runs the baseline DDL", () =>
			Effect.gen(function* () {
				yield* withDb(options.clean)
				yield* withStore(appendThing)
				yield* withDb(
					Effect.gen(function* () {
						yield* asLegacy("an older hash")
						yield* marker.drop
					})
				)

				expect(yield* withStore(countThings)).toBe(1)
				expect(yield* withDb(metaValue("layout_version"))).toBe(String(latest))
				expect(yield* withDb(marker.exists)).toBe(true)
			})
		)

		it.effect("a store at a newer layout is refused, naming both versions", () =>
			Effect.gen(function* () {
				yield* withDb(options.clean)
				yield* withStore(appendThing)
				const newer = latest + 1
				yield* withDb(setMeta("layout_version", String(newer)))

				const failure = yield* Effect.flip(withStore(Effect.gen(function* () { return yield* EventStore })))
				expect(failure).toBeInstanceOf(StoreLayoutTooNew)
				expect(failure).toMatchObject({ table, recorded: newer, known: latest })
				expect((failure as StoreLayoutTooNew).message).toContain(`layout ${newer}`)
				expect((failure as StoreLayoutTooNew).message).toContain(`the ${latest} this code knows`)
				// Nothing was rewritten.
				expect(yield* withDb(metaValue("layout_version"))).toBe(String(newer))
			})
		)

		it.effect("the runner applies each step once; a failed step is rolled back and runs again", () =>
			Effect.gen(function* () {
				yield* withDb(options.clean)
				const sql = yield* SqlClient.SqlClient
				const extra = `${table}_extra`
				yield* sql`DROP TABLE IF EXISTS ${sql(extra)}`
				const plan = (second: Effect.Effect<void, any>) => ({
					table,
					metaTable: meta,
					lock: Effect.void,
					steps: [
						{
							id: 1,
							name: "first",
							run: sql`CREATE TABLE ${sql(extra)} (id INTEGER PRIMARY KEY)`.pipe(Effect.asVoid),
						},
						{
							id: 2,
							name: "second",
							run: second,
						},
					],
				})
				const insert = sql`INSERT INTO ${sql(extra)} (id) VALUES (1)`.pipe(Effect.asVoid)

				// Step 2 inserts, then fails: its insert and its record roll back together.
				const failing = yield* Effect.exit(
					runMigrations(sql, plan(insert.pipe(Effect.andThen(sql`SELECT * FROM no_such_table`))))
				)
				expect(Exit.isFailure(failing)).toBe(true)
				expect(yield* metaValue("layout_version")).toBe("1")
				expect(yield* metaValue("migration:2")).toBeUndefined()
				expect(yield* sql`SELECT id FROM ${sql(extra)}`).toEqual([])

				const first = yield* runMigrations(sql, plan(insert))
				expect(first.applied).toEqual([{ id: 2, name: "second" }])
				expect(first.layout).toEqual({ version: 2, idFormat: 1 })

				const again = yield* runMigrations(sql, plan(insert))
				expect(again.applied).toEqual([])
				expect(yield* sql`SELECT id FROM ${sql(extra)}`).toHaveLength(1)
				expect(yield* metaValue("layout_version")).toBe("2")

				yield* sql`DROP TABLE IF EXISTS ${sql(extra)}`
			}).pipe(Effect.provide(options.db()))
		)
	})
}
