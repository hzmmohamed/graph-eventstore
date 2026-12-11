/** The SQLite store's event cache, and the backlink migrators that read through it. */
import * as SqlClient from "effect/sql/SqlClient"
import { Cache, DateTime, Duration, Effect, Exit, Metric } from "effect"
import * as Schema from "effect/Schema"
import type { Position } from "../Position.js"
import { makeBacklinkMigrator } from "../BacklinkMigration.js"
import { presentBacklinks } from "../AppendChecks.js"
import { EventNotFoundError, PersistedStorageError } from "../StoreErrors.js"
import type { CommutativityReader } from "../AppendChecks.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import { EntrySql, parseJsonFields, toStoredEvent } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"

/**
 * Creates the Cached Lookup logic for SQLite.
 */
const makeCachedLookup = <Reg extends SealedEventRegistry>(
	registry: Reg,
	sql: SqlClient.SqlClient,
	table: string,
	positionOf: (seq: number) => Position,
	cacheHitsTotal: Metric.Counter<number>,
	cacheMissesTotal: Metric.Counter<number>
) => {
	/** The stored event, uncached. */
	const fetchStored = (id: string) =>
		sql`
			SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev
			FROM ${sql(table)}
			WHERE id = ${id}
		`.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined
					? Effect.logWarning("Event not found in database", { id }).pipe(
							Effect.andThen(Effect.fail(new EventNotFoundError({ id })))
						)
					: Effect.sync(() =>
							toStoredEvent(
								registry,
								Schema.decodeUnknownSync(EntrySql)(
									parseJsonFields(rows[0] as Record<string, unknown>)
								),
								positionOf
							)
						)
			)
		)

	const lookup = Effect.fn("graph_eventstore.sqlite.cache_lookup")(function* (id: string) {
		yield* Effect.annotateCurrentSpan("cache.key", id)
		const startTime = yield* DateTime.now

		yield* Metric.update(cacheMissesTotal, 1)
		yield* Effect.logDebug("Cache miss, fetching from database", { id })

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "cache_lookup",
			"cache.operation": "miss",
		})

		const node = yield* fetchStored(id)
		const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

		yield* Effect.annotateCurrentSpan({
			"cache.fetch_duration_ms": durationMs,
			"cache.event_tag": node.tag,
		})

		yield* Effect.logDebug("Cache entry fetched from database", {
			id,
			tag: node.tag,
			durationMs,
		})

		return node
	})

	// A failed lookup is not kept: the event may be stored a moment later (B11).
	return Cache.makeWith(lookup, {
		capacity: 10_000,
		timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : Duration.zero),
	}).pipe(Effect.map((cache) => ({ cache, fetchStored })))
}

export const makeCaches = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: { readonly eventPosition: (seq: number) => Position }
) =>
	Effect.gen(function* () {
		const { eventRegistry, sql, table, cacheHitsTotal, cacheMissesTotal } = config
		const { eventPosition } = deps

		// Create the cache
		const { cache, fetchStored } = yield* makeCachedLookup(
			eventRegistry,
			sql,
			table,
			eventPosition,
			cacheHitsTotal,
			cacheMissesTotal
		)

		// Added backlinks (EventRegistry.addBacklink) are derived at read time
		// for events stored before them, from their causal past only, and
		// cached per event. The cache above holds the stored (raw) nodes.
		const migrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: (id) =>
				Cache.get(cache, id).pipe(
					Effect.mapError((e) =>
						e._tag === "EventNotFoundError" ? e : new PersistedStorageError({ cause: e })
					)
				),
		})

		// Rule checking runs inside append's transaction, which holds the only
		// connection; the cache's lookup would wait for it, so read uncached.
		const readUncached = (id: string) =>
			fetchStored(id).pipe(
				Effect.mapError((e) =>
					e._tag === "EventNotFoundError" ? e : new PersistedStorageError({ cause: e })
				)
			)
		const transactionMigrator = yield* makeBacklinkMigrator(eventRegistry, {
			fetchRaw: readUncached,
		})

		/** Stored events as rule checking reads them: added backlinks derived. */
		const commutativityReader: CommutativityReader<EventNotFoundError | PersistedStorageError> = {
			node: (id) =>
				readUncached(id).pipe(
					Effect.flatMap(transactionMigrator.apply),
					Effect.map((node) => ({
						id,
						tag: node.tag,
						backlinks: presentBacklinks(node.parents),
						backlinkPaths: {},
						ancestorClosure: node.ancestors,
					}))
				),
			withTag: (ids, tag) =>
				ids.length === 0
					? Effect.succeed([])
					: sql<{ id: string }>`
								SELECT id FROM ${sql(table)} WHERE tag = ${tag} AND id IN ${sql.in(ids)}
							`.pipe(
							Effect.map((rows) => rows.map((row) => String(row.id))),
							Effect.mapError((e) => new PersistedStorageError({ cause: e }))
						),
		}

		return { cache, migrator, transactionMigrator, commutativityReader }
	})

/** A store's {@link makeCaches}. */
export type Caches<Reg extends SealedEventRegistry> = Effect.Success<ReturnType<typeof makeCaches<Reg>>>
