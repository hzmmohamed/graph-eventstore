/**
 * What every part of a Postgres store reads: its client, its table names, its
 * options with their defaults, and its metrics. Built once per store.
 */
import { PgClient } from "@effect/sql-pg"
import { resolveLocalOnlyTags } from "../LocalOnly.js"
import { Duration, Effect, Metric } from "effect"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { PostgresStoreOptions } from "./Options.js"

export const makeConfig = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: PostgresStoreOptions
) =>
	Effect.gen(function* () {
		const sql = yield* PgClient.PgClient
		/**
		 * The client without name transforms, for the statements `append`
		 * sends together with `sql.batch`: a batch compiles each statement
		 * with the client that built it, and `.withoutTransform` is not a
		 * statement a batch takes.
		 */
		const raw = sql.withoutTransforms()
		const table = options?.tableName ?? "events"
		const schema = options?.schema ?? "public"
		/** `schema` as a SQL string literal, for the DDL text below. */
		const schemaLiteral = `'${schema.replaceAll("'", "''")}'`
		/**
		 * Sidecar table holding mutable sync state so `table` itself stays
		 * strictly append-only (never UPDATEd): the event log is immutable,
		 * and its readers (projectors, replication) rely on that.
		 */
		const syncStatusTable = `${table}_sync_status`
		/** Whether {@link syncStatusTable} exists and is written: {@link PostgresStoreOptions.trackPending}. */
		const trackPending = options?.trackPending ?? false
		/**
		 * Kept here, never sent: see {@link LocalOnlyOptions}. Never enqueued
		 * in the sidecar, and filtered from its reads too, so a store that
		 * gains the option keeps no stale pending rows for those tags.
		 */
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)
		/**
		 * Backlinks derived by `EventRegistry.addBacklink` migrations, one row per
		 * (event, added key); `target_id` NULL records an optional backlink that
		 * migrated to absent. A SEPARATE table so `table` is never UPDATEd (it is
		 * append-only) and no DDL touches it. No foreign key either: an FK
		 * would add RI triggers to `table`. Orphans after a dev truncation are
		 * harmless — ids are content addresses, so a re-inserted event is the same
		 * event and derives the same row.
		 */
		const migrationsTable = `${table}_backlink_migrations`
		const payloadIndexes = options?.payloadIndexes ?? []
		const cycleInterval = Duration.fromInputUnsafe(options?.listenCycleInterval ?? "30 minutes")
		const livePollInterval = Duration.fromInputUnsafe(options?.livePollInterval ?? "5 seconds")
		const gapTimeout = Duration.fromInputUnsafe(options?.gapTimeout ?? "10 seconds")
		const stallWarnAfter = Duration.fromInputUnsafe(options?.stallWarnAfter ?? "2 minutes")
		const live = options?.live ?? true
		const onAppended = options?.onAppended
		// Without the live machinery, the schema step and the backfill run only when asked for.
		const runMigrate = live ? (options?.migrate ?? true) : options?.migrate === true
		const runBacklinkBackfill = live
			? (options?.migrate ?? true) && (options?.backfillBacklinkMigrations ?? true)
			: runMigrate && options?.backfillBacklinkMigrations === true

		// Metrics
		const appendsTotal = Metric.counter("graph_eventstore_appends_total", {
			description: "Total append operations",
		})
		const appendLatency = Metric.histogram("graph_eventstore_append_latency_ms", {
			boundaries: Metric.boundariesFromIterable([10, 50, 100, 500, 1000, 5000, 10000]),
			description: "Append operation latency in milliseconds",
		})
		const eventsAppendedTotal = Metric.counter("graph_eventstore_events_appended_total", {
			description: "Total events written to store",
		})
		const appendConflictsTotal = Metric.counter("graph_eventstore_append_conflicts_total", {
			description: "Total optimistic lock conflicts detected",
		})
		const queriesTotal = Metric.counter("graph_eventstore_queries_total", {
			description: "Total query operations",
		})
		// const queryLatency = Metric.histogram(
		// 	"graph_eventstore_query_latency_ms",
		// 	Metric.boundariesFromIterable([10, 50, 100, 500, 1000, 5000]),
		// 	"Query operation latency in milliseconds"
		// )
		const cacheHitsTotal = Metric.counter("graph_eventstore_cache_hits_total", {
			description: "Total cache hits",
		})
		const cacheMissesTotal = Metric.counter("graph_eventstore_cache_misses_total", {
			description: "Total cache misses",
		})
		// const ghostFetchesTotal = Metric.counter(
		// 	"graph_eventstore_ghost_fetches_total",
		// 	{
		// 		description: "Total ghost node fetch operations",
		// 	}
		// )
		// const ghostFetchLatency = Metric.histogram(
		// 	"graph_eventstore_ghost_fetch_latency_ms",
		// 	Metric.boundariesFromIterable([1, 5, 10, 50, 100, 500, 1000]),
		// 	"Ghost node fetch latency in milliseconds"
		// )

		return {
			eventRegistry,
			options,
			sql,
			raw,
			table,
			schema,
			schemaLiteral,
			syncStatusTable,
			trackPending,
			localOnly,
			migrationsTable,
			payloadIndexes,
			cycleInterval,
			livePollInterval,
			gapTimeout,
			stallWarnAfter,
			live,
			onAppended,
			runMigrate,
			runBacklinkBackfill,
			appendsTotal,
			appendLatency,
			eventsAppendedTotal,
			appendConflictsTotal,
			queriesTotal,
			cacheHitsTotal,
			cacheMissesTotal,
		}
	})

/** A store's {@link makeConfig}. */
export type PgStoreConfig<Reg extends SealedEventRegistry> = Effect.Success<ReturnType<typeof makeConfig<Reg>>>
