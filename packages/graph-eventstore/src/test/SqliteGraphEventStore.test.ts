import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import {
	SqliteReaderLayerWith,
	SqliteStoreLayerWith,
	SqliteWriterLayerWith,
} from "../GraphEventStoreClientSqlite.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { runConformance, sqliteCapabilities } from "./conformance/index.js"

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
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Thing", {
		group: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})

describe("SQLite store", () => {
	it.effect("appends and counts", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).addWithRef("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			expect(yield* store.queryCount([makeLineageEventFilter(registry, "Thing")])).toBe(1)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)
})

runConformance(
	"SQLite store",
	sqliteTestLayer,
	sqliteCapabilities,
	["B1", "B2", "B4", "B8", "B9", "B10", "B20", "B38", "B39"],
	sqliteViews
)
