/**
 * Backlinks added by `EventRegistry.addBacklink`, on the Postgres store: derived
 * at read time, materialised in the side table, and backfilled at startup.
 */
import { Effect, HashMap, Option, RequestResolver } from "effect"
import * as Arr from "effect/Array"
import * as Schema from "effect/Schema"
import { backlinkMigrationsOf, makeBacklinkMigrator } from "../BacklinkMigration.js"
import { presentBacklinks } from "../AppendChecks.js"
import type { CommutativityReader } from "../AppendChecks.js"
import { EventNotFoundError, PersistedStorageError } from "../StoreErrors.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import * as SqlResolver from "effect/sql/SqlResolver"
import type * as SqlError from "effect/sql/SqlError"
import { quoteIdentifier } from "./Schema.js"
import type { PgStoreConfig } from "./Config.js"
import { BATCHED_LOOKUP_MAX_IDS, type Caches } from "./Caches.js"
import { storageError } from "./SqlErrors.js"

/** Nodes a read migrates at once (`BacklinkMigrator.apply`), so their side-table reads batch. */
export const MIGRATION_CONCURRENCY = 16

/** A row of the backlink-migration side table. */
const MigratedRow = Schema.Struct({
	event_id: Schema.String,
	key: Schema.String,
	target_id: Schema.NullOr(Schema.String),
})

export const makeBacklinks = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: { readonly getCached: Caches["getCached"] }
) =>
	Effect.gen(function* () {
		const { eventRegistry, options, sql, table, migrationsTable } = config
		const { getCached } = deps

		// ================================================================
		// Backlink migrations (EventRegistry.addBacklink)
		// ================================================================
		// Events stored before a backlink was added get it at read time,
		// derived from their causal past only. Derived rows are materialised
		// in the side table so other services, later boots and SQL consumers
		// reuse them; the events table is never touched.
		/**
		 * The side table's reads, batched: the events whose derivations are
		 * read together (a read's concurrent `apply`s) are one statement, not
		 * one each. No rows for an event means "derive" (`NoSuchElementError`).
		 */
		const loadMigrated = SqlResolver.grouped({
			Request: Schema.String,
			RequestGroupKey: (eventId) => eventId,
			Result: MigratedRow,
			ResultGroupKey: (row) => row.event_id,
			execute: (eventIds) =>
				sql.unsafe<Record<string, unknown>>(
					`SELECT event_id, key, target_id FROM ${quoteIdentifier(migrationsTable)}
						 WHERE event_id = ANY($1::text[])`,
					[eventIds]
				).withoutTransform,
		}).pipe(RequestResolver.batchN(BATCHED_LOOKUP_MAX_IDS))
		/** The side table's writes, batched: one multi-row insert per batch. */
		const saveMigrated = SqlResolver.void({
			Request: MigratedRow.pipe(Schema.fieldsAssign({ tag: Schema.String })),
			execute: (rows) =>
				sql`
						INSERT INTO ${sql(migrationsTable)}
						${sql.insert(rows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>)}
						ON CONFLICT (event_id, key) DO NOTHING
					`.withoutTransform,
		}).pipe(RequestResolver.batchN(BATCHED_LOOKUP_MAX_IDS))
		const migrator = yield* makeBacklinkMigrator(eventRegistry, {
			// The cache holds stored (raw) nodes; the migrator migrates ancestors.
			fetchRaw: (id) =>
				getCached(id).pipe(
					Effect.map(([node]) => node),
					Effect.mapError((e) => (e._tag === "EventNotFoundError" ? e : storageError(e)))
				),
			cacheCapacity: options?.backlinkMigrationCacheCapacity,
			materialisation: {
				// A failed read (e.g. the owner hasn't created the table yet) only
				// costs a re-derivation, which is deterministic: debug, not a warning.
				load: (eventId) =>
					SqlResolver.request(eventId, loadMigrated).pipe(
						Effect.map((rows) =>
							HashMap.fromIterable(
								rows.map((row) => [row.key, Option.fromNullishOr(row.target_id)] as const)
							)
						),
						Effect.catch((e) =>
							e._tag === "NoSuchElementError"
								? // No rows: nothing materialised for this event, derive it.
									Effect.succeed(HashMap.empty<string, Option.Option<string>>())
								: Effect.logDebug(
										`backlink migration: could not read ${migrationsTable}; deriving`,
										e
									).pipe(Effect.as(HashMap.empty<string, Option.Option<string>>()))
						)
					),
				// Only the owner writes the side table; readers (projectors,
				// gql-api) hold SELECT only and just derive what isn't there.
				save: (eventId, tag, migrated) =>
					!(options?.migrate ?? true)
						? Effect.void
						: Effect.forEach(
								[...HashMap.entries(migrated)],
								([key, target]) =>
									SqlResolver.request(
										{ event_id: eventId, key, tag, target_id: Option.getOrNull(target) },
										saveMigrated
									),
								{ concurrency: "unbounded", discard: true }
							).pipe(Effect.mapError(storageError)),
			},
		})

		/** getById with added backlinks migrated (and materialised). */
		const getByIdMigrated = (id: string) =>
			getCached(id).pipe(
				Effect.map(([node]) => node),
				Effect.mapError((e) => (e._tag === "EventNotFoundError" ? e : storageError(e))),
				Effect.flatMap(migrator.apply)
			)

		/** Stored events as rule checking reads them: added backlinks derived. */
		const commutativityReader: CommutativityReader<EventNotFoundError | PersistedStorageError> = {
			node: (id) =>
				Effect.all([
					getByIdMigrated(id),
					sql<{ backlink_paths: Record<string, unknown> | null }>`
								SELECT backlink_paths FROM ${sql(table)} WHERE id = ${id}
							`.withoutTransform.pipe(Effect.mapError(storageError)),
				]).pipe(
					Effect.map(([node, rows]) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.parents),
						backlinkPaths: rows[0]?.backlink_paths ?? {},
						ancestorClosure: node.ancestors,
					}))
				),
			withTag: (ids, tag) =>
				ids.length === 0
					? Effect.succeed([])
					: sql<{ id: string }>`
									SELECT id FROM ${sql(table)} WHERE tag = ${tag} AND id IN ${sql.in(ids)}
								`.withoutTransform.pipe(
							Effect.map((rows) => rows.map((row) => row.id)),
							Effect.mapError(storageError)
						),
		}

		/**
		 * Derive and materialise the added backlinks of freshly written events
		 * that lack them (an older build's events arriving by sync, or a writer
		 * omitting an optional added key). Best effort: reads derive them anyway.
		 */
		const materialiseMigrations = (ids: ReadonlyArray<string>) =>
			Effect.forEach(ids, getByIdMigrated, { discard: true }).pipe(
				Effect.catchCause((cause) =>
					Effect.logWarning(
						"backlink migration: could not materialise new events; reads will derive them",
						cause
					)
				)
			)

		return { migrator, getByIdMigrated, commutativityReader, materialiseMigrations }
	})

/** A store's {@link makeBacklinks}. */
export type Backlinks<Reg extends SealedEventRegistry> = Effect.Success<ReturnType<typeof makeBacklinks<Reg>>>

/** The backlink-migration backfill, run (or forked) as the store starts. */
export const runBacklinkBackfill = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly schemaMetaTable: string
		readonly getByIdMigrated: Backlinks<Reg>["getByIdMigrated"]
	}
) => {
	const { eventRegistry, sql, table, live, runBacklinkBackfill: runBackfill } = config
	const { schemaMetaTable, getByIdMigrated } = deps

	// ================================================================
	// Backlink-migration backfill
	// ================================================================
	// Owner services materialise every pre-existing event's added
	// backlinks once, in the background, so SQL consumers of the side
	// table / view see them without waiting for a read. Resumable: the
	// last sequence number processed per (tag, migrated keys) is kept in
	// the schema-meta table, so a new migration on a tag starts over for
	// that tag only. Events arriving later are covered by the append /
	// replicate hooks and, failing those, by the next boot.
	const backfillBatchSize = 500
	const backfillTag = (tag: string) =>
		Effect.gen(function* () {
			const keys = backlinkMigrationsOf(eventRegistry, tag).map((spec) => spec.key)
			const watermarkKey = `backlink_migrations:${tag}:${keys.join(",")}`
			const start = yield* sql<{ value: string }>`
						SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${watermarkKey}
					`.withoutTransform.pipe(
				Effect.map((rows) =>
					Option.match(Arr.head(rows), {
						onNone: () => 0,
						onSome: (row) => Number(row.value),
					})
				)
			)
			const lacksAnyKey = keys
				.map((key) => sql`NOT jsonb_exists(backlinks, ${key})`)
				.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)
			const step = (
				after: number
			): Effect.Effect<
				number,
				SqlError.SqlError | PersistedStorageError | EventNotFoundError
			> =>
				Effect.gen(function* () {
					const rows = yield* sql<{
						id: string
						sequence_number: string | number
					}>`
								SELECT id, sequence_number FROM ${sql(table)}
								WHERE tag = ${tag} AND sequence_number > ${after}
								  AND (${lacksAnyKey})
								ORDER BY sequence_number ASC
								LIMIT ${backfillBatchSize}
							`.withoutTransform
					if (rows.length === 0) return after
					yield* Effect.forEach(rows, (row) => getByIdMigrated(row.id), {
						concurrency: 4,
						discard: true,
					})
					const next = Number(rows[rows.length - 1].sequence_number)
					yield* sql`
								INSERT INTO ${sql(schemaMetaTable)} (key, value)
								VALUES (${watermarkKey}, ${String(next)})
								ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
							`.withoutTransform
					return rows.length < backfillBatchSize ? next : yield* step(next)
				})
			const end = yield* step(start)
			yield* Effect.logInfo(
				`backlink migration backfill: ${tag} [${keys.join(", ")}] up to sequence ${end}`
			)
		}).pipe(
			Effect.withSpan("graph_eventstore.backlink_migration_backfill", {
				attributes: { "event.tag": tag },
			})
		)
	const migratedTags = Object.keys(eventRegistry.events).filter(
		(tag) => backlinkMigrationsOf(eventRegistry, tag).length > 0
	)
	const backfill = Effect.forEach(migratedTags, backfillTag, { discard: true }).pipe(
		Effect.catchCause((cause) =>
			Effect.logWarning(
				"backlink migration backfill stopped; it resumes on the next boot and reads derive meanwhile",
				cause
			)
		)
	)
	// In the background with the live machinery; without it (the deploy step) to the end, here.
	return (
		live ? Effect.asVoid(Effect.forkScoped(backfill, { startImmediately: true })) : backfill
	).pipe(Effect.when(Effect.sync(() => migratedTags.length > 0 && runBackfill)))
}
