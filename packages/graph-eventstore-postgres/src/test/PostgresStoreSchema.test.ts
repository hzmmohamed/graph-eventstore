// applyStoreSchema / readStoreSchema (L07): the store's migration as a deploy step, without building a store.
import { expect, it } from "@effect/vitest"
import { Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { StoreLayoutTooNew } from "../../../graph-eventstore/src/Migrations.js"
import { layoutRegistry } from "../../../graph-eventstore/src/test/layoutContract.js"
import { PostgresStoreLayer } from "../Layers.js"
import { POSTGRES_LAYOUT_VERSION, postgresStoreSchema } from "../Schema.js"
import { applyStoreSchema, readStoreSchema } from "../StoreSchema.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const table = "store_schema_events"
const options = { tableName: table, trackPending: true }

const clean = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.unsafe(
		`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_schema_meta" CASCADE`
	)
})

describePg("applyStoreSchema", () => {
	it.effect("reads a fresh database as layout 0, applies every step, then applies nothing", () =>
		Effect.gen(function* () {
			yield* clean
			expect(yield* readStoreSchema(options)).toEqual({ table, layout: 0, ddlHash: undefined })

			const first = yield* applyStoreSchema(options)
			expect(first.from).toBe(0)
			expect(first.layout).toBe(POSTGRES_LAYOUT_VERSION)
			expect(first.applied.map((s) => s.id)).toEqual([1, 2, 3])
			expect(first.ddlHash).toBe(postgresStoreSchema(options).ddlHash)

			const second = yield* applyStoreSchema(options)
			expect(second.applied).toEqual([])
			expect(yield* readStoreSchema(options)).toEqual({
				table,
				layout: POSTGRES_LAYOUT_VERSION,
				ddlHash: postgresStoreSchema(options).ddlHash,
			})
		}).pipe(Effect.provide(TestSqlLayer))
	)

	it.effect("leaves a store a service opens with migrate: false", () =>
		Effect.gen(function* () {
			yield* clean
			yield* applyStoreSchema(options)
			const exit = yield* Effect.exit(
				Layer.build(PostgresStoreLayer(layoutRegistry, { ...options, migrate: false })).pipe(Effect.scoped)
			)
			expect(Exit.isSuccess(exit)).toBe(true)
		}).pipe(Effect.provide(TestSqlLayer))
	)

	it.effect("refuses a newer recorded layout, naming both versions, before writing anything", () =>
		Effect.gen(function* () {
			yield* clean
			yield* applyStoreSchema(options)
			const sql = yield* SqlClient.SqlClient
			yield* sql.unsafe(`UPDATE "${table}_schema_meta" SET value = '${POSTGRES_LAYOUT_VERSION + 1}' WHERE key = 'layout_version'`)
			yield* sql.unsafe(`DELETE FROM "${table}_schema_meta" WHERE key = 'store_ddl_hash'`)

			const error = yield* Effect.flip(applyStoreSchema(options))
			expect(error).toBeInstanceOf(StoreLayoutTooNew)
			expect(error.message).toContain(`layout ${POSTGRES_LAYOUT_VERSION + 1}, newer than the ${POSTGRES_LAYOUT_VERSION}`)
			expect((yield* readStoreSchema(options)).ddlHash).toBeUndefined()
		}).pipe(Effect.provide(TestSqlLayer))
	)
})
