import { SqliteClient } from "@effect/sql-sqlite-node"
import { Layer } from "effect"

import { KVStoreLayer } from "../GraphEventStoreClientKV.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"

describeBacklinkTagContract("memory store", (registry) => InMemoryStoreLayer(registry))

describeBacklinkTagContract("KV store", (registry) =>
	KVStoreLayer(registry, { kv: makeMemoryListenableKV() })
)

describeBacklinkTagContract("SQLite store", (registry) =>
	SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
)
