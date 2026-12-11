/**
 * The SQLite store's writes: sequence numbers from the counter, chunked
 * inserts, notifications after commit, and `append`.
 */
import { DateTime, Duration, Effect, Metric, PubSub, Ref } from "effect"
import { seqPositionFor } from "../Position.js"
import type { PositionFromAnotherInstance } from "../Position.js"
import { ChainExecutionError } from "../DraftEventChain.js"
import { planAppend } from "../AppendPlan.js"
import { OptimisticLockError, PersistedStorageError } from "../StoreErrors.js"
import type { DraftEventChain } from "../DraftEventChain.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { ReadContext } from "../ReadContext.js"
import type { AppendResult } from "../EventStore.js"
import type { GraphStoreError } from "../StoreErrors.js"
import type { SequenceNumber } from "../StoreCapabilities.js"
import type { EventIdBrand } from "../GraphNode.js"
import { SEQUENCE_KEY, parsePaths, chunksOf } from "./Schema.js"
import { decodeFlatIdsRow, decodeSeqRow } from "./Decode.js"
import type { SqliteStoreConfig, NotifyPayload } from "./Config.js"
import type { Caches } from "./Caches.js"
import type { Reads } from "./Read.js"

/** The write helpers `append` and the replicated insert share. */
export const makeWrites = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly schemaMetaTable: string
		readonly latestSequenceNumber: Effect.Effect<number, PersistedStorageError>
	}
) => {
	const { sql, table, maxBound, notificationPubSub } = config
	const { schemaMetaTable, latestSequenceNumber } = deps

	/**
	 * Hands out `count` sequence numbers from the counter and returns the
	 * first. Runs inside the writing transaction, so a rollback returns
	 * them; a committed number is never handed out again.
	 */
	const allocateSequenceNumbers = (count: number) =>
		Effect.gen(function* () {
			const last = yield* latestSequenceNumber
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
	const insertRows = (rows: ReadonlyArray<Record<string, string | number | null>>) =>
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

	return { allocateSequenceNumbers, byIdChunks, insertRows, publishInserted }
}

/** A store's {@link makeWrites}. */
export type Writes = ReturnType<typeof makeWrites<SealedEventRegistry>>

export const makeAppend = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly writes: Writes
		readonly checkConflicts: Reads<Reg>["checkConflicts"]
		readonly commutativityReader: Caches<Reg>["commutativityReader"]
		readonly transactionMigrator: Caches<Reg>["transactionMigrator"]
		readonly latestSequenceNumber: Effect.Effect<number, PersistedStorageError>
	}
) => {
	const {
		eventRegistry,
		sql,
		table,
		activeSubscriptionsRef,
		appendsTotal,
		appendLatency,
		eventsAppendedTotal,
		appendConflictsTotal,
	} = config
	const {
		instanceId,
		checkConflicts,
		commutativityReader,
		transactionMigrator,
		latestSequenceNumber,
	} = deps
	const { allocateSequenceNumbers, byIdChunks, insertRows, publishInserted } = deps.writes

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
			const { events, namedIds } = yield* planAppend(eventRegistry, chain, {
				now,
				seed: options?.seed,
				// The chain's own ids are exempt — see checkConflicts.
				checkConflicts: (ids) =>
					options?.validatedAgainst
						? Effect.logDebug("Checking for optimistic lock conflicts", {
								at: options.validatedAgainst.at,
							}).pipe(
								Effect.andThen(checkConflicts(options.validatedAgainst, ids)),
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
						: Effect.void,
				// One batched read, not one per distinct backlink id.
				parents: (parentIds) =>
					byIdChunks(
						parentIds,
						0,
						(chunk) =>
							sql`SELECT id, tag, flat_ids, backlink_paths FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}`
					).pipe(
						Effect.map(
							(rows) =>
								new Map(
									rows.map((row) => {
										const r = decodeFlatIdsRow(row)
										return [
											r.id,
											{
												tag: r.tag,
												flatIds: r.flat_ids,
												backlinkPaths: parsePaths(
													(row as { backlink_paths?: unknown }).backlink_paths
												),
											},
										] as const
									})
								)
						)
					),
				// Materialised into `backlink_paths` (layout 4), for role paths.
				backlinkPaths: true,
				derivePending: transactionMigrator.derivePending,
				commutativity: commutativityReader,
			})
			const ids = events.map((event) => event.id)

			// Insert all events; the stored occurredAt is the one folded into each id.
			const encodedRows = events.map((event) => ({
				id: event.id,
				tag: event.tag,
				payload: event.encodedPayload,
				occurred_at: event.occurredAt,
				persisted_at: now,
				synced_at: now,
				backlinks: event.backlinks,
				flat_ids: event.ancestorClosure,
				backlink_paths: event.backlinkPaths,
				rev: event.rev,
			}))

			let lastSequenceNumber: SequenceNumber
			// Events actually written by this call, with the sequence number
			// each received — used for both `insertedIds` and notifications.
			const insertedRows: Array<NotifyPayload> = []

			if (encodedRows.length === 0) {
				const current = yield* latestSequenceNumber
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
						? (yield* latestSequenceNumber) + 1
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
						backlink_paths: JSON.stringify(row.backlink_paths),
						occurred_at: DateTime.formatIso(row.occurred_at),
						persisted_at: DateTime.formatIso(row.persisted_at),
						synced_at: DateTime.formatIso(row.synced_at),
						rev: row.rev,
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
				position: seqPositionFor(instanceId)(lastSequenceNumber),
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
		) as any

	return append
}
