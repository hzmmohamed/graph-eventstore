/**
 * A command's context reads, deduplicated and memoized (chained lineage
 * filters §3e2, §5 step 3).
 *
 * - **Dedupe.** Filters declared under different keys (a `.query()` and
 *   several requirements, each namespaced) that read the same events are
 *   captured once: {@link contextReadKey} is their structural identity.
 * - **Memoize.** A captured stream is lazy and re-runnable, and each run
 *   executes its query again; a fold per direction ran the same whole-tag read
 *   once per direction. Here each distinct read runs at most once per context
 *   and every later consumer replays its rows. Every run is bounded by the
 *   context's `at`, so the replay is what a re-run would return.
 * - **Bound.** The memo holds at most {@link CONTEXT_MEMO_ROW_BUDGET} rows per
 *   context, shared by its reads. A read that would pass it is not memoized:
 *   it gives its rows back to the budget, logs a warning naming its tag, and
 *   every consumer runs the store's stream as before (a re-read per run, never
 *   an unbounded memo).
 */
import { Array as Arr, DateTime, Effect, Option, Ref, Stream } from "effect"

import { canonicalStringify } from "./EventHash.js"
import { lineageConditions } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { AdvisoryRead, CaptureOptions, ReadContext } from "./ReadContext.js"
import type { PersistedStorageError } from "./StoreErrors.js"
import type { FilterExpr, LineageIds, OccurredAtWindow } from "./LineageEventFilter.js"

/**
 * Rows one context may memoize, across all its reads, unless the caller sets
 * `rowBudget` ({@link ReadContextOptions}). Past it, reads stream as before.
 */
export const CONTEXT_MEMO_ROW_BUDGET = 100_000

/** The fields that decide what a leaf reads. */
interface ReadLeaf {
	readonly _tag: "LineageEventFilter"
	readonly eventTag: string
	readonly payloadPredicate: unknown
	readonly tracesTo: Readonly<Record<string, LineageIds | undefined>>
	readonly occurredAt?: OccurredAtWindow
	readonly ids?: ReadonlyArray<string>
}

/** The fields that decide what an expression reads. */
type ReadFilter =
	| ReadLeaf
	| {
			readonly _tag: "FilterOr" | "FilterAnd"
			readonly filters: ReadonlyArray<ReadFilter>
			readonly eventTags: ReadonlyArray<string>
	  }

/** The tags an expression reads, for logs. */
const tagsLabel = (filter: ReadFilter): string =>
	filter._tag === "LineageEventFilter" ? filter.eventTag : filter.eventTags.join(" | ")

/** An expression's structure (combinators only). */
const exprKey = (filter: ReadFilter): unknown =>
	filter._tag === "LineageEventFilter" ? leafKey(filter) : [filter._tag, filter.filters.map(exprKey)]

const leafKey = (filter: ReadLeaf): unknown => [
	filter.eventTag,
	JSON.parse(JSON.stringify(filter.payloadPredicate ?? true)),
	Arr.sort(
		Arr.dedupe(
			lineageConditions(filter.tracesTo).map((c) =>
				c.via === undefined ? c.id : `${c.id} via ${c.via.join(".")}`
			)
		),
		byCodeUnit
	),
	[windowEnd(filter.occurredAt?.from), windowEnd(filter.occurredAt?.to)],
	filter.ids === undefined ? null : Arr.sort(Arr.dedupe(filter.ids), byCodeUnit),
]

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
 * - `tracesTo`: the lineage conditions (an ancestor id, and its role path
 *   when the leaf names one), sorted and deduplicated. A leaf's conditions
 *   are one conjunction, so neither the grouping tag nor the order matters.
 * - `occurredAt`: each end as epoch milliseconds, `null` when open.
 * - `ids`: sorted and deduplicated, `null` when absent (any id; `[]` reads
 *   nothing, so it is a different read).
 *
 * An `or` / `and` is keyed by its structure (parts in order). Whether a read
 * is advisory is the declaring command's, not the filter's
 * ({@link dedupeContextFilters}).
 */
export const contextReadKey = (filter: ReadFilter): string =>
	canonicalStringify(filter._tag === "LineageEventFilter" ? leafKey(filter) : exprKey(filter))

/** A context's filters, each read once. */
export interface DedupedFilters<F> {
	/** One filter per distinct read, under the first key that declared it. */
	readonly distinct: Readonly<Record<string, F>>
	/** For each declared key, the key of its read in `distinct`. */
	readonly readOf: Readonly<Record<string, string>>
	/** The distinct reads every declarer of which reads advisory, with the first declarer's reason. */
	readonly advisory: Readonly<Record<string, AdvisoryRead>>
}

/**
 * Groups equal filters ({@link contextReadKey}) into one read, under the
 * first declaring key; its filter is the first pinned declarer's, or the
 * first's when every declarer reads it advisory (`advisory`, by declared
 * key). The read is advisory only then: a read any declarer pins stays in
 * the conflict check, so deduping never drops a conflict term.
 */
export const dedupeContextFilters = <F extends ReadFilter>(
	filters: Readonly<Record<string, F>>,
	advisory: Readonly<Record<string, AdvisoryRead>> = {}
): DedupedFilters<F> => {
	const groups = Object.values(
		Arr.groupBy(Object.entries(filters), ([, filter]) => contextReadKey(filter))
	)
	return {
		distinct: Object.fromEntries(
			groups.map((group) => [
				group[0][0],
				Option.getOrElse(
					Arr.findFirst(group, ([key]) => advisory[key] === undefined),
					() => group[0]
				)[1],
			])
		),
		readOf: Object.fromEntries(
			groups.flatMap((group) => group.map(([key]) => [key, group[0][0]] as const))
		),
		advisory: Object.fromEntries(
			groups.flatMap((group) => {
				const reasons = group.map(([key]) => advisory[key])
				const [first] = reasons
				return first !== undefined && reasons.every((reason) => reason !== undefined)
					? [[group[0][0], first] as const]
					: []
			})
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
	readonly context: ReadContext<Reg, Record<string, FilterExpr<Reg>>>
	/** One stream per declared key; keys that read the same events share one memo. */
	readonly streams: Readonly<Record<string, Stream.Stream<unknown>>>
	/** How many distinct reads the declared filters came to. */
	readonly distinctReads: number
}

/** Options of {@link readContext}. */
export interface ReadContextOptions {
	/** Rows the context may memoize; {@link CONTEXT_MEMO_ROW_BUDGET} by default. */
	readonly rowBudget?: number
	/** The declared reads that are advisory, by key, with why (`CaptureOptions.advisory`). */
	readonly advisory?: Readonly<Record<string, AdvisoryRead>>
}

/**
 * Captures `filters` through `capture` (a store's `captureContext`), reading
 * each distinct filter once and each read at most once, within the row budget.
 */
export const readContext = <Reg extends SealedEventRegistry>(
	capture: (
		filters: Record<string, FilterExpr<Reg>>,
		options: CaptureOptions<Record<string, FilterExpr<Reg>>>
	) => Effect.Effect<
		ReadContext<Reg, Record<string, FilterExpr<Reg>>>,
		PersistedStorageError
	>,
	filters: Readonly<Record<string, FilterExpr<Reg>>>,
	options?: ReadContextOptions
): Effect.Effect<ContextReads<Reg>, PersistedStorageError> =>
	Effect.gen(function* () {
		const { distinct, readOf, advisory } = dedupeContextFilters(filters, options?.advisory)
		const context = yield* capture(
			{ ...distinct },
			Object.keys(advisory).length === 0 ? {} : { advisory }
		)
		const remaining = yield* Ref.make(options?.rowBudget ?? CONTEXT_MEMO_ROW_BUDGET)
		const captured: Readonly<Record<string, Stream.Stream<unknown>>> = context.streams
		const memoized = Object.fromEntries(
			yield* Effect.forEach(Object.entries(captured), ([key, stream]) =>
				Effect.map(
					memoizeContextStream(
						stream,
						remaining,
						distinct[key] === undefined ? key : tagsLabel(distinct[key])
					),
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
