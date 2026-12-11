/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { sequenceOf } from "../Position.js"
import { PgClient } from "@effect/sql-pg"
import { Config, Duration, Effect, Fiber, Layer, Option, Random, Schedule, Stream } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"
import type { Context, Scope } from "effect"

import type { SealedEventRegistry } from "../EventRegistry.js"
import { or } from "../Filter.js"
import { EventStoreReader } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import type { BuiltRelationalProjector } from "../RelationalProjector.js"
import type { SequencedPrunableServices } from "../StoreCapabilities.js"
import { quoteIdent } from "./Emit.js"
import * as Runtime from "./Runtime.js"
import type { BuiltRuntimeProjector, RuntimeSpec } from "./Runtime.js"

/** Whether the SQL integration tests run: `GES_PG_URL` names their Postgres. */
export const enabled: boolean = (process.env["GES_PG_URL"] ?? "") !== ""

/** The prefix of every schema the harness creates, and the only kind it drops. */
export const SCHEMA_PREFIX = "zz_projtest_"

/** The Postgres the integration tests use: `GES_PG_URL` (fails to build without it). */
export const layer: Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown> = PgClient.layerConfig({
	url: Config.Redacted("GES_PG_URL"),
	maxConnections: Config.succeed(8),
})

const assertScratch = (schema: string) =>
	schema.startsWith(SCHEMA_PREFIX) && /^[a-z0-9_]+$/.test(schema)
		? Effect.void
		: Effect.die(new Error(`refusing to touch schema ${schema}: not a harness schema`))

/** A fresh schema name: `zz_projtest_<id>_<random>`, at most 63 characters. */
export const scratchName = (id: string): Effect.Effect<string> =>
	Effect.map(Random.nextIntBetween(0, 36 ** 6, { halfOpen: true }), (n) => {
		const slug = id
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "_")
			.slice(0, 32)
		return `${SCHEMA_PREFIX}${slug}_${n.toString(36).padStart(6, "0")}`
	})

/** Creates a scratch schema, runs `body` with its name, and drops it afterwards (also on failure). */
export const withScratchSchema = <A, E, R>(
	id: string,
	body: (schema: string) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.acquireUseRelease(
			Effect.flatMap(scratchName(id), (schema) =>
				assertScratch(schema).pipe(
					Effect.andThen(sql.unsafe(`CREATE SCHEMA ${quoteIdent(schema)}`)),
					Effect.as(schema)
				)
			),
			body,
			(schema) =>
				assertScratch(schema).pipe(
					Effect.andThen(sql.unsafe(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)),
					Effect.orDie
				)
		)
	)

// ============================================================================
// Reading tables
// ============================================================================

export type JsonRow = Readonly<Record<string, unknown>>

/**
 * A table's rows as JSON (`to_jsonb`), ordered by `orderBy` (default: every
 * column): timestamps as Postgres prints them, PostGIS values as hex EWKB
 * (select `ST_AsEWKT` yourself for text), so rows compare with `toEqual`.
 */
export const rows = (
	schema: string,
	table: string,
	options: { readonly orderBy?: ReadonlyArray<string> } = {}
): Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{
				row: JsonRow
			}>(
				`SELECT to_jsonb(t) AS row FROM ${quoteIdent(schema)}.${quoteIdent(table)} AS t ORDER BY ${options.orderBy === undefined ? "to_jsonb(t)::text" : Arr.map(options.orderBy, (c) => `t.${quoteIdent(c)}`).join(", ")}`
			)
			.withoutTransform.pipe(Effect.map((rs) => Arr.map(rs, (r) => r.row)))
	)

export interface TableDiff {
	readonly table: string
	readonly onlyInA: number
	readonly onlyInB: number
	/** Up to 20 rows of each side that the other lacks. */
	readonly samplesA: ReadonlyArray<JsonRow>
	readonly samplesB: ReadonlyArray<JsonRow>
}

/**
 * `EXCEPT ALL` both ways, per table, between two schemas: counts and the first
 * 20 differing rows of each side. Every column is compared as text: each
 * scratch schema has its own copy of a projector's enums, and `EXCEPT` cannot
 * unify two enum types of one name. `ignore` leaves columns out; `round`
 * rounds a numeric column to so many digits (then compares the text).
 */
export const diffSchemas = (
	a: string,
	b: string,
	tables: ReadonlyArray<string>,
	options: {
		readonly ignore?: ReadonlyArray<string>
		readonly round?: Readonly<Record<string, number>>
	} = {}
): Effect.Effect<ReadonlyArray<TableDiff>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.forEach(tables, (table) =>
			Effect.gen(function* () {
				const columns = yield* sql<{ name: string }>`
					SELECT a.attname AS name FROM pg_attribute a
					WHERE a.attrelid = to_regclass(format('%I.%I', ${a}::text, ${table}::text))
					  AND a.attnum > 0 AND NOT a.attisdropped
					ORDER BY a.attnum
				`.withoutTransform
				const kept = Arr.filter(
					Arr.map(columns, (c) => c.name),
					(c) => !Arr.contains(options.ignore ?? [], c)
				)
				const list = Arr.map(kept, (c) =>
					options.round?.[c] === undefined
						? `${quoteIdent(c)}::text AS ${quoteIdent(c)}`
						: `round(${quoteIdent(c)}::numeric, ${options.round[c]})::text AS ${quoteIdent(c)}`
				).join(", ")
				const side = (x: string, y: string) =>
					`SELECT ${list} FROM ${quoteIdent(x)}.${quoteIdent(table)} EXCEPT ALL SELECT ${list} FROM ${quoteIdent(y)}.${quoteIdent(table)}`
				const count = (x: string, y: string) =>
					sql
						.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM (${side(x, y)}) AS d`)
						.withoutTransform.pipe(Effect.map((rs) => rs[0]?.n ?? 0))
				const samples = (x: string, y: string) =>
					sql
						.unsafe<{
							row: JsonRow
						}>(
							`SELECT to_jsonb(d) AS row FROM (${side(x, y)}) AS d ORDER BY to_jsonb(d)::text LIMIT 20`
						)
						.withoutTransform.pipe(Effect.map((rs) => Arr.map(rs, (r) => r.row)))
				return {
					table,
					onlyInA: yield* count(a, b),
					onlyInB: yield* count(b, a),
					samplesA: yield* samples(a, b),
					samplesB: yield* samples(b, a),
				}
			})
		)
	)

// ============================================================================
// Running a projector
// ============================================================================

/** The services a projector reads from a store: the core, its views, `Sequenced` and `Prunable` (no sync port). */
export type StoreContext = SequencedPrunableServices

export interface Harness {
	readonly schema: string
	readonly projector: BuiltRuntimeProjector
	/** Runs an effect against the test's in-memory store (`EventStore`, its reader and writer). */
	readonly withStore: <A, E, R>(
		effect: Effect.Effect<A, E, R>
	) => Effect.Effect<A, E, Exclude<R, StoreContext>>
	/** Runs the projector until it has caught up with the store; returns the checkpoint. */
	readonly run: Effect.Effect<
		number,
		Effect.Error<BuiltRuntimeProjector["runUntilCaughtUp"]>,
		SqlClient.SqlClient
	>
	readonly rows: (
		table: string,
		options?: { readonly orderBy?: ReadonlyArray<string> }
	) => Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError, SqlClient.SqlClient>
	readonly checkpoint: Effect.Effect<number, SqlError.SqlError, SqlClient.SqlClient>
}

/** A fresh in-memory store for `registry`, built in the current scope. */
export const memoryStore = (
	registry: SealedEventRegistry
): Effect.Effect<Context.Context<StoreContext>, never, Scope.Scope> =>
	Layer.build(InMemoryStoreLayer(registry))

/**
 * Builds the projector of `spec` in a scratch schema with a fresh in-memory
 * store, runs `body` with the harness, and drops the schema afterwards.
 */
export const withProjector = <A, E, R>(
	spec: Omit<RuntimeSpec, "schema">,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, Exclude<R, Scope.Scope> | SqlClient.SqlClient> =>
	Effect.scoped(Effect.flatMap(memoryStore(spec.registry), (store) => withStore(spec, store, body)))

/** {@link withProjector} over a given store, so several projectors (schemas) can share one. */
export const withStore = <A, E, R>(
	spec: Omit<RuntimeSpec, "schema">,
	store: Context.Context<StoreContext>,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withScratchSchema(spec.id, (schema) => {
		const projector = Runtime.make({ ...spec, schema })
		return body({
			schema,
			projector,
			withStore: (effect) => Effect.provide(effect, store),
			run: Effect.provide(projector.runUntilCaughtUp, store),
			rows: (table, options) => rows(schema, table, options),
			checkpoint: projector.getCheckpoint,
		})
	})

/**
 * {@link withStore} for a built projector (`Projector.for(…)…build()`): the
 * same projector rebound to a scratch schema. Its smart tags still name its
 * home schema (lint keeps `spec.lint.schema`).
 */
export const withBuilt = <A, E, R>(
	projector: BuiltRuntimeProjector,
	store: Context.Context<StoreContext>,
	body: (harness: Harness) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withStore(
		{
			...projector.spec,
			lint: { ...projector.spec.lint, schema: projector.spec.lint?.schema ?? projector.schema },
		},
		store,
		body
	)

// ============================================================================
// The old runtime, for old-vs-new conformance (P0.6, P0.10)
// ============================================================================

export interface OldHarness {
	readonly schema: string
	readonly projector: BuiltRelationalProjector
	/**
	 * Runs the old projector (its `execute`, lease and gap filler included)
	 * until its checkpoint reaches the last stored event of its own tags, then
	 * stops it. Returns the checkpoint.
	 */
	readonly run: Effect.Effect<number, unknown, SqlClient.SqlClient>
	readonly rows: (
		table: string,
		options?: { readonly orderBy?: ReadonlyArray<string> }
	) => Effect.Effect<ReadonlyArray<JsonRow>, SqlError.SqlError, SqlClient.SqlClient>
}

/**
 * Builds an old `RelationalProjector` in a scratch schema (`build` rebinds it:
 * `builder.withSchema(schema).build()`) over a given store, runs `body`, and
 * drops the schema afterwards. The old builder has no "run until caught up",
 * so `run` forks `execute` and stops it once the checkpoint reaches the last
 * stored event of the projector's own tags, within `timeout`: not the head,
 * which only the gap filler's frontier step reaches, a second at a time.
 */
export const withOldProjector = <A, E, R>(
	id: string,
	build: (schema: string) => BuiltRelationalProjector,
	store: Context.Context<StoreContext>,
	body: (harness: OldHarness) => Effect.Effect<A, E, R>,
	options: { readonly timeout?: Duration.Input } = {}
): Effect.Effect<A, E | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withScratchSchema(`old_${id}`, (schema) => {
		const projector = build(schema)
		/** The last stored event of the projector's own tags (0 when none). */
		const lastOwn = Effect.provide(
			Effect.flatMap(EventStoreReader, (reader) =>
				reader
					.query(
						or(
							...Arr.map(projector.eventTags, (tag) =>
								makeLineageEventFilter(reader.registry, tag, { tracesTo: {} })
							)
						)
					)
					.pipe(
						Effect.flatMap((stream) =>
							Stream.runFold(
								stream,
								() => 0,
								(max, e) => Math.max(max, sequenceOf(e))
							)
						)
					)
			),
			store
		)
		const caughtUp = (head: number) =>
			Effect.gen(function* () {
				const present = yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
					sql<{ present: boolean }>`
						SELECT to_regclass(format('%I.projection_checkpoints', ${schema}::text)) IS NOT NULL AS present
					`.withoutTransform.pipe(Effect.map((rows) => rows[0]?.present === true))
				)
				const checkpoint = present ? yield* projector.getCheckpoint : 0
				return checkpoint >= head ? Option.some(checkpoint) : Option.none<number>()
			})
		const run = Effect.scoped(
			Effect.gen(function* () {
				const target = yield* lastOwn
				const fiber = yield* Effect.forkScoped(Effect.provide(projector.execute, store))
				const reached = yield* caughtUp(target).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.fail("behind" as const),
							onSome: Effect.succeed,
						})
					),
					Effect.retry({
						while: (e) => e === "behind",
						schedule: Schedule.spaced("50 millis"),
					}),
					Effect.timeout(options.timeout ?? "60 seconds")
				)
				yield* Fiber.interrupt(fiber)
				return reached
			})
		)
		return body({
			schema,
			projector,
			run,
			rows: (table, rowOptions) => rows(schema, table, rowOptions),
		})
	})
