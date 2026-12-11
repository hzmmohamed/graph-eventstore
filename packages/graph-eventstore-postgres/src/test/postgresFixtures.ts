// Postgres fixtures. Every test that needs Postgres connects through this file,
// to the database `GES_PG_URL` names (for example
// `postgres://postgres:password@localhost:5416/ges` against compose.yaml's
// Postgres 16). Without `GES_PG_URL` those tests are skipped: `describePg`.
import { SqlClient } from "effect/sql"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { describe } from "@effect/vitest"

import { PostgresStoreLayer } from "../Layers.js"
import { stressRegistry } from "../../../graph-eventstore/src/test/fixtures.js"

/** The Postgres the tests use, or `undefined` when `GES_PG_URL` is unset (the tests skip). */
export const pgUrl: string | undefined = process.env["GES_PG_URL"] || undefined

/** Whether the Postgres tests run. */
export const pgEnabled: boolean = pgUrl !== undefined

/** The one-line reason a skipped Postgres suite shows. */
export const pgSkipReason = "skipped: GES_PG_URL is not set"

/**
 * `describe`, skipped with a one-line reason when `GES_PG_URL` is unset. Every
 * Postgres suite uses it, so `pnpm test` without a database lists them skipped.
 */
export const describePg = (name: string, fn: () => void): void => {
	describe.skipIf(!pgEnabled)(pgEnabled ? name : `${name} (${pgSkipReason})`, fn)
}

/** Options a test may set on top of `GES_PG_URL` (another database, a smaller pool, ...). */
export type PgTestOptions = Omit<PgClient.PgPoolConfig, "url">

/**
 * The Postgres start-up of the tests: a client for `GES_PG_URL`, with
 * `options` on top (explicit fields win over the URL's). Every Postgres layer
 * of the tests is built here, so a harness that starts Postgres another way
 * (the Alchemy test) replaces this one function.
 */
export const pgLayer = (
	options: PgTestOptions = {}
): Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> =>
	pgUrl === undefined
		? Layer.effectDiscard(Effect.die(new Error("GES_PG_URL is not set"))) as never
		: PgClient.layer({ url: Redacted.make(pgUrl), ...options })

/** The database client of most Postgres tests. */
export const TestSqlLayer = pgLayer()

// MainTestLayer is Postgres-backed — used by the PostgresGraphEventStore
// integration/perf tests, whose whole purpose is exercising the Postgres impl.
export const MainTestLayer = PostgresStoreLayer(stressRegistry, {
	tableName: "test_events",
}).pipe(Layer.provideMerge(TestSqlLayer))

export const truncate = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DELETE FROM ${sql("test_events")}`
})
