/**
 * The SQLite store's sync ports: replicated inserts, the `is_synced` and
 * `is_replicated` columns, pending chains, sync progress and event deletion.
 */
import type { LocalTagStats } from "../SyncPorts.js"
import { buildPendingChains, isPending } from "../PendingChains.js"
import type { PendingChainsOptions } from "../PendingChains.js"
import { refusalOf } from "../EventDeletion.js"
import type { EventDeletionRefused } from "../StoreErrors.js"
import { Cache, DateTime, Effect, Option, Result } from "effect"
import * as Arr from "effect/Array"
import * as Schema from "effect/Schema"
import { PersistedStorageError } from "../StoreErrors.js"
import { placeholders } from "./FilterSql.js"
import { checkReplicated, replicateFromRemote as replicateShared } from "../Replication.js"
import type { ReplicatedEventRefused, ReplicatedParent } from "../Replication.js"
import type { EventChain, PersistedEvent } from "../EventChain.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { FetchEventResponse } from "../SyncPorts.js"
import { type StoredPaths, parsePaths, backlinkPathsOf, chunksOf } from "./Schema.js"
import { EntrySql, decodeReplicateRow, parseJsonFields } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"
import type { Caches } from "./Caches.js"
import type { Writes } from "./Append.js"

export const makeSyncColumns = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly writes: Writes
		readonly cache: Caches<Reg>["cache"]
	}
) => {
	const { eventRegistry, sql, table, localOnly, isLocalOnly, maxBound } = config
	const { cache } = deps
	const { allocateSequenceNumbers, byIdChunks, insertRows, publishInserted } = deps.writes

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
	 * a guarantee rather than a hope.
	 */
	const insertReplicatedEvent = (
		event: FetchEventResponse
	): Effect.Effect<void, PersistedStorageError | ReplicatedEventRefused> =>
		Effect.gen(function* () {
			const now = yield* DateTime.now

			const parentIds = Object.values(event.backlinks as Record<string, string>)
			// `tag` rides along with `flat_ids` in the same batched lookup, so
			// the tag check below costs no extra query.
			const parentRows = yield* byIdChunks(
				[...new Set(parentIds)],
				0,
				(chunk) => sql<{ id: string; tag: string; flat_ids: string; backlink_paths: string }>`
							SELECT id, tag, flat_ids, backlink_paths FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}
						`
			).pipe(Effect.mapError((e) => new PersistedStorageError({ cause: e })))

			// `checkReplicated` before the "already held" shortcut.
			const derived = checkReplicated(
				eventRegistry,
				event,
				new Map(
					parentRows.map((row): [string, ReplicatedParent] => [
						row.id,
						{ tag: row.tag, flatIds: JSON.parse(row.flat_ids) as ReadonlyArray<string> },
					])
				)
			)
			if (Result.isFailure(derived)) return yield* Effect.fail(derived.failure)
			const closure = derived.success
			const parentPaths = new Map<string, StoredPaths>(
				parentRows.map((row) => [row.id, { tag: row.tag, paths: parsePaths(row.backlink_paths) }])
			)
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
					flat_ids: JSON.stringify(closure),
					// Every parent is held (checked above), so its paths are complete.
					backlink_paths: JSON.stringify(
						backlinkPathsOf(
							eventRegistry,
							event.tag,
							event.backlinks as Record<string, unknown>,
							(id) => parentPaths.get(id)
						)
					),
					occurred_at: DateTime.formatIso(event.occurredAt),
					persisted_at: DateTime.formatIso(event.persistedAt ?? now),
					synced_at: DateTime.formatIso(now),
					rev: event.rev ?? null,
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
	// Budget and window applied after the fact (`buildPendingChains`):
	// this store builds every chain anyway, and does not run on a UI thread.
	const getPendingChains = (
		deviceId: string,
		options?: PendingChainsOptions
	): Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError> =>
		Effect.gen(function* () {
					// 1. Fetch all unsynced, non-replicated events
					const rows = yield* sql
						.unsafe(
							`SELECT id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at, rev, sequence_number
							FROM ${table}
							WHERE is_replicated = 0 AND is_synced = 0 AND NOT ${isLocalOnly.sql}
							ORDER BY sequence_number ASC`,
							isLocalOnly.params
						)
						.pipe(Effect.mapError((e) => new PersistedStorageError({ message: String(e) })))

					if (rows.length === 0) return []

					// 2. Group them (the shared builder; rows are in queue order)
					return yield* buildPendingChains(
						rows.map((row): PersistedEvent => {
							// EntrySql already decodes id/backlinks/flat_ids as branded EventIds.
							const entry = Schema.decodeUnknownSync(EntrySql)(
								parseJsonFields(row as Record<string, unknown>)
							)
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
					Effect.withSpan("graph_eventstore.sqlite.get_pending_chains", {
						attributes: { "db.table": table },
					})
				)

	const replicateFromRemote = (eventId: string) =>
		replicateShared(
			{
				has: (id) =>
					sql`
								SELECT id, tag, payload, backlinks, occurred_at, persisted_at, rev
								FROM ${sql(table)} WHERE id = ${id} LIMIT 1
							`.pipe(
						Effect.mapError((e) => new PersistedStorageError({ message: String(e), cause: e })),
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

	/**
	 * Delete events (Prunable.deleteEvents, rules in EventDeletion.ts):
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
					pending: isPending(
						{
							isReplicated: Number(row.is_replicated) !== 0,
							isSynced: Number(row.is_synced) !== 0,
							tag: row.tag,
						},
						localOnly
					),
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

	// No parking in this store, so nothing is ever blocked.
	const syncProgress = () =>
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
			)

	return {
		insertReplicatedEvent,
		markEventsSynced,
		getPendingChains,
		replicateFromRemote,
		deleteEvents,
		syncProgress,
	}
}
