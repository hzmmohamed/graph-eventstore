/**
 * The one-shot reference engine (`docs/architecture/queries.md` §2–3, Q02):
 * reads a query's sources with `queryStream` up to a frontier, puts them in
 * `(occurredAt, id)` order and folds them in process. It is the oracle every
 * faster path (fold caches, SQL accelerators) is tested against.
 *
 * On one store a frontier is one store {@link Position} (`queries.md` §4), and
 * read-your-writes (`{ after: token }`, Q03) needs no waiting: the engine reads
 * at the head, which is at or past every position the store issued, and refuses
 * a token it cannot meet at once. Live answers (`watch`, U03) come in 0.2.
 */
import { Effect, Stream } from "effect"

import { runInOrder } from "./Fold.js"
import { EventStoreReader } from "./GraphEventStoreClient.js"
import type { PersistedStorageError } from "./GraphEventStoreClient.js"
import { positionAtOrBefore } from "./Position.js"
import type { Position, PositionAhead, PositionFromAnotherInstance } from "./Position.js"
import type { AnswerOf, ParamsOf, Query } from "./Query.js"

/** A query's answer and what it includes. */
export interface Answer<A> {
	readonly value: A
	/**
	 * What the answer includes: every event of the sources at or before this
	 * store position.
	 */
	readonly frontier: Position
}

/**
 * A commit token (`queries.md` §4): on one store, the position a write left
 * the store at. A command's result (`CommandSuccess`) is one, as is an
 * append's result.
 */
export interface CommitToken {
	readonly position: Position
}

/** `run` as of the store's head, or as of a frontier. */
export interface RunUpTo {
	/**
	 * The answer as of this frontier (for `Verify` and reproducible reports): a
	 * position this store issued. Absent: as of the store's current head.
	 */
	readonly upTo?: Position
	readonly after?: never
}

/** `run` with read-your-writes. */
export interface RunAfter {
	/**
	 * The answer includes every event the token names. A token past the
	 * store's head fails with `PositionAhead`, and one from another store
	 * instance with `PositionFromAnotherInstance`, both at once.
	 */
	readonly after: CommitToken
	readonly upTo?: never
}

export type RunOptions = RunUpTo | RunAfter

/**
 * Folds the query's sources for `params` as of the store's current head (or
 * `options.upTo`), in `(occurredAt, id)` order. With `options.after`, the
 * answer includes the writes the token names.
 */
export function run<Q extends Query<string, never, unknown>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunUpTo
): Effect.Effect<Answer<AnswerOf<Q>>, PersistedStorageError | PositionFromAnotherInstance, EventStoreReader>
export function run<Q extends Query<string, never, unknown>>(
	query: Q,
	params: ParamsOf<Q>,
	options: RunAfter
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
>
export function run<Q extends Query<string, never, unknown>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunOptions
): Effect.Effect<
	Answer<AnswerOf<Q>>,
	PersistedStorageError | PositionFromAnotherInstance | PositionAhead,
	EventStoreReader
> {
	return Effect.gen(function* () {
		const store = yield* EventStoreReader
		// The head as a position: an empty context reads nothing and carries `at`.
		const frontier = options?.upTo ?? (yield* store.captureContext({})).at
		// One store: the head is at or past every position it issued, so `after` is a check, not a wait.
		if (options?.after !== undefined) yield* Effect.fromResult(positionAtOrBefore(options.after.position, frontier))
		const sources = (query.sources as (p: ParamsOf<Q>) => Parameters<typeof store.queryStream>[0])(params)
		const stream = yield* store.queryStream(sources, { upTo: frontier })
		const events = yield* Stream.runCollect(stream)
		return { value: runInOrder(query.fold, events) as AnswerOf<Q>, frontier }
	}).pipe(Effect.withSpan("Queries.run", { attributes: { "query.name": query.name } }))
}
