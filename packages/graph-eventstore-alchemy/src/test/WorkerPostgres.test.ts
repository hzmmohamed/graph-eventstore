// L05a: the Postgres contract tests through `GraphCloudflare.postgres`'s Layer, the one a Worker provides to each
// handler. The Hyperdrive binding is the only stand-in: `Connect` hands the Layer the local Postgres's connection
// string, as `alchemy dev`'s Hyperdrive emulation does inside workerd. The Worker itself, under `alchemy dev`, is
// `examples/company`'s test. Needs `GES_PG_URL` (skipped without it, as every Postgres suite).
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Exit, Layer, Option, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { PostgresStoreLayer } from "graph-eventstore-postgres"

import { postgres } from "../Cloudflare.js"
import type { WorkerPostgresOptions } from "../Cloudflare.js"
import { Hyperdrive, RuntimeContext } from "../internal/alchemy.js"
import { runConformance } from "../../../graph-eventstore/src/test/conformance/index.js"
import type { CapabilitiesOf } from "../../../graph-eventstore/src/test/conformance/index.js"
import type { LocalOnlyOptions } from "../../../graph-eventstore/src/LocalOnly.js"
import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import type { Prunable } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { Sequenced } from "../../../graph-eventstore/src/StoreCapabilities.js"
import type { SyncInbox, SyncStatus } from "../../../graph-eventstore/src/SyncPorts.js"
import { stressRegistry } from "../../../graph-eventstore/src/test/fixtures.js"
import { describePg, pgLayer, pgUrl } from "../../../graph-eventstore-postgres/src/test/postgresFixtures.js"

/** The binding as `alchemy dev` emulates it: every accessor reads the local Postgres. */
const LocalHyperdrive = Layer.succeed(Hyperdrive.Connect, () => {
	const url = new URL(pgUrl ?? "postgres://unset")
	return Effect.succeed({
		raw: Effect.die("no runtime Hyperdrive object outside workerd"),
		connectionString: Effect.succeed(Redacted.make(url.toString())),
		host: Effect.succeed(url.hostname),
		port: Effect.succeed(Number(url.port || 5432)),
		user: Effect.succeed(decodeURIComponent(url.username)),
		password: Effect.succeed(Redacted.make(decodeURIComponent(url.password))),
		database: Effect.succeed(url.pathname.slice(1)),
	})
})

/** Only the stand-in binding is called with it. */
const connection = {} as Hyperdrive.Connection

/** The Worker's Layer, with the stand-in binding and the runtime's context. */
const workerLayer = (options: WorkerPostgresOptions) =>
	Layer.unwrap(postgres(connection, options)).pipe(
		Layer.provide(LocalHyperdrive),
		Layer.provide(RuntimeContext.phantom)
	)

/**
 * The deploy step's part (L07 will own it): the schema, applied by a migrating store on its own pool, then the
 * table emptied so every case starts from nothing.
 */
const deployed = (registry: SealedEventRegistry, tableName: string) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			yield* Effect.scoped(Layer.build(PostgresStoreLayer(registry, { tableName, live: false, migrate: true })))
			const sql = yield* SqlClient.SqlClient
			yield* sql`DELETE FROM ${sql(tableName)}`
		}).pipe(Effect.orDie)
	).pipe(Layer.provide(pgLayer({ maxConnections: 1 })))

/** A fresh Worker store per case, on one table. */
const workerStore =
	(tableName: string) =>
	(registry: SealedEventRegistry, localOnly: LocalOnlyOptions = {}) =>
		workerLayer({ registry, tableName, ...localOnly }).pipe(Layer.provide(deployed(registry, tableName)))

/** What the Worker's store provides: no outbound queue (`trackPending` is a long-lived host's). */
const workerCapabilities: CapabilitiesOf<Sequenced | Prunable | SyncInbox | SyncStatus> = {
	sequenced: true,
	prunable: true,
	syncQueue: false,
	syncInbox: true,
	syncStatus: true,
}

describePg("GraphCloudflare.postgres (L05a)", () => {
	runConformance(
		"Postgres store in a Worker",
		workerStore("worker_conformance_events"),
		workerCapabilities,
		// The Postgres store's divergences from the contract: none.
		[],
		undefined,
		{ live: false }
	)

	describe("live: false and migrate: false, whatever the options say", () => {
		it.effect("runs no DDL: on a database without the store, the build fails as schema pending", () =>
			Effect.gen(function* () {
				const options = { registry: stressRegistry, tableName: "worker_never_migrated_events" }
				// The type refuses them; a cast past the type is still refused at run time.
				const exit = yield* Effect.exit(
					Layer.build(workerLayer({ ...options, live: true, migrate: true } as unknown as WorkerPostgresOptions))
				)
				expect(Exit.isFailure(exit) && Option.getOrUndefined(Exit.findErrorOption(exit))).toMatchObject({
					_tag: "EventStoreSchemaPendingError",
				})
			}).pipe(Effect.scoped)
		)

		it.effect("subscribe is unavailable and the head is the highest sequence number", () =>
			Effect.gen(function* () {
				const tableName = "worker_head_events"
				const context = yield* Layer.build(workerStore(tableName)(stressRegistry))
				const store = Context.get(context, EventStore)
				const sequenced = Context.get(context, Sequenced)
				yield* store.append(
					DraftEventChain.create(stressRegistry).add("org", { tag: "Organization", payload: {}, backlinks: {} })
				)
				const head = yield* sequenced.head.current
				expect(head).toBeGreaterThan(0)
				const subscribed = yield* Effect.exit(store.subscribe(makeLineageEventFilter(stressRegistry, "Organization", { tracesTo: {} })))
				expect(Exit.hasDies(subscribed)).toBe(true)
			}).pipe(Effect.scoped)
		)
	})
})
