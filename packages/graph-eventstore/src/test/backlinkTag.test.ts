import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"

describeBacklinkTagContract("memory store", (registry) => InMemoryStoreLayer(registry))

describeBacklinkTagContract("SQLite store", (registry) =>
	SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
)
