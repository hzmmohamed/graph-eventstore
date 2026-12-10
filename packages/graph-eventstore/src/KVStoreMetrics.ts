/**
 * Store-call metrics for the KV event store: what one call cost and how much
 * of the index it visited. The Observer passes `onMetric` only in sampled perf
 * sessions (docs/plans/2026-11-29-observer-device-performance-plan.md, T1 and
 * P4); without it every measured site costs one `undefined` check.
 *
 * Per op:
 * - INDEX_BUILD: `scanned` = keys read, `hits` = index entries.
 * - QUERY_STREAM / QUERY_COUNT: `scanned` = index entries visited (the
 *   filters' tag buckets), `hits` = entries returned.
 * - SUBSCRIBE: `scanned` = entries copied for the replay snapshot, `hits` =
 *   backlog entries the filters admit.
 * - PUBLISH, one per append that published: `scanned` = subscribers notified,
 *   `hits` = arrivals published.
 * - APPEND: `hits` = events written.
 * - DELETE: `scanned` = index entries visited for the descendant check,
 *   `hits` = events deleted.
 */
import { Context, Effect, Option } from "effect"

export type KVStoreOp =
	| "INDEX_BUILD"
	| "QUERY_STREAM"
	| "QUERY_COUNT"
	| "SUBSCRIBE"
	| "PUBLISH"
	| "APPEND"
	| "DELETE"

export interface KVStoreMetric {
	readonly op: KVStoreOp
	/** A code identifier (a span name or an explicit label), never free text. */
	readonly label: string
	readonly ms: number
	readonly scanned: number
	readonly hits: number
}

export const UNLABELLED = "UNLABELLED"

/** An explicit label for the store calls under it; beats the span name. */
export const StoreCallLabel = Context.Reference<string>("graph-eventstore/StoreCallLabel", {
	defaultValue: () => UNLABELLED,
})

export const withStoreCallLabel =
	(label: string) =>
	<A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.provideService(self, StoreCallLabel, label)

/**
 * The label for the current store call: the {@link StoreCallLabel} if a caller
 * set one, else the current span's name (most Observer atoms run inside
 * `Effect.fn("…")`), else `"UNLABELLED"`.
 */
export const resolveCallLabel: Effect.Effect<string> = Effect.gen(function* () {
	const explicit = yield* StoreCallLabel
	if (explicit !== UNLABELLED) return explicit
	const span = yield* Effect.option(Effect.currentSpan)
	return Option.match(span, { onNone: () => UNLABELLED, onSome: (s) => s.name })
})

/** Nanosecond pair to milliseconds. */
export const elapsedMs = (startNanos: bigint, endNanos: bigint): number =>
	Number(endNanos - startNanos) / 1_000_000
