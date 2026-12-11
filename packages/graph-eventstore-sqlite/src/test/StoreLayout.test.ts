import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { SqliteStoreLayerWith } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { describeLayoutContract, layoutRegistry } from "../../../graph-eventstore/src/test/layoutContract.js"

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

// The instance id lives in the layout record (`<table>_schema_meta`); a
// restore that changes it (`docs/architecture/operations.md` §1) makes every
// position issued before foreign to the restored store (T27c).
describe("SQLite store: instance id", () => {
	const instanceTable = "instance_events"
	const store = () =>
		SqliteStoreLayerWith(layoutRegistry, { tableName: instanceTable }).pipe(Layer.provideMerge(db()))
	const things = makeLineageEventFilter(layoutRegistry, "Thing", {})
	const append = (name: string) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			return yield* store.append(
				DraftEventChain.create(layoutRegistry).add({ tag: "Thing", payload: { name }, backlinks: {} })
			)
		})

	it.effect("a restore that changes the instance id refuses the positions issued before it", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			yield* sql.unsafe(`DROP TABLE IF EXISTS ${instanceTable}`)
			yield* sql.unsafe(`DROP TABLE IF EXISTS ${instanceTable}_schema_meta`)
			const before = yield* Effect.gen(function* () {
				const store = yield* EventStore
				const appended = yield* append("before")
				const filters = { things }
				const context = yield* store.captureContext(filters)
				return { appended, context }
			}).pipe(Effect.provide(store()))

			yield* sql.unsafe(
				`UPDATE ${instanceTable}_schema_meta SET value = lower(hex(randomblob(16))) WHERE key = 'instance_id'`
			)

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
		}).pipe(Effect.provide(db()))
	)
})

describe("memory store: layout (MG01)", () => {
	it.effect("reports a constant layout 1 with id format 1", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			expect(store.layout).toEqual({ version: 1, idFormat: 1 })
		}).pipe(Effect.provide(InMemoryStoreLayer(layoutRegistry)))
	)
})
