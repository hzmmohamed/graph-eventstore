import * as SqlClient from "effect/sql/SqlClient"
import type { LocalTagStats } from "./SyncPorts.js"
import { selectPendingChains } from "./PendingChains.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"
import { resolveLocalOnlyTags } from "./LocalOnly.js"
import { refusalOf } from "./EventDeletion.js"
import type { EventDeletionRefused } from "./GraphEventStoreClient.js"
import {
	Cache,
	Chunk,
	DateTime,
	Duration,
	Effect,
	Exit,
	Layer,
	Metric,
	Option,
	PubSub,
	Ref,
	Scope,
	Stream,
} from "effect"
import * as Schema from "effect/Schema"
import { compileFragment, introspectSchema, jsonLogicToSqliteWhere } from "json-logic-effect"

import { seqCursorFor, sequenceStart } from "./Cursor.js"
import { hashDdl } from "./DdlHash.js"
import {
	ensureMetaTable,
	ID_FORMAT_VERSION,
	knownLayoutVersion,
	type MigrationStep,
	runMigrations,
	StoreLayoutTooNew,
} from "./Migrations.js"
import { filterMatcher } from "./FilterMatch.js"
import { decodeFailureOf } from "./ChainDecodeFailure.js"
import { ChainExecutionError, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import { makeBacklinkMigrator } from "./BacklinkMigration.js"
import { enforceCommutativity, ensureEmittable, presentBacklinks } from "./AppendChecks.js"
import { backlinkTagMismatch, EventTagSchema } from "./EventRegistry.js"
import { EventIdSchema, hashEvent } from "./EventHash.js"
import {
	ContentAddressMismatch,
	EventNotFoundError,
	InvalidBacklinkTag,
	MissingCausalParent,
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	OptimisticLockError,
	PersistedStorageError,
	projectLayer,
} from "./GraphEventStoreClient.js"
import { makeUuid7s } from "./Uuid7.js"
import {
	buildEncodedEventNode,
	buildLiveEventNode as buildLiveEventNodeShared,
} from "./LiveEventNodeBuilder.js"
import {
	type FilterExpr,
	type LineageEventFilter,
	pinnedFilters,
	type TagsOfFilter,
} from "./LineageEventFilter.js"
import { leavesOf, lineageIds, unionLeaves } from "./FilterLeaves.js"
import { Fetcher } from "./SyncPorts.js"

import type { SubscribeOptions } from "./Cursor.js"
import type { CommutativityReader } from "./AppendChecks.js"
import type { DraftEventChain } from "./DraftEventChain.js"
import type { EventChain, PersistedEvent } from "./EventChain.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type {
	AppendResult,
	GraphStoreError,
	SequenceNumber,
} from "./GraphEventStoreClient.js"
import type { ReplicationResult } from "./SyncPorts.js"
import type { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import type { FetchEventResponse } from "./SyncPorts.js"
import type * as SqlError from "effect/sql/SqlError"
import type { Context } from "effect"

const EntrySql = Schema.Struct({
	id: EventIdSchema, // content-addressed event id
	tag: EventTagSchema, // Event Tag
	payload: Schema.Any, // JSON payload (stored as TEXT in SQLite)
	backlinks: Schema.Record(Schema.String, EventIdSchema), // JSON Record<string, EventId>
	flat_ids: Schema.Array(EventIdSchema), // JSON Array of ancestor ids
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	synced_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number]),
	is_replicated: Schema.Union([Schema.NumberFromString, Schema.Number]).pipe(
		Schema.withDecodingDefaultType(Effect.succeed(0))
	),
	is_synced: Schema.Union([Schema.NumberFromString, Schema.Number]).pipe(
		Schema.withDecodingDefaultType(Effect.succeed(0))
	),
})

const decodeEntry = Schema.decodeUnknownEffect(EntrySql)

/**
 * Row shapes for the three `sql.unsafe` queries below that read only a few
 * columns rather than the full `EntrySql` set — each decoded once instead of
 * read through individual `row as any` + per-field casts. SQLite returns
 * every JSON column as TEXT, same as `EntrySql`'s `payload`/`backlinks`, so
 * each JSON column decodes via `Schema.fromJsonString`.
 */
const ReplicateRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: EventTagSchema,
	payload: Schema.fromJsonString(Schema.Unknown),
	backlinks: Schema.fromJsonString(Schema.Record(Schema.String, EventIdSchema)),
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
})
const decodeReplicateRow = Schema.decodeUnknownSync(ReplicateRowSql)

/**
 * `flat_ids` is read back already-parsed by some test doubles, TEXT by the
 * real driver — same tolerance `EntrySql`'s own callers apply via
 * `parseJsonFields`. `tag` rides along so `append`'s one batched external-
 * parent read also answers the backlink-tag check (2026-11-08 incident) —
 * no second query.
 */
const FlatIdsRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: Schema.String,
	flat_ids: Schema.Union([
		Schema.fromJsonString(Schema.Array(EventIdSchema)),
		Schema.Array(EventIdSchema),
	]),
})
const decodeFlatIdsRow = Schema.decodeUnknownSync(FlatIdsRowSql)

const SeqRowSql = Schema.Struct({
	id: EventIdSchema,
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number]),
})
const decodeSeqRow = Schema.decodeUnknownSync(SeqRowSql)

/**
 * A SQL text fragment paired with the bind values its `?` placeholders
 * refer to, in order. SQLite's `?` placeholder carries no fixed numbering
 * (unlike Postgres' `$1, $2, ...`), so joining several of these is just
 * string-joining the `sql` halves and concatenating the `params` arrays in
 * the same order — no renumbering needed.
 */
type SqlWithParams = {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | boolean | null>
}

const EMPTY_SQL: SqlWithParams = { sql: "1=1", params: [] }

function joinSqlWithParams(parts: ReadonlyArray<SqlWithParams>, separator: string): SqlWithParams {
	if (parts.length === 0) return EMPTY_SQL
	return {
		sql: parts.map((p) => p.sql).join(separator),
		params: parts.flatMap((p) => p.params),
	}
}

/** `?, ?, …` for each value, bound in order. */
const placeholders = (values: ReadonlyArray<unknown>): string => values.map(() => "?").join(", ")

/** Every condition, AND-ed and parenthesised; `1=1` for none. */
const andAll = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => {
	const joined = joinSqlWithParams(parts, " AND ")
	return { sql: `(${joined.sql})`, params: joined.params }
}

/** `xs` in consecutive slices of at most `size` (at least one per slice). */
const chunksOf = <A>(xs: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
	const step = Math.max(1, Math.floor(size))
	const out: Array<ReadonlyArray<A>> = []
	for (let i = 0; i < xs.length; i += step) out.push(xs.slice(i, i + step))
	return out
}

/**
 * SQLite's default bound-parameter limit (`SQLITE_MAX_VARIABLE_NUMBER`, 32,766
 * since 3.32). A Cloudflare Durable Object allows 100.
 */
export const SQLITE_MAX_BOUND_PARAMETERS = 32_766

/** The meta-table key of the last sequence number handed out (layout 2). */
const SEQUENCE_KEY = "last_sequence_number"

/** The baseline's indexes, renamed `<table>_<index>` by layout 3. */
const INDEXED_COLUMNS: ReadonlyArray<{ readonly index: string; readonly column: string }> = [
	{ index: "idx_tag", column: "tag" },
	{ index: "idx_synced_at", column: "synced_at" },
	{ index: "idx_sequence", column: "sequence_number" },
	{ index: "idx_is_replicated", column: "is_replicated" },
	{ index: "idx_is_synced", column: "is_synced" },
]

/**
 * SQLite stores JSON as TEXT. This helper parses JSON fields from raw rows.
 */
const parseJsonFields = (row: Record<string, unknown>): Record<string, unknown> => {
	const result = { ...row }

	// Parse JSON text fields
	if (typeof result.payload === "string") {
		result.payload = JSON.parse(result.payload)
	}
	if (typeof result.backlinks === "string") {
		result.backlinks = JSON.parse(result.backlinks)
	}
	if (typeof result.flat_ids === "string") {
		result.flat_ids = JSON.parse(result.flat_ids)
	}

	return result
}

/**
 * Creates the Cached Lookup logic for SQLite.
 */
const makeCachedLookup = <Reg extends SealedEventRegistry>(
	registry: Reg,
	sql: SqlClient.SqlClient,
	table: string,
	cacheHitsTotal: Metric.Counter<number>,
	cacheMissesTotal: Metric.Counter<number>
) => {
	/** The stored event, uncached. */
	const fetchStored = (id: string) =>
		sql`
			SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
			FROM ${sql(table)}
			WHERE id = ${id}
		`.pipe(
			Effect.flatMap((rows) =>
				rows[0] === undefined
					? Effect.logWarning("Event not found in database", { id }).pipe(
							Effect.andThen(Effect.fail(new EventNotFoundError({ id })))
						)
					: Effect.succeed(
							toLiveEventNode(
								registry,
								Schema.decodeUnknownSync(EntrySql)(
									parseJsonFields(rows[0] as Record<string, unknown>)
								)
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

// JSONLogic→SQL conversion (`jsonLogicToSqliteWhere`) now lives in
// json-logic-effect, shared with the Postgres client's translator: it
// validates every field path against the event's introspected payload
// schema and returns a `Fragment` whose field paths and literal values are
// all bound parameters, never text spliced into the query. This file
// compiles that Fragment to `(sql, params)` via `compileFragment` and
// threads the params through to the final `sql.unsafe(text, params)` call
// (SQLite's `?` placeholder has no numbering, so params from multiple
// compiled fragments can simply be concatenated in the order their SQL
// text appears).

export interface SqliteStoreOptions extends LocalOnlyOptions {
	readonly tableName?: string
	/**
	 * The most parameters one statement binds; inserts and id lookups are
	 * chunked to stay under it. Default {@link SQLITE_MAX_BOUND_PARAMETERS};
	 * a Cloudflare Durable Object needs 100.
	 */
	readonly maxBoundParameters?: number
}

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: SqliteStoreOptions
): Effect.Effect<
	Context.Service.Shape<typeof EventStore>,
	SqlError.SqlError | StoreLayoutTooNew,
	SqlClient.SqlClient
> =>
	Effect.withSpan("graph_eventstore.sqlite.client.make", { root: true })(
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

			// In-memory PubSub for subscribe support.
			// Mirrors the Postgres LISTEN/NOTIFY pattern but entirely in-process.
			// Published after the writing transaction commits, for rows it inserted.
			type NotifyPayload = {
				readonly id: string
				readonly tag: string
				readonly sequence_number: number
			}
			const notificationPubSub = yield* PubSub.unbounded<NotifyPayload>()

			// Track active subscriptions for debug logging on append.
			// Each subscription registers its filter tags; on append we
			// count how many subscriptions each event's tag matches.
			type ActiveSubscription = {
				readonly id: number
				readonly filterTags: ReadonlyArray<string>
			}
			let nextSubId = 0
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

			// ================================================================
			// Schema migration: numbered steps over a layout record (MG01)
			// ================================================================
			// As in the Postgres client: the layout record lives in a sidecar
			// meta table, the steady-state boot path is one SELECT of the layout
			// version, and a step runs only when the recorded layout is older
			// than the steps below (`Migrations.ts`).
			//
			// Note: SQLite stores JSON as TEXT and doesn't have GIN indexes.
			// sequence_number is managed manually since SQLite AUTOINCREMENT only
			// works on INTEGER PRIMARY KEY.
			const schemaMetaTable = `${table}_schema_meta`

			const migrationDdl: ReadonlyArray<{
				readonly span: string
				readonly statement: string
			}> = [
				{
					span: "create_table",
					statement: `
						CREATE TABLE IF NOT EXISTS ${table} (
							id TEXT PRIMARY KEY,
							sequence_number INTEGER NOT NULL,
							tag TEXT NOT NULL,
							payload TEXT NOT NULL,
							backlinks TEXT NOT NULL,
							flat_ids TEXT NOT NULL,
							occurred_at TEXT NOT NULL,
							persisted_at TEXT NOT NULL,
							synced_at TEXT NOT NULL,
							is_replicated INTEGER NOT NULL DEFAULT 0,
							is_synced INTEGER NOT NULL DEFAULT 0
						)`,
				},
				{
					span: "create_index_tag",
					statement: `CREATE INDEX IF NOT EXISTS idx_tag ON ${table} (tag)`,
				},
				{
					span: "create_index_synced_at",
					statement: `CREATE INDEX IF NOT EXISTS idx_synced_at ON ${table} (synced_at)`,
				},
				{
					span: "create_index_sequence",
					statement: `CREATE INDEX IF NOT EXISTS idx_sequence ON ${table} (sequence_number)`,
				},
				{
					span: "create_index_is_replicated",
					statement: `CREATE INDEX IF NOT EXISTS idx_is_replicated ON ${table} (is_replicated)`,
				},
				{
					span: "create_index_is_synced",
					statement: `CREATE INDEX IF NOT EXISTS idx_is_synced ON ${table} (is_synced)`,
				},
			]

			/**
			 * The hash of the DDL above as the last hash-gated build stored it
			 * (`ddl_hash`): a store that has it needs no statement to reach layout
			 * 1. The DDL above is frozen as the baseline; a later change to the
			 * table is a new numbered step, never an edit to it.
			 */
			const baselineDdlHash = hashDdl(migrationDdl.map((d) => d.statement))

			/**
			 * The numbered steps of this store's layout (MG01), each run once in a
			 * transaction of its own and recorded in `schemaMetaTable`
			 * (`Migrations.ts`).
			 */
			const migrationSteps: ReadonlyArray<MigrationStep> = [
				{
					// Layout 1, the baseline: the DDL above, or nothing for a store a
					// hash-gated build left at today's hash (no data change).
					id: 1,
					name: "baseline",
					run: Effect.gen(function* () {
						const stored = yield* sql`
							SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'ddl_hash'
						`.pipe(Effect.map((rows) => rows[0]?.value as string | undefined))
						if (stored === baselineDdlHash) return
						yield* Effect.forEach(
							migrationDdl,
							({ span, statement }) =>
								sql.unsafe(statement).pipe(
									Effect.withSpan(`graph_eventstore.sqlite.init.${span}`, {
										attributes: { "db.table": table },
									})
								),
							{ discard: true }
						)
					}),
				},
				{
					// Layout 2: sequence numbers come from a counter, so a deleted
					// number is never handed out again (B11). Seeded from the rows.
					id: 2,
					name: "sequence_counter",
					run: sql`
						INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value)
						SELECT ${SEQUENCE_KEY}, CAST(COALESCE(MAX(sequence_number), 0) AS TEXT) FROM ${sql(table)}
					`.pipe(Effect.asVoid),
				},
				{
					// Layout 3: index names carry the table's name, so a second
					// table in the database gets its own (B6). Only the indexes
					// on this table are dropped: another table may own `idx_tag`.
					id: 3,
					name: "per_table_index_names",
					run: Effect.forEach(
						INDEXED_COLUMNS,
						({ index, column }) =>
							Effect.gen(function* () {
								const old = yield* sql`
									SELECT name FROM sqlite_master
									WHERE type = 'index' AND name = ${index} AND tbl_name = ${table}
								`
								if (old.length > 0) yield* sql`DROP INDEX ${sql(index)}`
								yield* sql`CREATE INDEX IF NOT EXISTS ${sql(`${table}_${index}`)} ON ${sql(table)} (${sql(column)})`
							}),
						{ discard: true }
					),
				},
			]
			const knownLayout = knownLayoutVersion(migrationSteps)

			yield* ensureMetaTable(sql, schemaMetaTable).pipe(
				Effect.withSpan("graph_eventstore.sqlite.init.create_schema_meta_table", {
					attributes: { "db.table": schemaMetaTable },
				})
			)

			yield* sql`INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`
			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.pipe(
					Effect.map((rows) => String(rows[0]?.value))
				)

			// SQLite's transactions begin IMMEDIATE: a step's transaction is its lock.
			yield* runMigrations(sql, {
				table,
				metaTable: schemaMetaTable,
				steps: migrationSteps,
				lock: Effect.void,
			}).pipe(
				Effect.withSpan("graph_eventstore.sqlite.init.migrate_schema", {
					attributes: { "db.table": table, "db.layout_version": knownLayout },
				})
			)

			/**
			 * One filter's `ids` as a condition: `id IN (…)`, none for a filter
			 * without ids, `0` for empty ids (no event). Every id is bound.
			 */
			const idsTerm = (ids: ReadonlyArray<string> | undefined): ReadonlyArray<SqlWithParams> =>
				ids === undefined
					? []
					: ids.length === 0
						? [{ sql: "0", params: [] }]
						: [{ sql: `id IN (${placeholders(ids)})`, params: ids }]

			const tagIs = (tag: string): SqlWithParams => ({ sql: "tag = ?", params: [tag] })

			/** Some conditions, OR-ed and parenthesised. */
			const anyOf = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => {
				const joined = joinSqlWithParams(parts, " OR ")
				return { sql: `(${joined.sql})`, params: joined.params }
			}

			/** The `ids` of several filters, OR-ed per filter (as the windows are). */
			const idsCondition = (
				filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
			): ReadonlyArray<SqlWithParams> =>
				filters.some((f) => f.ids !== undefined)
					? [anyOf(filters.map((f) => andAll([tagIs(f.eventTag), ...idsTerm(f.ids)])))]
					: []

			/**
			 * Lineage: every required ancestor is in the row's `flat_ids` JSON
			 * array, each id bound.
			 */
			const ancestorsCondition = (ancestors: ReadonlyArray<string>): ReadonlyArray<SqlWithParams> =>
				ancestors.length === 0
					? []
					: [
							andAll(
								ancestors.map((id) => ({
									sql: "EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = ?)",
									params: [id],
								}))
							),
						]

			const sequenceBounds = (from?: number, to?: number): ReadonlyArray<SqlWithParams> => [
				...(from === undefined ? [] : [{ sql: "sequence_number >= ?", params: [from] }]),
				...(to === undefined ? [] : [{ sql: "sequence_number <= ?", params: [to] }]),
			]

			const payloadCondition = (
				filter: LineageEventFilter<SealedEventRegistry, string>
			): SqlWithParams =>
				compileFragment(
					jsonLogicToSqliteWhere(
						filter.payloadPredicate,
						introspectSchema(eventRegistry["events"][filter.eventTag]["payload"]),
						"payload"
					),
					"sqlite"
				)

			const buildSingleFilterCondition = <R extends Reg, T extends keyof R["events"] & string>(
				filter: LineageEventFilter<R, T>,
				options: {
					minSequenceNumber?: number
					maxSequence?: number
				} = {}
			): SqlWithParams =>
				andAll([
					tagIs(filter.eventTag),
					payloadCondition(filter as unknown as LineageEventFilter<SealedEventRegistry, string>),
					...sequenceBounds(options.minSequenceNumber, options.maxSequence),
					// Role paths are not matched here until T23 (PR41): a superset.
					...ancestorsCondition(lineageIds(filter.tracesTo as never)),
					...idsTerm(filter.ids),
				])

			/**
			 * An expression from today's single-leaf builder: each leaf on its
			 * own, `or` as OR, `and` as AND.
			 */
			const expressionCondition = (
				expr: FilterExpr<Reg>,
				options: { minSequenceNumber?: number; maxSequence?: number } = {}
			): SqlWithParams => {
				if (expr._tag === "LineageEventFilter") return buildSingleFilterCondition(expr, options)
				const parts = joinSqlWithParams(
					expr.filters.map((f) => expressionCondition(f, options)),
					expr._tag === "FilterOr" ? " OR " : " AND "
				)
				return { sql: `(${parts.sql})`, params: parts.params }
			}

			const checkConflicts = Effect.fn("graph_eventstore.sqlite.check_conflicts")(function* <
				F extends Record<string, FilterExpr<Reg>>,
			>(
				context: FineGrainedContext<Reg, F>,
				/**
				 * Content-addressed ids of the chain being appended, excluded from
				 * the scan. If an earlier attempt of this same append already landed
				 * them they sit above `atSequence`, and an identical retry would
				 * otherwise conflict against its own prior work — defeating the
				 * idempotence the content-addressed insert provides. Writes by other
				 * actors hash differently and still conflict.
				 */
				chainIds: ReadonlyArray<string>
			) {
				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "check_conflicts",
					"context.at_sequence": context.atSequence,
				})

				// Only the pinned filters: an advisory read never conflicts, and a
				// context that pinned none of its reads has nothing to check.
				const pinned = pinnedFilters(context.filters)
				if (Option.isNone(pinned)) return
				const filterArray = pinned.value

				const conflictConditions = filterArray.map((f) =>
					expressionCondition(f, {
						minSequenceNumber: context.atSequence + 1,
					})
				)

				yield* Effect.logDebug(conflictConditions)

				const whereClause = joinSqlWithParams(conflictConditions, " OR ")

				const chainIdExclusion: SqlWithParams =
					chainIds.length > 0
						? { sql: `id NOT IN (${placeholders(chainIds)})`, params: chainIds }
						: EMPTY_SQL

				const rows = yield* sql
					.unsafe(
						`
						SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
						FROM ${table}
						WHERE (${whereClause.sql})
						AND sequence_number > ?
						AND ${chainIdExclusion.sql}
					`,
						[...whereClause.params, context.atSequence, ...chainIdExclusion.params]
					)
					.pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

				const row = rows[0] as { count: number; max_seq: number | null } | undefined
				const count = Number(row?.count ?? 0)
				const max_seq = row?.max_seq ?? null

				if (Number(count) > 0) {
					return yield* new OptimisticLockError({
						expectedSequence: context.atSequence,
						actualSequence: Number(max_seq),
					})
				}
			})

			/**
			 * The occurredAt windows, OR-ed per filter. `occurred_at` is stored as
			 * `DateTime.formatIso` text: fixed-width UTC, so string comparison
			 * orders correctly. Tags and bounds are bound.
			 */
			const windowCondition = (
				filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
			): ReadonlyArray<SqlWithParams> =>
				filters.some((f) => f.occurredAt !== undefined)
					? [
							anyOf(
								filters.map((f) =>
									andAll([
										tagIs(f.eventTag),
										...(f.occurredAt?.from === undefined
											? []
											: [{ sql: "occurred_at >= ?", params: [DateTime.formatIso(f.occurredAt.from)] }]),
										...(f.occurredAt?.to === undefined
											? []
											: [{ sql: "occurred_at < ?", params: [DateTime.formatIso(f.occurredAt.to)] }]),
									])
								)
							),
						]
					: []

			/**
			 * What `queryStream`, `queryEncodedStream` and `queryCount` select:
			 * tag, payload predicates, sequence bounds, windows, ids and lineage
			 * in one condition, every value bound.
			 */
			const matchingCondition = (
				filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry, string>>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			): SqlWithParams => {
				const tags = filters.map((f) => f.eventTag)
				return andAll([
					{ sql: `tag IN (${placeholders(tags)})`, params: tags },
					joinSqlWithParams(filters.map(payloadCondition), " AND "),
					...sequenceBounds(fromSequenceNumber, maxSequenceNumber),
					...windowCondition(filters),
					...idsCondition(filters),
					...ancestorsCondition(filters.flatMap((f) => lineageIds(f.tracesTo as never))),
				])
			}

			/**
			 * The condition of a read. A union of leaves (leaves and `or`s) keeps
			 * today's multi-filter builder, with its pooled lineage and AND-ed
			 * predicates (B2, B38) until T23 (PR41). An expression with an `and`
			 * is built leaf by leaf from the single-leaf builder.
			 */
			const readCondition = (
				expr: FilterExpr<SealedEventRegistry, string>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			): SqlWithParams =>
				Option.match(unionLeaves(expr), {
					onSome: (filters) => matchingCondition(filters, maxSequenceNumber, fromSequenceNumber),
					onNone: () =>
						andAll([
							expressionCondition(expr as FilterExpr<Reg>),
							...sequenceBounds(fromSequenceNumber, maxSequenceNumber),
						]),
				})

			/** The stored rows `queryStream` and `queryEncodedStream` return, in sequence order. */
			const selectMatchingRows = Effect.fnUntraced(function* (
				filter: FilterExpr<SealedEventRegistry, string>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			) {
				const where = readCondition(filter, maxSequenceNumber, fromSequenceNumber)

				yield* Effect.logDebug("SQLite query", { whereClause: where.sql })

				// SQLite doesn't stream like PostgreSQL: read every row.
				return yield* sql
					.unsafe(
						`
					SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
					FROM ${table}
					WHERE ${where.sql}
					ORDER BY sequence_number ASC
				`,
						where.params
					)
					.pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))
			})

			const queryStream = Effect.fn("graph_eventstore.sqlite.queryStream")(function* <
				R extends Reg,
				T extends keyof R["events"] & string,
				F extends FilterExpr<R, T>,
			>(filter: F, maxSequenceNumber?: number, fromSequenceNumber?: number) {
				const leaves = leavesOf(filter as FilterExpr<SealedEventRegistry, string>)
				const allAncestors = leaves.flatMap((f) => lineageIds(f.tracesTo as never))
				const allEventTags = leaves.map((f) => f.eventTag)

				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "queryStream",
					"query.event_tag": allEventTags,
					"query.has_lineage_filter": allAncestors.length > 0,
					"query.ancestor_count": allAncestors.length,
					"query.at_sequence": maxSequenceNumber,
				})

				const rows = yield* selectMatchingRows(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)

				yield* Metric.update(queriesTotal, 1)
				yield* Effect.annotateCurrentSpan({
					"query.result_count": rows.length,
				})

				yield* Effect.logDebug("QueryStream completed", {
					eventTags: allEventTags,
					resultCount: rows.length,
				})

				// Convert array to Stream
				return Stream.fromIterable(rows).pipe(
					Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
					Stream.mapEffect((row) => decodeEntry(row)),
					Stream.map((decoded) =>
						toLiveEventNode<Reg, TagsOfFilter<F>>(eventRegistry, decoded)
					),
					Stream.mapEffect(migrator.apply),
					Stream.mapError((e) => new PersistedStorageError({ cause: e }))
				)
			})

			/** `queryStream`'s rows as stored: the payload is never decoded, added backlinks not derived. */
			const queryEncodedStream = Effect.fn("graph_eventstore.sqlite.queryEncodedStream")(function* <
				R extends Reg,
				T extends keyof R["events"] & string,
				F extends FilterExpr<R, T>,
			>(filter: F, maxSequenceNumber?: number, fromSequenceNumber?: number) {
				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "queryEncodedStream",
					"query.event_tag": leavesOf(filter as FilterExpr<SealedEventRegistry, string>).map(
						(f) => f.eventTag
					),
					"query.at_sequence": maxSequenceNumber,
				})
				const rows = yield* selectMatchingRows(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)
				yield* Metric.update(queriesTotal, 1)
				return Stream.fromIterable(rows).pipe(
					Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
					Stream.mapEffect((row) => decodeEntry(row)),
					Stream.map((row) =>
						buildEncodedEventNode<TagsOfFilter<F>>(
							{
								id: row.id,
								tag: row.tag,
								backlinks: row.backlinks,
								sequenceNumber: row.sequence_number,
								occurredAt: row.occurred_at,
								persistedAt: row.persisted_at,
								syncedAt: row.synced_at,
								ancestorClosure: row.flat_ids,
							},
							row.payload
						)
					),
					Stream.mapError((e) => new PersistedStorageError({ cause: e }))
				)
			})

			const queryCount = Effect.fn("graph_eventstore.sqlite.queryCount")(function* <
				R extends Reg,
				T extends keyof R["events"] & string,
				F extends FilterExpr<R, T>,
			>(filter: F, maxSequenceNumber?: number, fromSequenceNumber?: number) {
				const leaves = leavesOf(filter as FilterExpr<SealedEventRegistry, string>)
				const allAncestors = leaves.flatMap((f) => lineageIds(f.tracesTo as never))
				const allEventTags = leaves.map((f) => f.eventTag)

				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "queryCount",
					"query.event_tag": allEventTags,
					"query.has_lineage_filter": allAncestors.length > 0,
					"query.ancestor_count": allAncestors.length,
					"query.at_sequence": maxSequenceNumber,
				})

				const where = readCondition(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)

				const result = yield* sql
					.unsafe(
						`
						SELECT COUNT(*) as count
						FROM ${table}
						WHERE ${where.sql}
					`,
						where.params
					)
					.pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

				const row = result[0] as { count: number } | undefined
				yield* Effect.logDebug("QueryCount completed", {
					eventTags: allEventTags,
					count: row?.count,
				})

				return Number(row?.count ?? 0) as number
			})

			// Create the cache
			const { cache, fetchStored } = yield* makeCachedLookup(
				eventRegistry,
				sql,
				table,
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
							backlinks: presentBacklinks(node.immediateBacklinkIds),
							backlinkPaths: {},
							ancestorClosure: node.ancestorClosure,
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

			/**
			 * The last sequence number handed out, from the counter (layout 2):
			 * it does not move back when the newest event is deleted (B11).
			 */
			const getLatestSequenceNumber = Effect.gen(function* () {
				const rows = yield* sql<{ value: string }>`
					SELECT value FROM ${sql(schemaMetaTable)} WHERE key = ${SEQUENCE_KEY}
				`
				return Number(rows[0]?.value ?? 0)
			}).pipe(
				Effect.mapError(
					(e) =>
						new PersistedStorageError({
							cause: e,
							message: "error getting latest sequence number",
						})
				)
			)

			/**
			 * Hands out `count` sequence numbers from the counter and returns the
			 * first. Runs inside the writing transaction, so a rollback returns
			 * them; a committed number is never handed out again.
			 */
			const allocateSequenceNumbers = (count: number) =>
				Effect.gen(function* () {
					const last = yield* getLatestSequenceNumber
					yield* sql`
						INSERT INTO ${sql(schemaMetaTable)} (key, value) VALUES (${SEQUENCE_KEY}, ${String(last + count)})
						ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
					`
					return last + 1
				})

			/** The rows of `ids` that `query` selects, one statement per chunk of bound ids. */
			const byIdChunks = <A, E>(
				ids: ReadonlyArray<string>,
				reserved: number,
				query: (chunk: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<A>, E>
			): Effect.Effect<ReadonlyArray<A>, E> =>
				Effect.forEach(chunksOf(ids, maxBound - reserved), query).pipe(
					Effect.map((rows) => rows.flat())
				)

			/**
			 * One bound multi-row `INSERT OR IGNORE`, chunked so no statement
			 * binds more than `maxBound` parameters.
			 */
			const insertRows = (rows: ReadonlyArray<Record<string, string | number>>) =>
				rows.length === 0
					? Effect.void
					: Effect.forEach(
							chunksOf(rows, maxBound / Object.keys(rows[0]!).length),
							(chunk) =>
								sql`INSERT OR IGNORE INTO ${sql(table)} ${sql.insert(chunk as readonly [Record<string, unknown>, ...Array<Record<string, unknown>>])}`,
							{ discard: true }
						)

			/** Tells subscribers about rows a committed transaction inserted. */
			const publishInserted = (rows: ReadonlyArray<NotifyPayload>) =>
				Effect.forEach(rows, (row) => PubSub.publish(notificationPubSub, row), { discard: true })

			// Generate multiple UUIDs in one batch, from the fiber's Clock and
			// Random — no `crypto` global needed (Hermes).
			const generateIds = makeUuid7s

			// ================================================================
			// Distributed Capabilities
			// ================================================================

			/**
			 * Insert a replicated event (from another store).
			 * Marked with is_replicated=1, backlinks not validated.
			 */
			/**
			 * Insert a replicated event, deriving its ancestor closure from the
			 * parents rather than accepting the sender's.
			 *
			 * Reachability is what scopes are built on, so a store that restated a
			 * remote's claim about it would let a peer place an event in scopes it
			 * does not belong to, and out of ones it does. Deriving needs the
			 * parents present, so absence is a typed refusal — closure-soundness as
			 * an invariant rather than a hope.
			 */
			const insertReplicatedEvent = (
				event: FetchEventResponse
			): Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag> =>
				Effect.gen(function* () {
					const now = yield* DateTime.now

					const parentIds = Object.values(event.backlinks as Record<string, string>)
					// `tag` rides along with `flat_ids` in the same batched lookup, so
					// the tag check below costs no extra query.
					const parentRows = yield* byIdChunks(
						[...new Set(parentIds)],
						0,
						(chunk) => sql<{ id: string; tag: string; flat_ids: string }>`
							SELECT id, tag, flat_ids FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}
						`
					).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

					const found = new Set(parentRows.map((row) => row.id))
					const missing = parentIds.find((id) => !found.has(id))
					if (missing !== undefined) {
						return yield* Effect.fail(new MissingCausalParent({ id: missing }))
					}

					// Existence alone is not identity — see `InvalidBacklinkTag`
					// (2026-11-08 incident). Unconditional here: every parent is
					// already known to exist, by the `missing` check above.
					const tagById = new Map(parentRows.map((row) => [row.id, row.tag]))
					const mismatchKey = Object.keys(event.backlinks as Record<string, string>).find((key) => {
						const targetId = (event.backlinks as Record<string, string>)[key]
						const actualTag = tagById.get(targetId)
						return (
							actualTag !== undefined &&
							backlinkTagMismatch(eventRegistry, event.tag, key, actualTag) !== undefined
						)
					})
					if (mismatchKey !== undefined) {
						const targetId = (event.backlinks as Record<string, string>)[mismatchKey]
						const actualTag = tagById.get(targetId)!
						const expectedTags = backlinkTagMismatch(
							eventRegistry,
							event.tag,
							mismatchKey,
							actualTag
						)!
						return yield* Effect.fail(
							new InvalidBacklinkTag({
								eventTag: event.tag,
								backlinkKey: mismatchKey,
								targetId,
								actualTag,
								expectedTags,
							})
						)
					}

					const closure = new Set<string>(parentIds)
					for (const row of parentRows) {
						for (const id of JSON.parse(row.flat_ids) as ReadonlyArray<string>) {
							closure.add(id)
						}
					}
					// An event already held is ignored: no sequence number, no notification (B8).
					const held = yield* sql`SELECT 1 FROM ${sql(table)} WHERE id = ${event.id} LIMIT 1`
					if (held.length > 0) return []

					const sequenceNumber = yield* allocateSequenceNumbers(1)
					yield* insertRows([
						{
							id: event.id,
							sequence_number: sequenceNumber,
							tag: event.tag,
							payload: JSON.stringify(event.payload),
							backlinks: JSON.stringify(event.backlinks),
							flat_ids: JSON.stringify([...closure]),
							occurred_at: DateTime.formatIso(event.occurredAt),
							persisted_at: DateTime.formatIso(event.persistedAt ?? now),
							synced_at: DateTime.formatIso(now),
							is_replicated: 1,
							is_synced: 1,
						},
					])
					return [{ id: event.id, tag: event.tag, sequence_number: sequenceNumber }]
				}).pipe(
					Effect.withSpan("graph_eventstore.sqlite.insert_replicated_event", {
						attributes: { "event.id": event.id },
					}),
					sql.withTransaction,
					// After the commit, never inside it.
					Effect.flatMap(publishInserted),
					Effect.catchTag("SqlError", (e) => Effect.fail(new PersistedStorageError({ cause: e })))
				)

			/**
			 * Get all local events not yet synced to remotes.
			 */
			const getPendingLocalEvents = (): Effect.Effect<
				ReadonlyArray<LiveEventNode<Reg>>,
				PersistedStorageError
			> =>
				Effect.gen(function* () {
					const rows = yield* sql
						.unsafe(
							`
						SELECT id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at, sequence_number, is_replicated, is_synced
						FROM ${table}
						WHERE is_replicated = 0 AND is_synced = 0 AND NOT ${isLocalOnly.sql}
						ORDER BY sequence_number ASC
					`,
							isLocalOnly.params
						)
						.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))

					return yield* Effect.forEach(rows, (row) => {
						const parsedRow = parseJsonFields(row as Record<string, unknown>)
						return migrator.apply(
							toLiveEventNode<Reg>(eventRegistry, Schema.decodeUnknownSync(EntrySql)(parsedRow))
						)
					})
				}).pipe(Effect.withSpan("graph_eventstore.sqlite.get_pending_local_events"))

			/**
			 * Mark events as synced to remotes.
			 */
			const markEventsSynced = (
				eventIds: ReadonlyArray<string>
			): Effect.Effect<void, PersistedStorageError> =>
				Effect.gen(function* () {
					if (eventIds.length === 0) return

					yield* byIdChunks([...new Set(eventIds)], isLocalOnly.params.length, (chunk) =>
						sql.unsafe(
							`
						UPDATE ${table}
						SET is_synced = 1
						WHERE id IN (${placeholders(chunk)}) AND NOT ${isLocalOnly.sql}
					`,
							[...chunk, ...isLocalOnly.params]
						)
					).pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))
				}).pipe(
					Effect.withSpan("graph_eventstore.sqlite.mark_events_synced", {
						attributes: { "event.count": eventIds.length },
					})
				)

			/**
			 * Discover ready-to-sync chains using DAG forward traversal from roots.
			 */
			// Budget and window applied after the fact: these stores build every
			// chain anyway, and none of them runs on a UI thread.
			const getPendingChains = (
				deviceId: string,
				scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>,
				options?: PendingChainsOptions
			): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
				allPendingChains(deviceId, scope).pipe(
					Effect.map((chains) => selectPendingChains(chains, options))
				)

			const allPendingChains = (
				deviceId: string,
				// Scoped selection is a push-prioritisation feature and lands with
				// the intentional-sync work. Dying is deliberate: silently ignoring
				// a scope would send the WRONG events first while looking like it
				// worked.
				scope?: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
			): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
				scope !== undefined && scope.length > 0
					? Effect.die(new Error("getPendingChains(scope) is implemented only by the KV store"))
					: Effect.gen(function* () {
							// 1. Fetch all unsynced, non-replicated events
							const rows = yield* sql
								.unsafe(
									`SELECT id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at, sequence_number
							FROM ${table}
							WHERE is_replicated = 0 AND is_synced = 0 AND NOT ${isLocalOnly.sql}
							ORDER BY sequence_number ASC`,
									isLocalOnly.params
								)
								.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))

							if (rows.length === 0) return []

							// 2. Parse into PersistedEvent format and build lookup
							const unsyncedIds = new Set<string>()
							const eventsById = new Map<string, PersistedEvent>()
							const childrenOf = new Map<string, string[]>() // parentId → childIds

							for (const row of rows) {
								const parsed = parseJsonFields(row as Record<string, unknown>)
								const entry = Schema.decodeUnknownSync(EntrySql)(parsed)
								const id = entry.id
								unsyncedIds.add(id)

								// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
								const event: PersistedEvent = {
									id: entry.id,
									tag: entry.tag,
									payload: entry.payload,
									backlinks: entry.backlinks,
									occurredAt: entry.occurred_at,
								}
								eventsById.set(id, event)
							}

							// 3. Build parent→child adjacency and find roots
							for (const [id, event] of eventsById) {
								for (const parentId of Object.values(event.backlinks)) {
									if (unsyncedIds.has(parentId)) {
										const children = childrenOf.get(parentId) ?? []
										children.push(id)
										childrenOf.set(parentId, children)
									}
								}
							}

							// Roots = events whose backlinks all point outside the unsynced set
							const roots: string[] = []
							for (const [id, event] of eventsById) {
								const allParentsSynced = Object.values(event.backlinks).every(
									(parentId) => !unsyncedIds.has(parentId)
								)
								if (allParentsSynced) roots.push(id)
							}

							// 4. BFS forward from each root to discover connected components
							const visited = new Set<string>()
							const chains: EventChain[] = []
							const now = yield* DateTime.now

							for (const rootId of roots) {
								if (visited.has(rootId)) continue

								// BFS to collect all reachable events in this component
								const componentIds: string[] = []
								const queue = [rootId]
								while (queue.length > 0) {
									const current = queue.shift()
									if (current === undefined) break
									if (visited.has(current)) continue
									visited.add(current)
									componentIds.push(current)
									for (const childId of childrenOf.get(current) ?? []) {
										if (!visited.has(childId)) queue.push(childId)
									}
								}

								// Topological sort within the component (already mostly sorted by sequence_number)
								// Use Kahn's algorithm for correctness
								const inDegree = new Map<string, number>()
								const componentSet = new Set(componentIds)
								for (const id of componentIds) inDegree.set(id, 0)
								for (const id of componentIds) {
									for (const childId of childrenOf.get(id) ?? []) {
										if (componentSet.has(childId)) {
											inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1)
										}
									}
								}

								const sorted: PersistedEvent[] = []
								const topoQueue = componentIds.filter((id) => inDegree.get(id) === 0)
								while (topoQueue.length > 0) {
									const id = topoQueue.shift()
									if (id === undefined) break
									const event = eventsById.get(id)
									if (event === undefined) continue
									sorted.push(event)
									for (const childId of childrenOf.get(id) ?? []) {
										if (!componentSet.has(childId)) continue
										const deg = (inDegree.get(childId) ?? 1) - 1
										inDegree.set(childId, deg)
										if (deg === 0) topoQueue.push(childId)
									}
								}

								if (sorted.length > 0) {
									const [chainId] = yield* generateIds(1)
									chains.push({
										chainId,
										events: sorted,
										createdAt: now,
										deviceId,
									} as EventChain)
								}
							}

							return chains
						}).pipe(
							Effect.withSpan("graph_eventstore.sqlite.get_pending_chains", {
								attributes: { "db.table": table },
							})
						)

			/** Parents first, so every insert can derive its own closure. */
			const replicateFromRemote = (
				eventId: string
			): Effect.Effect<
				ReplicationResult,
				PersistedStorageError | ContentAddressMismatch | MissingCausalParent | InvalidBacklinkTag,
				Fetcher
			> =>
				Effect.gen(function* () {
					// 1. Check if event already exists locally via direct SQL
					const rows = yield* sql`
						SELECT id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at
						FROM ${sql(table)} WHERE id = ${eventId} LIMIT 1
					`
						.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))
					if (rows.length > 0) {
						const raw = decodeReplicateRow(rows[0])
						const event: FetchEventResponse = {
							id: raw.id,
							tag: raw.tag,
							payload: raw.payload,
							occurredAt: raw.occurred_at,
							persistedAt: raw.persisted_at,
							backlinks: raw.backlinks,
						}
						yield* Effect.logInfo(
							`[EventStore] replicateFromRemote: skipped — event already exists locally (id=${eventId}, tag=${event.tag})`
						)
						return { _tag: "AlreadyExists" as const, event }
					}

					// 2. Fetch from remote
					yield* Effect.logInfo(
						`[EventStore] replicateFromRemote: fetching from remote (id=${eventId})`
					)
					const fetcher = yield* Fetcher
					const fetched = yield* fetcher.fetchEvent(eventId).pipe(
						Effect.tapError((e) =>
							Effect.logWarning(
								`[EventStore] replicateFromRemote: remote fetch failed (id=${eventId}, error=${String(e)})`
							)
						),
						Effect.mapError(
							(e) =>
								new PersistedStorageError({
									message: `Remote fetch failed: ${String(e)}`,
								})
						)
					)
					yield* Effect.logInfo(
						`[EventStore] replicateFromRemote: received from remote (id=${fetched.id}, tag=${fetched.tag})`
					)

					// Trust boundary: recompute the content address from the received
					// content and require it to equal the requested id, else reject.
					const computed = hashEvent({
						tag: fetched.tag,
						payload: fetched.payload,
						occurredAt: fetched.occurredAt,
						backlinks: fetched.backlinks,
					})
					if (computed !== eventId) {
						return yield* Effect.fail(new ContentAddressMismatch({ requested: eventId, computed }))
					}

					// 3. Ancestors first — depth-first, so the deepest lands before
					// anything that descends from it.
					yield* Effect.forEach(
						Object.values(fetched.backlinks as Record<string, string>),
						(parentId) => replicateFromRemote(parentId),
						{ concurrency: 1, discard: true }
					)

					// 4. Insert locally as replicated
					yield* insertReplicatedEvent(fetched)
					yield* Effect.logInfo(
						`[EventStore] replicateFromRemote: stored locally (id=${fetched.id}, tag=${fetched.tag})`
					)

					return { _tag: "Fetched" as const, event: fetched }
				}).pipe(
					Effect.withSpan("graph_eventstore.sqlite.replicate_from_remote", {
						attributes: { "event.id": eventId },
					})
				)

			/**
			 * Delete events (EventStore.deleteEvents, rules in EventDeletion.ts):
			 * checked and deleted in one transaction. The descendant check reads
			 * the `flat_ids` of every row (SQLite has no index into a JSON array),
			 * so it is O(store); this store runs no phone.
			 */
			const deleteEvents = (
				eventIds: ReadonlyArray<string>
			): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> =>
				Effect.gen(function* () {
					const ids = [...new Set(eventIds)]
					if (ids.length === 0) return []
					const idSet = new Set(ids)
					const rows = yield* byIdChunks(ids, 0, (chunk) =>
						sql<{
							readonly id: string
							readonly tag: string
							readonly is_replicated: number | string
							readonly is_synced: number | string
						}>`SELECT id, tag, is_replicated, is_synced FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
					)
					// Stored descendants of the ids, outside the call.
					const descendants = yield* byIdChunks(ids, 0, (chunk) =>
						sql<{ readonly ancestor: string; readonly child: string }>`
							SELECT DISTINCT j.value AS ancestor, e.id AS child
							FROM ${sql(table)} e, json_each(e.flat_ids) j
							WHERE j.value IN ${sql.in(chunk)}
						`
					)
					const refusal = refusalOf(
						rows.map((row) => ({
							id: row.id,
							tag: row.tag,
							pending:
								Number(row.is_replicated) === 0 &&
								Number(row.is_synced) === 0 &&
								!localOnly.has(row.tag),
						})),
						new Set(descendants.filter((row) => !idSet.has(row.child)).map((row) => row.ancestor))
					)
					if (refusal !== null) return yield* refusal
					if (rows.length === 0) return []
					const deleted = rows.map((row) => row.id)
					yield* Effect.forEach(
						chunksOf(deleted, maxBound),
						(chunk) => sql`DELETE FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`,
						{ discard: true }
					)
					return deleted
				}).pipe(
					sql.withTransaction,
					// After the commit: a deleted event is not served from the cache (B11).
					Effect.tap((deleted) =>
						Effect.forEach(deleted, (id) => Cache.invalidate(cache, id), { discard: true })
					),
					Effect.map((deleted) => deleted.length),
					Effect.catchTag("SqlError", (e) =>
						Effect.fail(new PersistedStorageError({ message: String(e), cause: e }))
					),
					Effect.withSpan("graph_eventstore.sqlite.delete_events", {
						attributes: { "event.count": eventIds.length },
					})
				)

			return {
				registry: eventRegistry,
				layout: { version: knownLayout, idFormat: ID_FORMAT_VERSION },
				replicateFromRemote,
				insertReplicatedEvent,
				getPendingLocalEvents,
				markEventsSynced,
				// Parking is push-side bookkeeping and only the KV store — the one
				// the mobile app pushes from — implements it. Dying is deliberate:
				// silently accepting a failure record would leave the worker
				// believing it had backoff when it had none.
				recordSyncFailure: () =>
					Effect.die(new Error("recordSyncFailure is implemented only by the KV store")),
				getParkedEvents: () =>
					Effect.die(new Error("getParkedEvents is implemented only by the KV store")),
				unparkEvents: () =>
					Effect.die(new Error("unparkEvents is implemented only by the KV store")),
				scopeProgress: () =>
					Effect.die(new Error("scopeProgress is implemented only by the KV store")),
				// No parking in this store, so nothing is ever blocked.
				localStats: () =>
					sql
						.unsafe(
							`SELECT tag,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 1 THEN 1 ELSE 0 END) AS uploaded,
							        SUM(CASE WHEN is_replicated = 0 AND NOT is_local AND is_synced = 0 THEN 1 ELSE 0 END) AS pending,
							        SUM(CASE WHEN is_replicated = 1 THEN 1 ELSE 0 END) AS received,
							        SUM(CASE WHEN is_replicated = 0 AND is_local THEN 1 ELSE 0 END) AS local_only
							 FROM (SELECT tag, is_replicated, is_synced, ${isLocalOnly.sql} AS is_local FROM ${table})
							 GROUP BY tag`,
							isLocalOnly.params
						)
						.pipe(
							Effect.map((rows) =>
								(
									rows as ReadonlyArray<{
										tag: string
										uploaded: number
										pending: number
										received: number
										local_only: number
									}>
								).map(
									(r): LocalTagStats => ({
										tag: r.tag,
										uploaded: Number(r.uploaded),
										pending: Number(r.pending),
										blocked: 0,
										received: Number(r.received),
										localOnly: Number(r.local_only),
									})
								)
							),
							Effect.mapError((e) => new PersistedStorageError({ message: String(e) }))
						),
				deleteEvents,
				getPendingChains,
				append: <
					Reg extends SealedEventRegistry,
					Defined extends Record<string, string>,
					Required extends Record<string, string>,
				>(
					chain: DraftEventChain<Reg, Defined, Required>,
					options?: {
						readonly validatedAgainst?: FineGrainedContext<Reg>
					}
				): keyof Required extends never
					? Effect.Effect<
							AppendResult<Reg, Defined>,
							OptimisticLockError | GraphStoreError | ChainExecutionError
						>
					: never =>
					Effect.gen(function* () {
						yield* ensureEmittable(
							eventRegistry,
							chain.nodes.map((n) => n.tag)
						)

						const startTime = yield* DateTime.now
						const eventTags = chain.nodes.map((n) => n.tag).join(",")

						yield* Effect.annotateCurrentSpan({
							"eventstore.operation": "append",
							"append.event_count": chain.nodes.length,
							"append.has_context": !!options?.validatedAgainst,
							"append.event_tags": eventTags,
						})

						yield* Effect.logDebug("Starting append operation", {
							eventCount: chain.nodes.length,
							hasContext: !!options?.validatedAgainst,
							eventTags,
						})

						// Content-addressed IDs are derived, not allocated: an event's id
						// is hashEvent(tag, canonical payload, occurredAt, resolved
						// backlinks). Since a child's backlinks resolve to earlier nodes'
						// already-computed hashes and the chain is topologically ordered,
						// each id is computed inside the single resolution pass below.
						//
						// occurredAt is part of the hash and must equal the stored value,
						// so resolve `occurredAt ?? now` ONCE and reuse it.
						const now = yield* DateTime.now
						const occurredAts = chain.nodes.map((n) => n.occurredAt ?? now)

						// Canonically encode each payload via its declared Schema before
						// hashing, so DateTime/HashSet/etc. normalize identically across
						// every store.
						const encodedPayloads = yield* Effect.all(
							chain.nodes.map((node) => {
								// A payload that failed to decode when the chain was built fails the
								// append here (`add` does not throw on it).
								const decodeFailure = decodeFailureOf(node)
								if (decodeFailure !== undefined) {
									return Effect.fail(
										new ChainExecutionError({
											refName: node.name ?? node.tag,
											message: `Payload decoding failed for node "${node.name ?? node.tag}": ${decodeFailure}`,
										})
									)
								}
								return Schema.encodeEffect(eventRegistry.events[node.tag].payload)(node.payload).pipe(
									Effect.mapError(
										(e) =>
											new ChainExecutionError({
												refName: node.name ?? node.tag,
												message: `Payload encoding failed for node "${node.name ?? node.tag}": ${String(e)}`,
											})
									)
								)
							})
						)

						// Resolve NodeRefs, compute content-addressed ids, and build
						// namedIds — all in one topological pass.
						const ids: string[] = []
						const namedIds: Record<string, string> = {}
						const nameToId = new Map<string, string>()
						const resolvedNodes: Array<{
							name: string | null
							tag: string
							payload: unknown
							resolvedBacklinks: Record<string, string>
						}> = []

						for (let i = 0; i < chain.nodes.length; i++) {
							const node = chain.nodes[i]

							// Resolve backlinks
							const resolvedBacklinks: Record<string, string> = {}
							for (const [key, value] of Object.entries(node.backlinks)) {
								if (isNodeRef(value)) {
									const resolvedId = nameToId.get(value.name)
									if (!resolvedId) {
										return yield* Effect.fail(
											new ChainExecutionError({
												refName: value.name,
												message:
													`Cannot resolve reference to "${value.name}" in node "${node.name}". ` +
													`The referenced node must be defined earlier in the chain.`,
											})
										)
									}
									resolvedBacklinks[key] = resolvedId
								} else if (isInputSlot(value)) {
									return yield* Effect.fail(
										new ChainExecutionError({
											refName: value.name,
											message:
												`Unsatisfied input slot "${value.name}" in node "${node.name}". ` +
												`Use provide() or compose() to satisfy all inputs before appending.`,
										})
									)
								} else if (value == null) {
									return yield* Effect.fail(
										new ChainExecutionError({
											refName: key,
											message:
												`Backlink "${key}" in node "${node.name ?? node.tag}" resolved to null. ` +
												`This usually means a ctx.refs reference pointed to a non-existent name.`,
										})
									)
								} else {
									// It's an existing EventIdBrand (string)
									resolvedBacklinks[key] = value as string
								}
							}

							// Backlinks resolved → the content-addressed id is determined.
							const nodeId = hashEvent({
								tag: node.tag,
								payload: encodedPayloads[i],
								occurredAt: occurredAts[i],
								backlinks: resolvedBacklinks,
							})
							ids.push(nodeId)

							if (node.name !== null) {
								nameToId.set(node.name, nodeId)
								namedIds[node.name] = nodeId
							}

							resolvedNodes.push({
								name: node.name,
								tag: node.tag,
								payload: node.payload,
								resolvedBacklinks,
							})
						}

						// 3. Conflict check. Deferred until here (rather than the top of
						// append) because it needs the chain's content-addressed ids in
						// order to exempt them — see checkConflicts.
						if (options?.validatedAgainst) {
							yield* Effect.logDebug("Checking for optimistic lock conflicts", {
								expectedSequence: options.validatedAgainst.atSequence,
							})

							yield* checkConflicts(options.validatedAgainst, ids).pipe(
								Effect.catchTag("OptimisticLockError", (error) => {
									return Metric.update(appendConflictsTotal, 1).pipe(
										Effect.andThen(
											Effect.annotateCurrentSpan({
												"append.conflict_detected": true,
												"append.expected_sequence": error.expectedSequence,
												"append.actual_sequence": error.actualSequence,
											})
										),
										Effect.andThen(() =>
											Effect.logWarning("Optimistic lock conflict detected", {
												expectedSequence: error.expectedSequence,
												actualSequence: error.actualSequence,
											})
										),
										Effect.andThen(() => Effect.fail(error))
									)
								})
							)
						}

						// 4. Compute flat_ids for all nodes
						const inChainIds = new Set<string>(ids)
						const flatIdsPerNode: string[][] = []

						// Collect all external parent IDs we need to look up
						const externalParentIds = new Set<string>()
						for (const node of resolvedNodes) {
							for (const parentId of Object.values(node.resolvedBacklinks)) {
								if (!inChainIds.has(parentId)) {
									externalParentIds.add(parentId)
								}
							}
						}

						// Batch fetch external parents' flat_ids and tags — one read,
						// not one per distinct backlink id.
						const externalFlatIds = new Map<string, ReadonlyArray<string>>()
						const externalTags = new Map<string, string>()
						if (externalParentIds.size > 0) {
							const rows = yield* byIdChunks(
								[...externalParentIds],
								0,
								(chunk) => sql`SELECT id, tag, flat_ids FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
							)
							for (const row of rows) {
								const r = decodeFlatIdsRow(row)
								externalFlatIds.set(r.id, r.flat_ids)
								externalTags.set(r.id, r.tag)
							}
						}

						// Validate all external parents were found
						const missingParents = [...externalParentIds].filter((id) => !externalFlatIds.has(id))
						if (missingParents.length > 0) {
							const details = missingParents.map((parentId) => {
								const referencingNode = resolvedNodes.find((n) =>
									Object.values(n.resolvedBacklinks).includes(parentId)
								)
								const backlinkKey = referencingNode
									? Object.entries(referencingNode.resolvedBacklinks).find(
											([, v]) => v === parentId
										)?.[0]
									: undefined
								return `${parentId} (referenced by ${referencingNode?.name ?? referencingNode?.tag ?? "unknown"}.${backlinkKey ?? "?"})`
							})
							return yield* Effect.fail(
								new ChainExecutionError({
									refName: missingParents[0],
									message:
										`Missing external backlink target(s) in local store: ${details.join(", ")}. ` +
										`Use store.replicateFromRemote() to fetch these events before appending.`,
								})
							)
						}

						// Compute flat_ids for each node in order
						for (let i = 0; i < resolvedNodes.length; i++) {
							const node = resolvedNodes[i]
							const parentIds = Object.values(node.resolvedBacklinks)

							let flatIds: string[] = [...parentIds]

							for (const parentId of parentIds) {
								if (inChainIds.has(parentId)) {
									// Parent is in this chain - find its flat_ids
									const parentIndex = (ids as string[]).indexOf(parentId)
									if (parentIndex >= 0 && parentIndex < i) {
										flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
									}
								} else {
									// Parent is external - use fetched flat_ids
									const parentFlat = externalFlatIds.get(parentId) ?? []
									flatIds = [...flatIds, ...parentFlat]
								}
							}

							flatIdsPerNode.push(Array.from(new Set(flatIds)))

							// A real id of the wrong tag (2026-11-08 incident), checked
							// against tags already in hand — in-chain from `resolvedNodes`,
							// external from the ONE batched read above — so this adds no
							// query. Every external id resolves (the `missingParents` check
							// above already required that), so there is no "unresolved,
							// skip" case here the way there is on the other stores.
							for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
								const actualTag = inChainIds.has(parentId)
									? resolvedNodes[(ids as string[]).indexOf(parentId)].tag
									: externalTags.get(parentId)
								if (actualTag === undefined) continue
								const expectedTags = backlinkTagMismatch(eventRegistry, node.tag, key, actualTag)
								if (expectedTags !== undefined) {
									return yield* Effect.fail(
										new InvalidBacklinkTag({
											eventTag: node.tag,
											backlinkKey: key,
											targetId: parentId,
											actualTag,
											expectedTags,
										})
									)
								}
							}
						}

						// Rules see the backlinks reads will present: an added key the
						// writer omitted is derived first.
						const effectiveBacklinks = yield* transactionMigrator.derivePending(
							resolvedNodes.map((node, i) => ({
								id: ids[i],
								tag: node.tag,
								encodedPayload: encodedPayloads[i],
								encodedBacklinks: node.resolvedBacklinks,
								occurredAt: occurredAts[i],
								ancestorClosure: flatIdsPerNode[i],
							}))
						)
						const commutativityNodes = resolvedNodes.map((node, i) => ({
							id: ids[i],
							tag: node.tag,
							backlinks: effectiveBacklinks[i],
							backlinkPaths: {},
							ancestorClosure: flatIdsPerNode[i],
						}))
						// Backlink tags were already checked above, against the batched
						// external-parent read — not a second pass.
						// 4b. Enforce commutativity rules. This store materialises no
						// backlink paths, so every step is read from the store.
						yield* enforceCommutativity(eventRegistry, commutativityNodes, commutativityReader)

						// 5. Insert all events.
						// (now, occurredAts, and encodedPayloads were computed up front so
						// the stored occurredAt matches the value folded into each id.)
						const encodedRows = resolvedNodes.map((node, i) => ({
							id: ids[i],
							tag: node.tag,
							payload: encodedPayloads[i],
							occurred_at: occurredAts[i],
							persisted_at: now,
							synced_at: now,
							backlinks: node.resolvedBacklinks,
							flat_ids: flatIdsPerNode[i],
						}))

						let lastSequenceNumber: SequenceNumber
						// Events actually written by this call, with the sequence number
						// each received — used for both `insertedIds` and notifications.
						const insertedRows: Array<NotifyPayload> = []

						if (encodedRows.length === 0) {
							const current = yield* getLatestSequenceNumber
							lastSequenceNumber = current as SequenceNumber
						} else {
							// Which of these ids does the store already hold? Same id means
							// same event (the id is the content hash), so those rows are
							// skipped: they consume no sequence number and emit no
							// notification. This whole block runs inside sql.withTransaction,
							// so the check and the inserts are atomic together.
							const existingRows = yield* byIdChunks(
								[...new Set(ids)],
								0,
								(chunk) =>
									sql`SELECT id, sequence_number FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
							)
							const existingSeqById = new Map<string, number>(
								existingRows.map((row) => {
									const r = decodeSeqRow(row)
									return [r.id, r.sequence_number]
								})
							)

							// New rows only, each once (a chain may repeat an event).
							const seen = new Set(existingSeqById.keys())
							const toInsert = encodedRows.filter((row) => {
								if (seen.has(row.id)) return false
								seen.add(row.id)
								return true
							})

							// Numbers from the counter, for the rows written only, so
							// skipped duplicates leave no gaps and a deleted head's number
							// is never reused (B11).
							const first =
								toInsert.length === 0
									? (yield* getLatestSequenceNumber) + 1
									: yield* allocateSequenceNumbers(toInsert.length)

							// One bound multi-row insert, chunked by bound-parameter count.
							// OR IGNORE is belt-and-braces behind the pre-check above.
							yield* insertRows(
								toInsert.map((row, k) => ({
									id: row.id,
									sequence_number: first + k,
									tag: row.tag,
									payload: JSON.stringify(row.payload),
									backlinks: JSON.stringify(row.backlinks),
									flat_ids: JSON.stringify(row.flat_ids),
									occurred_at: DateTime.formatIso(row.occurred_at),
									persisted_at: DateTime.formatIso(row.persisted_at),
									synced_at: DateTime.formatIso(row.synced_at),
								}))
							)
							toInsert.forEach((row, k) =>
								insertedRows.push({ id: row.id, tag: row.tag, sequence_number: first + k })
							)

							// Highest sequence across the whole chain — written now or
							// already present.
							const chainSequences = [
								...existingSeqById.values(),
								...insertedRows.map((r) => r.sequence_number),
							]
							lastSequenceNumber = (
								chainSequences.length > 0 ? Math.max(...chainSequences) : first - 1
							) as SequenceNumber
						}

						// Debug: log how many active subscriptions each event's tag matches.
						// Only written events are listed — converged ones notify nobody.
						const insertedIdSet = new Set(insertedRows.map((r) => r.id))
						const activeSubs = yield* Ref.get(activeSubscriptionsRef)
						if (activeSubs.length > 0) {
							const matchCounts = encodedRows
								.filter((row) => insertedIdSet.has(row.id))
								.map((row) => ({
									tag: row.tag,
									matchingSubscriptions: activeSubs.filter((sub) =>
										sub.filterTags.includes(row.tag)
									).length,
								}))
							yield* Effect.logDebug("PubSub notifications published", {
								totalActiveSubscriptions: activeSubs.length,
								events: matchCounts,
							})
						}

						const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))
						const insertedIds = insertedRows.map((r) => r.id)
						const convergedCount = ids.length - insertedIds.length

						yield* Effect.all([
							Metric.update(appendsTotal, 1),
							// Count events actually written, not events submitted —
							// converged events were already counted by whoever wrote them.
							Metric.update(eventsAppendedTotal, insertedIds.length),
							Metric.update(appendLatency, durationMs),
						])

						yield* Effect.annotateCurrentSpan({
							"append.duration_ms": durationMs,
							"append.success": true,
							"append.ids_generated": ids.length,
							"append.events_inserted": insertedIds.length,
							"append.events_converged": convergedCount,
							"append.last_sequence": lastSequenceNumber,
						})

						yield* Effect.logDebug("Append operation completed", {
							eventCount: chain.nodes.length,
							durationMs,
							idsGenerated: ids.length,
							eventsInserted: insertedIds.length,
							eventsConverged: convergedCount,
							lastSequenceNumber,
						})

						// Branded-type coercion: event ids are content-addressed strings
						// (`EventHash.ts`), not schema-validated at this boundary, and
						// `EventIdBrand<T>`'s brand is a pure compile-time marker (no
						// runtime tag to check) — there is nothing to decode. Tried
						// `Brand.nominal<EventIdBrand<...>>()` first; its own `Unbranded<X>`
						// does not resolve back to plain `string` when `X`'s Tag parameter
						// is a union (`keyof Reg["events"] & string`), so the library's own
						// brand constructor does not apply here either (TS2345 on the
						// constructor call itself, confirmed by trying it).
						const result = {
							ids: ids as unknown as ReadonlyArray<EventIdBrand<keyof Reg["events"] & string>>,
							namedIds: namedIds as {
								readonly [K in keyof Defined & string]: EventIdBrand<Defined[K]>
							},
							insertedIds: insertedIds as unknown as ReadonlyArray<
								EventIdBrand<keyof Reg["events"] & string>
							>,
							lastSequenceNumber,
						}
						return { result, insertedRows }
					}).pipe(
						Effect.withSpan("graph_eventstore.sqlite.append", {
							attributes: { "eventstore.table": table },
						}),
						sql.withTransaction,
						// Subscribers hear the rows inserted, after the commit (B8).
						Effect.flatMap(({ result, insertedRows }) =>
							publishInserted(insertedRows).pipe(Effect.as(result))
						),
						Effect.tapError((e) =>
							Effect.all([
								Effect.logError("Append operation failed", {
									error: e.cause,
									errorType: e._tag || "Unknown",
								}),
								Effect.annotateCurrentSpan({
									"append.success": false,
									"append.error": String(e),
									"append.error_type": e._tag || "Unknown",
								}),
							])
						),
						Effect.catchTag("SqlError", (e) => Effect.fail(new PersistedStorageError({ cause: e })))
						// Note: payload encoding now happens BEFORE the transaction and
						// maps failures to ChainExecutionError, so no ParseError reaches
						// this pipe.
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2322): append's return type is
						// `keyof Required extends never ? Effect<AppendResult<Reg,
						// Defined>, ...> : never` — conditional on the caller's own
						// Defined/Required, which this one shared implementation (built
						// once per store instance, not per call) cannot narrow to. Same
						// family as Postgres's append (takes 2/3/4).
						// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
					) as any,

				queryStream,
				queryEncodedStream,
				queryCount,

				subscribe: ((
					filter: FilterExpr<SealedEventRegistry>,
					options?: SubscribeOptions
				) =>
					Effect.gen(function* () {
						// Attach first, THEN read the cutoff: no gap, no overlap.
						const notifications = yield* PubSub.subscribe(notificationPubSub)
						const cutoff = yield* getLatestSequenceNumber
						const start = sequenceStart(options?.from, instanceId, cutoff)
						const cursorOf = seqCursorFor(instanceId)
						const matcher = filterMatcher(filter)
						const tags = [...new Set(leavesOf(filter).map((f) => f.eventTag))]
						const tagSet = new Set<string>(tags)
						const until = options?.until
						const untilHeld =
							until !== undefined &&
							(yield* sql`SELECT 1 FROM ${sql(table)} WHERE id = ${until} LIMIT 1`.pipe(
								Effect.map((rows) => rows.length > 0),
								Effect.mapError((e) => new PersistedStorageError({ cause: e }))
							))

						// Register this subscription for debug logging
						const subId = nextSubId++
						yield* Ref.update(activeSubscriptionsRef, (subs) => [
							...subs,
							{ id: subId, filterTags: tags },
						])

						yield* Effect.logDebug("Creating SQLite subscription", {
							subId,
							from: options?.from,
							start,
							cutoff,
							filterTags: tags.join(","),
						})

						// Rows come by tag; each is matched before the added backlinks
						// are derived, so a row no filter wants is never migrated.
						const decodeRows = (rows: ReadonlyArray<unknown>) =>
							Stream.fromIterable(rows).pipe(
								Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
								Stream.mapEffect((row) => decodeEntry(row)),
								Stream.map((decoded) => toLiveEventNode(eventRegistry, decoded)),
								// No stored backlink paths here until T23 (PR41): a role path
								// matches as path-free lineage. A predicate that throws fails.
								Stream.filterEffect((n) =>
									Effect.try({
										try: () =>
											matcher({
												id: n.id,
												tag: n.tag,
												occurredAt: DateTime.toEpochMillis(n.occurredAt),
												payload: n.payload,
												ancestors: n.ancestorClosure,
											}),
										catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
									})
								),
								Stream.mapEffect(migrator.apply)
							)

						/** Rows of the filters' tags in `(after, upTo]`, in sequence order. */
						const rowsBetween = (after: number, upTo: number) =>
							sql.unsafe(
								`SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
								FROM ${table}
								WHERE sequence_number > ? AND sequence_number <= ?
								  AND tag IN (${placeholders(tags)})
								ORDER BY sequence_number ASC`,
								[after, upTo, ...tags]
							)

						// History by tag and sequence range only, matched in JS, as on
						// Postgres. SQLite doesn't stream, so this reads the whole range.
						const history =
							start >= cutoff
								? Stream.empty
								: Stream.fromEffect(rowsBetween(start, cutoff)).pipe(Stream.flatMap(decodeRows))

						// Live: a notification of one of the filters' tags reads the range
						// from the last one read up to it. Rows are published after their
						// commit, and SQLite has one writer, so every number below a
						// notified one is committed: a notification that arrives late
						// was read with the range and is dropped.
						const readUpTo = yield* Ref.make(cutoff)
						const notified = Stream.fromSubscription(notifications).pipe(
							Stream.filter((n) => n.sequence_number > cutoff)
						)
						const bounded =
							until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
						const live = untilHeld
							? Stream.empty
							: bounded.pipe(
									Stream.filter((n) => tagSet.has(n.tag)),
									Stream.groupedWithin(100, Duration.millis(200)),
									Stream.mapEffect((chunk) =>
										Effect.gen(function* () {
											const after = yield* Ref.get(readUpTo)
											const upTo = Math.max(...chunk.map((n) => n.sequence_number))
											if (upTo <= after) return []
											yield* Ref.set(readUpTo, upTo)
											return yield* rowsBetween(after, upTo)
										})
									),
									Stream.flatMap(decodeRows),
									Stream.tap((e) =>
										Effect.logDebug("Live event delivered", {
											eventTag: e.tag,
											sequenceNumber: e.sequenceNumber,
										})
									)
								)

						return Stream.concat(history, live).pipe(
							Stream.mapError(
								(e) =>
									new PersistedStorageError({
										cause: e,
										message: "error in sqlite subscribe",
									})
							),
							Stream.map((event) => ({
								event,
								cursor: cursorOf(event.sequenceNumber),
							})),
							// Unregister subscription when the stream ends
							Stream.ensuring(
								Ref.update(activeSubscriptionsRef, (subs) =>
									subs.filter((s) => s.id !== subId)
								).pipe(
									Effect.tap(() =>
										Effect.logDebug("SQLite subscription unregistered", {
											subId,
										})
									)
								)
							)
						)
					}).pipe(
						Effect.withSpan("graph_eventstore.sqlite.subscribe", {
							attributes: { "eventstore.table": table },
						})
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2322): the store's EventStore.subscribe
						// member is typed per concrete filter expression F
						// (`TagsOfFilter<F>`), but this factory builds one implementation shared by
						// every caller's F, so its return (over the full `keyof Reg["events"]
						// & string`) cannot narrow to the caller's own F without this cast.
						// Same family as Postgres's subscribe (takes 2/3/4).
						// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
					)) as any,
				getLatestSequenceNumber,

				getById: <R extends Reg, T extends keyof R["events"] & string>(id: string) =>
					Effect.gen(function* () {
						yield* Effect.logDebug("Getting event by ID", { id })
						yield* Effect.annotateCurrentSpan({
							"eventstore.operation": "getById",
							"cache.key": id,
						})

						// @ts-expect-error -- Cache.get returns wider type than our specific LiveEventNode<R, T> narrowing
						const result = yield* Cache.get(cache, id) as Effect.Effect<
							LiveEventNode<R, T>,
							PersistedStorageError | EventNotFoundError,
							never
						>

						// Track cache hit
						yield* Metric.update(cacheHitsTotal, 1)
						yield* Effect.annotateCurrentSpan({
							"cache.operation": "hit",
							"cache.event_tag": result.tag,
						})

						yield* Effect.logDebug("Event retrieved", {
							id,
							tag: result.tag,
							fromCache: true,
						})

						return yield* migrator.apply(result)
					}).pipe(
						Effect.withSpan("graph_eventstore.sqlite.getById", {
							attributes: {
								"eventstore.table": table,
								"cache.key": id,
							},
						})
					),

				captureContext<const F extends Record<string, FilterExpr<Reg>>>(
					filters: F
				): Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never> {
					// @ts-expect-error -- streams record type cannot be inferred precisely
					return Effect.gen({ self: this }, function* () {
						const startTime = yield* DateTime.now
						const filterKeys = Object.keys(filters)

						yield* Effect.logDebug("Capturing context", {
							filterCount: filterKeys.length,
							filterKeys: filterKeys.join(","),
						})

						yield* Effect.annotateCurrentSpan({
							"eventstore.operation": "captureContext",
							"context.filter_count": filterKeys.length,
							"context.filter_keys": filterKeys.join(","),
						})

						const maxSeq = yield* this.getLatestSequenceNumber

						yield* Effect.logDebug("Captured sequence number", {
							sequenceNumber: maxSeq,
						})

						yield* Effect.annotateCurrentSpan({
							"context.at_sequence": maxSeq,
						})

						const streams = yield* Effect.all(
							Object.fromEntries(
								Object.entries(filters).map(([key, filter]) => [
									key,
									queryStream(filter, maxSeq, 0),
								])
							)
						)

						const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

						yield* Effect.annotateCurrentSpan({
							"context.duration_ms": durationMs,
							"context.stream_count": Object.keys(streams).length,
						})

						yield* Effect.logDebug("Context captured successfully", {
							atSequence: maxSeq,
							filterCount: filterKeys.length,
							durationMs,
						})

						return {
							streams,
							atSequence: maxSeq,
							filters,
						}
					}).pipe(
						Effect.withSpan("graph_eventstore.sqlite.captureContext", {
							attributes: {
								"eventstore.table": table,
							},
						}),
						Effect.mapError((e) => {
							return Effect.gen(function* () {
								yield* Effect.logError("Failed to capture context", {
									error: String(e),
								})
								yield* Effect.annotateCurrentSpan({
									"context.error": String(e),
									"context.success": false,
								})
								return new PersistedStorageError()
							}).pipe(Effect.runSync)
						})
					)
				},

				subscribeToLatestSequence: Effect.gen(function* () {
					yield* Effect.logDebug("Creating SQLite subscription to latest sequence numbers")

					// Attach BEFORE reading the head, and before returning: a stream
					// that attached at its first pull would miss every number
					// published in between. The subscription lives in a scope of its
					// own, closed when the stream ends.
					const scope = yield* Scope.make()
					const subscription = yield* PubSub.subscribe(notificationPubSub).pipe(
						Scope.provide(scope)
					)
					const head = yield* getLatestSequenceNumber.pipe(
						Effect.onError(() => Scope.close(scope, Exit.void))
					)

					return Stream.make(head).pipe(
						Stream.concat(
							Stream.fromSubscription(subscription).pipe(
								Stream.map((n) => n.sequence_number),
								// Published while the head was read: already in `head`.
								Stream.filter((n) => n > head)
							)
						),
						Stream.ensuring(Scope.close(scope, Exit.void))
					)
				}),
			}
		})
	)

export const liveNodesCreatedTotal = Metric.counter(
	"graph_eventstore_live_node_instances_created_total"
)

/**
 * Creates a Layer that provides the SQLite implementation of the GraphEventStore,
 * including EventStoreReader and EventStoreWriter.
 */
export const SqliteStoreLayer = (registry: SealedEventRegistry, options?: SqliteStoreOptions) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		projectLayer(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		projectLayer(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}))
	)
}

/**
 * Same as SqliteStoreLayer. Kept for callers that composed a random source
 * into it before ids were minted from the fiber's own `Random`.
 */
export const SqliteStoreLayerWith = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		projectLayer(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})),
		projectLayer(base, EventStore, EventStoreWriter, (store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		}))
	)
}

/**
 * Standalone read-side layer. Creates its own event store instance.
 * Use SqliteStoreLayerWith instead when reads and writes coexist.
 */
export const SqliteReaderLayerWith = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			getById: store.getById,
			queryStream: store.queryStream,
			queryEncodedStream: store.queryEncodedStream,
			queryCount: store.queryCount,
			subscribe: store.subscribe,
			subscribeToLatestSequence: store.subscribeToLatestSequence,
			captureContext: store.captureContext,
			getPendingLocalEvents: store.getPendingLocalEvents,
			getPendingChains: store.getPendingChains,
		})
	)

/**
 * Standalone write-side layer. Creates its own event store instance.
 * Use SqliteStoreLayerWith instead when reads and writes coexist.
 */
export const SqliteWriterLayerWith = (
	registry: SealedEventRegistry,
	options?: SqliteStoreOptions
) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreWriter,
		(store) => ({
			registry: store.registry,
			append: store.append,
			replicateFromRemote: store.replicateFromRemote,
			insertReplicatedEvent: store.insertReplicatedEvent,
			markEventsSynced: store.markEventsSynced,
		})
	)

/**
 * Maps the decoded row to the store-agnostic {@link RawEventRecord} shape
 * and hands off to the shared {@link buildLiveEventNodeShared} for the
 * ghost-backlink construction every store shares.
 *
 * Deliberately does not decode `row.payload` against the event's own
 * payload schema — see `LiveEventNodeSingle.encodedPayload`'s doc comment in
 * `GraphNode.ts`: this is the mobile store, and a mobile reader of a revised
 * event must decode it itself via `registry.events[tag].payload`.
 */
export const toLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type
): LiveEventNode<Reg, Tag> => {
	const definition = registry.events[row.tag as keyof Reg["events"] & string]
	const backlinkCount = Object.keys(definition.backlinks).length

	// Track live node creation
	Effect.runSync(
		Effect.gen(function* () {
			yield* Metric.update(liveNodesCreatedTotal, 1)
			yield* Effect.logDebug("Creating LiveEventNode", {
				eventId: row.id,
				tag: row.tag,
				sequenceNumber: row.sequence_number,
				backlinkCount,
			})
		}).pipe(Effect.orDie)
	)

	return buildLiveEventNodeShared<Reg, Tag>(
		registry,
		{
			id: row.id,
			tag: row.tag,
			backlinks: row.backlinks,
			sequenceNumber: row.sequence_number,
			occurredAt: row.occurred_at,
			persistedAt: row.persisted_at,
			syncedAt: row.synced_at,
			ancestorClosure: row.flat_ids ?? [],
		},
		row.payload,
		row.payload
	)
}
