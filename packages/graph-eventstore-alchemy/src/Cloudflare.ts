/**
 * graph-eventstore-alchemy/Cloudflare: the Cloudflare Layers.
 *
 * In 0.1 this entry holds the Worker's Postgres Layer ({@link postgres}, L05a) and `serve` (L13, PR92) only; units,
 * wake, drain, archive, blobs and identity come later (`docs/architecture/alchemy-integration.md` §3.2).
 */
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer } from "effect"
import { PostgresStoreLayer } from "graph-eventstore-postgres"
import type { PostgresStoreOptions } from "graph-eventstore-postgres"
import type { SealedEventRegistry } from "graph-eventstore"
import { Hyperdrive } from "./internal/alchemy.js"
import type { RuntimeContext } from "./internal/alchemy.js"

/**
 * The options of {@link postgres}: the Postgres store's, without the live machinery. A Worker is a short-lived
 * host (serverless leapfrog §2): it neither listens, polls, migrates nor backfills, so `live` and `migrate` can only
 * be `false`, and the options that tune the live machinery or the backfill are not offered. The store's schema is
 * the deploy step's (L07, `Graph.StoreSchema`).
 */
export interface WorkerPostgresOptions<Reg extends SealedEventRegistry = SealedEventRegistry>
	extends Omit<
		PostgresStoreOptions,
		| "live"
		| "migrate"
		| "listenCycleInterval"
		| "livePollInterval"
		| "gapTimeout"
		| "stallWarnAfter"
		| "backfillBacklinkMigrations"
		| "trackPending"
	> {
	/** The model's sealed registry. */
	readonly registry: Reg
	/** Always `false`: a Worker runs no LISTEN session, frontier poll or subscription. */
	readonly live?: false
	/** Always `false`: a Worker never runs DDL; the deploy step owns the schema. */
	readonly migrate?: false
}

/** The services {@link postgres}'s Layer provides: the store and its capabilities, without the outbound queue. */
export type WorkerPostgresServices = Layer.Success<ReturnType<typeof storeLayerOf>>

/** Why {@link postgres}'s Layer fails to build: a database error, the schema not applied yet, or a newer layout. */
export type WorkerPostgresError = Layer.Error<ReturnType<typeof storeLayerOf>>

const storeLayerOf = (options: WorkerPostgresOptions) => {
	const { registry, ...rest } = options
	return PostgresStoreLayer(registry, {
		...rest,
		live: false,
		migrate: false,
		backfillBacklinkMigrations: false,
		trackPending: false,
	})
}

/**
 * The Postgres store in a Cloudflare Worker, over Hyperdrive (L05a, DR-19): `@effect/sql-pg` runs unchanged over
 * the Workers TCP socket that Hyperdrive's binding opens.
 *
 * Run it in the Worker's construction phase: it binds `connection` to the Worker (so the deploy writes the
 * Hyperdrive binding and `alchemy dev` emulates it against the connection's `dev` origin; no environment variable is
 * written by hand) and returns the store's Layer. Provide that Layer to each handler, not to the construction
 * phase: a workerd socket, and Hyperdrive's host and password, belong to the event that opened them, so the Layer
 * opens its connection and builds the store per event (one round trip, the store's instance id), and closes the
 * connection when the event settles.
 *
 * ```ts
 * Effect.gen(function* () {
 *   const store = yield* GraphCloudflare.postgres(CompanyDb, { registry: company })
 *   return { fetch: handler.pipe(Effect.provide(store)) }
 * }).pipe(Effect.provide(Hyperdrive.ConnectBinding))
 * ```
 *
 * The store is built with `live: false` and `migrate: false`, whatever the options say: no LISTEN, no frontier
 * poll, no DDL, no backfill; `subscribe` is unavailable and `Sequenced.head` is the highest sequence number. Its
 * build fails with `EventStoreSchemaPendingError` until the deploy step has applied the schema.
 */
export const postgres = <Reg extends SealedEventRegistry>(
	connection: Hyperdrive.Connection,
	options: WorkerPostgresOptions<Reg>
): Effect.Effect<
	Layer.Layer<WorkerPostgresServices, WorkerPostgresError, RuntimeContext>,
	never,
	Hyperdrive.Connect
> =>
	Effect.map(Hyperdrive.Connect(connection), (hyperdrive) =>
		storeLayerOf(options).pipe(
			Layer.provide(
				Layer.unwrap(
					// The pool opens its connections on first use; Hyperdrive pools the ones to the origin.
					Effect.map(hyperdrive.connectionString, (url) => PgClient.layer({ url }))
				)
			)
		)
	)
