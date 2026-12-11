/**
 * The three stores of the benchmarks, each as a layer that provides
 * `EventStore` over the library fixture's registry.
 *
 * - memory: `InMemoryStoreLayer`, nothing persisted.
 * - sqlite: `SqliteStoreLayerWith` over a file in a temporary directory (a file,
 *   not `:memory:`, so a second layer can start up over the same events).
 * - postgres: `PostgresStoreLayer` over a database the bench creates on the
 *   server `GES_PG_URL` names (`ges_bench`, dropped and created again for
 *   every scenario, so each starts from no table and no index).
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SqliteClient } from "@effect/sql-sqlite-node"
import { PgClient } from "@effect/sql-pg"
import { Layer, Redacted } from "effect"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { PostgresStoreLayer } from "graph-eventstore-postgres"
import { SqliteStoreLayerWith } from "graph-eventstore-sqlite"
import pg from "pg"

import { registry } from "./fixture.ts"

export const storeNames = ["memory", "sqlite", "postgres"] as const
export type StoreName = (typeof storeNames)[number]

/** Where a store keeps its events between two layers over them. */
export interface Place {
	readonly store: StoreName
	/** The SQLite file. */
	readonly file?: string
	/** The Postgres database URL. */
	readonly url?: string
	readonly dispose: () => Promise<void>
}

const benchDatabase = "ges_bench"

const withDatabase = (url: string, database: string): string => {
	const u = new URL(url)
	u.pathname = `/${database}`
	return u.toString()
}

const admin = async <A>(url: string, f: (client: pg.Client) => Promise<A>): Promise<A> => {
	const client = new pg.Client({ connectionString: url })
	await client.connect()
	try {
		return await f(client)
	} finally {
		await client.end()
	}
}

/**
 * A fresh place for a store's events: nothing for memory, a new SQLite file,
 * or the `ges_bench` database dropped and created again.
 */
export const freshPlace = async (store: StoreName, pgUrl: string | undefined): Promise<Place> => {
	switch (store) {
		case "memory":
			return { store, dispose: async () => {} }
		case "sqlite": {
			const dir = mkdtempSync(join(tmpdir(), "ges-bench-"))
			return { store, file: join(dir, "events.db"), dispose: async () => rmSync(dir, { recursive: true, force: true }) }
		}
		case "postgres": {
			if (pgUrl === undefined) throw new Error("GES_PG_URL is not set")
			await admin(pgUrl, async (c) => {
				await c.query(`DROP DATABASE IF EXISTS ${benchDatabase} WITH (FORCE)`)
				await c.query(`CREATE DATABASE ${benchDatabase}`)
			})
			return {
				store,
				url: withDatabase(pgUrl, benchDatabase),
				dispose: () =>
					admin(pgUrl, async (c) => {
						await c.query(`DROP DATABASE IF EXISTS ${benchDatabase} WITH (FORCE)`)
					}),
			}
		}
	}
}

/** A layer providing `EventStore` over `place`; every build is a new store instance (a start-up). */
export const storeLayer = (place: Place) => {
	switch (place.store) {
		case "memory":
			return InMemoryStoreLayer(registry)
		case "sqlite":
			return SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: place.file! })))
		case "postgres":
			return PostgresStoreLayer(registry, { tableName: "bench_events" }).pipe(
				Layer.provide(PgClient.layer({ url: Redacted.make(place.url!) }))
			)
	}
}
