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
import { planAppend } from "./AppendPlan.js"
import { ChainExecutionError } from "./DraftEventChain.js"
import {
	backlinkMigrationsOf,
	lacksMigratedKey,
	makeBacklinkMigrator,
} from "./BacklinkMigration.js"
import { presentBacklinks } from "./AppendChecks.js"
import { backlinkTagMismatch, EventTagSchema } from "./EventRegistry.js"
import { EventIdSchema } from "./EventHash.js"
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
import { leavesOf, lineageIds } from "./FilterLeaves.js"
import { makePostgresFilterCompiler, TAG_LINEAGE } from "./PostgresFilterSql.js"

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
import { checkReplicated, replicateFromRemote as replicateShared } from "./Replication.js"
import type { ReplicatedEventRefused, ReplicatedParent } from "./Replication.js"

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

/** The columns `replicateFromRemote` reads of an event it already holds. */
const ReplicateRowSql = Schema.Struct({
	id: EventIdSchema,
	tag: EventTagSchema,
	payload: Schema.Unknown,
	backlinks: Schema.Record(Schema.String, EventIdSchema),
	occurred_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
	persisted_at: Schema.Union([Schema.DateTimeUtcFromString, Schema.DateTimeUtcFromDate]),
})
const decodeReplicateRow = Schema.decodeUnknownSync(ReplicateRowSql)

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
			/** A read that bypasses the cache, in the caller's fiber (and transaction). */
			lookup,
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

/** The sequence_number index of an events table (live delivery reads by sequence range). */
const sequenceIndexOf = (table: string) => `${table}_sequence_number_idx`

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
 * The NOTIFY channel an events table's inserts wake (layout 2). One per table,
 * so two stores in one database never wake each other (B6).
 */
export const notifyChannelOf = (table: string) => `${table}_inserted`

/** The trigger function that sends {@link notifyChannelOf} (layout 2). */
export const notifyFunctionOf = (table: string) => `${table}_notify_inserted`

/** The AFTER INSERT trigger on the events table that calls {@link notifyFunctionOf} (layout 2). */
export const notifyTriggerOf = (table: string) => `${table}_inserted_trg`

/** A partial expression index on one payload field of one tag ({@link payloadFieldIndexOf}). */
export interface PayloadIndex {
	readonly tag: string
	readonly field: string
}

/** The newest layout of the Postgres store: its last numbered migration step. */
export const POSTGRES_LAYOUT_VERSION = 2

/** One database object a Postgres store owns. */
export interface PostgresStoreObject {
	readonly kind: "table" | "index" | "sequence" | "function" | "trigger" | "channel"
	/** As Postgres stores it (an identifier longer than 63 bytes is truncated there). */
	readonly name: string
	/** The table an index or a trigger is on. */
	readonly on?: string
}

/** What a Postgres store with given options puts in its database, as data. */
export interface PostgresStoreSchema {
	readonly table: string
	/** The layout these objects are at ({@link POSTGRES_LAYOUT_VERSION}). */
	readonly layout: number
	/** Every object the store owns; each name is derived from `table`, so two stores never share one. */
	readonly objects: ReadonlyArray<PostgresStoreObject>
	/**
	 * Whether the store keeps the `<table>_sync_status` side table (the
	 * manifest's `store.syncTable`; the store option `trackPending`).
	 */
	readonly syncTable: boolean
	/** sha256 of the layout, the objects and the payload indexes: equal hashes, equal structure. */
	readonly ddlHash: string
}

/**
 * The objects a Postgres store owns and the hash of its structure, for given
 * options, without a database (T06; the Alchemy amendment: a deployment
 * manifest and `Graph.StoreSchema` can host several stores in one database
 * and diff their structure). Every name is derived from the table name.
 */
export const postgresStoreSchema = (
	options?: Pick<PostgresStoreOptions, "tableName" | "payloadIndexes" | "trackPending">
): PostgresStoreSchema => {
	const table = options?.tableName ?? "events"
	const payloadIndexes = options?.payloadIndexes ?? []
	const syncTable = options?.trackPending ?? false
	const sideTable = (suffix: string): ReadonlyArray<PostgresStoreObject> => [
		{ kind: "table", name: `${table}_${suffix}` },
		{ kind: "index", name: `${table}_${suffix}_pkey`, on: `${table}_${suffix}` },
	]
	const objects: ReadonlyArray<PostgresStoreObject> = [
		{ kind: "table", name: table },
		{ kind: "index", name: `${table}_pkey`, on: table },
		{ kind: "sequence", name: `${table}_sequence_number_seq` },
		{ kind: "index", name: sequenceIndexOf(table), on: table },
		{ kind: "index", name: tagSequenceIndexOf(table), on: table },
		{ kind: "index", name: tagLineageIndexOf(table), on: table },
		...payloadIndexes.map(
			({ tag, field }): PostgresStoreObject => ({
				kind: "index",
				name: payloadFieldIndexOf(table, tag, field),
				on: table,
			})
		),
		{ kind: "function", name: notifyFunctionOf(table) },
		{ kind: "trigger", name: notifyTriggerOf(table), on: table },
		{ kind: "channel", name: notifyChannelOf(table) },
		...sideTable("schema_meta"),
		...(syncTable ? sideTable("sync_status") : []),
		...sideTable("backlink_migrations"),
	]
	return {
		table,
		layout: POSTGRES_LAYOUT_VERSION,
		objects,
		syncTable,
		ddlHash: hashDdl([
			JSON.stringify({ layout: POSTGRES_LAYOUT_VERSION, objects, payloadIndexes }),
		]),
	}
}

/** A string as a SQL literal. */
const quoteLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`

/**
 * Above this many tags a range read filters the sequence index instead of
 * merging one read per tag (the shared feed's union of every projector's tags).
 */
const PER_TAG_READ_MAX_TAGS = 64

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`

export interface PostgresStoreOptions extends LocalOnlyOptions {
	readonly tableName?: string
	/**
	 * The schema the store's tables live in. The store names its tables
	 * unqualified, so they are created and read in the first schema of the
	 * client's `search_path`; set this to that schema (for example a client
	 * with `startupParameters: { search_path: "events" }` and `schema:
	 * "events"`). The store reads the catalog of this schema to decide which
	 * columns its migration adds. Defaults to `"public"`.
	 */
	readonly schema?: string
	/**
	 * Interval at which the shared LISTEN connection is proactively cycled
	 * to prevent silent TCP disconnects from intermediate network appliances.
	 * Defaults to 30 minutes.
	 */
	readonly listenCycleInterval?: Duration.Input
	/**
	 * Run the schema migration (events table, meta table, and the
	 * sync-status sidecar when `trackPending`). `false` for services that only read the store and are not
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
	/**
	 * Partial expression indexes on one payload field of one tag, for lookups
	 * by that field (a command input decoding a wire id into the event it
	 * names): `(payload->>'<field>') WHERE tag = '<tag>'`, named
	 * {@link payloadFieldIndexOf}. Built at init by owner services, outside a
	 * transaction (CONCURRENTLY on a table with rows), and never dropped: an
	 * index left out of the list stays until dropped by hand. The query must
	 * spell the key as literal SQL for the planner to match it. Defaults to
	 * none.
	 */
	readonly payloadIndexes?: ReadonlyArray<PayloadIndex>
	/**
	 * Keep the outbound sync queue: a `<table>_sync_status` side table with one
	 * row per locally appended event not yet marked synced, written in the
	 * append's transaction (T07, B7). Only a store that pushes its own appends
	 * somewhere needs it. `false` (the default): no side table, no row per
	 * append, and the pending members (`getPendingLocalEvents`,
	 * `getPendingChains`) report nothing pending, `markEventsSynced` does
	 * nothing, and `localStats` counts every event as received. A side table
	 * left by an earlier build is neither read nor dropped.
	 */
	readonly trackPending?: boolean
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
								WHERE table_schema = ${schemaLiteral}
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
								WHERE table_schema = ${schemaLiteral}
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
			 * Baseline statements the baseline step no longer runs: they create
			 * objects named for every table at once (`idx_tag`, `idx_synced_at`,
			 * `idx_lineage`, `notify_event_inserted` and its channel), which layout
			 * 2 replaces with per-table ones or drops (B6). They stay in
			 * `migrationDdl` only because its hash recognises old stores.
			 */
			const replacedByLayout2 = new Set([
				"create_index_tag",
				"create_index_synced_at",
				"create_index_lineage",
				"create_notify_function",
				"create_notify_trigger",
			])

			/**
			 * Layout 2 (T06, B6): every object the store owns is named for its
			 * table. A per-table notify function, channel and trigger replace the
			 * shared ones; the shared function goes once no trigger uses it (another
			 * store in the database may still be at layout 1); the never-read
			 * `<table>_effective_backlinks` view goes unless something depends on
			 * it. Every statement is idempotent, so the step runs again whole after
			 * an interruption. The shared-name indexes (`idx_tag`, `idx_synced_at`,
			 * `idx_lineage`) are dropped at init, outside this transaction, once
			 * what covers them is valid (see `dropLegacyIndexes`).
			 */
			const layout2Ddl: ReadonlyArray<{ readonly span: string; readonly statement: string }> = [
				{
					span: "create_table_notify_function",
					statement: `
						CREATE OR REPLACE FUNCTION ${quoteIdentifier(notifyFunctionOf(table))}()
						RETURNS TRIGGER AS $$
						BEGIN
							-- Minimal payload: only id and sequence_number. Consumers read the
							-- rows by sequence, avoiding pg_notify's 8KB size limit.
							PERFORM pg_notify(
								${quoteLiteral(notifyChannelOf(table))},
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
					span: "create_table_notify_trigger",
					statement: `
						CREATE OR REPLACE TRIGGER ${quoteIdentifier(notifyTriggerOf(table))}
						AFTER INSERT ON ${quoteIdentifier(table)}
						FOR EACH ROW EXECUTE FUNCTION ${quoteIdentifier(notifyFunctionOf(table))}();`,
				},
				{
					span: "drop_shared_notify_trigger",
					statement: `DROP TRIGGER IF EXISTS trg_event_inserted ON ${quoteIdentifier(table)}`,
				},
				{
					span: "drop_shared_notify_function",
					statement: `
						DO $do$
						BEGIN
							IF to_regprocedure('notify_event_inserted()') IS NOT NULL
								AND NOT EXISTS (
									SELECT 1 FROM pg_trigger WHERE tgfoid = to_regprocedure('notify_event_inserted()')
								) THEN
								DROP FUNCTION notify_event_inserted();
							END IF;
						END
						$do$;`,
				},
				{
					span: "drop_effective_backlinks_view",
					statement: `
						DO $do$
						BEGIN
							DROP VIEW IF EXISTS ${quoteIdentifier(`${table}_effective_backlinks`)};
						EXCEPTION WHEN dependent_objects_still_exist THEN
							RAISE NOTICE 'kept %: other objects depend on it', ${quoteLiteral(`${table}_effective_backlinks`)};
						END
						$do$;`,
				},
			]
			const runDdl = (ddl: ReadonlyArray<{ readonly span: string; readonly statement: string }>) =>
				Effect.forEach(
					ddl,
					({ span, statement }) =>
						sql.unsafe(statement).withoutTransform.pipe(
							Effect.withSpan(`graph_eventstore.init.${span}`, {
								attributes: { "db.table": table },
							})
						),
					{ discard: true }
				)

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
						yield* runDdl(migrationDdl.filter((d) => !replacedByLayout2.has(d.span)))
					}),
				},
				{
					id: 2,
					name: "per-table object names",
					run: runDdl(layout2Ddl),
				},
			]
			const knownLayout = knownLayoutVersion(migrationSteps)

			/** Whether an index of this name is on `table`, and valid; `None` when there is none. */
			const indexState = (name: string) =>
				sql<{ valid: boolean }>`
					SELECT i.indisvalid AS valid
					FROM pg_index i
					JOIN pg_class c ON c.oid = i.indexrelid
					WHERE i.indrelid = to_regclass(quote_ident(${table}))
					  AND c.relname = ${name}
				`.withoutTransform.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => r.valid)))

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
				// Indexes: sequence_number (live delivery reads by sequence range)
				// ================================================================
				// Outside the migration steps on purpose: an index does not change
				// the table's shape, and CREATE INDEX CONCURRENTLY cannot run in a
				// step's transaction. Built CONCURRENTLY so a large table keeps
				// taking appends meanwhile, and catalog-checked so a steady-state
				// boot runs no DDL. Not fatal: without it the live scans fall back
				// to sequential scans, which is slow but still correct.
				// On an empty table (a fresh store) every index here is built
				// plainly: CONCURRENTLY would wait out every open snapshot in the
				// database for nothing.
				const concurrently = yield* sql<{ empty: boolean }>`
					SELECT NOT EXISTS (SELECT 1 FROM ${sql(table)}) AS empty
				`.withoutTransform.pipe(
					Effect.map((rows) => sql.literal(rows[0]?.empty === true ? "" : "CONCURRENTLY")),
					Effect.orElseSucceed(() => sql.literal("CONCURRENTLY"))
				)
				/**
				 * Creates an index on `table` when there is none of that name, and
				 * says so when one is there but INVALID (an interrupted concurrent
				 * build). Not fatal: `fallback` says what reads do without it.
				 */
				const ensureIndex = (spec: {
					readonly name: string
					readonly create: Effect.Effect<unknown, SqlError.SqlError>
					readonly fallback: string
					readonly span: string
					readonly attributes?: Record<string, unknown>
				}) =>
					indexState(spec.name).pipe(
						Effect.flatMap(
							Option.match({
								onNone: () =>
									spec.create.pipe(
										Effect.andThen(Effect.logInfo(`eventstore init: created ${spec.name}`))
									),
								onSome: (valid) =>
									valid
										? Effect.void
										: Effect.logWarning(
												`eventstore init: ${spec.name} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. ${spec.fallback} until then.`
											),
							})
						),
						Effect.catch((e) =>
							Effect.logWarning(
								`eventstore init: could not create ${spec.name}; ${spec.fallback} until it exists`,
								e
							)
						),
						Effect.withSpan(`graph_eventstore.init.${spec.span}`, {
							attributes: { "db.table": table, ...spec.attributes },
						})
					)
				/** Drops indexes on `table` once `replacement` is valid; not fatal. */
				const dropIndexesOnceValid = (replacement: string, names: ReadonlyArray<string>) =>
					indexState(replacement).pipe(
						Effect.flatMap((valid) =>
							Option.contains(valid, true)
								? Effect.forEach(
										names,
										(name) =>
											indexState(name).pipe(
												Effect.flatMap(
													Option.match({
														onNone: () => Effect.void,
														onSome: () =>
															sql`DROP INDEX ${concurrently} IF EXISTS ${sql(name)}`.withoutTransform.pipe(
																Effect.andThen(
																	Effect.logInfo(
																		`eventstore init: dropped ${name} (covered by ${replacement})`
																	)
																)
															),
													})
												)
											),
										{ discard: true }
									)
								: Effect.void
						),
						Effect.catch((e) =>
							Effect.logWarning(
								`eventstore init: could not drop ${names.join(", ")}; they stay until the next boot`,
								e
							)
						)
					)

				yield* ensureIndex({
					name: sequenceIndexOf(table),
					create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(sequenceIndexOf(table))} ON ${sql(table)} (sequence_number)`
						.withoutTransform,
					fallback: "Live scans use sequential scans",
					span: "create_sequence_index",
				})

				// ================================================================
				// lineage index: (tag, ancestor), jsonb_path_ops
				// ================================================================
				// GIN (TAG_LINEAGE jsonb_path_ops) WITH (fastupdate = off): one
				// entry per (tag, ancestor) pair, so a tagged `tracesTo` read is
				// exact whatever the ancestor's other descendants (chained lineage
				// filters §5 step 4). Every lineage condition in this file probes
				// it (`tagLineageCondition`); none reads `flat_ids @>` alone any
				// more, so the indexes on bare `flat_ids` of older stores go once
				// it is valid: layout 1's `idx_lineage` (default jsonb_ops; a fresh
				// store no longer creates it) and the `jsonb_path_ops` index that
				// replaced it. The drops wait for a valid new index, so an
				// interrupted build never leaves lineage reads with no index; DROP
				// INDEX CONCURRENTLY cannot run inside a transaction block, and this
				// block runs outside one.
				const lineageIndex = tagLineageIndexOf(table)
				yield* ensureIndex({
					name: lineageIndex,
					create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(lineageIndex)} ON ${sql(table)} USING GIN ((${sql.literal(TAG_LINEAGE)}) jsonb_path_ops) WITH (fastupdate = off)`
						.withoutTransform,
					fallback:
						"Lineage filters use the flat_ids indexes, if present (as bitmap intersections with the tag),",
					span: "create_lineage_index",
				})
				yield* dropIndexesOnceValid(lineageIndex, ["idx_lineage", `${table}_lineage_pathops_idx`])

				// ================================================================
				// Payload field indexes: lookups by one field of one tag (an option)
				// ================================================================
				// A command input that decodes a wire id into the event it names by
				// a payload field reads the whole tag through `(tag,
				// sequence_number)` and filters in Postgres (chained lineage
				// filters §2 step "a small index"). A partial expression index on
				// the field, scoped to the tag, turns that into an index probe. The
				// application lists them (`PostgresStoreOptions.payloadIndexes`).
				// The query must spell the key as literal SQL, not a bound
				// parameter, for the planner to match it (`pgFieldAccess`,
				// json-logic-effect).
				yield* Effect.forEach(
					payloadIndexes,
					({ tag, field }) => {
						const indexName = payloadFieldIndexOf(table, tag, field)
						return ensureIndex({
							name: indexName,
							create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(indexName)} ON ${sql(table)} ((payload->>${sql.literal(quoteLiteral(field))})) WHERE tag = ${sql.literal(quoteLiteral(tag))}`
								.withoutTransform,
							fallback: "The lookup scans the tag",
							span: "create_payload_field_index",
							attributes: { "db.tag": tag, "db.field": field },
						})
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
				// 5.6 ms a 500-row step). `readRange` uses the per-tag read only
				// once it is valid. It also covers every `tag = …` read, so layout
				// 1's `idx_tag` goes once it is valid, and `idx_synced_at` (read by
				// no query) with it.
				const tagSequenceIndex = tagSequenceIndexOf(table)
				yield* ensureIndex({
					name: tagSequenceIndex,
					create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(tagSequenceIndex)} ON ${sql(table)} (tag, sequence_number)`
						.withoutTransform,
					fallback: "Range reads filter the sequence index",
					span: "create_tag_sequence_index",
				})
				yield* dropIndexesOnceValid(tagSequenceIndex, ["idx_tag", "idx_synced_at"])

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
				// Only with `trackPending` (T07): a store that pushes nothing keeps
				// no queue, and pays no row per append.
				if (trackPending) {
					yield* sql`
						CREATE TABLE IF NOT EXISTS ${sql(syncStatusTable)} (
							event_id TEXT PRIMARY KEY REFERENCES ${sql(table)} (id) ON DELETE CASCADE
						)`.withoutTransform.pipe(
						Effect.withSpan("graph_eventstore.init.create_sync_status_table", {
							attributes: { "db.table": syncStatusTable },
						})
					)
				}

				// ================================================================
				// Backlink-migration side table
				// ================================================================
				// Outside the hashed DDL on purpose, like the sequence index: it
				// does not change the events table's shape.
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
				// No legacy-column step (T07): stores from before the sidecar kept
				// `is_replicated` / `is_synced` columns, and every boot re-queued
				// from them, undoing `markEventsSynced` (B7). Each such store has
				// booted through builds that copied them into the sidecar, and no
				// compatibility with them is kept (DR-15); the columns stay, unread.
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

			// A store that has not migrated yet has no meta table or no instance
			// id: for a reader that does not migrate (`live: false` waits for
			// nothing) that is the schema still pending, not a raw SqlError.
			const schemaPending = new EventStoreSchemaPendingError({ table, expectedLayout: knownLayout })
			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.withoutTransform.pipe(
					Effect.catchTag(
						"SqlError",
						(e): Effect.Effect<never, SqlError.SqlError | EventStoreSchemaPendingError> =>
							Effect.fail(runMigrate ? e : schemaPending)
					),
					Effect.flatMap((rows) =>
						rows[0] === undefined
							? Effect.fail(schemaPending)
							: Effect.succeed(String(rows[0]["value"]))
					)
				)

			// One WHERE builder for reads, counts, conflict checks and context
			// batches (T23): each leaf on its own, `or` as OR, `and` as AND.
			const { compileFilter } = makePostgresFilterCompiler(sql, eventRegistry)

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
				chainIds: ReadonlyArray<string>,
				/** Runs the read; `append` sends its advisory lock with it. */
				run: <A extends object>(
					statement: Statement.Statement<A>
				) => Effect.Effect<ReadonlyArray<A>, SqlError.SqlError>
			) {
				yield* Effect.annotateCurrentSpan({
					"eventstore.operation": "check_conflicts",
					"context.at_sequence": context.atSequence,
				})

				// Only the pinned filters: an advisory read never conflicts, and a
				// context that pinned none of its reads, or read nothing at all,
				// has nothing to be stale about (B4).
				const pinned = pinnedFilters(context.filters)
				if (Option.isNone(pinned) || pinned.value.length === 0) return

				// Any event a pinned filter selects, window included, above the
				// snapshot: the same WHERE clause as the read (rule 3).
				const conflict = compileFilter(
					pinned.value.length === 1
						? (pinned.value[0] as FilterExpr<SealedEventRegistry, string>)
						: ({
								_tag: "FilterOr",
								filters: pinned.value,
								eventTags: [],
							} as unknown as FilterExpr<SealedEventRegistry, string>),
					{ from: context.atSequence + 1 }
				)

				const [{ count, max_seq }] = yield* run(raw<{ count: string; max_seq: string | null }>`
					SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
					FROM ${raw(table)}
					WHERE ${conflict}
					${chainIds.length > 0 ? raw`AND id NOT IN ${raw.in([...chainIds])}` : raw``}
				`).pipe(
					Effect.mapError(
						(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
					)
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

				const query = sql`
					SELECT COUNT(*)
					FROM ${sql(table)}
					WHERE ${compileFilter(filter as FilterExpr<SealedEventRegistry, string>, {
						from: fromSequenceNumber,
						to: maxSequenceNumber,
					})}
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
				yield* Effect.logDebug("queryCount statement", {
					filterCount: leaves.length,
					query: query.compile()[0],
				})

				return Number(result[0]["count"])
			})

			/**
			 * The statement `queryStream` and `queryEncodedStream` run: the
			 * compiled filter within the sequence bounds, in sequence order.
			 */
			const matchingRows = (
				filter: FilterExpr<SealedEventRegistry, string>,
				maxSequenceNumber?: number,
				fromSequenceNumber?: number
			) => {
				return sql`
					SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
					FROM ${sql(table)}
					WHERE ${compileFilter(filter, { from: fromSequenceNumber, to: maxSequenceNumber })}
					ORDER BY sequence_number ASC
				`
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

				const query = matchingRows(
					filter as FilterExpr<SealedEventRegistry, string>,
					maxSequenceNumber,
					fromSequenceNumber
				)

				let resultCount = 0

				// Logged once per query, before it runs, and only at Debug: the
				// compiled text, not `query.raw` (which would run the statement
				// again), and no per-row work.
				yield* Effect.logDebug("queryStream statement", {
					filterCount: leaves.length,
					query: query.compile()[0],
					payloadFilters: leaves.map((f) => ({
						eventTag: f.eventTag,
						payloadPredicate: f.payloadPredicate,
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
				const query = matchingRows(expr, maxSequenceNumber, fromSequenceNumber)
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
			const { cache, getInFiber, lookup } = yield* makeCachedLookup(
				eventRegistry,
				sql,
				table,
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
							message: `could not read the latest sequence number of ${table}: ${describeSqlError(e)}`,
							cause: e,
						})
				)
			)

			// Generate multiple UUIDs in one batch
			const generateIds = makeUuid7s

			// ================================================================
			// Distributed Capabilities
			// ================================================================

			/**
			 * Insert a replicated event (from another store), deriving its
			 * ancestor closure from the parents rather than accepting the
			 * sender's; its parents must be stored and of the backlinks' tags.
			 * Replicated events never get a sync-status sidecar row: they are
			 * not locally originated, so they are never pending sync to remotes.
			 *
			 * The push path already recomputed server-side (see `SyncServer`); this
			 * closes the same gap on the *pull* path, which matters the moment a
			 * peer rather than an authoritative hub is on the other end.
			 */
			const insertReplicatedEvent = (
				event: FetchEventResponse
			): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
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
												cause: e,
											})
									)
								)

					// `checkReplicated` before the "already held" shortcut (`ON CONFLICT DO NOTHING`).
					const derived = checkReplicated(
						eventRegistry,
						event,
						new Map(
							parentRows.map((row): [string, ReplicatedParent] => [
								row.id,
								{ tag: row.tag, flatIds: row.flat_ids },
							])
						)
					)
					if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
					const closure = derived.success

					yield* sql`
						INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
						VALUES (
							${event.id},
							${event.tag},
							${JSON.stringify(event.payload)}::jsonb,
							${JSON.stringify(event.backlinks)}::jsonb,
							${JSON.stringify(closure)}::jsonb,
							${DateTime.formatIso(event.occurredAt)}::timestamptz,
							${DateTime.formatIso(event.persistedAt ?? now)}::timestamptz,
							${DateTime.formatIso(now)}::timestamptz
						)
						ON CONFLICT (id) DO NOTHING
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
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
					// No queue kept: nothing is pending (T07).
					if (!trackPending) return []
					const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })))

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
					if (eventIds.length === 0 || !trackPending) return

					yield* sql`
						DELETE FROM ${sql(syncStatusTable)}
						WHERE event_id IN ${sql.in([...eventIds])}
					`.withoutTransform.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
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
					: !trackPending
						? Effect.succeed([])
						: Effect.gen(function* () {
							const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })))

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
			// The frontier tracker scans on every NOTIFY on this table's own
			// channel (`notifyChannelOf`; the payload is ignored), on a periodic tick, and after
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
					channel: notifyChannelOf(table),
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
			const tagSequenceIndexed = yield* indexState(tagSequenceIndexOf(table)).pipe(
				Effect.map((valid) => Option.contains(valid, true)),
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
			 * between the check and the delete. The descendant check (`flat_ids
			 * ?| ids`) scans the table: no index covers bare `flat_ids` (the
			 * lineage index is on (tag, ancestor) pairs, `jsonb_path_ops`, which
			 * has no `?|`). An index for it is a schema change, left for a later
			 * layout. Pending = a sync-status row on a non-local-only tag; the
			 * row cascades. Migrated backlinks of the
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
						trackPending
							? `SELECT e.id, e.tag, (s.event_id IS NOT NULL) AS unsynced
						 FROM ${quoted} e
						 LEFT JOIN ${quoteIdentifier(syncStatusTable)} s ON s.event_id = e.id
						 WHERE e.id = ANY($1::text[])`
							: `SELECT e.id, e.tag, FALSE AS unsynced FROM ${quoted} e WHERE e.id = ANY($1::text[])`,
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

			const replicateFromRemote = (eventId: string) =>
				replicateShared(
					{
						has: (id) =>
							sql`
								SELECT id, tag, payload, backlinks, occurred_at, persisted_at
								FROM ${sql(table)} WHERE id = ${id} LIMIT 1
							`.withoutTransform.pipe(
								Effect.mapError(
									(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
								),
								Effect.map((rows) =>
									Option.map(Arr.head(rows), (row): FetchEventResponse => {
										const raw = decodeReplicateRow(row)
										return {
											id: raw.id,
											tag: raw.tag,
											payload: raw.payload,
											occurredAt: raw.occurred_at,
											persistedAt: raw.persisted_at,
											backlinks: raw.backlinks,
										}
									})
								)
							),
						insertReplicated: insertReplicatedEvent,
					},
					eventId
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
				// Without `trackPending` nothing is pending: every event counts as received.
				localStats: () =>
					(trackPending
						? sql`
						SELECT e.tag,
						       COUNT(s.event_id)::int AS pending,
						       (COUNT(*) - COUNT(s.event_id))::int AS received
						FROM ${sql(table)} e
						LEFT JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						GROUP BY e.tag
					`
						: sql`
						SELECT tag, 0 AS pending, COUNT(*)::int AS received
						FROM ${sql(table)}
						GROUP BY tag
					`
					).withoutTransform.pipe(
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
						Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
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

						const now = yield* DateTime.now
						// Serialise appends. Held until this transaction commits, so:
						// (1) the conflict check sees every earlier commit, which is what
						//     makes requirements hold under concurrency (READ COMMITTED
						//     alone lets two commands both pass, then both commit), and
						// (2) commits land in sequence_number order, so a checkpoint "up
						//     to N" can never overtake an N-1 still in flight.
						// Keyed per table, so separate stores never contend. It goes out
						// with the append's first statement, in one `sql.batch` (T18):
						// the conflict read, else the parents read, else the insert.
						const lock = raw`SELECT pg_advisory_xact_lock(hashtext(${`graph_eventstore.append:${table}`}))`
						let locked = false
						const lockedFirst = <A extends object>(
							statement: Statement.Statement<A>
						): Effect.Effect<ReadonlyArray<A>, SqlError.SqlError> =>
							Effect.suspend(() => {
								if (locked) return statement
								locked = true
								return Effect.map(raw.batch([lock, statement] as const), ([, rows]) => rows)
							})
						// The rows `parents` read from the table (cache misses), cached
						// after the commit (see rememberParents).
						let parentsRead: ReadonlyArray<readonly [string, ParentMeta]> = []
						const { events, namedIds } = yield* planAppend(eventRegistry, chain, {
							now,
							checkConflicts: (ids) =>
								Effect.gen(function* () {
									if (!options?.validatedAgainst) return
									// The chain's own ids are exempt — see checkConflicts.
									yield* Effect.logDebug("Checking for optimistic lock conflicts", {
										expectedSequence: options.validatedAgainst.atSequence,
									})
									yield* checkConflicts(options.validatedAgainst, ids, lockedFirst).pipe(
										Effect.catchTag("OptimisticLockError", (error) =>
											Metric.update(appendConflictsTotal, 1).pipe(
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
										)
									)
								}),
							// From the parent cache, the misses in one batch read.
							parents: (parentIds) =>
								Effect.gen(function* () {
									const lookups = yield* Effect.forEach(parentIds, (id) =>
										Effect.map(Cache.getOption(parentMetaCache, id), (meta) => ({ id, meta }))
									)
									const misses = lookups.flatMap(({ id, meta }) => (Option.isNone(meta) ? [id] : []))
									parentsRead =
										misses.length === 0
											? []
											: (yield* lockedFirst(raw`
													SELECT id, tag, flat_ids, backlink_paths FROM ${raw(table)}
													WHERE id IN ${raw.in(misses)}
												`)).map(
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
									return new Map<string, ParentMeta>([
										...lookups.flatMap(({ id, meta }) =>
											Option.match(meta, {
												onNone: () => [],
												onSome: (m) => [[id, m] as const],
											})
										),
										...parentsRead,
									])
								}),
							backlinkPaths: true,
							derivePending: migrator.derivePending,
							commutativity: commutativityReader,
						})
						const ids = events.map((event) => event.id)
						// Only an outermost transaction's commit makes the rows read
						// durable for us: nested in a caller's transaction, a parent the
						// caller wrote earlier in it could still roll back.
						const outermost = Option.exists(
							yield* Effect.serviceOption(sql.transactionService),
							([, depth]) => depth === 0
						)

						// Bulk insert all events; the stored occurredAt is the one folded into each id.
						const encodedRows = events.map((event) => ({
							id: event.id,
							tag: event.tag,
							payload: JSON.stringify(event.encodedPayload),
							occurred_at: DateTime.formatIso(event.occurredAt),
							persisted_at: DateTime.formatIso(now),
							synced_at: DateTime.formatIso(now),
							backlinks: JSON.stringify(event.backlinks),
							flat_ids: JSON.stringify(event.ancestorClosure),
							backlink_paths: JSON.stringify(event.backlinkPaths),
						}))

						let lastSequenceNumber: SequenceNumber
						let insertedIds: ReadonlyArray<string> = []

						// `sql.insert` requires a statically non-empty array (effect
						// 4.1.0), so narrow with `Arr.isReadonlyArrayNonEmpty` rather
						// than a plain `.length` check.
						if (!Arr.isReadonlyArrayNonEmpty(encodedRows)) {
							// Return current max sequence for empty inserts
							const [{ max_seq }] = yield* lockedFirst(
								raw<{ max_seq: string }>`SELECT COALESCE(MAX(sequence_number), 0) as max_seq FROM ${raw(table)}`
							)
							lastSequenceNumber = Number(max_seq) as SequenceNumber
						} else {
							// Idempotent insert. An id collision means the identical event
							// is already stored (the id *is* its content hash), so the row
							// is skipped rather than rejected. RETURNING then yields only
							// the rows this call actually wrote.
							//
							// With `trackPending` (T07), locally originated events are
							// pending sync: the `pending` CTE enqueues them in the sync-status sidecar in the same
							// statement, keeping the events table itself strictly
							// append-only. Only newly inserted events are enqueued: a
							// converged event was already stored, and may well have been
							// synced and had its sidecar row deleted — re-enqueuing it would
							// resurrect synced work. ON CONFLICT guards the remaining case
							// where the event exists and is still pending. Local-only events
							// are never pending.
							const insert = raw<{ id: string; sequence_number: string; tag: string }>`
								WITH inserted AS (
									INSERT INTO ${raw(table)}
									${raw.insert(
										// See the migration `save` comment above: the narrowed
										// array's element type loses the implicit index signature
										// `sql.insert`'s `Record<string, unknown>` overload needs.
										encodedRows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>
									)}
									ON CONFLICT (id) DO NOTHING
									RETURNING id, sequence_number, tag
								)${
									trackPending
										? raw`, pending AS (
									INSERT INTO ${raw(syncStatusTable)} (event_id)
									SELECT id FROM inserted
									${localOnly.size > 0 ? raw`WHERE tag NOT IN ${raw.in([...localOnly])}` : raw``}
									ON CONFLICT (event_id) DO NOTHING
								)`
										: raw``
								}
								SELECT id, sequence_number, tag FROM inserted
							`
							// Highest sequence number across the whole chain — newly
							// inserted and already-converged alike. A later statement of the
							// same batch, so it sees the insert; it covers the
							// fully-converged case (empty RETURNING) without a branch.
							const maxSeq = raw<{ max_seq: string }>`
								SELECT COALESCE(MAX(sequence_number), 0) as max_seq
								FROM ${raw(table)}
								WHERE id IN ${raw.in([...ids])}
							`
							// One round trip (T18, Effect 4.2.1): the insert, its pending
							// rows and the MAX read, with the lock if nothing took it yet.
							const [results, [{ max_seq }]] = locked
								? yield* raw.batch([insert, maxSeq] as const)
								: yield* Effect.map(
										raw.batch([lock, insert, maxSeq] as const),
										([, inserted, max]) => [inserted, max] as const
									)
							locked = true

							insertedIds = results.map((r) => String(r.id))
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
								// A conflict is an expected outcome, already logged as a warning above.
								e._tag === "OptimisticLockError"
									? Effect.logDebug("Append refused: optimistic lock conflict", {
											errorType: e._tag,
										})
									: Effect.logError("Append operation failed", {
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
						// Payloads are encoded by planAppend, before any insert, and an
						// encoding failure is a ChainExecutionError: no SchemaError
						// reaches this pipe.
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

						// A row is matched as stored (its stored payload, ancestors and
						// backlink paths, T23), before it is decoded: a row the filter
						// does not select is passed over, the high-water mark with it. A
						// row that does not decode is reported and left out when the
						// subscriber asks (`options.onUndecodable`; the high-water mark
						// still passes it); otherwise the stream fails with the named
						// defect. A predicate that throws fails the stream.
						const decodeRow = (row: unknown) =>
							decodeEntry(row).pipe(
								Effect.flatMap((e) =>
									Effect.try({
										try: () =>
											matcher({
												id: e.id,
												tag: e.tag,
												occurredAt: DateTime.toEpochMillis(e.occurred_at),
												payload: e.payload,
												ancestors: e.flat_ids,
												backlinkPaths:
													((row as { backlink_paths?: Record<string, unknown> | null })
														.backlink_paths ?? {}),
											}),
										catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
									}).pipe(
										Effect.flatMap((selected) =>
											selected
												? decodeOrReport(eventRegistry, e, options?.onUndecodable)
												: Effect.succeed(Option.none())
										),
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

						// History by tag and sequence range, matched in JS by the
						// reference matcher, as the live reads are.
						const history =
							start >= cutoff
								? Stream.empty
								: sql`
										SELECT id, tag, payload, backlinks, flat_ids, backlink_paths, sequence_number, occurred_at, persisted_at, synced_at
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
									SELECT id, tag, payload, backlinks, flat_ids, backlink_paths, sequence_number, occurred_at, persisted_at, synced_at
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

						// A lookup already in flight for `id` is awaited, and can fail.
						const cached = yield* Cache.getOption(cache, id).pipe(
							Effect.mapError(
								(e): PersistedStorageError | EventNotFoundError =>
									e._tag === "SqlError" ? storageError(e) : e
							)
						)
						if (Option.isSome(cached)) yield* Metric.update(cacheHitsTotal, 1)
						// Inside a live transaction a miss is read on the transaction's
						// connection, so it sees the transaction's own events, and is not
						// cached: the transaction may still roll back.
						const transaction = yield* Effect.serviceOption(sql.transactionService)
						const inTransaction = Option.isSome(transaction)
							? Result.isSuccess(
									yield* Effect.result(SqlClient.activeTransactionConnection(transaction.value))
								)
							: false
						// The cache holds registry-erased nodes; narrowed to the caller's LiveEventNode<R, T>
						const read: Effect.Effect<
							LiveEventNode<SealedEventRegistry, string>,
							SqlError.SqlError | EventNotFoundError
						> = Option.isSome(cached)
							? Effect.succeed(cached.value)
							: inTransaction
								? lookup(id)
								: Cache.get(cache, id)
						const result = (yield* read.pipe(
							Effect.mapError(
								(e): PersistedStorageError | EventNotFoundError =>
									e._tag === "SqlError" ? storageError(e) : e
							)
						)) as LiveEventNode<R, T>

						yield* Effect.annotateCurrentSpan({
							"cache.operation": Option.isSome(cached) ? "hit" : "miss",
							"cache.event_tag": result.tag,
						})

						yield* Effect.logDebug("Event retrieved", {
							id,
							tag: result.tag,
							fromCache: Option.isSome(cached),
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
						// … OR cond_N`, each `cond_i` the SAME condition `compileFilter`
						// builds for that member unbatched, so the fetched rows are the
						// union, never a pooled intersection. Each row carries the value of
						// every `cond_i` (`batch_members`), so it is attributed to exactly
						// the members whose own read would select it. The batch's one
						// query runs at most once: the first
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
							// Each member's own compiled condition, evaluated per row by
							// Postgres: the row's membership, exactly as each member's
							// unbatched read would select it.
							const conditions = members.map(([, f]) =>
								compileFilter(f as FilterExpr<SealedEventRegistry, string>, { to: maxSeq })
							)
							const memberFlags = conditions
								.slice(1)
								.reduce((acc, cond) => sql`${acc}, ${cond}`, conditions[0]!)
							const cachedRows = yield* Effect.cached(
								sql<{ readonly id: string; readonly batch_members: ReadonlyArray<boolean> }>`
									SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at,
										ARRAY[${memberFlags}] AS batch_members
									FROM ${sql(table)}
									WHERE ${conditions.slice(1).reduce((acc, cond) => sql`${acc} OR ${cond}`, conditions[0]!)}
									ORDER BY sequence_number ASC
								`.withoutTransform.pipe(
									Effect.mapError(storageError),
									Effect.flatMap((rows) =>
										Effect.map(decodeBatchRows(rows), (nodes) => {
											const byId = new Map(rows.map((r) => [r.id, r.batch_members]))
											return nodes.map((node) => [node, byId.get(node.id) ?? []] as const)
										})
									)
								)
							)
							members.forEach(([key], index) => {
								streamEntries.push([
									key,
									Stream.unwrap(
										Effect.map(cachedRows, (rows) =>
											Stream.fromIterable(
												rows.flatMap(([node, flags]) => (flags[index] === true ? [node] : []))
											)
										)
									),
								])
							})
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
						Effect.tapError((e) =>
							Effect.all([
								Effect.logError("Failed to capture context", { error: String(e) }),
								Effect.annotateCurrentSpan({
									"context.error": String(e),
									"context.success": false,
								}),
							])
						),
						Effect.mapError((e: unknown) =>
							e instanceof PersistedStorageError
								? e
								: new PersistedStorageError({ message: `captureContext failed: ${String(e)}`, cause: e })
						)
					)
				},

				subscribeToLatestSequence: Effect.gen(function* () {
					yield* Effect.logDebug("Creating subscription to latest sequence numbers")

					const currentSequenceNumber = yield* getLatestSequenceNumber

					// The notifications of this table's channel (`notifyChannelOf`),
					// only their sequence numbers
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
