import { expect, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { PostgresStoreLayer } from "../Layers.js"
import { StoreLayoutTooNew } from "../../../graph-eventstore/src/Migrations.js"
import { describeLayoutContract, layoutRegistry } from "../../../graph-eventstore/src/test/layoutContract.js"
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

	// The instance id lives in the layout record (`<table>_schema_meta`); a
	// restore that changes it (`docs/architecture/operations.md` §1) makes every
	// position issued before foreign to the restored store (T27b).
	it.effect("a restore that changes the instance id refuses the positions issued before it", () =>
		Effect.gen(function* () {
			yield* clean
			const things = makeLineageEventFilter(layoutRegistry, "Thing", {})
			const append = (name: string) =>
				Effect.gen(function* () {
					const store = yield* EventStore
					return yield* store.append(
						DraftEventChain.create(layoutRegistry).add({ tag: "Thing", payload: { name }, backlinks: {} })
					)
				})
			const before = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const appended = yield* append("before")
				const filters = { things }
				const context = yield* store.captureContext(filters)
				return { appended, context }
			}).pipe(Effect.provide(store()))

			const sql = yield* SqlClient.SqlClient
			yield* sql`UPDATE ${sql(`${table}_schema_meta`)} SET value = gen_random_uuid()::text WHERE key = 'instance_id'`

			yield* Effect.gen(function* () {
				const store = yield* EventStore
				const read = yield* store.query(things, { upTo: before.appended.position }).pipe(Effect.flip)
				expect(read._tag).toBe("PositionFromAnotherInstance")
				yield* append("after")
				const stale = yield* store
					.append(
						DraftEventChain.create(layoutRegistry).add({
							tag: "Thing",
							payload: { name: "against the old context" },
							backlinks: {},
						}),
						{ validatedAgainst: before.context }
					)
					.pipe(Effect.flip)
				expect(stale._tag).toBe("PositionFromAnotherInstance")
				// A fresh position reads as before.
				const filters = { things }
				const now = yield* store.captureContext(filters)
				const names = Array.from(
					yield* Stream.runCollect(yield* store.query(things, { upTo: now.at }))
				).map((e) => e.payload.name)
				expect(names).toEqual(["before", "after"])
			}).pipe(Effect.provide(store()))
		}).pipe(Effect.provide(TestSqlLayer)),
		30_000
	)
})
