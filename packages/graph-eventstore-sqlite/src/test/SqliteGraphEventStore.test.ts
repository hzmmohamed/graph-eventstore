import { sequenceOf } from "../../../graph-eventstore/src/Position.js"
import { Sequenced, Prunable } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Cause, Effect, Exit, Layer, Schema as S, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import * as Registry from "../../../graph-eventstore/src/Registry.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { StoredPayloadUndecodable } from "../../../graph-eventstore/src/StoreErrors.js"
import { make } from "../Store.js"
import { SqliteStoreLayerWith } from "../Layers.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { everyCapability, runConformance, runDifferential } from "graph-eventstore-testing"
import { stored } from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"
import { SyncInbox, SyncQueue } from "../../../graph-eventstore/src/SyncPorts.js"
import { pendingEvents } from "../../../graph-eventstore/src/test/pendingEvents.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import type { LocalOnlyOptions } from "../../../graph-eventstore/src/LocalOnly.js"

/**
 * A fresh in-memory SQLite store per layer build. `SqliteClient.layer` can fail
 * with ConfigError, which is why the contract helpers accept a failable layer.
 */
const sqliteTestLayer = (registry: SealedEventRegistry, options?: LocalOnlyOptions) =>
	SqliteStoreLayerWith(registry, options).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)

/** The reader and writer views of the store layer: one instance. */
const sqliteViews = (registry: SealedEventRegistry) => sqliteTestLayer(registry)

const registry = Registry.define({
	Test: {
		Thing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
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
			expect(yield* store.count(makeLineageEventFilter(registry, "Thing"))).toBe(1)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a lookup that failed is retried, not cached (B11)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const inbox = yield* SyncInbox
			const later = stored("Thing", { name: "later" }, {})
			expect(
				yield* store.getById(later.id).pipe(
					Effect.flip,
					Effect.map((e) => e._tag)
				)
			).toBe("EventNotFoundError")
			yield* inbox.insertReplicatedEvent(later)
			expect(String((yield* store.getById(later.id)).id)).toBe(String(later.id))
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("ids are bound, never spliced into SQL (B22)", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const queue = yield* SyncQueue
			const prunable = yield* Prunable
			const { ids } = yield* store.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			// Spliced, this id would read `id IN ('x') OR 1=1 --')` and mark every event.
			yield* queue.recordSyncOutcome(["x') OR 1=1 --"], { _tag: "Synced" })
			expect((yield* pendingEvents).map((e) => String(e.id)).sort()).toEqual(
				ids.map(String).sort()
			)
			expect(yield* prunable.deleteEvents(["x') OR 1=1 --"])).toBe(0)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)

	it.effect("a long chain is inserted in chunks under the bound-parameter limit", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const sequenced = yield* Sequenced
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- 25 generated node names
			let chain: any = DraftEventChain.create(registry)
			for (let i = 0; i < 25; i++)
				chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `n${i}` }, backlinks: {} })
			const result = yield* (store.append(chain) as Effect.Effect<
				{ readonly insertedIds: ReadonlyArray<string> },
				unknown
			>)
			expect(result.insertedIds).toHaveLength(25)
			expect(yield* sequenced.head.current).toBe(25)
			const numbers = Array.from(
				yield* store
					.query(makeLineageEventFilter(registry, "Thing"), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
			).map((e) => sequenceOf(e))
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

	// A row of a tag this build's registry does not know (written by another
	// build) is never selected by a read of known tags; read by id, it dies
	// named, as UNKNOWN_TAG (B20).
	it.effect("a row of an unknown tag: reads of known tags skip it; getById dies named (B20)", () =>
		Effect.gen(function* () {
			const withGone = {
				events: {
					...registry.events,
					...Registry.define({ Test: { Gone: { payload: {}, oneFactPer: [] } } }).events,
				},
			}
			const writer = yield* make(withGone)
			const { ids } = yield* writer.append(
				DraftEventChain.create(withGone).add("g", { tag: "Gone", payload: {}, backlinks: {} })
			)
			yield* writer.append(
				DraftEventChain.create(registry).add("t", {
					tag: "Thing",
					payload: { name: "kept" },
					backlinks: {},
				})
			)
			const reader = yield* make(registry)
			const things = yield* reader
				.query(makeLineageEventFilter(registry, "Thing"))
				.pipe(Effect.flatMap(Stream.runCollect))
			const gone = yield* reader.getById(String(ids[0])).pipe(Effect.exit)
			const defect = Exit.isFailure(gone) ? Cause.squash(gone.cause) : undefined
			expect({
				things: Array.from(things).map((e) => e.payload),
				defect:
					defect instanceof StoredPayloadUndecodable
						? [defect.tag, defect.detail.split(" ")[0]]
						: String(defect),
			}).toEqual({ things: [{ name: "kept" }], defect: ["Gone", "UNKNOWN_TAG"] })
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
			yield* sql`DELETE FROM events_schema_meta WHERE key IN ('last_sequence_number', 'migration:2', 'migration:3', 'migration:4', 'migration:5')`
			yield* sql`UPDATE events_schema_meta SET value = '1' WHERE key = 'layout_version'`
			const upgraded = yield* make(registry)
			expect(upgraded.layout.version).toBe(5)
			expect(yield* upgraded.head.current).toBe(2)
		}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
	)
})

runConformance(
	"SQLite store",
	sqliteTestLayer,
	everyCapability,
	// SQLite's divergences from the contract (`docs/architecture/module-analysis.md` §2): none.
	[],
	sqliteViews
)

describe("SQLite store: differential", () => {
	runDifferential("SQLite store", (registry) => sqliteTestLayer(registry))
})
