import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { describeLayoutContract, layoutRegistry } from "./layoutContract.js"

const table = "layout_events"
// A file, so each open of the store sees what the one before left.
const dir = mkdtempSync(join(tmpdir(), "ges-layout-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const db = () => SqliteClient.layer({ filename: join(dir, "store.db") })

const getSql = Effect.gen(function* () {
	return yield* SqlClient.SqlClient
})
const schemaVersion = Effect.flatMap(getSql, (sql) =>
	sql<{ schema_version: number }>`PRAGMA schema_version`.pipe(
		Effect.map((rows) => Number(rows[0]?.schema_version))
	)
)
/**
 * Whether the baseline DDL ran. Layout 3 renames every index the baseline
 * creates, so none is left to look for: `drop` notes the schema's version, and
 * the baseline ran when it changed since (a later step changes no schema on a
 * store that already has its renamed indexes). Before any `drop`: the renamed
 * `idx_is_synced` is there.
 */
let mark: number | undefined

describeLayoutContract("SQLite store", {
	table,
	latest: 5,
	db,
	store: () => SqliteStoreLayerWith(layoutRegistry, { tableName: table }).pipe(Layer.provideMerge(db())),
	clean: Effect.gen(function* () {
		mark = undefined
		const sql = yield* SqlClient.SqlClient
		yield* sql.unsafe(`DROP TABLE IF EXISTS ${table}`)
		yield* sql.unsafe(`DROP TABLE IF EXISTS ${table}_schema_meta`)
	}),
	// What main's hash-gated SQLite build (0eed428) stored as ddl_hash for `layout_events`.
	legacyDdlHash: "975de02a7d1e44d7afa7a339d1fd4f69435677b1acaf1312b2a9ca386905dec7",
	marker: {
		drop: Effect.map(schemaVersion, (version) => {
			mark = version
		}),
		exists:
			Effect.suspend(() =>
				mark === undefined
					? Effect.flatMap(getSql, (sql) =>
							sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ${`${table}_idx_is_synced`}`.pipe(
								Effect.map((rows) => rows.length === 1)
							)
						)
					: Effect.map(schemaVersion, (version) => version !== mark)
			),
	},
})

describe("memory store: layout (MG01)", () => {
	it.effect("reports a constant layout 1 with id format 1", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			expect(store.layout).toEqual({ version: 1, idFormat: 1 })
		}).pipe(Effect.provide(InMemoryStoreLayer(layoutRegistry)))
	)
})
