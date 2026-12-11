/**
 * The Postgres store's structure as a deploy step (L07): `readStoreSchema`
 * reads what a database holds, `applyStoreSchema` brings it to this build's
 * layout. They are the store's own migration (`Migrate.ts`), callable without
 * building a store, so a deploy tool (`graph-eventstore-alchemy`'s
 * `Graph.StoreSchema`) or a CLI owns the DDL and the services run with
 * `migrate: false` (DR-09: the function first, the resource a thin wrapper).
 */
import { PgClient } from "@effect/sql-pg"
import { Effect, Option } from "effect"
import { readLayoutVersion } from "graph-eventstore/internal"
import { StoreLayoutTooNew } from "graph-eventstore"
import type * as SqlError from "effect/sql/SqlError"
import { makeMigrations } from "./Migrate.js"
import { POSTGRES_LAYOUT_VERSION, postgresStoreSchema, quoteIdentifier } from "./Schema.js"
import type { PostgresStoreOptions } from "./Options.js"

/** The store options that decide its structure (the rest are runtime options). */
export type PostgresStoreSchemaOptions = Pick<
	PostgresStoreOptions,
	"tableName" | "schema" | "payloadIndexes" | "trackPending"
>

/** What a database holds of a store, as `readStoreSchema` finds it. */
export interface StoredStoreSchema {
	readonly table: string
	/** The recorded layout version; 0 when the store has no layout record (a fresh database). */
	readonly layout: number
	/** The DDL hash `applyStoreSchema` stamped last, if any (`postgresStoreSchema(options).ddlHash`). */
	readonly ddlHash: string | undefined
}

/** What `applyStoreSchema` did. */
export interface AppliedStoreSchema extends StoredStoreSchema {
	/** The layout the store was at before: 0 for a fresh database. */
	readonly from: number
	/** The numbered steps this run applied, in order; empty when the layout was current. */
	readonly applied: ReadonlyArray<{ readonly id: number; readonly name: string }>
}

/** The meta-table key `applyStoreSchema` stamps the DDL hash under. */
const DDL_HASH_KEY = "store_ddl_hash"

const metaTableOf = (table: string) => `${table}_schema_meta`

/**
 * What the database holds of the store with these options: its recorded
 * layout and the DDL hash last applied. Reads only; a database with no store
 * reads as layout 0.
 */
export const readStoreSchema = (
	options?: PostgresStoreSchemaOptions
): Effect.Effect<StoredStoreSchema, SqlError.SqlError, PgClient.PgClient> =>
	Effect.gen(function* () {
		const sql = yield* PgClient.PgClient
		const table = options?.tableName ?? "events"
		const schema = options?.schema ?? "public"
		const metaTable = metaTableOf(table)
		const [exists] = yield* sql<{ present: boolean }>`
			SELECT to_regclass(${`${quoteIdentifier(schema)}.${quoteIdentifier(metaTable)}`}) IS NOT NULL AS present
		`.withoutTransform
		if (exists?.present !== true) return { table, layout: 0, ddlHash: undefined }
		const layout = Option.getOrElse(yield* readLayoutVersion(sql, metaTable), () => 0)
		const rows = yield* sql<{ value: string }>`
			SELECT value FROM ${sql(metaTable)} WHERE key = ${DDL_HASH_KEY}
		`.withoutTransform
		return { table, layout, ddlHash: rows[0]?.value }
	}).pipe(Effect.withSpan("graph_eventstore.schema.read"))

/**
 * Brings the database to this build's layout for the store with these
 * options, as an owner service's start does (`migrate: true`): the numbered
 * steps, the indexes, the side tables. Refuses a newer recorded layout
 * ({@link StoreLayoutTooNew}, naming both versions) before writing anything.
 * Then stamps `postgresStoreSchema(options).ddlHash`. Running it again
 * applies nothing.
 */
export const applyStoreSchema = (
	options?: PostgresStoreSchemaOptions
): Effect.Effect<AppliedStoreSchema, SqlError.SqlError | StoreLayoutTooNew, PgClient.PgClient> =>
	Effect.gen(function* () {
		const sql = yield* PgClient.PgClient
		const table = options?.tableName ?? "events"
		const schema = options?.schema ?? "public"
		const before = yield* readStoreSchema(options)
		if (before.layout > POSTGRES_LAYOUT_VERSION)
			return yield* new StoreLayoutTooNew({ table, recorded: before.layout, known: POSTGRES_LAYOUT_VERSION })
		const { migrateSchema, schemaMetaTable } = makeMigrations({
			sql,
			table,
			schemaLiteral: `'${schema.replaceAll("'", "''")}'`,
			syncStatusTable: `${table}_sync_status`,
			trackPending: options?.trackPending ?? false,
			migrationsTable: `${table}_backlink_migrations`,
			payloadIndexes: options?.payloadIndexes ?? [],
		})
		const run = yield* migrateSchema
		const ddlHash = postgresStoreSchema(options).ddlHash
		yield* sql`
			INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${DDL_HASH_KEY}, ${ddlHash})
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
		`.withoutTransform
		const after = yield* readStoreSchema(options)
		return { ...after, from: before.layout, applied: run.applied }
	}).pipe(Effect.withSpan("graph_eventstore.schema.apply"))
