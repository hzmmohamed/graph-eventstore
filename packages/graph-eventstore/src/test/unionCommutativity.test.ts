import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { KVStoreLayer } from "../GraphEventStoreClientKV.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"
import { describeUnionCommutativityContract } from "./unionCommutativityContract.js"

describeUnionCommutativityContract("memory store", (registry) => InMemoryStoreLayer(registry))

describeUnionCommutativityContract("KV store", (registry) =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV() })
)

describeUnionCommutativityContract("SQLite store", (registry) =>
	SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
)
