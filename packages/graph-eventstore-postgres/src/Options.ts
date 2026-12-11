/** The Postgres store's options. */
import type { LocalOnlyOptions } from "graph-eventstore"
import { Duration, Effect } from "effect"

/** A partial expression index on one payload field of one tag ({@link payloadFieldIndexOf}). */
export interface PayloadIndex {
	readonly tag: string
	readonly field: string
}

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
	 * Events whose added backlinks the store keeps in memory once loaded or
	 * derived; the least recently used are dropped past it and read from the
	 * side table again. Defaults to 10 000
	 * (`DEFAULT_MIGRATION_CACHE_CAPACITY`).
	 */
	readonly backlinkMigrationCacheCapacity?: number
	/**
	 * Run the store's background machinery at start (serverless leapfrog §2).
	 * `true` (the default, the Kubernetes services): the LISTEN connection,
	 * the safe frontier's poll (`livePollInterval`), the schema migration or
	 * the wait for it (`migrate`), and the backlink-migration backfill.
	 *
	 * `false`, for short-lived hosts that only append and read by sequence (a
	 * Lambda: gql-api, the sync server, the drain): none of them. No LISTEN,
	 * no poll, no DDL and no schema-version check at start; `subscribe` is
	 * unavailable, and `Sequenced.head` is the highest sequence number (a step
	 * reads a committed token, which is settled without a frontier), its
	 * `changes` emitting it once. The schema migration and the backfill then run only when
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
	 * somewhere needs it, and only with it does the store's layer provide
	 * `SyncQueue`. `false` (the default): no side table, no row per append, no
	 * `SyncQueue`, and `SyncStatus.syncProgress` counts every event as
	 * received. A side table left by an earlier build is neither read nor
	 * dropped.
	 */
	readonly trackPending?: boolean
}
