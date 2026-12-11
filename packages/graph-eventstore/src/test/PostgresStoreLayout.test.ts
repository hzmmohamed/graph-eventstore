import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { EventStore } from "../GraphEventStoreClient.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import { StoreLayoutTooNew } from "../Migrations.js"
import { describeLayoutContract, layoutRegistry } from "./layoutContract.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const table = "layout_events"

const clean = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.unsafe(
		`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_schema_meta" CASCADE`
	)
})

const store = (options?: { readonly migrate?: boolean }) =>
	PostgresStoreLayer(layoutRegistry, { tableName: table, ...options }).pipe(Layer.provideMerge(TestSqlLayer))

describePg("Postgres store", () => {
	describeLayoutContract("Postgres store", {
		table,
		db: () => TestSqlLayer,
		store: () => store(),
		clean,
		// What main's hash-gated Postgres build (0eed428) stored as ddl_hash for `layout_events`.
		legacyDdlHash: "f20ec4436b45ea4f74c818c5800fe4a872d4f688da5865d3ae8d782f5ed1dd8f",
		latest: 3,
		// The baseline adds backlink_paths only when it is missing; layout 2 does not touch it.
		marker: {
			drop: Effect.flatMap(Effect.gen(function* () { return yield* SqlClient.SqlClient }), (sql) =>
				sql.unsafe(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS backlink_paths`)
			),
			exists: Effect.flatMap(Effect.gen(function* () { return yield* SqlClient.SqlClient }), (sql) =>
				sql`SELECT 1 FROM information_schema.columns WHERE table_name = ${table} AND column_name = 'backlink_paths'`.pipe(
					Effect.map((rows) => rows.length === 1)
				)
			),
		},
	})

	it.live("a reader (migrate: false) refuses a newer layout at once, and waits for an older one", () =>
		Effect.gen(function* () {
			yield* clean.pipe(Effect.provide(TestSqlLayer))
			yield* Effect.gen(function* () { return yield* EventStore }).pipe(Effect.provide(store()))
			const sql = yield* SqlClient.SqlClient
			yield* sql`UPDATE ${sql(`${table}_schema_meta`)} SET value = '4' WHERE key = 'layout_version'`

			const tooNew = yield* Effect.flip(Effect.gen(function* () { return yield* EventStore }).pipe(Effect.provide(store({ migrate: false }))))
			expect(tooNew).toBeInstanceOf(StoreLayoutTooNew)
			expect(tooNew).toMatchObject({ recorded: 4, known: 3 })

			// At an older layout a reader waits for an owner to migrate instead.
			yield* sql`UPDATE ${sql(`${table}_schema_meta`)} SET value = '0' WHERE key = 'layout_version'`
			const waited = yield* Effect.gen(function* () {
				return yield* EventStore
			}).pipe(Effect.provide(store({ migrate: false })), Effect.timeoutOption("3 seconds"))
			expect(waited._tag).toBe("None")
		}).pipe(Effect.provide(TestSqlLayer)),
		30_000
	)
})
