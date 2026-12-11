/** The Postgres store's append: one transaction under the table's advisory lock. */
import { Cache, DateTime, Duration, Effect, Metric, Option } from "effect"
import * as Arr from "effect/Array"
import { seqPositionFor } from "../Position.js"
import type { PositionFromAnotherInstance } from "../Position.js"
import { describeSqlError } from "./SqlErrors.js"
import { planAppend } from "../AppendPlan.js"
import { ChainExecutionError } from "../DraftEventChain.js"
import { lacksMigratedKey } from "../BacklinkMigration.js"
import { OptimisticLockError, PersistedStorageError } from "../StoreErrors.js"
import type { DraftEventChain } from "../DraftEventChain.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { ReadContext } from "../ReadContext.js"
import type { AppendResult } from "../EventStore.js"
import type { GraphStoreError } from "../StoreErrors.js"
import type { SequenceNumber } from "../StoreCapabilities.js"
import type * as SqlError from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import type { PgStoreConfig } from "./Config.js"
import { type ParentMeta, type Caches } from "./Caches.js"
import { type Backlinks } from "./Backlinks.js"
import type { Reads } from "./Read.js"

export const makeAppend = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly checkConflicts: Reads<Reg>["checkConflicts"]
		readonly parentMetaCache: Caches["parentMetaCache"]
		readonly rememberParents: Caches["rememberParents"]
		readonly migrator: Backlinks<Reg>["migrator"]
		readonly commutativityReader: Backlinks<Reg>["commutativityReader"]
		readonly materialiseMigrations: Backlinks<Reg>["materialiseMigrations"]
	}
) => {
	const {
		eventRegistry,
		sql,
		raw,
		table,
		syncStatusTable,
		trackPending,
		localOnly,
		onAppended,
		appendsTotal,
		appendLatency,
		eventsAppendedTotal,
		appendConflictsTotal,
	} = config
	const {
		instanceId,
		checkConflicts,
		parentMetaCache,
		rememberParents,
		migrator,
		commutativityReader,
		materialiseMigrations,
	} = deps

	const append = <
		Reg extends SealedEventRegistry,
		Defined extends Record<string, string>,
		Required extends Record<string, string>,
	>(
		chain: DraftEventChain<Reg, Defined, Required>,
		options?: {
			readonly validatedAgainst?: ReadContext<Reg>
			readonly seed?: Uint8Array
		}
	): keyof Required extends never
		? Effect.Effect<
				AppendResult<Reg, Defined>,
				| OptimisticLockError
				| PositionFromAnotherInstance
				| GraphStoreError
				| ChainExecutionError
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
				seed: options?.seed,
				checkConflicts: (ids) =>
					Effect.gen(function* () {
						if (!options?.validatedAgainst) return
						// The chain's own ids are exempt — see checkConflicts.
						yield* Effect.logDebug("Checking for optimistic lock conflicts", {
							at: options.validatedAgainst.at,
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
				rev: event.rev,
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
				position: seqPositionFor(instanceId)(lastSequenceNumber),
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
		) as any

	return append
}
