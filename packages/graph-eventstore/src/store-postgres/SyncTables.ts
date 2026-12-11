/**
 * The Postgres store's sync ports: replicated inserts, the sync-status side
 * table (`trackPending`), pending chains, sync progress and event deletion.
 */
import type { LocalTagStats } from "../SyncPorts.js"
import { buildPendingChains, isPending } from "../PendingChains.js"
import type { PendingChainsOptions, PendingMeta } from "../PendingChains.js"
import { refusalOf } from "../EventDeletion.js"
import type { EventDeletionRefused } from "../StoreErrors.js"
import { Cache, DateTime, Effect, Result, Option } from "effect"
import * as Arr from "effect/Array"
import * as Schema from "effect/Schema"
import { describeSqlError } from "./SqlErrors.js"
import { lacksMigratedKey } from "../BacklinkMigration.js"
import { PersistedStorageError } from "../StoreErrors.js"
import type { EventChain, PersistedEvent } from "../EventChain.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { FetchEventResponse } from "../SyncPorts.js"
import { checkReplicated, replicateFromRemote as replicateShared } from "../Replication.js"
import type { ReplicatedEventRefused, ReplicatedParent } from "../Replication.js"
import { quoteIdentifier } from "./Schema.js"
import { EntrySql, decodeReplicateRow } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"
import { type Caches } from "./Caches.js"
import { type Backlinks } from "./Backlinks.js"

export const makeSyncTables = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly materialiseMigrations: Backlinks<Reg>["materialiseMigrations"]
		readonly cache: Caches["cache"]
		readonly parentMetaCache: Caches["parentMetaCache"]
	}
) => {
	const { eventRegistry, sql, table, syncStatusTable, trackPending, localOnly, migrationsTable } = config
	const { materialiseMigrations, cache, parentMetaCache } = deps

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
						INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at, rev)
						VALUES (
							${event.id},
							${event.tag},
							${JSON.stringify(event.payload)}::jsonb,
							${JSON.stringify(event.backlinks)}::jsonb,
							${JSON.stringify(closure)}::jsonb,
							${DateTime.formatIso(event.occurredAt)}::timestamptz,
							${DateTime.formatIso(event.persistedAt ?? now)}::timestamptz,
							${DateTime.formatIso(now)}::timestamptz,
							${event.rev ?? null}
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
	 * A row of the sync-status sidecar's join: authored here (replicated
	 * events never enter the sidecar) and not yet acknowledged.
	 */
	const sidecarMeta = (row: Readonly<Record<string, unknown>>): PendingMeta => ({
		isReplicated: false,
		isSynced: false,
		tag: String(row.tag),
	})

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
	// Budget and window applied after the fact (`buildPendingChains`):
	// this store builds every chain anyway, and does not run on a UI thread.
	const getPendingChains = (
		deviceId: string,
		options?: PendingChainsOptions
	): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
		!trackPending
				? Effect.succeed([])
				: Effect.gen(function* () {
					const rows = yield* sql`
						SELECT e.id, e.tag, e.payload, e.backlinks, e.flat_ids, e.occurred_at, e.persisted_at, e.synced_at, e.rev, e.sequence_number
						FROM ${sql(table)} e
						JOIN ${sql(syncStatusTable)} s ON s.event_id = e.id
						ORDER BY e.sequence_number ASC
					`.pipe(Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })))

					// Rows are in queue order; the shared builder groups them.
					return yield* buildPendingChains(
						rows
							.filter((row) => isPending(sidecarMeta(row), localOnly))
							.map((row): PersistedEvent => {
								// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
								const entry = Schema.decodeUnknownSync(EntrySql)(row)
								return {
									id: entry.id,
									tag: entry.tag,
									payload: entry.payload,
									backlinks: entry.backlinks,
									occurredAt: entry.occurred_at,
									...(entry.rev == null ? {} : { rev: entry.rev }),
								}
							}),
						{ ...options, deviceId }
					)
				}).pipe(
					Effect.withSpan("postgres_eventstore.get_pending_chains", {
						attributes: { "db.table": table },
					})
				)

	/**
	 * Delete events (Prunable.deleteEvents, rules in EventDeletion.ts).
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
					// Replicated events never enter the sidecar.
					pending: isPending(
						{ isReplicated: false, isSynced: !row.unsynced, tag: row.tag },
						localOnly
					),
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
								SELECT id, tag, payload, backlinks, occurred_at, persisted_at, rev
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
									...(raw.rev == null ? {} : { rev: raw.rev }),
								}
							})
						)
					),
				insertReplicated: insertReplicatedEvent,
			},
			eventId
		)

	// The sidecar records only what is still pending (see its design
	// note above), so a settled event's provenance is gone: this store
	// cannot tell uploaded from received and reports it as received —
	// on the hub, that is what nearly all of it is. No parking either.
	// Without `trackPending` nothing is pending: every event counts as received.
	const syncProgress = () =>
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
		)

	return {
		insertReplicatedEvent,
		markEventsSynced,
		getPendingChains,
		deleteEvents,
		replicateFromRemote,
		syncProgress,
	}
}
