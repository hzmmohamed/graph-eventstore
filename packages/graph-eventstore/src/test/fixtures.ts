// --- 1. DEFINE THE STRESS REGISTRY ---
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"

// Simulating a realistic 5-level domain hierarchy
export const stressRegistry = new EventRegistry()
	.defineGroups({})
	.add("Organization", { payload: S.Struct({}), backlinks: {} })
	.add("Project", {
		payload: S.Struct({}),
		backlinks: { org: "Organization" },
	})
	.add("Trip", {
		payload: S.Struct({}),
		backlinks: { project: "Project" },
	})
	.add("Survey", { payload: S.Struct({}), backlinks: { trip: "Trip" } })
	.add("Validation", {
		payload: S.Struct({}),
		backlinks: { survey: "Survey" },
	})
	.add("Post", {
		payload: S.Struct({ title: S.String }),
		backlinks: { org: "Organization" },
	})
	.add("Video", {
		payload: S.Struct({ url: S.String }),
		backlinks: { org: "Organization" },
	})
	.add("Comment", {
		payload: S.Struct({ text: S.String }),
		backlinks: {
			// POLYMORPHIC BACKLINK
			parent: ["Post", "Video"],
		},
	})

// 1. Setup the Database Connection Layer
// In a real test, this points to your Docker/Test DB
export const TestSqlLayer = PgClient.layer({
	host: "localhost",
	port: 5432,
	database: "routelab",
	username: "postgres",
	password: Redacted.make("password"),
	// ... credentials
})

// 2. Compose the full application layer.
// MainTestLayer is Postgres-backed — used by the PostgresGraphEventStore
// integration/perf tests, whose whole purpose is exercising the Postgres impl.
export const MainTestLayer = PostgresStoreLayer(stressRegistry, {
	tableName: "test_events",
}).pipe(Layer.provideMerge(TestSqlLayer))

export const truncate = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DELETE FROM ${sql("test_events")}`
})

// MemoryTestLayer is a fresh in-memory store per build — store-agnostic tests
// (e.g. CommandBuilder) use this to avoid a DB dependency. A fresh layer per
// test replaces the per-test truncate the shared Postgres table required.
export const MemoryTestLayer = () => InMemoryStoreLayer(stressRegistry)
