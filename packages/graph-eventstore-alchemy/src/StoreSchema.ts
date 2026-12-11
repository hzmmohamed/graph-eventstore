/**
 * `Graph.StoreSchema`: the store's DDL, owned by the deploy (L07,
 * `docs/architecture/alchemy-integration.md` §3.2). A Resource whose props
 * are the deployment manifest's store fields (`ddlHash`, `layout`, `table`,
 * `syncTable`) and the registry fingerprint, so a deploy with nothing changed
 * plans nothing. Its reconcile is `applyStoreSchema` from
 * `graph-eventstore-postgres` over the migration connection, from the
 * deploying machine (DR-09: the function first, the resource a thin wrapper);
 * the services then run with `migrate: false`.
 *
 * A newer layout is refused twice: at plan time, when the deployed props
 * carry a newer layout than this library's (an older library deploying over
 * a newer one), and at apply time, when the database records one. Both fail
 * with `StoreLayoutTooNew`, naming both versions. Deleting the resource keeps
 * the tables: a deploy never drops events.
 *
 * Registered with `ProviderLayer.dual`: `alchemy deploy` applies over `url`;
 * `alchemy dev` (the local provider) applies over `devUrl` when given, else
 * `url` (the dev database, `compose.yaml`'s Postgres for instance). AWS VPC
 * connections come with 0.3.
 *
 * @module
 */
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { Registry, StoreLayoutTooNew } from "graph-eventstore"
import { applyStoreSchema, postgresStoreSchema } from "graph-eventstore-postgres"

import { Provider, ProviderLayer, Resource } from "./internal/alchemy.js"

import type { Model } from "graph-eventstore"
import type { PostgresStoreSchemaOptions } from "graph-eventstore-postgres"
import type { Input } from "./internal/alchemy.js"

/** A Postgres connection string, plain or redacted. */
export type ConnectionString = string | Redacted.Redacted<string>

/** The props of a {@link StoreSchemaResource}: what is diffed between deploys. */
export interface StoreSchemaProps {
	/** The events table (the manifest's `store.table`). */
	readonly table: string
	/** `postgresStoreSchema(options).ddlHash` (the manifest's `store.ddlHash`). */
	readonly ddlHash: string
	/** The layout this library writes (the manifest's `store.layout`). */
	readonly layout: number
	/** Whether the store keeps its sync-status side table (the manifest's `store.syncTable`). */
	readonly syncTable: boolean
	/** `Registry.fingerprint` of the model's registry (the manifest's `registry.fingerprint`). */
	readonly registry: string
	/** The store options that decide its structure, as the services are built with. */
	readonly options: PostgresStoreSchemaOptions
	/** The migration connection, from the deploying machine. */
	readonly url: ConnectionString
	/** The database `alchemy dev` applies to; `url` when absent. */
	readonly devUrl?: ConnectionString | undefined
	/** The gate's registry fingerprint, when a gate is given: the schema is applied after the gate passed. */
	readonly gate?: string | undefined
}

/** What a {@link StoreSchemaResource} reports once applied. */
export interface StoreSchemaAttributes {
	readonly table: string
	/** The layout the database records after the apply. */
	readonly layout: number
	readonly ddlHash: string
	readonly registry: string
	/** The layout the database was at before the last apply (0: a fresh database). */
	readonly from: number
	/** The numbered steps the last apply ran, as `"<id> <name>"`. */
	readonly applied: ReadonlyArray<string>
}

export type StoreSchemaResource = Resource<"GraphEventStore.StoreSchema", StoreSchemaProps, StoreSchemaAttributes>

/** The resource itself; {@link StoreSchema} builds its props from a model. */
export const StoreSchemaResource = Resource<StoreSchemaResource>("GraphEventStore.StoreSchema")

/** What {@link StoreSchema} takes beside its id. */
export interface StoreSchemaOptions {
	readonly model: Model.Model
	/** The migration connection, from the deploying machine (a secret, or another resource's output). */
	readonly url: Input<ConnectionString>
	/** The database `alchemy dev` applies to; `url` when absent. */
	readonly devUrl?: Input<ConnectionString>
	/** The store options that decide its structure, as the services are built with (`tableName`, …). */
	readonly store?: PostgresStoreSchemaOptions
	/** The model's gate ({@link gate}): the schema is applied only after it passed. */
	readonly gate?: { readonly fingerprint: Input<string> }
}

/**
 * The store's schema in a stack:
 *
 *     const gate = yield* Graph.gate(Company, { lock: "./Company.lock.json" })
 *     yield* Graph.StoreSchema("events", { model: Company, url: databaseUrl, gate })
 */
export const StoreSchema = (id: string, options: StoreSchemaOptions) => {
	const store = options.store ?? {}
	const schema = postgresStoreSchema(store)
	return StoreSchemaResource(id, {
		table: schema.table,
		ddlHash: schema.ddlHash,
		layout: schema.layout,
		syncTable: schema.syncTable,
		registry: Registry.fingerprint(options.model.registry),
		options: plainOptions(store),
		url: options.url,
		devUrl: options.devUrl,
		gate: options.gate?.fingerprint,
	})
}

/** The structural options as plain data (the props are stored in the stack's state). */
const plainOptions = (store: PostgresStoreSchemaOptions): PostgresStoreSchemaOptions => ({
	...(store.tableName === undefined ? {} : { tableName: store.tableName }),
	...(store.schema === undefined ? {} : { schema: store.schema }),
	...(store.payloadIndexes === undefined
		? {}
		: { payloadIndexes: store.payloadIndexes.map(({ tag, field }) => ({ tag, field })) }),
	...(store.trackPending === undefined ? {} : { trackPending: store.trackPending }),
})

const redacted = (url: ConnectionString): Redacted.Redacted<string> =>
	Redacted.isRedacted(url) ? url : Redacted.make(url)

/** The provider of one mode: which connection it applies over. */
const provider = (connection: (props: StoreSchemaProps) => ConnectionString) =>
	Provider.succeed(StoreSchemaResource, {
		// Plan time: deployed props newer than this library's are an older library deploying over a newer one.
		diff: ({ olds, news }) => {
			// `layout` is plain data from the manifest, never another resource's output.
			const known = (news as { readonly layout?: unknown }).layout
			return olds !== undefined && typeof known === "number" && olds.layout > known
				? Effect.fail(new StoreLayoutTooNew({ table: olds.table, recorded: olds.layout, known }))
				: Effect.void
		},
		reconcile: ({ news }) =>
			applyStoreSchema(news.options).pipe(
				Effect.map(
					(applied): StoreSchemaAttributes => ({
						table: applied.table,
						layout: applied.layout,
						ddlHash: news.ddlHash,
						registry: news.registry,
						from: applied.from,
						applied: applied.applied.map((step) => `${step.id} ${step.name}`),
					})
				),
				Effect.provide(PgClient.layer({ url: redacted(connection(news)) })),
				Effect.scoped
			),
		// Retain: a deploy never drops events.
		delete: () => Effect.void,
	})

/** `Graph.StoreSchema`'s provider: live over `url`, local (`alchemy dev`) over `devUrl ?? url`. */
export const StoreSchemaProvider = (): Layer.Layer<Provider.Provider<StoreSchemaResource>> =>
	ProviderLayer.dual(StoreSchemaResource, {
		live: () => provider((props) => props.url),
		local: () => provider((props) => props.devUrl ?? props.url),
	}) as Layer.Layer<Provider.Provider<StoreSchemaResource>>
