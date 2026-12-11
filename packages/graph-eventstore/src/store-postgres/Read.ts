/**
 * The Postgres store's reads: queries, counts, the conflict check, `getById`,
 * the shared feed's range read and the latest sequence number.
 */
import { Filter, Effect, Exit, Result, identity, Metric, Option, Stream } from "effect"
import * as Arr from "effect/Array"
import { positionSequence, sequenceBounds } from "../Position.js"
import type { Position, QueryBounds } from "../Position.js"
import { describeSqlError } from "./SqlErrors.js"
import { buildEncodedEventNode } from "../Event.js"
import { getByIdWithTag } from "../EventStore.js"
import { EventNotFoundError, OptimisticLockError, PersistedStorageError } from "../StoreErrors.js"
import type { QueryOptions } from "../EventStore.js"
import type { RangeItem, RangeRead, RangeReadOptions, UnregisteredTagCount } from "../StoreCapabilities.js"
import { type FilterExpr, type TagsOfFilter } from "../LineageEventFilter.js"
import { leavesOf, lineageIds } from "../FilterLeaves.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import { pinnedFilters } from "../ReadContext.js"
import type { ReadContext } from "../ReadContext.js"
import type * as SqlError from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { tagSequenceIndexOf, quoteIdentifier } from "./Schema.js"
import { decodeEntry, decodeOrReport, decodeStoredEvent, rawOfRow } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"
import { type Caches } from "./Caches.js"
import { MIGRATION_CONCURRENCY, type Backlinks } from "./Backlinks.js"
import type { LiveDeliveryOf } from "./Subscribe.js"
import { storageError } from "./SqlErrors.js"
import type { PostgresFilterCompiler } from "./FilterSql.js"

/**
 * Above this many tags a range read filters the sequence index instead of
 * merging one read per tag (the shared feed's union of every projector's tags).
 */
const PER_TAG_READ_MAX_TAGS = 64

export const makeReads = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly eventPosition: (seq: number) => Position
		readonly compileFilter: PostgresFilterCompiler["compileFilter"]
		readonly migrator: Backlinks<Reg>["migrator"]
		readonly getCached: Caches["getCached"]
	}
) => {
	const { eventRegistry, sql, raw, table, queriesTotal, cacheHitsTotal } = config
	const { instanceId, eventPosition, compileFilter, migrator, getCached } = deps

	const checkConflicts = Effect.fn("graph_eventstore.check_conflicts")(function* <
		F extends Record<string, FilterExpr<SealedEventRegistry>>,
	>(
		context: ReadContext<SealedEventRegistry, F>,
		/**
		 * Content-addressed ids of the chain being appended, excluded from
		 * the scan. If an earlier attempt of this same append already
		 * landed them they sit above `at`, and an identical retry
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
		// The context's `at`, not its deprecated numeric view: another
		// instance's (a restore changes the instance id) is refused, never
		// compared, before anything is read or written.
		const atSequence = yield* Effect.fromResult(positionSequence(context.at, instanceId))
		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "check_conflicts",
			"context.at_sequence": atSequence,
		})

		// Only the pinned filters: an advisory read never conflicts, and a
		// context that pinned none of its reads, or read nothing at all,
		// has nothing to be stale about (B4).
		const pinned = pinnedFilters(context)
		if (pinned.length === 0) return

		// Any event a pinned filter selects, window included, above the
		// snapshot: the same WHERE clause as the read (rule 3).
		const conflict = compileFilter(
			pinned.length === 1
				? (pinned[0] as FilterExpr<SealedEventRegistry, string>)
				: ({
						_tag: "FilterOr",
						filters: pinned,
						eventTags: [],
					} as unknown as FilterExpr<SealedEventRegistry, string>),
			{ from: atSequence + 1 }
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
				expectedSequence: atSequence,
				actualSequence: Number(max_seq),
			})
		}
	})

	const countMatching = Effect.fn("countMatching")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(filter: F, bounds?: QueryBounds) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		const leaves = leavesOf(filter as FilterExpr<SealedEventRegistry, string>)
		const allAncestors = leaves.flatMap((f) => lineageIds(f.tracesTo as never))
		const allEventTags = leaves.map((f) => f.eventTag)

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "count",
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
		yield* Effect.logDebug("countMatching statement", {
			filterCount: leaves.length,
			query: query.compile()[0],
		})

		return Number(result[0]["count"])
	})

	/**
	 * The statement `queryDecoded` and `queryEncoded` run: the
	 * compiled filter within the sequence bounds, in sequence order.
	 */
	const matchingRows = (
		filter: FilterExpr<SealedEventRegistry, string>,
		maxSequenceNumber?: number,
		fromSequenceNumber?: number
	) => {
		return sql`
					SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev
					FROM ${sql(table)}
					WHERE ${compileFilter(filter, { from: fromSequenceNumber, to: maxSequenceNumber })}
					ORDER BY sequence_number ASC
				`
	}

	const queryDecoded = Effect.fn("queryDecoded")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(
		filter: F,
		bounds?: QueryBounds,
		readOptions?: QueryOptions
	) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		const leaves = leavesOf(filter as FilterExpr<SealedEventRegistry, string>)
		const allAncestors = leaves.flatMap((f) => lineageIds(f.tracesTo as never))
		const allEventTags = leaves.map((f) => f.eventTag)

		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "query",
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
		yield* Effect.logDebug("queryDecoded statement", {
			filterCount: leaves.length,
			query: query.compile()[0],
			payloadFilters: leaves.map((f) => ({
				eventTag: f.eventTag,
				payloadPredicate: f.payloadPredicate,
			})),
		})
		yield* Effect.logDebug("Starting queryDecoded", {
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
					eventPosition,
					readOptions?.onUndecodable
				)
			),
			Stream.filterMap(Filter.fromPredicateOption(identity)),
			// Concurrent, order kept: the side-table reads of the nodes in
			// flight are batched (`loadMigrated`).
			Stream.mapEffect((node) => migrator.apply(node), { concurrency: MIGRATION_CONCURRENCY }),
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

	/** `queryDecoded`'s rows as stored: the payload is never decoded, added backlinks not derived. */
	const queryEncoded = Effect.fn("queryEncoded")(function* <
		R extends Reg,
		T extends keyof R["events"] & string,
		F extends FilterExpr<R, T>,
	>(filter: F, bounds?: QueryBounds) {
		const { to: maxSequenceNumber, from: fromSequenceNumber } = yield* Effect.fromResult(
			sequenceBounds(bounds, instanceId)
		)
		const expr = filter as FilterExpr<SealedEventRegistry, string>
		yield* Effect.annotateCurrentSpan({
			"eventstore.operation": "query",
			"query.event_tag": leavesOf(expr).map((f) => f.eventTag),
			"query.at_sequence": maxSequenceNumber,
		})
		const query = matchingRows(expr, maxSequenceNumber, fromSequenceNumber)
		return query.stream.pipe(
			Stream.mapEffect((row) => decodeEntry(row)),
			Stream.map((row) =>
				buildEncodedEventNode<TagsOfFilter<F>>(rawOfRow(row, eventPosition), row.payload)
			),
			Stream.onEnd(Metric.update(queriesTotal, 1)),
			Stream.mapError(
				(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
			)
		)
	})

	const latestSequenceNumber = Effect.gen(function* () {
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

	// Events no read delivers (their tags left the registry), per tag:
	// the projector runtimes name them when they advance past them.
	const unregisteredTagsBetween = (after: number, upTo: number) =>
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
		)

	const getById = getByIdWithTag((id: string) =>
		Effect.gen(function* () {
			yield* Effect.logDebug("Getting event by ID", { id })
			yield* Effect.annotateCurrentSpan({
				"eventstore.operation": "getById",
				"cache.key": id,
			})

			// A lookup already in flight for `id` is awaited, and can fail.
			// The cache holds registry-erased nodes; narrowed to the caller's StoredEvent<R, T>
			const [node, hit] = yield* getCached(id).pipe(
				Effect.mapError(
					(e): PersistedStorageError | EventNotFoundError =>
						e._tag === "SqlError" ? storageError(e) : e
				)
			)
			const result = node
			if (hit) yield* Metric.update(cacheHitsTotal, 1)

			yield* Effect.annotateCurrentSpan({
				"cache.operation": hit ? "hit" : "miss",
				"cache.event_tag": result.tag,
			})

			yield* Effect.logDebug("Event retrieved", {
				id,
				tag: result.tag,
				fromCache: hit,
			})

			return yield* migrator.apply(result)
		}).pipe(
			Effect.withSpan("graph_eventstore.getById", {
				attributes: {
					"eventstore.table": table,
					"cache.key": id,
				},
			})
		)
	)

	return {
		checkConflicts,
		countMatching,
		queryDecoded,
		queryEncoded,
		latestSequenceNumber,
		unregisteredTagsBetween,
		getById,
	}
}

/** A store's {@link makeReads}. */
export type Reads<Reg extends SealedEventRegistry> = ReturnType<typeof makeReads<Reg>>

/** The shared feed's range read; checks the (tag, sequence_number) index as it is built. */
export const makeRangeRead = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly indexState: (name: string) => Effect.Effect<Option.Option<boolean>, SqlError.SqlError>
		readonly liveQueryRetrySchedule: LiveDeliveryOf["liveQueryRetrySchedule"]
		readonly migrator: Backlinks<Reg>["migrator"]
		readonly eventPosition: (seq: number) => Position
	}
) =>
	Effect.gen(function* () {
		const { eventRegistry, sql, table } = config
		const { indexState, liveQueryRetrySchedule, migrator, eventPosition } = deps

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
		const rangeColumns = `id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at, rev,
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
							Result.match(decodeStoredEvent(eventRegistry, entry, eventPosition), {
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

		return { readRange }
	})
