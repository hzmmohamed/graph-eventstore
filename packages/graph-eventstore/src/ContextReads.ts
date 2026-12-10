/**
 * A command's context reads, deduplicated and memoized (chained lineage
 * filters §3e2, §5 step 3).
 *
 * - **Dedupe.** Filters declared under different keys (a `.query()` and
 *   several preconditions, each namespaced) that read the same events are
 *   captured once: {@link contextReadKey} is their structural identity.
 * - **Memoize.** A captured stream is lazy and re-runnable, and each run
 *   executes its query again; a fold per direction ran the same whole-tag read
 *   once per direction. Here each distinct read runs at most once per context
 *   and every later consumer replays its rows. Every run is bounded by the
 *   context's `atSequence`, so the replay is what a re-run would return.
 * - **Bound.** The memo holds at most {@link CONTEXT_MEMO_ROW_BUDGET} rows per
 *   context, shared by its reads. A read that would pass it is not memoized:
 *   it gives its rows back to the budget, logs a warning naming its tag, and
 *   every consumer runs the store's stream as before (a re-read per run, never
 *   an unbounded memo).
 */
import { Array as Arr, DateTime, Effect, Option, Ref, Stream } from "effect"

import { canonicalStringify } from "./EventHash.js"
import { isPinned } from "./LineageEventFilter.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { PersistedStorageError } from "./GraphEventStoreClient.js"
import type { AdvisoryRead, LineageEventFilter, OccurredAtWindow } from "./LineageEventFilter.js"

/**
 * Rows one context may memoize, across all its reads. The largest context
 * today is `CommitDispatchPlan`'s: project-scoped schedulings and designations
 * (thousands) and the direction folds (`directionInNetworkFilters`: the named
 * directions and routes by id, their network's ending acts; until §5 step 5
 * these read the whole store, ~15–30k rows in production, §2.3). At ~2–4 KB per
 * decoded node, 100k rows is ~200–400 MB, well inside a 3 GB Lambda. Past it,
 * reads stream as before.
 */
export const CONTEXT_MEMO_ROW_BUDGET = 100_000

/** The fields that decide what a filter reads. */
interface ReadFilter {
	readonly eventTag: string
	readonly payloadPredicate: unknown
	readonly tracesTo: Readonly<Record<string, ReadonlyArray<string> | undefined>>
	readonly occurredAt?: OccurredAtWindow
	readonly advisory?: AdvisoryRead
	readonly ids?: ReadonlyArray<string>
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const windowEnd = (end: DateTime.Utc | undefined) =>
	end === undefined ? null : DateTime.toEpochMillis(end)

/**
 * The structural identity of a filter's read: two filters with the same key
 * read the same events in every store.
 *
 * - `eventTag`, as is.
 * - `payloadPredicate`: the JSON Logic as the stores see it (a JSON round
 *   trip, so a value's `toJSON` decides), serialized with sorted object keys.
 *   Array order is kept: `{"and": [a, b]}` and `{"and": [b, a]}` are
 *   different keys, which only costs a second read.
 * - `tracesTo`: the ancestor ids, sorted and deduplicated. Every store
 *   flattens the record to one conjunction (`Object.values(tracesTo).flat()`),
 *   so neither the grouping tag nor the order matters.
 * - `occurredAt`: each end as epoch milliseconds, `null` when open.
 * - `ids`: sorted and deduplicated, `null` when absent (any id; `[]` reads
 *   nothing, so it is a different read).
 *
 * `advisory` is not part of it: an advisory and a pinned filter read the same
 * events and differ only in the conflict check ({@link dedupeContextFilters}).
 */
export const contextReadKey = (filter: ReadFilter): string =>
	canonicalStringify([
		filter.eventTag,
		JSON.parse(JSON.stringify(filter.payloadPredicate ?? true)),
		Arr.sort(
			Arr.dedupe(Object.values(filter.tracesTo).flatMap((ids): ReadonlyArray<string> => ids ?? [])),
			byCodeUnit
		),
		[windowEnd(filter.occurredAt?.from), windowEnd(filter.occurredAt?.to)],
		filter.ids === undefined ? null : Arr.sort(Arr.dedupe(filter.ids), byCodeUnit),
	])

/** A context's filters, each read once. */
export interface DedupedFilters<F> {
	/** One filter per distinct read, under the first key that declared it. */
	readonly distinct: Readonly<Record<string, F>>
	/** For each declared key, the key of its read in `distinct`. */
	readonly readOf: Readonly<Record<string, string>>
}

/**
 * Groups equal filters ({@link contextReadKey}) into one read. The read keeps
 * the first declaring key. Its filter is the first pinned one of the group,
 * or the first when all are advisory: a read any declarer pins stays in the
 * conflict check, so deduping never drops a conflict term.
 */
export const dedupeContextFilters = <F extends ReadFilter>(
	filters: Readonly<Record<string, F>>
): DedupedFilters<F> => {
	const groups = Object.values(
		Arr.groupBy(Object.entries(filters), ([, filter]) => contextReadKey(filter))
	)
	return {
		distinct: Object.fromEntries(
			groups.map((group) => [
				group[0][0],
				Option.getOrElse(
					Arr.findFirst(group, ([, filter]) => isPinned(filter)),
					() => group[0]
				)[1],
			])
		),
		readOf: Object.fromEntries(
			groups.flatMap((group) => group.map(([key]) => [key, group[0][0]] as const))
		),
	}
}

/**
 * Collects `stream` while the shared budget lasts: `some(rows)` reserving one
 * row of budget each, or `none` (the reserved rows given back) when the
 * budget ran out first.
 */
const collectWithin = <A>(
	stream: Stream.Stream<A>,
	budget: Ref.Ref<number>
): Effect.Effect<Option.Option<ReadonlyArray<A>>> =>
	stream.pipe(
		Stream.mapEffect((row) =>
			Ref.modify(budget, (left) =>
				left > 0 ? [Option.some(row), left - 1] : [Option.none<A>(), left]
			)
		),
		Stream.takeUntil(Option.isNone),
		Stream.runCollect,
		Effect.flatMap((taken) => {
			const rows = Arr.getSomes(taken)
			return rows.length === taken.length
				? Effect.succeed(Option.some<ReadonlyArray<A>>(rows))
				: Effect.as(
						Ref.update(budget, (left) => left + rows.length),
						Option.none<ReadonlyArray<A>>()
					)
		})
	)

/**
 * `stream`, run at most once: the first consumer runs it (concurrent
 * consumers share that run) and every consumer replays its rows. Nothing
 * runs until a consumer does. A read past the budget is not memoized and
 * every consumer runs `stream` itself. An interrupted first run is not cached
 * (`Effect.cached`), so the next consumer runs it afresh.
 */
export const memoizeContextStream = <A>(
	stream: Stream.Stream<A>,
	budget: Ref.Ref<number>,
	eventTag: string
): Effect.Effect<Stream.Stream<A>> =>
	Effect.map(
		Effect.cached(
			Effect.tap(collectWithin(stream, budget), (rows) =>
				Option.isNone(rows)
					? Effect.logWarning(
							"A context read passed the memo budget: it is read again on every run",
							{ eventTag }
						)
					: Effect.void
			)
		),
		(rows) =>
			Stream.unwrap(
				Effect.map(
					rows,
					Option.match({
						onNone: () => stream,
						onSome: (memo) => Stream.fromIterable(memo),
					})
				)
			)
	)

/** A captured context whose streams are keyed as declared, each read deduplicated and memoized. */
export interface ContextReads<Reg extends SealedEventRegistry> {
	/** The store's context over the distinct reads: what `append` checks conflicts against. */
	readonly context: FineGrainedContext<Reg, Record<string, LineageEventFilter<Reg>>>
	/** One stream per declared key; keys that read the same events share one memo. */
	readonly streams: Readonly<Record<string, Stream.Stream<unknown>>>
	/** How many distinct reads the declared filters came to. */
	readonly distinctReads: number
}

/**
 * Captures `filters` through `capture` (a store's `captureContext`), reading
 * each distinct filter once and each read at most once, within `budget` rows.
 */
export const readContext = <Reg extends SealedEventRegistry>(
	capture: (
		filters: Record<string, LineageEventFilter<Reg>>
	) => Effect.Effect<
		FineGrainedContext<Reg, Record<string, LineageEventFilter<Reg>>>,
		PersistedStorageError
	>,
	filters: Readonly<Record<string, LineageEventFilter<Reg>>>,
	budget: number = CONTEXT_MEMO_ROW_BUDGET
): Effect.Effect<ContextReads<Reg>, PersistedStorageError> =>
	Effect.gen(function* () {
		const { distinct, readOf } = dedupeContextFilters(filters)
		const context = yield* capture({ ...distinct })
		const remaining = yield* Ref.make(budget)
		const captured: Readonly<Record<string, Stream.Stream<unknown>>> = context.streams
		const memoized = Object.fromEntries(
			yield* Effect.forEach(Object.entries(captured), ([key, stream]) =>
				Effect.map(
					memoizeContextStream(stream, remaining, distinct[key]?.eventTag ?? key),
					(memo) => [key, memo] as const
				)
			)
		)
		return {
			context,
			streams: Object.fromEntries(
				Object.entries(readOf).flatMap(([key, read]) =>
					Option.match(Option.fromNullishOr(memoized[read]), {
						onNone: () => [],
						onSome: (stream) => [[key, stream] as const],
					})
				)
			),
			distinctReads: Object.keys(distinct).length,
		}
	})
