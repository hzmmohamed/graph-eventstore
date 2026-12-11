import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Schema as S, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import {
	make,
	SqliteReaderLayerWith,
	SqliteStoreLayerWith,
	SqliteWriterLayerWith,
} from "../GraphEventStoreClientSqlite.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { runConformance, sqliteCapabilities } from "./conformance/index.js"
import { stored } from "./registryEvolutionFixtures.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { LocalOnlyOptions } from "../LocalOnly.js"

/**
 * A fresh in-memory SQLite store per layer build. `SqliteClient.layer` can fail
 * with ConfigError, which is why the contract helpers accept a failable layer.
 */
const sqliteTestLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) =>
	SqliteStoreLayerWith(registry, options).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

/** The standalone reader and writer layers over one in-memory database. */
const sqliteViews = (registry: SealedEventRegistry) =>
	Layer.merge(SqliteReaderLayerWith(registry), SqliteWriterLayerWith(registry)).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

const registry = new EventRegistry()
	.add("Thing", {
		domain: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})

describe("SQLite store", () => {
	it.effect("appends and counts", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			expect(yield* store.queryCount(makeLineageEventFilter(registry, "Thing"))).toBe(1)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a lookup that failed is retried, not cached (B11)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const later = stored("Thing", { name: "later" }, {})
			expect(
				yield* store.getById(later.id).pipe(
					Effect.flip,
					Effect.map((e) => e._tag)
				)
			).toBe("EventNotFoundError")
			yield* store.insertReplicatedEvent(later)
			expect(String((yield* store.getById(later.id)).id)).toBe(String(later.id))
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("ids are bound, never spliced into SQL (B22)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const { ids } = yield* store.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			// Spliced, this id would read `id IN ('x') OR 1=1 --')` and mark every event.
			yield* store.markEventsSynced(["x') OR 1=1 --"])
			expect((yield* store.getPendingLocalEvents()).map((e) => String(e.id))).toEqual(
				ids.map(String)
			)
			expect(yield* store.deleteEvents(["x') OR 1=1 --"])).toBe(0)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a long chain is inserted in chunks under the bound-parameter limit", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 25 generated node names
			let chain: any = DraftEventChain.create(registry)
			for (let i = 0; i < 25; i++)
				chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `n${i}` }, backlinks: {} })
			const result = yield* (store.append(chain) as Effect.Effect<
				{ readonly insertedIds: ReadonlyArray<string>; readonly lastSequenceNumber: number },
				unknown
			>)
			expect(result.insertedIds).toHaveLength(25)
			expect(result.lastSequenceNumber).toBe(25)
			const numbers = Array.from(
				yield* store
					.queryEncodedStream(makeLineageEventFilter(registry, "Thing"))
					.pipe(Effect.flatMap(Stream.runCollect))
			).map((e) => e.sequenceNumber)
			expect(numbers).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
		}).pipe(
			Effect.provide(
				SqliteStoreLayerWith(registry, { maxBoundParameters: 100 }).pipe(
					Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
				)
			)
		)
	)

	it.effect("two tables in one database each get their own indexes (B6)", () =>
		Effect.gen(function* () {
			yield* make(registry, { tableName: "first" })
			yield* make(registry, { tableName: "second" })
			const sql = yield* SqlClient.SqlClient
			const indexes = yield* sql<{ name: string; tbl_name: string }>`
				SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name LIKE '%idx_%' ORDER BY name
			`
			const of = (table: string) =>
				indexes.filter((i) => i.tbl_name === table).map((i) => i.name)
			expect(of("first")).toEqual([
				"first_idx_is_replicated",
				"first_idx_is_synced",
				"first_idx_sequence",
				"first_idx_synced_at",
				"first_idx_tag",
			])
			expect(of("second")).toEqual([
				"second_idx_is_replicated",
				"second_idx_is_synced",
				"second_idx_sequence",
				"second_idx_synced_at",
				"second_idx_tag",
			])
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)

	it.effect("a store at layout 1 seeds its sequence counter from its rows", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const store = yield* make(registry)
			yield* store.append(
				DraftEventChain.create(registry)
					.add("a", { tag: "Thing", payload: { name: "a" }, backlinks: {} })
					.add("b", { tag: "Thing", payload: { name: "b" }, backlinks: {} })
			)
			// As a layout-1 build left it: no counter, old index names.
			yield* sql`DELETE FROM events_schema_meta WHERE key IN ('last_sequence_number', 'migration:2', 'migration:3')`
			yield* sql`UPDATE events_schema_meta SET value = '1' WHERE key = 'layout_version'`
			const upgraded = yield* make(registry)
			expect(upgraded.layout.version).toBe(3)
			expect(yield* upgraded.getLatestSequenceNumber).toBe(2)
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)
})

runConformance(
	"SQLite store",
	sqliteTestLayer,
	sqliteCapabilities,
	// T23: role paths wait on the SQLite filter compiler (PR41).
	["B1", "B2", "B4", "B9", "B10", "B20", "B38", "B39", "T23"],
	sqliteViews
)
