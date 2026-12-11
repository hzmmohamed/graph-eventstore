/**
 * What every part of a SQLite store reads: its client, table, option
 * defaults, its in-process notifications, and its metrics. Built once per store.
 */
import * as SqlClient from "effect/sql/SqlClient"
import { resolveLocalOnlyTags } from "../LocalOnly.js"
import { Effect, Metric, PubSub, Ref } from "effect"
import { placeholders } from "./FilterSql.js"
import type { SqlWithParams } from "./FilterSql.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { SqliteStoreOptions } from "./Options.js"
import { SQLITE_MAX_BOUND_PARAMETERS } from "./Schema.js"

// In-memory PubSub for subscribe support.
			// Mirrors the Postgres LISTEN/NOTIFY pattern but entirely in-process.
			// Published after the writing transaction commits, for rows it inserted.
export type NotifyPayload = {
	readonly id: string
	readonly tag: string
	readonly sequence_number: number
}

// Track active subscriptions for debug logging on append.
// Each subscription registers its filter tags; on append we
// count how many subscriptions each event's tag matches.
export type ActiveSubscription = {
	readonly id: number
	readonly filterTags: ReadonlyArray<string>
}

export const makeConfig = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: SqliteStoreOptions
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const table = options?.tableName ?? "events"

		/**
		 * Kept here, never sent: see {@link LocalOnlyOptions}. As a SQL
		 * predicate over `tag` (`0`, false, when there are none), its tags
		 * bound.
		 */
		const localOnly = yield* resolveLocalOnlyTags(eventRegistry, options)
		const isLocalOnly: SqlWithParams =
			localOnly.size === 0
				? { sql: "0", params: [] }
				: { sql: `tag IN (${placeholders([...localOnly])})`, params: [...localOnly] }

		const maxBound = Math.max(1, options?.maxBoundParameters ?? SQLITE_MAX_BOUND_PARAMETERS)

		const notificationPubSub = yield* PubSub.unbounded<NotifyPayload>()

		const activeSubscriptionsRef = yield* Ref.make<ReadonlyArray<ActiveSubscription>>([])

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
		const cacheHitsTotal = Metric.counter("graph_eventstore_cache_hits_total", {
			description: "Total cache hits",
		})
		const cacheMissesTotal = Metric.counter("graph_eventstore_cache_misses_total", {
			description: "Total cache misses",
		})
		return {
			eventRegistry,
			options,
			sql,
			table,
			localOnly,
			isLocalOnly,
			maxBound,
			notificationPubSub,
			activeSubscriptionsRef,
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
export type SqliteStoreConfig<Reg extends SealedEventRegistry> = Effect.Success<ReturnType<typeof makeConfig<Reg>>>
