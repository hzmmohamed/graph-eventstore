import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"

import type { SealedEventRegistry } from "../EventRegistry.js"

/**
 * A fresh in-memory SQLite store per layer build. `SqliteClient.layer` can fail
 * with ConfigError, which is why the contract helpers accept a failable layer.
 */
const sqliteTestLayer = (registry: SealedEventRegistry) =>
	SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))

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

describeQueryWindowContract("SQLite store", sqliteTestLayer)

describeSubscribeContract("SQLite store", sqliteTestLayer)

describeAdvisoryReadContract("SQLite store", sqliteTestLayer)

describeIdsReadContract("SQLite store", sqliteTestLayer, { contexts: true })

describeEncodedReadContract("SQLite store", sqliteTestLayer, { sequences: true })

describeLocalOnlyContract(
	"SQLite store",
	(registry, options) =>
		SqliteStoreLayerWith(registry, options).pipe(
			Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
		),
	{ parking: false }
)

describeDeleteContract("SQLite store", (registry, options) =>
	SqliteStoreLayerWith(registry, options).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" }))
	)
)
