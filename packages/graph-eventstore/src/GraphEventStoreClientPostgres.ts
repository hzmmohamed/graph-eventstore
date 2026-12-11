import { PgClient } from "@effect/sql-pg"
import type { LocalTagStats } from "./SyncPorts.js"
import { selectPendingChains } from "./PendingChains.js"
import type { PendingChainsOptions } from "./PendingChains.js"
import type { LocalOnlyOptions } from "./LocalOnly.js"
import { resolveLocalOnlyTags } from "./LocalOnly.js"
import { refusalOf } from "./EventDeletion.js"
import type { EventDeletionRefused } from "./GraphEventStoreClient.js"
import {
	Filter,
	Cache,
	Chunk,
	DateTime,
	Deferred,
	Duration,
	Effect,
	Exit,
	Result,
	HashMap,
	identity,
	Layer,
	Metric,
	Option,
	SchemaIssue,
	PubSub,
	Ref,
	Request,
	RequestResolver,
	Schedule,
	Scope,
	SchemaTransformation,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as Schema from "effect/Schema"
import { compileFragment, introspectSchema, jsonLogicToPostgresWhere } from "json-logic-effect"

import { seqCursorFor, sequenceStart } from "./Cursor.js"
import { hashDdl } from "./DdlHash.js"
import {
	ensureMetaTable,
	knownLayoutVersion,
	type MigrationStep,
	readLayoutVersion,
	runMigrations,
	ID_FORMAT_VERSION,
	StoreLayoutTooNew,
} from "./Migrations.js"
import { filterMatcher } from "./FilterMatch.js"
import { describeSqlError } from "./PostgresUtils.js"
import { makeLiveFrontier, runListenSession, watchSubscription } from "./PostgresLiveDelivery.js"
import type { HighWaterMark, LiveFrontier } from "./PostgresLiveDelivery.js"
import { decodeFailureOf } from "./ChainDecodeFailure.js"
import { ChainExecutionError, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import {
	backlinkMigrationsOf,
	lacksMigratedKey,
	makeBacklinkMigrator,
} from "./BacklinkMigration.js"
import { backlinkPathEntry, enforceCommutativity, ensureEmittable, presentBacklinks } from "./AppendChecks.js"
import { backlinkTagMismatch, EventTagSchema } from "./EventRegistry.js"
import { EventIdSchema, hashEvent } from "./EventHash.js"
import {
	buildEncodedEventNode,
	buildLiveEventNode as buildLiveEventNodeShared,
} from "./LiveEventNodeBuilder.js"
import type { CommutativityReader } from "./AppendChecks.js"
import {
	EventNotFoundError,
	EventStoreSchemaPendingError,
	InvalidBacklinkTag,
	MissingCausalParent,
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	OptimisticLockError,
	PersistedStorageError,
	UndecodableEvent,
	projectLayer,
} from "./GraphEventStoreClient.js"
import type {
	OnUndecodable,
	RangeItem,
	RangeRead,
	RangeReadOptions,
	ReadOptions,
	UndecodableReason,
	UnregisteredTagCount,
} from "./GraphEventStoreClient.js"
import { makeUuid7s } from "./Uuid7.js"
import {
	type FilterExpr,
	type LineageEventFilter,
	pinnedFilters,
	type TagsOfFilter,
} from "./LineageEventFilter.js"
import { leavesOf, lineageIds, unionLeaves } from "./FilterLeaves.js"

import type { SubscribeOptions } from "./Cursor.js"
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
import type { LiveEventNode } from "./GraphNode.js"
import type { FetchEventResponse } from "./SyncPorts.js"
import * as SqlClient from "effect/sql/SqlClient"
import type * as SqlError from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import type { Context } from "effect"
import { type Fetcher } from "./SyncPorts.js"

const formatIssue = SchemaIssue.makeFormatterDefault()

/**
 * `sequence_number` is a Postgres BIGINT: the driver decodes it as a native
 * `bigint`, not the string node-postgres used to hand back. Values are safe
 * integers in practice (the sequence never reaches 2^53), so this narrows to
 * `number` the way the string/number branches already did.
 */
const NumberFromBigInt = Schema.BigInt.pipe(
	Schema.decodeTo(
		Schema.Number,
		SchemaTransformation.transform({
			decode: (b) => Number(b),
			encode: (n) => globalThis.BigInt(n),
		})
	)
)

const EntrySql = Schema.Struct({
	id: EventIdSchema, // content-addressed event id
	tag: EventTagSchema, // Event Tag
	payload: Schema.Any, // JSONB payload
	// payload: Schema.Record({ key: Schema.String, value: Schema.Any }), // JSONB payload
	backlinks: Schema.Record(Schema.String, EventIdSchema), // JSONB Record<string, EventId>
	flat_ids: Schema.Array(EventIdSchema), // JSONB Array of ancestor ids
	/**
	 * The date parsing issue here is interesting because there is a bit of discrepancy between two different pathways with which events reach the projectors. The first one is from the initial catchup stream that is streamed from the, starting from the projection checkpoint. This is a normal query that is just a normal select from the database. In that case, the returned date is actually, sometimes it's sometimes a string. One of the two cases is either a string or a date. That's why there's a discrepancy between them. One schema cannot really handle both. The other path, which is the notifying one, the event update is sent as a text notification. I'm not sure really if we can just pass it, if we can create the JSON object and then not cast it to a text, I'm not sure. But this was the recommended thing. Anyway, I just fixed it with the schemas now.
	 */
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	synced_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number, NumberFromBigInt]),
})

const decodeEntry = Schema.decodeUnknownEffect(EntrySql)

/**
 * A stored row as a node, for the reads that can report per event: with a
 * reporter, a row that does not decode is logged, handed to it and left out
 * (`None`); without one, the read dies with the named `StoredPayloadUndecodable`.
 */
const decodeOrReport = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type,
	onUndecodable: OnUndecodable | undefined
): Effect.Effect<Option.Option<LiveEventNode<Reg, Tag>>> =>
	Result.match(decodeLiveEventNode<Reg, Tag>(registry, row), {
		onSuccess: (node) => Effect.succeed(Option.some(node)),
		onFailure: (undecodable) =>
			onUndecodable === undefined
				? Effect.die(undecodable.toDefect())
				: Effect.logDebug(
						`Stored ${undecodable.tag} ${undecodable.eventId} (seq ${undecodable.sequenceNumber}) does not decode (${undecodable.reason}); reported and left out of the read`
					).pipe(Effect.andThen(onUndecodable(undecodable)), Effect.as(Option.none())),
	})

/** Minimal payload sent via pg_notify — only id and sequence_number */
const NotifyPayload = Schema.Struct({
	id: EventIdSchema,
	sequence_number: Schema.Union([Schema.NumberFromString, Schema.Number, NumberFromBigInt]),
})
const decodeNotifyPayload = Schema.decodeUnknownEffect(NotifyPayload)

/** A cache miss of the store's event cache (`makeCachedLookup`'s batched read). */
interface GetStoredEvent extends Request.Request<
	LiveEventNode<SealedEventRegistry, string>,
	SqlError.SqlError | EventNotFoundError
> {
	readonly _tag: "GetStoredEvent"
	readonly id: string
}

const GetStoredEvent = Request.tagged<GetStoredEvent>("GetStoredEvent")

/** Ids read by one statement of the batched cache lookup. */
const BATCHED_LOOKUP_MAX_IDS = 1000

/**
 * Creates the Cached Lookup logic.
 * This should be used inside your 'make' function for the EventStore.
 */
const makeCachedLookup = <Reg extends SealedEventRegistry>(
	registry: Reg,
	sql: PgClient.PgClient, // Your postgres-array execution tool
	table: string,
	cacheHitsTotal: Metric.Counter<number>,
	cacheMissesTotal: Metric.Counter<number>
) => {
	const lookup = Effect.fn("graph_eventstore.cache_lookup")(function* (id: string) {
		yield* Effect.annotateCurrentSpan("cache.key", id)
		const startTime = yield* DateTime.now

		yield* Metric.update(cacheMissesTotal, 1)
		yield* Effect.logDebug("Cache miss, fetching from database", { id })

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "cache_lookup",
			"cache.operation": "miss",
		})

		// 1. The actual SQL query
		const rows = yield* sql`
          SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
          FROM ${sql(table)}
          WHERE id = ${id}
        `
		const row = rows[0]
		if (!row) {
			yield* Effect.logWarning("Event not found in database", { id })
			return yield* Effect.fail(new EventNotFoundError({ id }))
		}

		// 2. Decode using the helper we built
		// We use the 'toLiveEventNode' function that handles
		// the immediate -> ghost transformation
		const node = toLiveEventNode(registry, Schema.decodeUnknownSync(EntrySql)(row))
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

	/**
	 * The cache's misses, batched: the misses requested together (a step's
	 * concurrent handlers, a lookup resolver's batch) are read by one
	 * `id = ANY($1)` per {@link BATCHED_LOOKUP_MAX_IDS} ids instead of one
	 * statement each (2026-11-06: 2.47 M single-id reads in production's
	 * replay, one per backlinked parent a handler fetched). Each entry
	 * completes on its own: an id not stored fails as `EventNotFoundError`, a
	 * row that does not decode dies for that entry only, as the single read.
	 */
	const batchedResolver = RequestResolver.make(
		(entries: Arr.NonEmptyArray<Request.Entry<GetStoredEvent>>) =>
			Effect.forEach(
				Arr.chunksOf(entries, BATCHED_LOOKUP_MAX_IDS),
				(chunk) =>
					sql
						.unsafe<Record<string, unknown>>(
							`SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
							 FROM ${quoteIdentifier(table)} WHERE id = ANY($1::text[])`,
							[Arr.dedupe(Arr.map(chunk, (e) => e.request.id))]
						)
						.withoutTransform.pipe(
							Effect.map((rows) =>
								HashMap.fromIterable(Arr.map(rows, (row) => [String(row["id"]), row] as const))
							),
							Effect.flatMap((found) =>
								Effect.forEach(
									chunk,
									(e) =>
										Option.match(HashMap.get(found, e.request.id), {
											onNone: () =>
												Effect.logWarning("Event not found in database", { id: e.request.id }).pipe(
													Effect.andThen(
														Request.fail(e, new EventNotFoundError({ id: e.request.id }))
													)
												),
											onSome: (row) =>
												Effect.flatMap(
													Effect.exit(
														Effect.sync(() =>
															toLiveEventNode(registry, Schema.decodeUnknownSync(EntrySql)(row))
														)
													),
													(exit) => Request.complete(e, exit)
												),
										}),
									{ discard: true }
								)
							),
							Effect.catchTag("SqlError", (error) =>
								Effect.forEach(chunk, (e) => Request.fail(e, error), { discard: true })
							)
						),
				{ discard: true }
			)
	)

	/** A cache miss: counted, then read with the misses requested alongside it. */
	const batchedLookup = (id: string) =>
		Metric.update(cacheMissesTotal, 1).pipe(
			Effect.andThen(Effect.request(GetStoredEvent({ id }), batchedResolver))
		)

	return Cache.make({
		capacity: 10_000, // Adjust based on memory
		timeToLive: "5 minutes",
		lookup: batchedLookup,
	}).pipe(
		Effect.map((cache) => ({
			cache,
			/**
			 * A cached event, read in the CALLER's fiber on a miss. `Cache` runs
			 * its lookup under the context it was built with, so a miss inside
			 * `append`'s transaction would borrow a second pool connection — two
			 * per append, and a deadlock once the pool is exhausted. Reading here
			 * goes through the caller's transaction instead.
			 */
			getInFiber: (id: string) =>
				Cache.getOption(cache, id).pipe(
					Effect.flatMap(
						Option.match({
							onSome: Effect.succeed,
							onNone: () => lookup(id).pipe(Effect.tap((node) => Cache.set(cache, id, node))),
						})
					)
				),
		}))
	)
}

/** What append reads of an external parent: its tag, ancestor closure and backlink paths. */
interface ParentMeta {
	readonly tag: string
	readonly flatIds: ReadonlyArray<string>
	readonly backlinkPaths: Record<string, unknown>
}

/** Parent metadata entries kept per store client (a few hundred bytes each). */
const PARENT_META_CACHE_CAPACITY = 50_000

/** The (tag, sequence_number) index of an events table (the projectors' per-tag range reads). */
const tagSequenceIndexOf = (table: string) => `${table}_tag_sequence_idx`

/** The (tag, ancestor) lineage index of an events table: every tagged `tracesTo` read. */
export const tagLineageIndexOf = (table: string) => `${table}_tag_lineage_idx`

/**
 * A partial expression index on one payload field, scoped to one tag: a
 * decode-time lookup (`UserAccountsFromAuthSystemId`, chained lineage
 * filters §2 step "a small index") that would otherwise scan the whole tag
 * through `(tag, sequence_number)` and filter every row's payload. Named
 * `<table>_<tag>_<field>_idx` so several fields and tags can each have one.
 */
export const payloadFieldIndexOf = (table: string, tag: string, field: string) =>
	`${table}_${tag}_${field}_idx`.toLowerCase()

/**
 * The (tag, ancestor) key of a row, `{ "<tag>": flat_ids }`, which the lineage
 * index is built on. GIN `jsonb_path_ops` hashes each path whole, so the index
 * holds one entry per (tag, ancestor) pair: a probe for one tag's events under
 * an ancestor reads exactly those, however many events of other tags the
 * ancestor has (an account is the ancestor of every ping its field researcher
 * sent; chained lineage filters §3c). `jsonb_set` is IMMUTABLE, so it is
 * indexable as is (`jsonb_build_object` is STABLE and is not): no wrapper
 * function, so a query never depends on DDL having run. Queries must spell it
 * exactly so, or the planner won't match the index expression.
 */
const TAG_LINEAGE = "jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)"

/**
 * `tag`'s events whose ancestor closure holds every id in `ancestors`, as a
 * probe of the (tag, ancestor) lineage index. Callers keep their own
 * `tag = …`: it is implied, but without it a generic plan (a prepared
 * statement Postgres has stopped re-planning) intersects the probe with the
 * whole sequence index for a `sequence_number` range; with it, with the tag's
 * rows of the (tag, sequence_number) index, as before this index.
 */
export const tagLineageCondition = (
	sql: SqlClient.SqlClient,
	tag: string,
	/** Ancestor ids; `unknown` because a filter's `tracesTo` values flatten to it. */
	ancestors: ReadonlyArray<unknown>
) => sql`${sql.literal(TAG_LINEAGE)} @> ${JSON.stringify({ [tag]: ancestors })}::jsonb`

/**
 * Above this many tags a range read filters the sequence index instead of
 * merging one read per tag (the shared feed's union of every projector's tags).
 */
const PER_TAG_READ_MAX_TAGS = 64

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`

export interface PostgresStoreOptions extends LocalOnlyOptions {
	readonly tableName?: string
	/**
	 * Interval at which the shared LISTEN connection is proactively cycled
	 * to prevent silent TCP disconnects from intermediate network appliances.
	 * Defaults to 30 minutes.
	 */
	readonly listenCycleInterval?: Duration.Input
	/**
	 * Run the schema migration (events table, meta table, sync-status
	 * sidecar). `false` for services that only read the store and are not
	 * members of its owner role: they wait until an owner service has
	 * migrated the current DDL hash instead. Defaults to true.
	 */
	readonly migrate?: boolean
	/**
	 * Live subscriptions rescan the store at least this often, whether or not
	 * a NOTIFY arrived: the safety net for lost notifications. Defaults to 5
	 * seconds.
	 */
	readonly livePollInterval?: Duration.Input
	/**
	 * Last resort for a sequence gap whose writer never finishes: after this
	 * long the frontier skips it anyway (with a warning). Gaps whose writers
	 * have finished (rollbacks, numbers burned by converged inserts) are
	 * skipped as soon as that is known. Defaults to 10 seconds.
	 */
	readonly gapTimeout?: Duration.Input
	/**
	 * Warn when a live subscription has not advanced for this long while the
	 * store has moved past it. Defaults to 2 minutes.
	 */
	readonly stallWarnAfter?: Duration.Input
	/**
	 * Materialise backlinks added by `EventRegistry.addBacklink` for events
	 * stored before them into the `<table>_backlink_migrations` side table, in a
	 * background pass at startup (resumable: a watermark per migrated tag lives
	 * in the schema-meta table). Only owner services (`migrate !== false`) run
	 * it. Reads derive missing rows lazily either way. Defaults to true.
	 */
	readonly backfillBacklinkMigrations?: boolean
	/**
	 * Run the store's background machinery at start (serverless leapfrog §2).
	 * `true` (the default, the Kubernetes services): the LISTEN connection,
	 * the safe frontier's poll (`livePollInterval`), the schema migration or
	 * the wait for it (`migrate`), and the backlink-migration backfill.
	 *
	 * `false`, for short-lived hosts that only append and read by sequence (a
	 * Lambda: gql-api, the sync server, the drain): none of them. No LISTEN,
	 * no poll, no DDL and no schema-version check at start; `subscribe` and
	 * `safeFrontier` are unavailable (a step reads a committed token, which is
	 * settled without a frontier), and `subscribeToLatestSequence` emits the
	 * head once. The schema migration and the backfill then run only when
	 * asked for explicitly (`migrate: true`, `backfillBacklinkMigrations:
	 * true`), and the backfill runs before the layer is built rather than in
	 * the background: the deploy step owns them.
	 */
	readonly live?: boolean
	/**
	 * Runs after the commit of an append that inserted at least one event,
	 * with its last sequence number (the outermost transaction's commit when
	 * nested). A host without a listener tells its consumers here: gql-api on
	 * Lambda wakes the projector drain (serverless leapfrog §1). Never fails
	 * the append: its errors are the hook's to handle.
	 */
	readonly onAppended?: (lastSequenceNumber: number) => Effect.Effect<void>
}

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: PostgresStoreOptions
): Effect.Effect<
	Context.Service.Shape<typeof EventStore>,
	SqlError.SqlError | EventStoreSchemaPendingError | StoreLayoutTooNew,
	// The scope of the layer that builds the store: its background loops live in it.
	PgClient.PgClient | Scope.Scope
> =>
	Effect.withSpan("graph_eventstore.client.make", { root: true })(
		Effect.gen(function* () {
			const sql = yield* PgClient.PgClient
			const table = options?.tableName ?? "events"
			/**
			 * Sidecar table holding mutable sync state so `table` itself stays
			 * strictly append-only (never UPDATEd): the event log is immutable,
			 * and its readers (projectors, replication) rely on that.
			 */
			const syncStatusTable = `${table}_sync_status`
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
			/** `table` with migrated backlinks merged in, for SQL consumers. */
			const effectiveBacklinksView = `${table}_effective_backlinks`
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
			const subscriptionEventsTotal = Metric.counter("graph_eventstore_subscription_events_total", {
				description: "Total events delivered via subscriptions",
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

			// ================================================================
			// Schema migration: numbered steps over a layout record (MG01)
			// ================================================================
			// The layout record (layout version, id format version, applied
			// steps) lives in a sidecar meta table, with the instance id and the
			// backlink-migration watermarks. The steady-state fast path is one
			// cheap SELECT of the layout version; a step runs only when the
			// recorded layout is older than the steps below (`Migrations.ts`).
			const schemaMetaTable = `${table}_schema_meta`

			const migrationDdl: ReadonlyArray<{
				readonly span: string
				readonly statement: string
			}> = [
				{
					span: "create_table",
					statement: `
						CREATE TABLE IF NOT EXISTS "${table}" (
							id TEXT PRIMARY KEY,
							sequence_number BIGINT GENERATED ALWAYS AS IDENTITY,
							tag TEXT NOT NULL,
							payload JSONB NOT NULL,
							backlinks JSONB NOT NULL,
							flat_ids JSONB NOT NULL,
							occurred_at TIMESTAMPTZ NOT NULL,
							persisted_at TIMESTAMPTZ NOT NULL,
							synced_at TIMESTAMPTZ NOT NULL
						)`,
				},
				{
					span: "create_index_tag",
					statement: `CREATE INDEX IF NOT EXISTS idx_tag ON "${table}" (tag)`,
				},
				{
					span: "create_index_synced_at",
					statement: `CREATE INDEX IF NOT EXISTS idx_synced_at ON "${table}" (synced_at)`,
				},
				{
					span: "create_index_lineage",
					statement: `CREATE INDEX IF NOT EXISTS idx_lineage ON "${table}" USING GIN (flat_ids)`,
				},
				// The ADD COLUMN statements are wrapped in a catalog-checked DO
				// block instead of relying on ADD COLUMN IF NOT EXISTS: the shape
				// check keeps re-runs genuinely ALTER-free (no ALTER TABLE, and
				// so no lock on the events table, when the column is already
				// there), and an external DDL guard, should one be installed on
				// this table, would reject the ALTER before Postgres evaluated
				// IF NOT EXISTS.
				{
					span: "add_column_backlink_paths",
					statement: `
						DO $do$
						BEGIN
							IF NOT EXISTS (
								SELECT 1 FROM information_schema.columns
								WHERE table_schema = 'public'
									AND table_name = '${table}'
									AND column_name = 'backlink_paths'
							) THEN
								ALTER TABLE "${table}" ADD COLUMN backlink_paths JSONB NOT NULL DEFAULT '{}';
							END IF;
						END
						$do$;`,
				},
				{
					span: "add_column_persisted_at",
					statement: `
						DO $do$
						BEGIN
							IF NOT EXISTS (
								SELECT 1 FROM information_schema.columns
								WHERE table_schema = 'public'
									AND table_name = '${table}'
									AND column_name = 'persisted_at'
							) THEN
								ALTER TABLE "${table}" ADD COLUMN persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
							END IF;
						END
						$do$;`,
				},
				{
					// Split from the trigger below: a prepared statement (the
					// protocol `sql.unsafe` now always uses) accepts exactly one
					// command, and these were one string with two.
					span: "create_notify_function",
					statement: `
						CREATE OR REPLACE FUNCTION notify_event_inserted()
						RETURNS TRIGGER AS $$
						BEGIN
							-- Minimal payload: only id and sequence_number.
							-- Consumers batch these notifications and query the events table
							-- for the full rows, avoiding pg_notify's 8KB size limit.
							PERFORM pg_notify(
								'event_updates',
								json_build_object(
									'id', NEW.id,
									'sequence_number', NEW.sequence_number
								)::text
							);
							RETURN NEW;
						END;
						$$ LANGUAGE plpgsql;`,
				},
				{
					span: "create_notify_trigger",
					statement: `
						CREATE OR REPLACE TRIGGER trg_event_inserted
						AFTER INSERT ON "${table}"
						FOR EACH ROW EXECUTE FUNCTION notify_event_inserted();`,
				},
			]

			/**
			 * The hash of the DDL above as the last hash-gated build stored it
			 * (`ddl_hash`): a store that has it needs no statement to reach
			 * layout 1. The DDL above is frozen as the baseline; a later change
			 * to the table is a new numbered step, never an edit to it.
			 */
			const baselineDdlHash = hashDdl(migrationDdl.map((d) => d.statement))

			/**
			 * The numbered steps of this store's layout (MG01): each runs once,
			 * in a transaction of its own under the setup lock, and is recorded
			 * in `schemaMetaTable` (`Migrations.ts`).
			 */
			const migrationSteps: ReadonlyArray<MigrationStep> = [
				{
					// Layout 1, the baseline. A fresh store runs the DDL above; a
					// store migrated by a hash-gated build at today's hash runs
					// nothing (no data change); one at an older hash runs the
					// DDL, which is idempotent, as that build did.
					id: 1,
					name: "baseline",
					run: Effect.gen(function* () {
						const stored = yield* sql`
							SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'ddl_hash'
						`.withoutTransform.pipe(Effect.map((rows) => rows[0]?.value as string | undefined))
						if (stored === baselineDdlHash) {
							yield* Effect.logInfo("eventstore init: table at the baseline DDL hash, recording layout 1")
							return
						}
						yield* Effect.forEach(
							migrationDdl,
							({ span, statement }) =>
								sql.unsafe(statement).withoutTransform.pipe(
									Effect.withSpan(`graph_eventstore.init.${span}`, {
										attributes: { "db.table": table },
									})
								),
							{ discard: true }
						)
					}),
				},
			]
			const knownLayout = knownLayoutVersion(migrationSteps)

			// Owner services migrate; readers (migrate: false) wait for them.
			const migrateSchema = Effect.gen(function* () {
				yield* ensureMetaTable(sql, schemaMetaTable).pipe(
					Effect.withSpan("graph_eventstore.init.create_schema_meta_table", {
						attributes: { "db.table": schemaMetaTable },
					})
				)

				// DML on the meta table, not DDL on the events table.
				yield* sql`
					INSERT INTO ${sql(schemaMetaTable)} (key, value)
					VALUES ('instance_id', gen_random_uuid()::text)
					ON CONFLICT (key) DO NOTHING
				`.withoutTransform

				// pg_advisory_xact_lock serializes concurrent boots (prevents
				// "tuple concurrently updated" from parallel CREATE OR REPLACE of
				// the notify function) and — unlike a session lock — is taken on
				// the connection that runs the step, and released at its commit or
				// rollback. A step is sound only while it is ADDITIVE on ${table}
				// (the projectors read it while it migrates); a DROP/RENAME on
				// ${table} must be a coordinated migration instead.
				const lockKey = 2147483647
				const run = yield* runMigrations(sql, {
					table,
					metaTable: schemaMetaTable,
					steps: migrationSteps,
					lock: sql`SELECT pg_advisory_xact_lock(${lockKey})`.withoutTransform.pipe(Effect.asVoid),
				}).pipe(
					Effect.withSpan("graph_eventstore.init.migrate_schema", {
						attributes: { "db.table": table, "db.layout_version": knownLayout },
					})
				)
				yield* Effect.logInfo(
					run.applied.length === 0
						? `eventstore init: table=${table} at layout ${knownLayout}, nothing to migrate`
						: `eventstore init: table=${table} migrated to layout ${knownLayout} (${run.applied.map((s) => `${s.id} ${s.name}`).join(", ")})`
				)

				// ================================================================
				// sequence_number index (live delivery reads by sequence range)
				// ================================================================
				// Outside the hashed DDL on purpose: an index does not change the
				// table's shape, so it must not change ddl_hash and re-run the
				// migration transaction. Built CONCURRENTLY so a large table keeps
				// taking appends meanwhile, and catalog-checked so a steady-state
				// boot runs no DDL. Not fatal: without it the live scans fall back
				// to sequential scans, which is slow but still correct.
				// On an empty table (a fresh store) this index and the lineage
				// index below are built plainly: CONCURRENTLY would wait out every
				// open snapshot in the database for nothing.
				const concurrently = yield* sql<{ empty: boolean }>`
					SELECT NOT EXISTS (SELECT 1 FROM ${sql(table)}) AS empty
				`.withoutTransform.pipe(
					Effect.map((rows) => sql.literal(rows[0]?.empty === true ? "" : "CONCURRENTLY")),
					Effect.orElseSucceed(() => sql.literal("CONCURRENTLY"))
				)
				const sequenceIndex = `${table}_sequence_number_idx`
				const sequenceIndexState = sql<{ valid: boolean }>`
					SELECT i.indisvalid AS valid
					FROM pg_index i
					JOIN pg_class c ON c.oid = i.indexrelid
					WHERE i.indrelid = to_regclass(quote_ident(${table}))
					  AND c.relname = ${sequenceIndex}
				`.withoutTransform.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => r.valid)))
				yield* sequenceIndexState.pipe(
					Effect.flatMap(
						Option.match({
							onNone: () =>
								sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(sequenceIndex)} ON ${sql(table)} (sequence_number)`.withoutTransform.pipe(
									Effect.andThen(Effect.logInfo(`eventstore init: created ${sequenceIndex}`))
								),
							onSome: (valid) =>
								valid
									? Effect.void
									: Effect.logWarning(
											`eventstore init: ${sequenceIndex} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. Live scans use sequential scans until then.`
										),
						})
					),
					Effect.catch((e) =>
						Effect.logWarning(
							`eventstore init: could not create ${sequenceIndex}; live scans use sequential scans until it exists`,
							e
						)
					),
					Effect.withSpan("graph_eventstore.init.create_sequence_index", {
						attributes: { "db.table": table },
					})
				)

				// ================================================================
				// lineage index: (tag, ancestor), jsonb_path_ops
				// ================================================================
				// GIN (TAG_LINEAGE jsonb_path_ops) WITH (fastupdate = off): one
				// entry per (tag, ancestor) pair, so a tagged `tracesTo` read is
				// exact whatever the ancestor's other descendants (chained lineage
				// filters §5 step 4). Every lineage condition in this file probes
				// it (`tagLineageCondition`); none reads `flat_ids @>` alone any
				// more, so the indexes on bare `flat_ids` go once it is valid: the
				// hashed DDL's `idx_lineage` (default jsonb_ops, still created on
				// a fresh database, since changing it would change ddl_hash) and
				// the `jsonb_path_ops` index that replaced it. Outside the hashed
				// DDL as the sequence index: an index is not a shape change. The
				// drops wait for a valid new index, so an interrupted build never
				// leaves lineage reads with no index; DROP INDEX CONCURRENTLY
				// cannot run inside a transaction block, and this block runs
				// outside one. On an empty table (a fresh store) all of it runs
				// plainly: there are no rows to keep appending to, and
				// CONCURRENTLY would wait out every open snapshot in the database
				// for nothing.
				const lineageIndex = tagLineageIndexOf(table)
				const indexState = (name: string) =>
					sql<{ valid: boolean }>`
						SELECT i.indisvalid AS valid
						FROM pg_index i
						JOIN pg_class c ON c.oid = i.indexrelid
						WHERE i.indrelid = to_regclass(quote_ident(${table}))
						  AND c.relname = ${name}
					`.withoutTransform.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => r.valid)))
				const dropIndex = (name: string) =>
					indexState(name).pipe(
						Effect.flatMap(
							Option.match({
								onNone: () => Effect.void,
								onSome: () =>
									sql`DROP INDEX ${concurrently} IF EXISTS ${sql(name)}`.withoutTransform.pipe(
										Effect.andThen(
											Effect.logInfo(
												`eventstore init: dropped ${name} (replaced by ${lineageIndex})`
											)
										)
									),
							})
						)
					)
				const dropOldLineageIndexes = Effect.forEach(
					["idx_lineage", `${table}_lineage_pathops_idx`],
					dropIndex,
					{ discard: true }
				)
				yield* indexState(lineageIndex).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () =>
								sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(lineageIndex)} ON ${sql(table)} USING GIN ((${sql.literal(TAG_LINEAGE)}) jsonb_path_ops) WITH (fastupdate = off)`.withoutTransform.pipe(
									Effect.andThen(Effect.logInfo(`eventstore init: created ${lineageIndex}`)),
									Effect.andThen(indexState(lineageIndex)),
									Effect.flatMap((valid) =>
										Option.contains(valid, true) ? dropOldLineageIndexes : Effect.void
									)
								),
							onSome: (valid) =>
								valid
									? dropOldLineageIndexes
									: Effect.logWarning(
											`eventstore init: ${lineageIndex} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. Lineage filters use the flat_ids indexes, if present, until then (as bitmap intersections with the tag).`
										),
						})
					),
					Effect.catch((e) =>
						Effect.logWarning(
							`eventstore init: could not create ${lineageIndex} or drop the flat_ids indexes; lineage filters keep whichever index exists`,
							e
						)
					),
					Effect.withSpan("graph_eventstore.init.create_lineage_index", {
						attributes: { "db.table": table },
					})
				)
				// ================================================================
				// Payload field indexes: decode-time lookups on one small tag
				// ================================================================
				// A handful of command inputs decode a wire id into the event it
				// names by a payload field (`UserAccountsFromAuthSystemId`,
				// `EventStoreOrgIdFromAuthSystemOrgId`), reading the whole tag and
				// filtering in Postgres through `(tag, sequence_number)` (chained
				// lineage filters §2 step "a small index", 2026-11-09). A partial
				// expression index on the field, scoped to the tag, turns that into
				// an index probe: `(payload->>'authSystemId') WHERE tag =
				// 'UserAccountCreated'`, and the same for `email` (bulk field
				// researcher designation by email). As with the lineage and sequence
				// indexes above: outside the hashed DDL (not a shape change),
				// CONCURRENTLY on a table with rows, catalog-checked, not fatal — a
				// read without it falls back to the whole-tag scan, slower but
				// correct. The query must spell the key as literal SQL, not a bound
				// parameter, for the planner to match it (`pgFieldAccess`,
				// json-logic-effect).
				const payloadFieldIndexes: ReadonlyArray<{
					readonly tag: string
					readonly field: string
				}> = [
					{ tag: "UserAccountCreated", field: "authSystemId" },
					{ tag: "UserAccountCreated", field: "email" },
				]
				yield* Effect.forEach(
					payloadFieldIndexes,
					({ tag, field }) => {
						const indexName = payloadFieldIndexOf(table, tag, field)
						return indexState(indexName).pipe(
							Effect.flatMap(
								Option.match({
									onNone: () =>
										sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(indexName)} ON ${sql(table)} ((payload->>${sql.literal(`'${field}'`)})) WHERE tag = ${sql.literal(`'${tag}'`)}`.withoutTransform.pipe(
											Effect.andThen(Effect.logInfo(`eventstore init: created ${indexName}`))
										),
									onSome: (valid) =>
										valid
											? Effect.void
											: Effect.logWarning(
													`eventstore init: ${indexName} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. The decode-time lookup scans the tag until then.`
												),
								})
							),
							Effect.catch((e) =>
								Effect.logWarning(
									`eventstore init: could not create ${indexName}; the decode-time lookup scans the tag until it exists`,
									e
								)
							),
							Effect.withSpan("graph_eventstore.init.create_payload_field_index", {
								attributes: { "db.table": table, "db.tag": tag, "db.field": field },
							})
						)
					},
					{ discard: true }
				)
				// ================================================================
				// (tag, sequence_number) index: the projectors' range reads
				// ================================================================
				// A projector reads `(checkpoint, head]` of its own tags. Through
				// the sequence index alone that walks every row in between and
				// throws away the other tags' (production: mostly pings, so ~16
				// rows read per row kept for a projector that reads no pings);
				// with this index `readRange` reads each tag's rows and merges
				// them (analytics projector performance §4: 0.64 ms instead of
				// 5.6 ms a 500-row step). Outside the hashed DDL, CONCURRENTLY on
				// a table with rows, catalog-checked, not fatal: as the sequence
				// index above. `readRange` uses the per-tag read only once it is
				// valid.
				const tagSequenceIndex = tagSequenceIndexOf(table)
				yield* indexState(tagSequenceIndex).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () =>
								sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(tagSequenceIndex)} ON ${sql(table)} (tag, sequence_number)`.withoutTransform.pipe(
									Effect.andThen(Effect.logInfo(`eventstore init: created ${tagSequenceIndex}`))
								),
							onSome: (valid) =>
								valid
									? Effect.void
									: Effect.logWarning(
											`eventstore init: ${tagSequenceIndex} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. Range reads filter the sequence index until then.`
										),
						})
					),
					Effect.catch((e) =>
						Effect.logWarning(
							`eventstore init: could not create ${tagSequenceIndex}; range reads filter the sequence index until it exists`,
							e
						)
					),
					Effect.withSpan("graph_eventstore.init.create_tag_sequence_index", {
						attributes: { "db.table": table },
					})
				)

				// ================================================================
				// Sync-status sidecar (pending-queue design)
				// ================================================================
				// Design choice: PENDING-QUEUE over full mirror. A row exists in the
				// sidecar iff the event is locally originated AND not yet synced to
				// remotes (the old `is_replicated = FALSE AND is_synced = FALSE`).
				// Rows are inserted in the same transaction as the event insert and
				// DELETEd by markEventsSynced — the events table is never UPDATEd.
				// This is lossless for the public interface: `is_replicated` /
				// `is_synced` were only ever read through the conjunction above
				// (getPendingLocalEvents / getPendingChains), never independently.
				// ON DELETE CASCADE keeps dev/test truncation of the events table
				// working; production events are append-only and never deleted.
				yield* sql`
					CREATE TABLE IF NOT EXISTS ${sql(syncStatusTable)} (
						event_id TEXT PRIMARY KEY REFERENCES ${sql(table)} (id) ON DELETE CASCADE
					)`.withoutTransform.pipe(
					Effect.withSpan("graph_eventstore.init.create_sync_status_table", {
						attributes: { "db.table": syncStatusTable },
					})
				)

				// ================================================================
				// Backlink-migration side table + effective-backlinks view
				// ================================================================
				// Outside the hashed DDL on purpose, like the sequence index: neither
				// changes the events table's shape, so neither may change ddl_hash
				// and re-run the migration.
				yield* sql`
					CREATE TABLE IF NOT EXISTS ${sql(migrationsTable)} (
						event_id TEXT NOT NULL,
						key TEXT NOT NULL,
						tag TEXT NOT NULL,
						target_id TEXT,
						PRIMARY KEY (event_id, key)
					)`.withoutTransform.pipe(
					Effect.withSpan("graph_eventstore.init.create_backlink_migrations_table", {
						attributes: { "db.table": migrationsTable },
					})
				)
				// Created once, never replaced: a view something already depends on (a
				// stream table, a grant) must not be dropped and recreated on every
				// boot. Stored keys win over migrated ones (right side of `||`). Not
				// fatal: only SQL consumers read it, never this store.
				yield* sql
					.unsafe(
						`DO $do$
						BEGIN
							IF to_regclass(quote_ident('${effectiveBacklinksView}')) IS NULL THEN
								CREATE VIEW "${effectiveBacklinksView}" AS
								SELECT e.id,
								       e.tag,
								       e.sequence_number,
								       e.occurred_at,
								       COALESCE(m.migrated, '{}'::jsonb) || e.backlinks AS backlinks,
								       e.backlinks AS stored_backlinks
								FROM "${table}" e
								LEFT JOIN (
									SELECT event_id, jsonb_object_agg(key, target_id) AS migrated
									FROM "${migrationsTable}"
									WHERE target_id IS NOT NULL
									GROUP BY event_id
								) m ON m.event_id = e.id;
							END IF;
						END
						$do$;`
					)
					.withoutTransform.pipe(
						Effect.catch((e) =>
							Effect.logWarning(
								`eventstore init: could not create ${effectiveBacklinksView}; SQL consumers must join ${migrationsTable} themselves`,
								e
							)
						),
						Effect.withSpan("graph_eventstore.init.create_effective_backlinks_view", {
							attributes: { "db.table": effectiveBacklinksView },
						})
					)

				// Legacy migration: older schemas kept mutable is_replicated/is_synced
				// columns on the events table. Backfill the sidecar from them, then
				// DROP the columns (their indexes are dropped automatically) so no
				// UPDATE-able column remains to break append-only guarantees.
				const legacyColumns = yield* sql`
					SELECT column_name FROM information_schema.columns
					WHERE table_schema = 'public'
						AND table_name = ${table}
						AND column_name IN ('is_replicated', 'is_synced')`.withoutTransform

				yield* Effect.when(
					Effect.gen(function* () {
						yield* Effect.logInfo("eventstore init: migrating legacy sync columns to sidecar")
						yield* sql`
							INSERT INTO ${sql(syncStatusTable)} (event_id)
							SELECT id FROM ${sql(table)}
							WHERE is_replicated = FALSE AND is_synced = FALSE
							ON CONFLICT (event_id) DO NOTHING`.withoutTransform
						// yield* sql`
						// 	ALTER TABLE ${sql(table)}
						// 	DROP COLUMN IF EXISTS is_replicated,
						// 	DROP COLUMN IF EXISTS is_synced`.withoutTransform
						yield* Effect.logInfo("eventstore init: legacy sync columns dropped")
					}).pipe(
						sql.withTransaction,
						Effect.withSpan("graph_eventstore.init.migrate_sync_columns", {
							attributes: { "db.table": table, "db.sidecar": syncStatusTable },
						})
					),
					Effect.sync(() => legacyColumns.length === 2)
				)
			})

			const awaitMigrated = readLayoutVersion(sql, schemaMetaTable).pipe(
				Effect.map(Option.getOrElse(() => 0)),
				// A newer layout never becomes this code's: refuse at once.
				Effect.filterOrFail(
					(recorded) => recorded <= knownLayout,
					(recorded) => new StoreLayoutTooNew({ table, recorded, known: knownLayout })
				),
				Effect.filterOrFail(
					(recorded) => recorded === knownLayout,
					() => new EventStoreSchemaPendingError({ table, expectedLayout: knownLayout })
				),
				// A missing meta table (fresh database) or an older layout means an
				// owner service has not migrated yet. Poll for ~2 minutes, then fail
				// so the container restarts and tries again.
				Effect.tapError((e) =>
					e._tag === "StoreLayoutTooNew"
						? Effect.void
						: Effect.logInfo(
								`eventstore init: waiting for ${table} layout ${knownLayout} (migrate: false)`
							)
				),
				Effect.retry({
					schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(60)]),
					while: (e) => e._tag !== "StoreLayoutTooNew",
				}),
				Effect.catchTag("SqlError", () =>
					Effect.fail(new EventStoreSchemaPendingError({ table, expectedLayout: knownLayout }))
				)
			)

			if (runMigrate) yield* migrateSchema
			else if (live) yield* awaitMigrated

			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.withoutTransform.pipe(
					Effect.map((rows) => String(rows[0]?.value))
				)

			/**
			 * The occurredAt windows, OR-ed per filter so one filter's window never
			 * restricts another's tag. Empty when no filter has one. Values are
			 * bound as ISO text with an explicit cast, so the parameter type is
			 * unambiguous.
			 */
			const windowClause = (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>) =>
				filters.some((f) => f.occurredAt !== undefined)
					? sql`AND (${filters
							.map(
								(f) => sql`(tag = ${f.eventTag}
									${f.occurredAt?.from === undefined ? sql`` : sql`AND occurred_at >= ${DateTime.formatIso(f.occurredAt.from)}::timestamptz`}
									${f.occurredAt?.to === undefined ? sql`` : sql`AND occurred_at < ${DateTime.formatIso(f.occurredAt.to)}::timestamptz`})`
							)
							.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)})`
					: sql``

			/**
			 * One filter's `ids`: `id IN (…)` (the primary key), nothing for a
			 * filter without ids, `false` for empty ids (no event).
			 */
			const idsCondition = (ids: ReadonlyArray<string> | undefined) =>
				ids === undefined
					? sql``
					: ids.length === 0
						? sql`AND false`
						: sql`AND id IN ${sql.in([...ids])}`

			/**
			 * The `ids` of several filters, OR-ed per filter (as the windows are) so
			 * one filter's ids never restrict another's tag. Empty when no filter
			 * has ids.
			 */
			const idsClause = (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>) =>
				filters.some((f) => f.ids !== undefined)
					? sql`AND (${filters
							.map((f) => sql`(tag = ${f.eventTag} ${idsCondition(f.ids)})`)
							.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)})`
					: sql``

			/**
			 * The ancestors of several filters, pooled (as every store pools them
			 * for a multi-filter read: the TODO in `queryStream`), as one (tag,
			 * ancestor) probe per tag, OR-ed: the same rows as `tag IN (…) AND
			 * flat_ids @> $ancestors`, through the lineage index. Empty when no
			 * filter has ancestors.
			 */
			const pooledLineageClause = (
				tags: ReadonlyArray<string>,
				ancestors: ReadonlyArray<unknown>
			) =>
				ancestors.length === 0
					? sql``
					: sql`AND (${Arr.dedupe(tags)
							.map((tag) => tagLineageCondition(sql, tag, ancestors))
							.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)})`

			const buildSingleFilterCondition = <R extends Reg, T extends keyof R["events"] & string>(
				filter: LineageEventFilter<R, T>,
				options: {
					minSequenceNumber?: number
					maxSequence?: number
				} = {}
			) => {
				// 1. Prepare Payload Logic. The returned Fragment carries its own
				// bound parameters (field paths and literal values alike) — never
				// text spliced into the query — so it's interpolated directly
				// below rather than via `sql.unsafe`.
				const payloadTypeMap = introspectSchema(eventRegistry["events"][filter.eventTag]["payload"])

				const payloadWhere = jsonLogicToPostgresWhere(
					filter.payloadPredicate,
					payloadTypeMap,
					"payload"
				)

				// 2. Prepare Lineage Logic (Flattened ancestors): a probe of the
				// (tag, ancestor) index, `tagLineageCondition` (built outside the
				// hashed DDL at init). It is containment only: jsonb_path_ops
				// supports `@>` and nothing else, so a `?` / `?|` filter would
				// seq-scan. No ancestors: the tag alone.
				// Role paths are not matched here until T23 (PR40): a superset.
				const requiredAncestors = lineageIds(filter.tracesTo as never)

				// 3. Construct the SQL fragment
				return sql`(
    tag = ${filter.eventTag}
    AND ${payloadWhere}
    ${
			options.minSequenceNumber !== undefined
				? sql`AND sequence_number >= ${options.minSequenceNumber}`
				: sql``
		}
    ${
			options.maxSequence !== undefined ? sql`AND sequence_number <= ${options.maxSequence}` : sql``
		}
    ${filter.occurredAt?.from === undefined ? sql`` : sql`AND occurred_at >= ${DateTime.formatIso(filter.occurredAt.from)}::timestamptz`}
    ${filter.occurredAt?.to === undefined ? sql`` : sql`AND occurred_at < ${DateTime.formatIso(filter.occurredAt.to)}::timestamptz`}
    ${
			requiredAncestors.length > 0
				? sql`AND ${tagLineageCondition(sql, filter.eventTag, requiredAncestors)}`
				: sql``
		}
    ${idsCondition(filter.ids)}
  )`
			}
			/**
			 * An expression from today's single-leaf builder: each leaf on its
			 * own, `or` as OR, `and` as AND.
			 */
			const expressionCondition = (
				expr: FilterExpr<Reg>,
				options: { minSequenceNumber?: number; maxSequence?: number } = {}
			): Statement.Fragment =>
				expr._tag === "LineageEventFilter"
					? buildSingleFilterCondition(expr, options)
					: expr._tag === "FilterOr"
						? sql`(${expr.filters
								.map((f) => expressionCondition(f, options))
								.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)})`
						: sql`(${expr.filters
								.map((f) => expressionCondition(f, options))
								.reduce((acc, cond) => sql`${acc} AND ${cond}`, sql`true`)})`

			const checkConflicts = Effect.fn("graph_eventstore.check_conflicts")(function* <
				F extends Record<string, FilterExpr<Reg>>,
			>(
				context: FineGrainedContext<Reg, F>,
				/**
				 * Content-addressed ids of the chain being appended, excluded from
				 * the scan. If an earlier attempt of this same append already
				 * landed them they sit above `atSequence`, and an identical retry
				 * would otherwise conflict against its own prior work — defeating
				 * the idempotence the content-addressed insert provides. Writes by
				 * other actors hash differently and still conflict.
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

				// We want to know if ANY event matching our filters exists AFTER our snapshot
				const conflictConditions = filterArray.map((f) => {
					// Re-use your SQL generation logic but pin to sequence_number > atSequence
					return expressionCondition(f, {
						minSequenceNumber: context.atSequence + 1,
					})
				})

				yield* Effect.logDebug(conflictConditions)

				const [{ count, max_seq }] = yield* sql`
        SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
        FROM ${sql(table)}
        WHERE ${
					conflictConditions.length > 0
						? conflictConditions.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)
						: sql`true`
				}
				AND sequence_number > ${context.atSequence}
				${chainIds.length > 0 ? sql`AND id NOT IN ${sql.in([...chainIds])}` : sql``}
      `.withoutTransform.pipe(
					Effect.mapError((e) => {
						return new PersistedStorageError({
							message: describeSqlError(e),
							cause: e,
						})
					})
				)

				if (Number(count) > 0) {
					return yield* new OptimisticLockError({
						expectedSequence: context.atSequence,
						actualSequence: Number(max_seq),
					})
				}
			})

			const queryCount = Effect.fn("queryCount")(function* <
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

				const { where, payloadFilterInfo, payloadWhereFragments } = readWhere(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)
				const query = sql`
					SELECT COUNT(*)
					FROM ${sql(table)}
					WHERE ${where}
          `
				const result = yield* query.pipe(
					Effect.mapError(
						(e) =>
							new PersistedStorageError({
								message: describeSqlError(e),
								cause: e,
							})
					)
				)

				// The compiled text, not `query.raw`: that would run the statement again.
				yield* Effect.logDebug("All payload where statements", {
					filterCount: payloadFilterInfo.length,
					statements: payloadWhereFragments.map((f) => compileFragment(f, "pg")),
					query: query.compile()[0],
				})

				return Number(result[0]["count"])
			})

			/**
			 * The statement `queryStream` and `queryEncodedStream` run: tag,
			 * payload predicates, sequence bounds, windows, ids and lineage, in
			 * sequence order — with the predicate info `queryStream` logs.
			 */
			/**
			 * The WHERE clause of a read, with the predicate info `queryStream`
			 * logs. A union of leaves (leaves and `or`s) keeps today's
			 * multi-filter builder, with its pooled lineage and AND-ed predicates
			 * (B2, B38) until T23 (PR40). An expression with an `and` is built
			 * leaf by leaf from the single-leaf builder.
			 */
			const readWhere = (
				expr: FilterExpr<SealedEventRegistry, string>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			) => {
				const filters = Option.getOrElse(unionLeaves(expr), () => leavesOf(expr))
				// Collect schema and predicate info for logging
				const payloadFilterInfo = filters.map(({ eventTag, payloadPredicate }) => {
					const schema = introspectSchema(eventRegistry["events"][eventTag]["payload"])
					return {
						eventTag,
						payloadPredicate,
						schema,
					}
				})

				const payloadWhereFragments = payloadFilterInfo.map(({ payloadPredicate, schema }) =>
					jsonLogicToPostgresWhere(payloadPredicate, schema, "payload")
				)

				const bounds = sql`${fromSequenceNumber !== undefined ? sql`AND sequence_number >= ${fromSequenceNumber}` : sql``}
					${maxSequenceNumber !== undefined ? sql`AND sequence_number <= ${maxSequenceNumber}` : sql``}`

				if (Option.isNone(unionLeaves(expr))) {
					return {
						where: sql`${expressionCondition(expr as FilterExpr<Reg>)} ${bounds}`,
						payloadFilterInfo,
						payloadWhereFragments,
					}
				}

				const allAncestors = filters.flatMap((f) => lineageIds(f.tracesTo as never))
				const allEventTags = filters.map((f) => f.eventTag)

				// 4. SQL @> operator for high-speed structural filtering. Each
				// fragment carries its own bound parameters; `sql.and` composes
				// them (and, like the rest of this template, lets the compiler
				// number every placeholder once, globally, for the whole query).
				// TODO(pre-existing): predicates are AND-ed across ALL filters, so a
				// multi-tag query with non-trivial predicates can drop valid events
				// (B2, T23). `subscribe` avoids depending on this (see its history query).
				const where = sql`tag IN ${sql.in(allEventTags)}
          AND ${sql.and(payloadWhereFragments)}
					${bounds}
					${windowClause(filters)}
					${idsClause(filters)}
					${pooledLineageClause(allEventTags, allAncestors)}`

				return { where, payloadFilterInfo, payloadWhereFragments }
			}

			/**
			 * The statement `queryStream` and `queryEncodedStream` run:
			 * {@link readWhere}, in sequence order.
			 */
			const matchingRows = (
				filter: FilterExpr<SealedEventRegistry, string>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			) => {
				const { where, payloadFilterInfo, payloadWhereFragments } = readWhere(
					filter,
					maxSequenceNumber,
					fromSequenceNumber
				)
				const query = sql`
					SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
					FROM ${sql(table)}
					WHERE ${where}
					ORDER BY sequence_number ASC
          `

				return { query, payloadFilterInfo, payloadWhereFragments }
			}

			const queryStream = Effect.fn("queryStream")(function* <
				R extends Reg,
				T extends keyof R["events"] & string,
				F extends FilterExpr<R, T>,
			>(
				filter: F,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number,
				readOptions?: ReadOptions
			) {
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

				const { query, payloadFilterInfo, payloadWhereFragments } = matchingRows(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)

				let resultCount = 0

				// Logged once per query, before it runs, and only at Debug: the
				// compiled text, not `query.raw` (which would run the statement
				// again), and no per-row work.
				yield* Effect.logDebug("All payload where statements", {
					filterCount: leaves.length,
					statements: payloadWhereFragments.map((f) => compileFragment(f, "pg")),
					query: query.compile()[0],
					payloadFilters: payloadFilterInfo.map((info) => ({
						eventTag: info.eventTag,
						payloadPredicate: info.payloadPredicate,
						introspectedSchema: info.schema,
					})),
				})
				yield* Effect.logDebug("Starting queryStream", {
					eventTag: allEventTags,
					hasLineageFilter: allAncestors.length > 0,
					ancestorCount: allAncestors.length,
					atSequence: maxSequenceNumber,
				})

				return query.stream.pipe(
					Stream.mapEffect((row) => decodeEntry(row)),
					// A row that does not decode is reported and left out when the
					// caller asks (`readOptions.onUndecodable`); otherwise the read
					// fails with the named defect.
					Stream.mapEffect((decoded) =>
						decodeOrReport<Reg, TagsOfFilter<F>>(
							eventRegistry,
							decoded,
							readOptions?.onUndecodable
						)
					),
					Stream.filterMap(Filter.fromPredicateOption(identity)),
					Stream.mapEffect((node) => migrator.apply(node)),
					Stream.tap(() =>
						Effect.sync(() => {
							resultCount++
						})
					),

					Stream.onEnd(
						Effect.gen(function* () {
							yield* Effect.all([Metric.update(queriesTotal, 1)])
							yield* Effect.annotateCurrentSpan({
								"query.result_count": resultCount,
							})
							yield* Effect.logDebug("QueryStream completed", {
								eventTags: allEventTags,
								resultCount,
							})
						})
					),
					Stream.mapError((e) => {
						return Effect.gen(function* () {
							const description = describeSqlError(e)
							yield* Effect.logError("QueryStream failed", {
								error: description,
								eventTags: allEventTags,
							})
							yield* Effect.annotateCurrentSpan({
								"query.error": description,
								"query.success": false,
							})
							// `message` as well as `cause`: callers log the error's own
							// message — the write API's wide-event does — and without it
							// every storage failure reads as an empty string.
							return new PersistedStorageError({
								message: description,
								cause: e,
							})
						}).pipe(Effect.runSync)
					})
				)
			})

			/** `queryStream`'s rows as stored: the payload is never decoded, added backlinks not derived. */
			const queryEncodedStream = Effect.fn("queryEncodedStream")(function* <
				R extends Reg,
				T extends keyof R["events"] & string,
				F extends FilterExpr<R, T>,
			>(filter: F, maxSequenceNumber?: number, fromSequenceNumber?: number) {
				const expr = filter as FilterExpr<SealedEventRegistry, string>
				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "queryEncodedStream",
					"query.event_tag": leavesOf(expr).map((f) => f.eventTag),
					"query.at_sequence": maxSequenceNumber,
				})
				const { query } = matchingRows(expr, maxSequenceNumber, fromSequenceNumber)
				return query.stream.pipe(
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
								ancestorClosure: row.flat_ids ?? [],
							},
							row.payload
						)
					),
					Stream.onEnd(Metric.update(queriesTotal, 1)),
					Stream.mapError(
						(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
					)
				)
			})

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
			const { cache, getInFiber } = yield* makeCachedLookup(
				eventRegistry,
				sql,
				table,
				cacheHitsTotal,
				cacheMissesTotal
			)

			// ================================================================
			// Backlink migrations (EventRegistry.addBacklink)
			// ================================================================
			// Events stored before a backlink was added get it at read time,
			// derived from their causal past only. Derived rows are materialised
			// in the side table so other services, later boots and SQL consumers
			// reuse them; the events table is never touched.
			const storageError = (e: unknown) =>
				new PersistedStorageError({
					message: describeSqlError(e),
					cause: e,
				})
			const migrator = yield* makeBacklinkMigrator(eventRegistry, {
				// The cache holds stored (raw) nodes; the migrator migrates ancestors.
				fetchRaw: (id) =>
					getInFiber(id).pipe(
						Effect.mapError((e) => (e._tag === "EventNotFoundError" ? e : storageError(e)))
					),
				materialisation: {
					// A failed read (e.g. the owner hasn't created the table yet) only
					// costs a re-derivation, which is deterministic: debug, not a warning.
					load: (eventId) =>
						sql<{ key: string; target_id: string | null }>`
							SELECT key, target_id FROM ${sql(migrationsTable)}
							WHERE event_id = ${eventId}
						`.withoutTransform.pipe(
							Effect.map((rows) =>
								HashMap.fromIterable(
									rows.map((row) => [row.key, Option.fromNullishOr(row.target_id)] as const)
								)
							),
							Effect.catch((e) =>
								Effect.logDebug(
									`backlink migration: could not read ${migrationsTable}; deriving`,
									e
								).pipe(Effect.as(HashMap.empty<string, Option.Option<string>>()))
							)
						),
					// Only the owner writes the side table; readers (projectors,
					// gql-api) hold SELECT only and just derive what isn't there.
					save: (eventId, tag, migrated) => {
						// `sql.insert` requires a statically non-empty array (effect
						// 4.1.0); `HashMap.entries` → `.map` only produces a plain
						// `Array`, so narrow with `Arr.isReadonlyArrayNonEmpty` — an
						// empty `migrated` means nothing to persist anyway.
						const rows = Arr.map([...HashMap.entries(migrated)], ([key, target]) => ({
							event_id: eventId,
							key,
							tag,
							target_id: Option.getOrNull(target),
						}))
						return !(options?.migrate ?? true) || !Arr.isReadonlyArrayNonEmpty(rows)
							? Effect.void
							: sql`
							INSERT INTO ${sql(migrationsTable)}
							${sql.insert(
								// `@effect/sql`'s object-literal-gets-an-implicit-index-signature
								// trick only fires for a literal written inline; routed through
								// `Arr.map`'s generic return type, the element type loses it, so
								// `sql.insert`'s `Record<string, unknown>` overload check fails
								// structurally even though every value is JSON-serialisable.
								rows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>
							)}
							ON CONFLICT (event_id, key) DO NOTHING
						`.withoutTransform.pipe(Effect.asVoid, Effect.mapError(storageError))
					},
				},
			})

			/** getById with added backlinks migrated (and materialised). */
			const getByIdMigrated = (id: string) =>
				getInFiber(id).pipe(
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
							backlinks: presentBacklinks(node.immediateBacklinkIds),
							backlinkPaths: rows[0]?.backlink_paths ?? {},
							ancestorClosure: node.ancestorClosure,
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
			const getLatestSequenceNumber = Effect.gen(function* () {
				const [{ max_seq }] =
					yield* sql`SELECT COALESCE(MAX(sequence_number), 0) as max_seq FROM ${sql(table)}`
				return Number(max_seq)
			}).pipe(
				Effect.mapError(
					(e) =>
						new PersistedStorageError({
							cause: e,
							message: "error in subscribe.live",
						})
				)
			)

			// Generate multiple UUIDs in one batch
			const generateIds = makeUuid7s

			// ================================================================
			// Distributed Capabilities
			// ================================================================

			/**
			 * Insert a replicated event (from another store).
			 * Replicated events never get a sync-status sidecar row — they are
			 * not locally originated, so they are never pending sync to remotes.
			 * Backlinks not validated.
			 */
			/**
			 * Insert a replicated event, deriving its ancestor closure from the
			 * parents rather than accepting the sender's.
			 *
			 * The push path already recomputed server-side (see `SyncServer`); this
			 * closes the same gap on the *pull* path, which matters the moment a
			 * peer rather than an authoritative hub is on the other end.
			 */
			const insertReplicatedEvent = (
				event: FetchEventResponse
			): Effect.Effect<void, PersistedStorageError | MissingCausalParent | InvalidBacklinkTag> =>
				Effect.gen(function* () {
					// The same lock as `append`: replicated inserts also commit in
					// sequence_number order, so no checkpoint overtakes them.
					yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`graph_eventstore.append:${table}`}))`.withoutTransform.pipe(
						Effect.mapError(
							(e) =>
								new PersistedStorageError({
									message: describeSqlError(e),
									cause: e,
								})
						)
					)

					const now = yield* DateTime.now

					const parentIds = Object.values(event.backlinks as Record<string, string>)
					// `tag` rides along with `flat_ids` in the same batched lookup — one
					// query for every distinct parent id, not one per backlink — so the
					// tag check below (2026-11-08 incident) costs nothing extra.
					const parentRows =
						parentIds.length === 0
							? []
							: yield* sql<{
									id: string
									tag: string
									flat_ids: ReadonlyArray<string>
								}>`
									SELECT id, tag, flat_ids FROM ${sql(table)}
									WHERE id IN ${sql.in(parentIds)}
								`.pipe(
									Effect.mapError(
										(e) =>
											new PersistedStorageError({
												message: describeSqlError(e),
											})
									)
								)

					const found = new Set(parentRows.map((row) => row.id))
					const missing = parentIds.find((id) => !found.has(id))
					if (missing !== undefined) {
						return yield* Effect.fail(new MissingCausalParent({ id: missing }))
					}

					// Existence alone is not identity: every parent is here, but one
					// of them can still be the wrong KIND of parent for its backlink
					// key. Unconditional — unlike `append`'s version of this check, a
					// replicated event's parents are, by the `missing` check above,
					// already known to exist.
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
						for (const id of row.flat_ids) closure.add(id)
					}

					yield* sql`
						INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
						VALUES (
							${event.id},
							${event.tag},
							${JSON.stringify(event.payload)}::jsonb,
							${JSON.stringify(event.backlinks)}::jsonb,
							${JSON.stringify([...closure])}::jsonb,
							${DateTime.formatIso(event.occurredAt)}::timestamptz,
							${DateTime.formatIso(event.persistedAt ?? now)}::timestamptz,
							${DateTime.formatIso(now)}::timestamptz
						)
						ON CONFLICT (id) DO NOTHING
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e) }))
					)
				}).pipe(
					sql.withTransaction,
					Effect.catchTag("SqlError", (e) =>
						Effect.fail(
							new PersistedStorageError({
								message: describeSqlError(e),
								cause: e,
							})
						)
					),
					Effect.tap(() =>
						lacksMigratedKey(eventRegistry, event.tag, event.backlinks as Record<string, string>)
							? materialiseMigrations([event.id])
							: Effect.void
					),
					Effect.withSpan("postgres_eventstore.insert_replicated_event", {
						attributes: { "event.id": event.id },
					})
				)

			/**
			 * Get all local events not yet synced to remotes.
			 */
			const getPendingLocalEvents = (): Effect.Effect<
				ReadonlyArray<LiveEventNode<Reg>>,
				PersistedStorageError
			> =>
				Effect.gen(function* () {
					const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e) })))

					const sendable = rows.filter((row) => !localOnly.has(String(row.tag)))
					return yield* Effect.forEach(sendable, (row) =>
						migrator.apply(
							toLiveEventNode<Reg>(eventRegistry, Schema.decodeUnknownSync(EntrySql)(row))
						)
					)
				}).pipe(Effect.withSpan("postgres_eventstore.get_pending_local_events"))

			/**
			 * Mark events as synced to remotes.
			 * Deletes the pending rows from the sync-status sidecar — the
			 * events table itself is append-only and is never UPDATEd.
			 */
			const markEventsSynced = (
				eventIds: ReadonlyArray<string>
			): Effect.Effect<void, PersistedStorageError> =>
				Effect.gen(function* () {
					if (eventIds.length === 0) return

					yield* sql`
						DELETE FROM ${sql(syncStatusTable)}
						WHERE event_id IN ${sql.in([...eventIds])}
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e) }))
					)
				}).pipe(
					Effect.withSpan("postgres_eventstore.mark_events_synced", {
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
							const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e) })))

							const sendable = rows.filter((row) => !localOnly.has(String(row.tag)))
							if (sendable.length === 0) return []

							const unsyncedIds = new Set<string>()
							const eventsById = new Map<string, PersistedEvent>()
							const childrenOf = new Map<string, string[]>()

							for (const row of sendable) {
								// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
								const entry = Schema.decodeUnknownSync(EntrySql)(row)
								const id = entry.id
								unsyncedIds.add(id)

								eventsById.set(id, {
									id: entry.id,
									tag: entry.tag,
									payload: entry.payload,
									backlinks: entry.backlinks,
									occurredAt: entry.occurred_at,
								})
							}

							// Build parent→child adjacency and find roots
							for (const [id, event] of eventsById) {
								for (const parentId of Object.values(event.backlinks)) {
									if (unsyncedIds.has(parentId)) {
										const children = childrenOf.get(parentId) ?? []
										children.push(id)
										childrenOf.set(parentId, children)
									}
								}
							}

							const roots: string[] = []
							for (const [id, event] of eventsById) {
								const allParentsSynced = Object.values(event.backlinks).every(
									(parentId) => !unsyncedIds.has(parentId)
								)
								if (allParentsSynced) roots.push(id)
							}

							// BFS forward from each root to discover connected components
							const visited = new Set<string>()
							const chains: EventChain[] = []
							const now = yield* DateTime.now

							for (const rootId of roots) {
								if (visited.has(rootId)) continue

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

								// Topological sort via Kahn's algorithm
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
							Effect.withSpan("postgres_eventstore.get_pending_chains", {
								attributes: { "db.table": table },
							})
						)

			// ================================================================
			// Live delivery: safe frontier + LISTEN as a wake-up only
			// ================================================================
			// Live subscriptions read by sequence from their own high-water
			// mark up to the store-wide SAFE FRONTIER (see PostgresLiveDelivery).
			// The frontier tracker scans on every NOTIFY (any table: the channel
			// is shared, the payload is ignored), on a periodic tick, and after
			// every LISTEN (re)connect. A lost notification, a reconnect window
			// or a dead LISTEN socket therefore costs at most one poll interval
			// of latency, never an event.
			// The store's background loops (this frontier, the LISTEN cycle, the
			// backlink backfill) are forkScoped: they live exactly as long as the
			// store's layer. forkChild died with the short-lived construction fiber
			// (live delivery silently stopped); forkDetach outlived the store, and
			// the LISTEN loop's open socket kept a finished CLI process alive.
			// Raw notifications, for subscribeToLatestSequence (lag reporting).
			const notificationPubSub = yield* PubSub.unbounded<typeof NotifyPayload.Type>()

			// Retry schedule for transient DB errors during live reads.
			// Exponential backoff capped at 30s, with jitter. If all retries
			// are exhausted the stream dies, propagating to the projector's
			// own retry loop.
			const liveQueryRetrySchedule = Schedule.max([
				Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
					Schedule.jittered
				),
				Schedule.recurs(10),
			])

			/** The frontier's loop and the LISTEN session; only with `live` (the default). */
			const startLive = Effect.gen(function* () {
				const liveFrontier = yield* makeLiveFrontier({
					sql,
					table,
					pollInterval: livePollInterval,
					gapTimeout,
				})
				yield* liveFrontier.run.pipe(
					Effect.withSpan("graph_eventstore.live_frontier", {
						attributes: { "db.table": table },
					}),
					Effect.forkScoped({ startImmediately: true })
				)

				const onNotification = (raw: string) =>
					Effect.gen(function* () {
						yield* liveFrontier.wake
						const parsed = yield* Effect.try(() => JSON.parse(raw)).pipe(
							Effect.flatMap(decodeNotifyPayload),
							Effect.option
						)
						yield* Option.match(parsed, {
							onNone: () =>
								Effect.logDebug(`LISTEN: ignoring unreadable payload (${raw.length} chars)`),
							onSome: (n) => PubSub.publish(notificationPubSub, n),
						})
					})

				// Resolved by the first LISTEN session, so a fresh store hears
				// appends made right after it is built.
				const firstListen = yield* Deferred.make<void>()

				// One LISTEN session per cycle on a connection owned by this store.
				// It is cycled proactively (idle appliances drop silent TCP), fails
				// fast on a broken or unresponsive socket, and closes without an
				// UNLISTEN round-trip. Subscribers do not depend on it for
				// correctness: every (re)connect triggers a rescan, and the poll
				// covers whatever happens between sessions.
				yield* runListenSession({
					config: sql.config,
					channel: "event_updates",
					cycleInterval,
					pingInterval: Duration.seconds(30),
					pingTimeout: Duration.seconds(10),
					onNotification,
					onListening: liveFrontier.wake.pipe(
						Effect.andThen(Deferred.succeed(firstListen, undefined))
					),
				}).pipe(
					Effect.tap(() => Effect.logInfo("LISTEN session cycled, reconnecting")),
					Effect.tapError((e) =>
						Effect.logWarning(
							`LISTEN connection lost (${e.reason}); reconnecting. Live delivery continues on the ${Duration.format(livePollInterval)} poll meanwhile.`,
							e.cause
						)
					),
					Effect.retry(
						Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
							Schedule.jittered
						)
					),
					Effect.repeat(Schedule.forever),
					Effect.tapCause((cause) =>
						Effect.logError("LISTEN cycling fiber failed permanently", cause)
					),
					Effect.withSpan("graph_eventstore.listen_cycle_loop", {
						attributes: {
							"listen.cycle_interval_ms": Duration.toMillis(cycleInterval),
						},
					}),
					Effect.forkScoped({ startImmediately: true })
				)
				yield* Deferred.await(firstListen).pipe(
					Effect.timeoutOption("5 seconds"),
					Effect.tap(
						Option.match({
							onNone: () =>
								Effect.logWarning(
									"LISTEN not established within 5s; live delivery starts on the poll"
								),
							onSome: () => Effect.void,
						})
					)
				)
				return liveFrontier
			})
			const liveFrontier: Option.Option<LiveFrontier> = live
				? Option.some(yield* startLive)
				: Option.none()
			/** A live subscription's frontier: there is none without `live`. */
			const requireLive = Option.match(liveFrontier, {
				onSome: Effect.succeed,
				onNone: () =>
					Effect.die(
						new Error(
							`eventstore ${table}: live subscriptions need the live machinery (PostgresStoreOptions.live is false)`
						)
					),
			})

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
			yield* (
				live ? Effect.asVoid(Effect.forkScoped(backfill, { startImmediately: true })) : backfill
			).pipe(Effect.when(Effect.sync(() => migratedTags.length > 0 && runBacklinkBackfill)))

			let subscriptionCounter = 0
			const liveBatchSize = 1_000

			// The shared feed's read (projector/Feed.ts): one page of rows by
			// sequence, decoded once as subscribe decodes them. A row that does not
			// decode is its marker; rows of tags this build does not know are left
			// out (`unregisteredTagsBetween` counts them).
			// Whether the (tag, sequence_number) index is there and valid (its
			// owner builds it at init): checked again a minute later while it is not.
			const tagSequenceIndexed = yield* sql<{ valid: boolean }>`
				SELECT i.indisvalid AS valid
				FROM pg_index i
				JOIN pg_class c ON c.oid = i.indexrelid
				WHERE i.indrelid = to_regclass(quote_ident(${table}))
				  AND c.relname = ${tagSequenceIndexOf(table)}
			`.withoutTransform.pipe(
				Effect.map((rows) => rows[0]?.valid === true),
				Effect.orElseSucceed(() => false),
				Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) && exit.value ? "1 hour" : "1 minute"))
			)
			const rangeColumns = `id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at,
			       pg_column_size(payload) + pg_column_size(backlinks) + pg_column_size(flat_ids) AS stored_bytes`
			/**
			 * The rows of some tags in `(after, upTo]`: per tag through the
			 * (tag, sequence_number) index, merged (a `Merge Append`; a plain
			 * `tag IN (…)` keeps the planner on the sequence index). Up to
			 * {@link PER_TAG_READ_MAX_TAGS} tags; the shared feed's union of every
			 * projector's tags reads by sequence.
			 */
			const perTagRange = (tags: ReadonlyArray<string>, options: RangeReadOptions) =>
				sql.unsafe<{ sequence_number: string | number; stored_bytes: string | number }>(
					`SELECT * FROM (${Arr.map(
						tags,
						(_, i) =>
							`(SELECT ${rangeColumns} FROM ${quoteIdentifier(table)}
							   WHERE tag = $${i + 4} AND sequence_number > $1 AND sequence_number <= $2
							   ORDER BY sequence_number LIMIT $3)`
					).join(" UNION ALL ")}) r ORDER BY sequence_number LIMIT $3`,
					[options.after, options.upTo, options.limit, ...tags]
				)
			const readRange = (options: RangeReadOptions) =>
				Effect.gen(function* () {
					const perTag =
						options.tags !== undefined &&
						Arr.isReadonlyArrayNonEmpty(options.tags) &&
						options.tags.length <= PER_TAG_READ_MAX_TAGS &&
						(yield* tagSequenceIndexed)
					const rows = yield* (
						perTag && options.tags !== undefined
							? perTagRange(options.tags, options)
							: sql<{
									sequence_number: string | number
									stored_bytes: string | number
								}>`
						SELECT ${sql.literal(rangeColumns)}
						FROM ${sql(table)}
						WHERE sequence_number > ${options.after} AND sequence_number <= ${options.upTo}
						${options.tags === undefined ? sql`` : sql`AND tag IN ${sql.in(options.tags)}`}
						ORDER BY sequence_number ASC
						LIMIT ${options.limit}
					`
					).pipe(Effect.retry(liveQueryRetrySchedule), Effect.mapError(storageError))
					const items = yield* Effect.forEach(rows, (row) =>
						decodeEntry(row).pipe(
							Effect.mapError(storageError),
							Effect.flatMap((entry) =>
								Result.match(decodeLiveEventNode(eventRegistry, entry), {
									onFailure: (undecodable) =>
										Effect.succeed(
											undecodable.reason === "UNKNOWN_TAG"
												? Option.none<RangeItem>()
												: Option.some<RangeItem>({
														item: undecodable,
														storedBytes: Number(row.stored_bytes),
													})
										),
									onSuccess: (node) =>
										Effect.map(
											migrator.apply(node),
											(migrated): Option.Option<RangeItem> =>
												Option.some({ item: migrated, storedBytes: Number(row.stored_bytes) })
										),
								})
							)
						)
					)
					const lastRow = Arr.last(rows)
					const complete =
						rows.length === options.limit && Option.isSome(lastRow)
							? Number(lastRow.value.sequence_number)
							: options.upTo
					return { items: Arr.getSomes(items), complete } satisfies RangeRead
				}).pipe(
					Effect.withSpan("graph_eventstore.read_range", {
						attributes: {
							"db.table": table,
							"range.after": options.after,
							"range.up_to": options.upTo,
							"range.limit": options.limit,
						},
					})
				)
			/**
			 * Delete events (EventStore.deleteEvents, rules in EventDeletion.ts).
			 * The hub never deletes (its log is what projectors replay); this is
			 * here so the store contract is the same in all four stores.
			 *
			 * One transaction under the append lock, so no child can be appended
			 * between the check and the delete. The descendant check goes through
			 * the `flat_ids` GIN index (`?|`). Pending = a sync-status row on a
			 * non-local-only tag; the row cascades. Migrated backlinks of the
			 * deleted events go too, and both caches forget them after commit.
			 * A reader that has not reached a deleted row's sequence number sees
			 * a gap, closed after `gapTimeout` like any other.
			 */
			const deleteEvents = (
				eventIds: ReadonlyArray<string>
			): Effect.Effect<number, EventDeletionRefused | PersistedStorageError> => {
				const ids = Arr.dedupe(eventIds)
				if (ids.length === 0) return Effect.succeed(0)
				const quoted = quoteIdentifier(table)
				return Effect.gen(function* () {
					yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`graph_eventstore.append:${table}`}))`
						.withoutTransform
					const rows = yield* sql.unsafe<{
						readonly id: string
						readonly tag: string
						readonly unsynced: boolean
					}>(
						`SELECT e.id, e.tag, (s.event_id IS NOT NULL) AS unsynced
						 FROM ${quoted} e
						 LEFT JOIN ${quoteIdentifier(syncStatusTable)} s ON s.event_id = e.id
						 WHERE e.id = ANY($1::text[])`,
						[ids]
					).withoutTransform
					const held = yield* sql.unsafe<{ readonly ancestor: string }>(
						`SELECT DISTINCT a.ancestor
						 FROM ${quoted} e, jsonb_array_elements_text(e.flat_ids) AS a(ancestor)
						 WHERE e.flat_ids ?| $1::text[]
						   AND NOT (e.id = ANY($1::text[]))
						   AND a.ancestor = ANY($1::text[])`,
						[ids]
					).withoutTransform
					const refusal = refusalOf(
						rows.map((row) => ({
							id: row.id,
							tag: row.tag,
							pending: row.unsynced && !localOnly.has(row.tag),
						})),
						new Set(held.map((row) => row.ancestor))
					)
					if (refusal !== null) return yield* refusal
					if (rows.length === 0) return 0
					yield* sql.unsafe(
						`DELETE FROM ${quoteIdentifier(migrationsTable)} WHERE event_id = ANY($1::text[])`,
						[ids]
					).withoutTransform
					yield* sql.unsafe(`DELETE FROM ${quoted} WHERE id = ANY($1::text[])`, [ids])
						.withoutTransform
					return rows.length
				}).pipe(
					sql.withTransaction,
					Effect.catchTag("SqlError", (e) =>
						Effect.fail(new PersistedStorageError({ message: describeSqlError(e), cause: e }))
					),
					Effect.tap(() =>
						Effect.forEach(
							ids,
							(id) =>
								Effect.andThen(Cache.invalidate(cache, id), Cache.invalidate(parentMetaCache, id)),
							{ discard: true }
						)
					),
					Effect.withSpan("postgres_eventstore.delete_events", {
						attributes: { "db.table": table, "event.count": ids.length },
					})
				)
			}

			const replicateFromRemote = (
				_eventId: string
			): Effect.Effect<ReplicationResult, PersistedStorageError, Fetcher> =>
				Effect.die(
					new Error("replicateFromRemote is not supported on the server-side Postgres store")
				)

			return {
				registry: eventRegistry,
				layout: { version: knownLayout, idFormat: ID_FORMAT_VERSION },
				replicateFromRemote,
				insertReplicatedEvent,
				getPendingLocalEvents,
				markEventsSynced,
				deleteEvents,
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
				// The sidecar records only what is still pending (see its design
				// note above), so a settled event's provenance is gone: this store
				// cannot tell uploaded from received and reports it as received —
				// on the hub, that is what nearly all of it is. No parking either.
				localStats: () =>
					sql`
						SELECT e.tag,
						       COUNT(s.event_id)::int AS pending,
						       (COUNT(*) - COUNT(s.event_id))::int AS received
						FROM ${sql(table)} e
						LEFT JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						GROUP BY e.tag
					`.withoutTransform.pipe(
						Effect.map((rows) =>
							(
								rows as ReadonlyArray<{
									tag: string
									pending: number
									received: number
								}>
							).map(
								(r): LocalTagStats =>
									// One row per tag, so a local-only tag's events are all local-only.
									localOnly.has(r.tag)
										? {
												tag: r.tag,
												uploaded: 0,
												pending: 0,
												blocked: 0,
												received: 0,
												localOnly: Number(r.pending) + Number(r.received),
											}
										: {
												tag: r.tag,
												uploaded: 0,
												pending: Number(r.pending),
												blocked: 0,
												received: Number(r.received),
												localOnly: 0,
											}
							)
						),
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e) }))
					),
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
						// backlinks). Because a child's backlinks resolve to earlier nodes'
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

						// Serialise appends. Held until this transaction commits, so:
						// (1) the conflict check below sees every earlier commit, which is
						//     what makes invariants hold under concurrency (READ COMMITTED
						//     alone lets two commands both pass, then both commit), and
						// (2) commits land in sequence_number order, so a checkpoint "up
						//     to N" can never overtake an N-1 still in flight.
						// Keyed per table, so separate stores never contend.
						yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`graph_eventstore.append:${table}`}))`.withoutTransform.pipe(
							Effect.mapError(
								(e) =>
									new PersistedStorageError({
										message: describeSqlError(e),
										cause: e,
									})
							)
						)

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
						const inChainIds = new Set(ids)
						const flatIdsPerNode: string[][] = []
						const backlinkPathsPerNode: Array<Record<string, unknown>> = []

						// Collect all external parent IDs we need to look up
						const externalParentIds = new Set<string>()
						for (const node of resolvedNodes) {
							for (const parentId of Object.values(node.resolvedBacklinks)) {
								if (!inChainIds.has(parentId)) {
									externalParentIds.add(parentId)
								}
							}
						}

						// External parents' flat_ids and backlink_paths: from the parent
						// cache, the misses in one batch read. The rows read are cached
						// after the commit (see rememberParents).
						const parentLookups = yield* Effect.forEach([...externalParentIds], (id) =>
							Effect.map(Cache.getOption(parentMetaCache, id), (meta) => ({ id, meta }))
						)
						const parentMisses = parentLookups.flatMap(({ id, meta }) =>
							Option.isNone(meta) ? [id] : []
						)
						const parentsRead: ReadonlyArray<readonly [string, ParentMeta]> =
							parentMisses.length === 0
								? []
								: (yield* sql`
											SELECT id, tag, flat_ids, backlink_paths FROM ${sql(table)}
											WHERE id IN ${sql.in(parentMisses)}
										`).map(
										(row) =>
											[
												row.id as string,
												{
													tag: row.tag as string,
													flatIds: row.flat_ids as ReadonlyArray<string>,
													backlinkPaths: (row.backlink_paths ?? {}) as Record<string, unknown>,
												},
											] as const
									)
						const externalParents = new Map<string, ParentMeta>([
							...parentLookups.flatMap(({ id, meta }) =>
								Option.match(meta, {
									onNone: () => [],
									onSome: (m) => [[id, m] as const],
								})
							),
							...parentsRead,
						])
						// Only an outermost transaction's commit makes the rows read
						// durable for us: nested in a caller's transaction, a parent the
						// caller wrote earlier in it could still roll back.
						const outermost = Option.exists(
							yield* Effect.serviceOption(sql.transactionService),
							([, depth]) => depth === 0
						)

						// Compute flat_ids for each node in order
						for (let i = 0; i < resolvedNodes.length; i++) {
							const node = resolvedNodes[i]
							const parentIds = Object.values(node.resolvedBacklinks)

							let flatIds: string[] = [...parentIds]

							for (const parentId of parentIds) {
								if (inChainIds.has(parentId)) {
									// Parent is in this chain - find its flat_ids
									const parentIndex = ids.indexOf(parentId)
									if (parentIndex >= 0 && parentIndex < i) {
										flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
									}
								} else {
									// Parent is external - use fetched flat_ids
									const parentFlat = externalParents.get(parentId)?.flatIds ?? []
									flatIds = [...flatIds, ...parentFlat]
								}
							}

							flatIdsPerNode.push(Array.from(new Set(flatIds)))

							// Compute backlink_paths for this node
							const backlinkPaths: Record<string, unknown> = {}
							for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
								let parentTag: string
								let parentBP: Record<string, unknown>

								if (inChainIds.has(parentId)) {
									const parentIndex = ids.indexOf(parentId)
									parentTag = resolvedNodes[parentIndex].tag
									parentBP =
										parentIndex >= 0 && parentIndex < i
											? (backlinkPathsPerNode[parentIndex] as Record<string, unknown>)
											: {}
								} else {
									const meta = externalParents.get(parentId)
									parentTag = meta?.tag ?? ""
									parentBP = (meta?.backlinkPaths ?? {}) as Record<string, unknown>
								}

								// A real id of the wrong tag (2026-11-08 incident), checked on
								// `parentTag` already in hand — in-chain from `resolvedNodes`,
								// external from the ONE batched `externalParents` read above
								// (the same `WHERE id IN (...)` this loop already pays for).
								// No added query. Unresolved (`""`, an external parent this
								// batch didn't find) is skipped, not failed: existence is a
								// separate, server-side concern (`insertReplicatedEvent`).
								if (parentTag !== "") {
									const expectedTags = backlinkTagMismatch(eventRegistry, node.tag, key, parentTag)
									if (expectedTags !== undefined) {
										return yield* Effect.fail(
											new InvalidBacklinkTag({
												eventTag: node.tag,
												backlinkKey: key,
												targetId: parentId,
												actualTag: parentTag,
												expectedTags,
											})
										)
									}
								}

								backlinkPaths[key] = backlinkPathEntry(
									eventRegistry.events[node.tag]?.backlinks[key],
									parentId,
									parentTag,
									parentBP
								)
							}
							backlinkPathsPerNode.push(backlinkPaths)
						}

						// 4b. Enforce commutativity rules, over the backlinks reads will
						// present: an added key the writer omitted is derived first.
						const effectiveBacklinks = yield* migrator.derivePending(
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
							backlinkPaths: backlinkPathsPerNode[i],
							ancestorClosure: flatIdsPerNode[i],
						}))
						// Backlink tags were already checked above, against `parentTag`
						// — the one batched external-parent read, not a second pass.
						yield* enforceCommutativity(eventRegistry, commutativityNodes, commutativityReader)

						// 5. Bulk insert all events.
						// (now, occurredAts, and encodedPayloads were computed up front so
						// the stored occurredAt matches the value folded into each id.)
						const encodedRows = resolvedNodes.map((node, i) => ({
							id: ids[i],
							tag: node.tag,
							payload: JSON.stringify(encodedPayloads[i]),
							occurred_at: DateTime.formatIso(occurredAts[i]),
							persisted_at: DateTime.formatIso(now),
							synced_at: DateTime.formatIso(now),
							backlinks: JSON.stringify(node.resolvedBacklinks),
							flat_ids: JSON.stringify(flatIdsPerNode[i]),
							backlink_paths: JSON.stringify(backlinkPathsPerNode[i]),
						}))

						let lastSequenceNumber: SequenceNumber
						let insertedIds: ReadonlyArray<string> = []

						// `sql.insert` requires a statically non-empty array (effect
						// 4.1.0), so narrow with `Arr.isReadonlyArrayNonEmpty` rather
						// than a plain `.length` check.
						if (!Arr.isReadonlyArrayNonEmpty(encodedRows)) {
							// Return current max sequence for empty inserts
							const [{ max_seq }] =
								yield* sql`SELECT COALESCE(MAX(sequence_number), 0) as max_seq FROM ${sql(table)}`
							lastSequenceNumber = Number(max_seq) as SequenceNumber
						} else {
							// Idempotent insert. An id collision means the identical event
							// is already stored (the id *is* its content hash), so the row
							// is skipped rather than rejected. RETURNING then yields only
							// the rows this call actually wrote.
							const results = yield* sql`
								INSERT INTO ${sql(table)}
								${sql.insert(
									// See the migration `save` comment above: the narrowed
									// array's element type loses the implicit index signature
									// `sql.insert`'s `Record<string, unknown>` overload needs.
									encodedRows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>
								)}
								ON CONFLICT (id) DO NOTHING
								RETURNING id, sequence_number, tag
							`.withoutTransform

							insertedIds = results.map((r) => String(r.id))

							// Locally originated events are pending sync: enqueue them in
							// the sync-status sidecar within the same transaction, keeping
							// the events table itself strictly append-only.
							//
							// Only newly inserted events are enqueued. A converged event
							// was already stored, and may well have been synced and had its
							// sidecar row deleted — re-enqueuing it would resurrect synced
							// work. ON CONFLICT guards the remaining case where the event
							// exists and is still pending.
							// Local-only events are never pending.
							const syncRows = results
								.filter((r) => !localOnly.has(String(r.tag)))
								.map((r) => ({ event_id: String(r.id) }))
							if (Arr.isReadonlyArrayNonEmpty(syncRows)) {
								yield* sql`
									INSERT INTO ${sql(syncStatusTable)}
									${sql.insert(syncRows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>)}
									ON CONFLICT (event_id) DO NOTHING
								`.withoutTransform
							}

							// Highest sequence number across the whole chain — newly
							// inserted and already-converged alike. A single query covers
							// both, and handles the fully-converged case (empty RETURNING)
							// without a special branch.
							const [{ max_seq }] = yield* sql`
								SELECT COALESCE(MAX(sequence_number), 0) as max_seq
								FROM ${sql(table)}
								WHERE id IN ${sql.in([...ids])}
							`.withoutTransform

							lastSequenceNumber = Number(max_seq) as SequenceNumber
						}

						const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))
						const convergedCount = ids.length - insertedIds.length

						if (onAppended !== undefined && insertedIds.length > 0) {
							yield* sql.afterCommit(onAppended(lastSequenceNumber))
						}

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

						return {
							ids: ids,
							namedIds: namedIds,
							insertedIds,
							lastSequenceNumber,
							parentsRead: outermost ? parentsRead : [],
						}
					}).pipe(
						Effect.withSpan("graph_eventstore.append", {
							attributes: { "eventstore.table": table },
						}),
						sql.withTransaction,
						// After the commit: a rolled-back append caches nothing.
						Effect.tap(({ parentsRead }) => rememberParents(parentsRead)),
						Effect.map(({ parentsRead: _, ...result }) => result),
						// After commit, so the derivation reads committed ancestors and a
						// migrate failure can never roll the append back.
						Effect.tap((result) =>
							materialiseMigrations(
								result.ids.filter((_, i) =>
									lacksMigratedKey(
										eventRegistry,
										chain.nodes[i].tag,
										chain.nodes[i].backlinks as Record<string, string>
									)
								)
							)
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
						Effect.catchTag("SqlError", (e) =>
							Effect.fail(
								new PersistedStorageError({
									message: describeSqlError(e),
									cause: e,
								})
							)
						)
						// Note: payload encoding now happens BEFORE the transaction and
						// maps failures to ChainExecutionError, so no ParseError reaches
						// this pipe.
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2322): append's return type is
						// `keyof Required extends never ? Effect<AppendResult<Reg,
						// Defined>, ...> : never` — conditional on the caller's own
						// Defined/Required, which this one shared implementation (built
						// once per store instance, not per call) cannot narrow to.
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
						const subscription = `sub-${++subscriptionCounter}`
						const liveFrontier = yield* requireLive
						// The backlog ends at the safe frontier, not MAX(sequence_number):
						// nothing at or below it can still appear, so neither the backlog
						// nor the live reads after it can overtake an in-flight write.
						const cutoff = yield* liveFrontier.refresh.pipe(
							Effect.mapError(
								(e) =>
									new PersistedStorageError({
										message: describeSqlError(e),
										cause: e,
									})
							)
						)
						const start = sequenceStart(options?.from, instanceId, cutoff)
						const cursorOf = seqCursorFor(instanceId)
						const matcher = filterMatcher(filter)
						const tags = [...new Set(leavesOf(filter).map((f) => f.eventTag))]
						const until = options?.until
						const liveStart = Math.max(start, cutoff)

						const hwm = yield* Ref.make<HighWaterMark>({
							seq: start,
							at: yield* Clock.currentTimeMillis,
						})
						const markHwm = (seq: number) =>
							Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(hwm, { seq, at }))

						// A row that does not decode is reported and left out when the
						// subscriber asks (`options.onUndecodable`; the high-water mark
						// still passes it); otherwise the stream fails with the named defect.
						const decodeRow = (row: unknown) =>
							decodeEntry(row).pipe(
								Effect.flatMap((e) =>
									decodeOrReport(eventRegistry, e, options?.onUndecodable).pipe(
										Effect.tap((node) =>
											Option.isNone(node) ? markHwm(e.sequence_number) : Effect.void
										)
									)
								),
								Effect.flatMap(
									Option.match({
										onNone: () => Effect.succeed(Option.none()),
										onSome: (node) => Effect.map(migrator.apply(node), Option.some),
									})
								)
							)

						// History by tag and sequence range only, matched in JS. This
						// avoids the AND-of-predicates issue in queryStream (see its TODO).
						const history =
							start >= cutoff
								? Stream.empty
								: sql`
										SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
										FROM ${sql(table)}
										WHERE sequence_number > ${start} AND sequence_number <= ${cutoff}
										  AND tag IN ${sql.in(tags)}
										ORDER BY sequence_number ASC
									`.stream.pipe(
										Stream.mapEffect(decodeRow),
										Stream.filterMap(Filter.fromPredicateOption(identity)),
										Stream.tap((event) => markHwm(event.sequenceNumber))
									)

						// Live: read by sequence from the high-water mark up to the safe
						// frontier, whenever the frontier moves. Notification payloads
						// play no part, so a lost NOTIFY can delay an event but never
						// skip it, and nothing past a missing number is delivered early.
						const untilSequence = (
							known: Option.Option<number>
						): Effect.Effect<Option.Option<number>, SqlError.SqlError> =>
							until === undefined || Option.isSome(known)
								? Effect.succeed(known)
								: sql<{ sequence_number: string | number }>`
										SELECT sequence_number FROM ${sql(table)} WHERE id = ${until} LIMIT 1
									`.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => Number(r.sequence_number))))

						const frontierAbove = (seq: number) =>
							SubscriptionRef.changes(liveFrontier.frontier).pipe(
								Stream.filter((f) => f > seq),
								Stream.runHead,
								Effect.map(Option.getOrElse(() => seq))
							)

						const liveStep = (state: {
							readonly hwm: number
							readonly until: Option.Option<number>
						}) =>
							Effect.gen(function* () {
								const known = yield* untilSequence(state.until)
								if (Option.exists(known, (u) => u <= state.hwm)) {
									return Option.none()
								}
								const frontier = yield* frontierAbove(state.hwm)
								// `until` may have arrived while we waited.
								const untilSeq = yield* untilSequence(known)
								const bound = Option.match(untilSeq, {
									onNone: () => frontier,
									onSome: (u) => Math.min(u, frontier),
								})
								if (bound <= state.hwm) return Option.none()
								const rows = yield* sql<{ sequence_number: string | number }>`
									SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
									FROM ${sql(table)}
									WHERE sequence_number > ${state.hwm} AND sequence_number <= ${bound}
									  AND tag IN ${sql.in(tags)}
									ORDER BY sequence_number ASC
									LIMIT ${liveBatchSize}
								`.pipe(Effect.retry(liveQueryRetrySchedule))
								const next =
									rows.length === liveBatchSize
										? Number(rows[rows.length - 1].sequence_number)
										: bound
								yield* markHwm(next)
								return Option.some([rows, { hwm: next, until: untilSeq }] as const)
							})

						const live = Stream.fromEffectDrain(markHwm(liveStart)).pipe(
							Stream.concat(
								Stream.paginate({ hwm: liveStart, until: Option.none<number>() }, (state) =>
									Effect.map(
										liveStep(state),
										Option.match({
											onNone: () => [[], Option.none()] as const,
											onSome: ([rows, next]) => [rows, Option.some(next)] as const,
										})
									)
								)
							),
							Stream.mapEffect(decodeRow),
							Stream.filterMap(Filter.fromPredicateOption(identity))
						)

						yield* watchSubscription({
							subscription: `${subscription} [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? ", …" : ""}]`,
							table,
							hwm,
							view: liveFrontier.view,
							globalMax: getLatestSequenceNumber,
							stallAfter: stallWarnAfter,
						}).pipe(Effect.forkScoped)

						return Stream.concat(history, live).pipe(
							Stream.mapError(
								(e) =>
									new PersistedStorageError({
										message: describeSqlError(e),
										cause: e,
									})
							),
							// Backlink paths are not read here until T23 (PR40): a role path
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
							Stream.map((event) => ({
								event,
								cursor: cursorOf(event.sequenceNumber),
							}))
						)
						// TS limitation, re-confirmed after take 4's EventRegistry/
						// ChainBacklinks tightening (TS2322): the store's EventStore.subscribe
						// member is typed per concrete filter expression F (`TagsOfFilter<F>`,
						// Filters>`), but this factory builds one implementation shared by
						// every caller's F, so its return (over the full `keyof Reg["events"]
						// & string`) cannot narrow to the caller's own F without this cast.
						// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
					}).pipe(Effect.withSpan("graph_eventstore.subscribe"))) as any,
				getLatestSequenceNumber,
				// Read-only: the live tracker's safe frontier (PostgresLiveDelivery).
				// Every sequence number at or below it is committed or will never
				// appear, so a projector may checkpoint up to it without passing
				// over an in-flight write. Lags the head by at most a poll interval.
				...Option.match(liveFrontier, {
					onNone: () => ({}),
					onSome: (f) => ({
						safeFrontier: SubscriptionRef.get(f.frontier),
						safeFrontierChanges: SubscriptionRef.changes(f.frontier),
					}),
				}),
				readRange,
				// Events no read delivers (their tags left the registry), per tag:
				// the projector runtimes name them when they advance past them.
				unregisteredTagsBetween: (after: number, upTo: number) =>
					sql<{ tag: string; count: string | number; last: string | number }>`
						SELECT tag, count(*) AS count, max(sequence_number) AS last
						FROM ${sql(table)}
						WHERE sequence_number > ${after} AND sequence_number <= ${upTo}
						  AND tag NOT IN ${sql.in(Object.keys(eventRegistry.events))}
						GROUP BY tag
						ORDER BY tag
					`.withoutTransform.pipe(
						Effect.map((rows) =>
							Arr.map(
								rows,
								(r): UnregisteredTagCount => ({
									tag: r.tag,
									count: Number(r.count),
									lastSequenceNumber: Number(r.last),
								})
							)
						),
						Effect.mapError(
							(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
						)
					),
				getById: <R extends Reg, T extends keyof R["events"] & string>(id: string) =>
					Effect.gen(function* () {
						yield* Effect.logDebug("Getting event by ID", { id })
						yield* Effect.annotateCurrentSpan({
							"eventstore.operation": "getById",
							"cache.key": id,
						})

						// The cache holds registry-erased nodes; narrowed to the caller's LiveEventNode<R, T>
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
						Effect.withSpan("graph_eventstore.getById", {
							attributes: {
								"eventstore.table": table,
								"cache.key": id,
							},
						})
					),

				captureContext<const F extends Record<string, FilterExpr<Reg>>>(
					filters: F
				): Effect.Effect<FineGrainedContext<Reg, F>, PersistedStorageError, never> {
					// @ts-expect-error -- streams record type cannot be inferred precisely (same shape as GraphEventStoreClientSqlite.ts / GraphEventStoreClientMemory.ts's captureContext)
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

						// 1. Get the consistency fence
						const maxSeq = yield* this.getLatestSequenceNumber

						yield* Effect.logDebug("Captured sequence number", {
							sequenceNumber: maxSeq,
						})

						yield* Effect.annotateCurrentSpan({
							"context.at_sequence": maxSeq,
						})

						// 2. Filters that share a tag, payload predicate, occurredAt window
						// and advisory flag — differing only in `tracesTo`/`ids` — are
						// read with ONE SQL statement (an OR of each member's own
						// condition) instead of one per filter. A narrowed scope (one
						// exact filter per named direction or route, chained lineage
						// filters §3, 2026-11-09) would otherwise cost one round trip
						// per filter, each a Lambda→RDS trip in production (coordinator's
						// review of §3, 2026-11-09, "batch filters sharing a tag"). A
						// solo filter in its own group is read exactly as before — zero
						// behaviour change for the common (unbatched) case. Semantics
						// stay exact and per-filter: the combined condition is `cond_1 OR
						// … OR cond_N`, each `cond_i` the SAME single-filter condition
						// `buildSingleFilterCondition` builds unbatched, so the fetched
						// rows are the union, never a pooled intersection (the
						// `pooledLineageClause` bug `queryStream`'s multi-filter form
						// still has, left alone here on purpose). Each row is then
						// re-attributed to every member filter it actually matches, with
						// the same exact matcher the memory and KV stores use
						// (`filterMatcher`, one per member filter — never pooled across
						// the batch). The batch's one query runs at most once: the first
						// member stream consumed triggers it (`Effect.cached`), and every
						// other member — and a re-run of the same member — reuses the
						// result, consistent with every other context stream being lazy
						// and re-runnable (bounded by `atSequence`, so a re-run returns
						// what it already returned).
						// A combinator expression is read on its own (its key alone).
						const batchKeyOf = (key: string, f: FilterExpr<Reg>) =>
							f._tag !== "LineageEventFilter" ? JSON.stringify(["expression", key]) :
							JSON.stringify([
								f.eventTag,
								f.payloadPredicate,
								f.occurredAt?.from === undefined ? null : DateTime.formatIso(f.occurredAt.from),
								f.occurredAt?.to === undefined ? null : DateTime.formatIso(f.occurredAt.to),
								f.advisory !== undefined,
							])

						const groups = new Map<string, Array<readonly [string, FilterExpr<Reg>]>>()
						for (const entry of Object.entries(filters) as ReadonlyArray<
							readonly [string, FilterExpr<Reg>]
						>) {
							const batchKey = batchKeyOf(entry[0], entry[1])
							const bucket = groups.get(batchKey)
							if (bucket === undefined) groups.set(batchKey, [entry])
							else bucket.push(entry)
						}

						/** A batch's rows, decoded exactly as `queryStream` decodes them
						 * (an undecodable row dies, as captureContext's unbatched reads
						 * already do — it passes no `onUndecodable`). */
						const decodeBatchRows = (
							rows: ReadonlyArray<unknown>
						): Effect.Effect<
							ReadonlyArray<LiveEventNode<Reg, keyof Reg["events"] & string>>,
							PersistedStorageError
						> =>
							Effect.forEach(rows, (row) =>
								decodeEntry(row).pipe(
									Effect.mapError(storageError),
									Effect.flatMap((e) => decodeOrReport(eventRegistry, e, undefined)),
									Effect.flatMap(
										Option.match({
											onNone: () =>
												Effect.succeed(
													Option.none<LiveEventNode<Reg, keyof Reg["events"] & string>>()
												),
											onSome: (node) => Effect.map(migrator.apply(node), Option.some),
										})
									)
								)
							).pipe(Effect.map(Arr.getSomes))

						const streamEntries: Array<
							readonly [string, Stream.Stream<unknown, PersistedStorageError>]
						> = []
						for (const members of groups.values()) {
							if (members.length === 1) {
								const [key, filter] = members[0]!
								streamEntries.push([key, yield* queryStream(filter, maxSeq, 0)])
								continue
							}
							const condition = members
								.map(([, f]) => expressionCondition(f, { maxSequence: maxSeq }))
								.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)
							const cachedRows = yield* Effect.cached(
								sql`
									SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
									FROM ${sql(table)}
									WHERE ${condition}
									ORDER BY sequence_number ASC
								`.withoutTransform.pipe(Effect.mapError(storageError), Effect.flatMap(decodeBatchRows))
							)
							for (const [key, filter] of members) {
								const matches = filterMatcher(filter)
								streamEntries.push([
									key,
									Stream.unwrap(
										Effect.map(cachedRows, (rows) =>
											Stream.fromIterable(
												rows.filter((node) =>
													matches({
														id: node.id,
														tag: node.tag,
														occurredAt: DateTime.toEpochMillis(node.occurredAt),
														payload: node.payload,
														ancestors: node.ancestorClosure,
													})
												)
											)
										)
									),
								])
							}
						}
						const streams = Object.fromEntries(streamEntries)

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
						Effect.withSpan("graph_eventstore.captureContext", {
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
					yield* Effect.logDebug("Creating subscription to latest sequence numbers")

					const currentSequenceNumber = yield* getLatestSequenceNumber

					// Listen to the same 'event_updates' channel used by subscribe
					// but only extract the sequence number
					const liveSequenceStream = Stream.fromPubSub(notificationPubSub).pipe(
						Stream.map((n) => n.sequence_number),
						Stream.tapError(Effect.logError),
						Stream.mapError(
							(e) =>
								new PersistedStorageError({
									cause: e,
									message: "error in subscribeToLatestSequence",
								})
						)
					)

					// Without `live` nothing publishes: the head, once.
					return live
						? Stream.make(currentSequenceNumber).pipe(Stream.concat(liveSequenceStream))
						: Stream.make(currentSequenceNumber)
				}),
			}
		})
	)

export const liveNodesCreatedTotal = Metric.counter(
	"graph_eventstore_live_node_instances_created_total"
)
/**
 * Creates a Layer that provides the Postgres implementation
 * of our GraphEventStore, including EventStoreReader and EventStoreWriter.
 * All three tags share the same underlying instance (single `make` call).
 */
export const PostgresStoreLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
) => {
	const base = Layer.effect(EventStore, make(registry, options))
	return Layer.mergeAll(
		base,
		projectLayer(base, EventStore, EventStoreReader, (store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			...(store.safeFrontier === undefined ? {} : { safeFrontier: store.safeFrontier }),
			...(store.safeFrontierChanges === undefined
				? {}
				: { safeFrontierChanges: store.safeFrontierChanges }),
			...(store.readRange === undefined ? {} : { readRange: store.readRange }),
			...(store.unregisteredTagsBetween === undefined
				? {}
				: { unregisteredTagsBetween: store.unregisteredTagsBetween }),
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
 * Use PostgresStoreLayer instead when reads and writes coexist.
 */
export const PostgresReaderLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
) =>
	projectLayer(
		Layer.effect(EventStore, make(registry, options)),
		EventStore,
		EventStoreReader,
		(store) => ({
			registry: store.registry,
			getLatestSequenceNumber: store.getLatestSequenceNumber,
			...(store.safeFrontier === undefined ? {} : { safeFrontier: store.safeFrontier }),
			...(store.safeFrontierChanges === undefined
				? {}
				: { safeFrontierChanges: store.safeFrontierChanges }),
			...(store.readRange === undefined ? {} : { readRange: store.readRange }),
			...(store.unregisteredTagsBetween === undefined
				? {}
				: { unregisteredTagsBetween: store.unregisteredTagsBetween }),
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
 * Use PostgresStoreLayer instead when reads and writes coexist.
 */
export const PostgresWriterLayer = (
	registry: SealedEventRegistry,
	options?: PostgresStoreOptions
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
 * A stored row as a `LiveEventNode`, or the {@link UndecodableEvent} that says
 * why it cannot be one (a tag the registry does not know; a payload its schema
 * does not decode). Pure apart from the node-creation metric.
 */
export const decodeLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type
): Result.Result<LiveEventNode<Reg, Tag>, UndecodableEvent> => {
	const undecodable = (reason: UndecodableReason, detail: string) =>
		Result.fail(
			new UndecodableEvent({
				sequenceNumber: row.sequence_number,
				eventId: row.id,
				tag: row.tag,
				reason,
				detail,
			})
		)
	const definition = (registry.events as Partial<Record<string, Reg["events"][Tag]>>)[row.tag]
	if (definition === undefined) {
		return undecodable("UNKNOWN_TAG", `tag ${row.tag} is not in this build's registry`)
	}
	return Result.match(Schema.decodeUnknownResult(definition.payload)(row.payload), {
		onFailure: (error) => undecodable("PAYLOAD", formatIssue(error.issue)),
		onSuccess: (payload) => Result.succeed(buildLiveEventNode<Reg, Tag>(registry, row, payload)),
	})
}

/**
 * {@link decodeLiveEventNode} for reads that cannot report per event: a row
 * that does not decode is the named defect `StoredPayloadUndecodable`.
 */
export const toLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type
): LiveEventNode<Reg, Tag> =>
	Result.getOrThrowWith(decodeLiveEventNode<Reg, Tag>(registry, row), (u) => u.toDefect())

/**
 * Maps the decoded row to the store-agnostic {@link RawEventRecord} shape,
 * tracks the live-node-creation metric (this store's own concern — the
 * SQLite store tracks the same metric at its own call site), and hands off
 * to the shared {@link buildLiveEventNodeShared} for the ghost-backlink
 * construction every store shares.
 */
const buildLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	row: typeof EntrySql.Type,
	payload: unknown
): LiveEventNode<Reg, Tag> => {
	const definition = registry.events[row.tag as keyof Reg["events"] & string]
	const backlinkCount = Object.keys(definition.backlinks).length

	// Track live node creation (synchronously to avoid Effect context issues)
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
		payload,
		row.payload
	)
}
