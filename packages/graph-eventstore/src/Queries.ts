/**
 * The one-shot reference engine (`docs/architecture/queries.md` §2–3, Q02):
 * reads a query's sources with `queryStream` up to a frontier, puts them in
 * `(occurredAt, id)` order and folds them in process. It is the oracle every
 * faster path (fold caches, SQL accelerators) is tested against.
 *
 * Until positions land (T27a, DR-07) a frontier is the store head as a
 * {@link Sequenced} value. Read-your-writes (`{ after }`, Q03) and live
 * answers (`watch`, U03) come later.
 */
import { Effect, Stream } from "effect"

import { runInOrder } from "./Fold.js"
import { EventStoreReader } from "./GraphEventStoreClient.js"
import { Sequenced } from "./Sequenced.js"

import type { PersistedStorageError, SequenceNumber } from "./GraphEventStoreClient.js"
import type { AnswerOf, ParamsOf, Query } from "./Query.js"

/** A query's answer and what it includes. */
export interface Answer<A> {
	readonly value: A
	/**
	 * What the answer includes: every event of the sources at or below it.
	 * Until positions land (T27a) the store head as a `Sequenced` value.
	 */
	readonly frontier: Sequenced
}

export interface RunOptions {
	/**
	 * The answer as of this frontier (for `Verify` and reproducible reports).
	 * Absent: as of the store's current head.
	 */
	readonly upTo?: Sequenced
}

/**
 * Folds the query's sources for `params` as of the store's current head (or
 * `options.upTo`), in `(occurredAt, id)` order.
 */
export const run = <Q extends Query<string, never, unknown>>(
	query: Q,
	params: ParamsOf<Q>,
	options?: RunOptions
): Effect.Effect<Answer<AnswerOf<Q>>, PersistedStorageError, EventStoreReader> =>
	Effect.gen(function* () {
		const store = yield* EventStoreReader
		const frontier = options?.upTo ?? Sequenced.of((yield* store.getLatestSequenceNumber) as SequenceNumber)
		const sources = (query.sources as (p: ParamsOf<Q>) => Parameters<typeof store.queryStream>[0])(params)
		const stream = yield* store.queryStream(sources, frontier.sequence)
		const events = yield* Stream.runCollect(stream)
		return { value: runInOrder(query.fold, events) as AnswerOf<Q>, frontier }
	}).pipe(Effect.withSpan("Queries.run", { attributes: { "query.name": query.name } }))
