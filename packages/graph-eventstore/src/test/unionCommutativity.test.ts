import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { describeUnionCommutativityContract } from "./unionCommutativityContract.js"

describeUnionCommutativityContract("memory store", (registry) => InMemoryStoreLayer(registry))

describeUnionCommutativityContract("SQLite store", (registry) =>
	SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
)
