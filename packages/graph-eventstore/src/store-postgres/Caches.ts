/** The Postgres store's caches: stored events (batched misses) and append's parent metadata. */
import { PgClient } from "@effect/sql-pg"
import { Cache, Context, Duration, Effect, Exit, Result, Metric, Option, RequestResolver } from "effect"
import * as Schema from "effect/Schema"
import type { Position } from "../Position.js"
import { EventNotFoundError } from "../StoreErrors.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { StoredEvent } from "../Event.js"
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlResolver from "effect/sql/SqlResolver"
import type * as SqlError from "effect/sql/SqlError"
import { quoteIdentifier } from "./Schema.js"
import { EntrySql, toStoredEvent } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"

/** Ids read by one statement of the batched cache lookup. */
export const BATCHED_LOOKUP_MAX_IDS = 1000

/** How long the event cache keeps an event it read. A failed read is not kept. */
const EVENT_CACHE_TIME_TO_LIVE = Duration.minutes(5)

/**
 * The store's event cache and its batched read.
 *
 * A miss is read by `SqlResolver.findById`: the misses requested together (a
 * step's concurrent handlers, a lookup resolver's batch) are one `id = ANY($1)`
 * per {@link BATCHED_LOOKUP_MAX_IDS} ids instead of one statement each
 * (2026-11-06: 2.47 M single-id reads in production's replay, one per
 * backlinked parent a handler fetched). `SqlResolver` keys its batches by the
 * requests' transaction, so a lookup inside a transaction runs on that
 * transaction's connection and never shares a batch with a caller outside it
 * or in another transaction. Rows are decoded per entry: an id not stored fails
 * as `EventNotFoundError`, a row that does not decode dies for that entry only.
 */
const makeCachedLookup = <Reg extends SealedEventRegistry>(
	registry: Reg,
	sql: PgClient.PgClient,
	table: string,
	positionOf: (seq: number) => Position,
	cacheMissesTotal: Metric.Counter<number>
) =>
	Effect.gen(function* () {
		const resolver = SqlResolver.findById({
			Id: Schema.String,
			// Decoded per entry below, so one bad row fails only its own request.
			Result: Schema.Unknown,
			ResultId: (_, row: Record<string, unknown>) => String(row["id"]),
			execute: (ids) =>
				sql.unsafe<Record<string, unknown>>(
					`SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev
					 FROM ${quoteIdentifier(table)} WHERE id = ANY($1::text[])`,
					[ids]
				).withoutTransform,
		}).pipe(RequestResolver.batchN(BATCHED_LOOKUP_MAX_IDS))

		/** A miss: counted, then read with the misses requested alongside it (in the caller's transaction, if any). */
		const lookup = (
			id: string
		): Effect.Effect<StoredEvent<SealedEventRegistry, string>, SqlError.SqlError | EventNotFoundError> =>
			Metric.update(cacheMissesTotal, 1).pipe(
				Effect.andThen(SqlResolver.request(id, resolver)),
				Effect.catchTags({
					NoSuchElementError: () =>
						Effect.logWarning("Event not found in database", { id }).pipe(
							Effect.andThen(Effect.fail(new EventNotFoundError({ id })))
						),
					// `Schema.String` ids and `Schema.Unknown` rows: cannot fail.
					SchemaError: (e) => Effect.die(e),
				}),
				Effect.flatMap((row) =>
					Effect.sync(() => toStoredEvent(registry, Schema.decodeUnknownSync(EntrySql)(row), positionOf))
				),
				Effect.withSpan("graph_eventstore.cache_lookup", { attributes: { "cache.key": id } })
			)

		const cache = yield* Cache.makeWith(lookup, {
			capacity: 10_000,
			// A failure is not kept: an id not stored yet may be stored a moment later.
			timeToLive: (exit) => (Exit.isSuccess(exit) ? EVENT_CACHE_TIME_TO_LIVE : Duration.zero),
		})

		/** Whether the caller is inside a transaction of `sql` that has not ended. */
		const inLiveTransaction = Effect.flatMap(
			Effect.serviceOption(sql.transactionService),
			Option.match({
				onNone: () => Effect.succeed(false),
				onSome: (transaction) =>
					Effect.map(
						Effect.result(SqlClient.activeTransactionConnection(transaction)),
						Result.isSuccess
					),
			})
		)

		/**
		 * A cached event, and whether it was a hit. A miss inside a live
		 * transaction is read on the transaction's connection, so it sees the
		 * transaction's own events, and is not cached: the transaction may still
		 * roll back. A miss outside one goes through the cache with no
		 * transaction in its context: the cache runs a lookup in its first
		 * caller's context, and a caller in a transaction that ends (rolled back,
		 * interrupted) would otherwise fail every caller waiting on that id with
		 * "the transaction has already ended".
		 */
		const get = (
			id: string
		): Effect.Effect<
			readonly [StoredEvent<SealedEventRegistry, string>, hit: boolean],
			SqlError.SqlError | EventNotFoundError
		> =>
			Effect.flatMap(
				Cache.getOption(cache, id),
				Option.match({
					onSome: (node) => Effect.succeed([node, true] as readonly [typeof node, boolean]),
					onNone: () =>
						Effect.flatMap(inLiveTransaction, (inTransaction) =>
							(inTransaction
								? lookup(id)
								: Cache.get(cache, id).pipe(
										Effect.updateContext((context: Context.Context<never>) =>
											Context.omit(sql.transactionService)(context)
										)
									)
							).pipe(Effect.map((node) => [node, false] as readonly [typeof node, boolean]))
						),
				})
			)

		return { cache, get }
	})

/** What append reads of an external parent: its tag, ancestor closure and backlink paths. */
export interface ParentMeta {
	readonly tag: string
	readonly flatIds: ReadonlyArray<string>
	readonly backlinkPaths: Record<string, unknown>
}

/** Parent metadata entries kept per store client (a few hundred bytes each). */
const PARENT_META_CACHE_CAPACITY = 50_000

/** The store's two caches, built in this order. */
export const makeCaches = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: { readonly eventPosition: (seq: number) => Position }
) =>
	Effect.gen(function* () {
		const { eventRegistry, sql, table, cacheMissesTotal } = config
		const { eventPosition } = deps

		// Parent metadata for append's external-parent lookup (id → tag,
		// flat_ids, backlink_paths). An event never changes once written, so
		// an entry is never stale and needs no TTL; a miss falls through to
		// the SELECT. Filled only with rows append read from the table, after
		// its transaction committed — never a chain's own new events, never a
		// row a rolled-back transaction could have seen. Read with getOption
		// and filled with set; the lookup is never called.
		const parentMetaCache = yield* Cache.make<string, ParentMeta>({
			capacity: PARENT_META_CACHE_CAPACITY,
			timeToLive: Duration.infinity,
			lookup: (id) => Effect.die(new Error(`parent meta cache: no lookup (${id})`)),
		})
		const rememberParents = (rows: ReadonlyArray<readonly [string, ParentMeta]>) =>
			Effect.forEach(rows, ([id, meta]) => Cache.set(parentMetaCache, id, meta), {
				discard: true,
			})

		// Create the cache once when the store is initialized
		const { cache, get: getCached } = yield* makeCachedLookup(
			eventRegistry,
			sql,
			table,
			eventPosition,
			cacheMissesTotal
		)

		return { parentMetaCache, rememberParents, cache, getCached }
	})

/** A store's {@link makeCaches}. */
export type Caches = Effect.Success<ReturnType<typeof makeCaches<SealedEventRegistry>>>
