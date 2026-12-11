/** The SQLite store's subscriptions and safe head, fed by its in-process notifications. */
import { Duration, Effect, Exit, Filter, identity, PubSub, Ref, Scope, Stream } from "effect"
import { seqPositionFor, sequenceOf, sequenceStart } from "../Position.js"
import type { Position } from "../Position.js"
import { filterMatcher } from "../FilterMatch.js"
import { PersistedStorageError } from "../StoreErrors.js"
import { reportUndecodable } from "../Event.js"
import { type FilterExpr } from "../LineageEventFilter.js"
import { leavesOf } from "../FilterLeaves.js"
import { placeholders } from "./FilterSql.js"
import type { SubscribeOptions } from "../Position.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import { parsePaths } from "./Schema.js"
import { decodeEntry, parseJsonFields, decodeStoredEvent } from "./Decode.js"
import type { SqliteStoreConfig } from "./Config.js"
import type { Caches } from "./Caches.js"

export const makeSubscribe = <Reg extends SealedEventRegistry>(
	config: SqliteStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly migrator: Caches<Reg>["migrator"]
		readonly eventPosition: (seq: number) => Position
		readonly latestSequenceNumber: Effect.Effect<number, PersistedStorageError>
	}
) => {
	const { eventRegistry, sql, table, notificationPubSub, activeSubscriptionsRef } = config
	const { instanceId, eventPosition, migrator, latestSequenceNumber } = deps

	let nextSubId = 0

	const subscribe = ((
		filter: FilterExpr<SealedEventRegistry>,
		options?: SubscribeOptions
	) =>
		Effect.gen(function* () {
			// Attach first, THEN read the cutoff: no gap, no overlap.
			const notifications = yield* PubSub.subscribe(notificationPubSub)
			const cutoff = yield* latestSequenceNumber
			const start = sequenceStart(options?.from, instanceId, cutoff)
			const positionOf = seqPositionFor(instanceId)
			const matcher = filterMatcher(filter)
			const tags = [...new Set(leavesOf(filter).map((f) => f.eventTag))]
			const tagSet = new Set<string>(tags)
			const until = options?.until
			const untilHeld =
				until !== undefined &&
				(yield* sql`SELECT 1 FROM ${sql(table)} WHERE id = ${until} LIMIT 1`.pipe(
					Effect.map((rows) => rows.length > 0),
					Effect.mapError((e) => new PersistedStorageError({ cause: e }))
				))

			// Register this subscription for debug logging
			const subId = nextSubId++
			yield* Ref.update(activeSubscriptionsRef, (subs) => [
				...subs,
				{ id: subId, filterTags: tags },
			])

			yield* Effect.logDebug("Creating SQLite subscription", {
				subId,
				from: options?.from,
				start,
				cutoff,
				filterTags: tags.join(","),
			})

			// Rows come by tag; each is matched as stored (its stored payload
			// and backlink paths, as reads match in SQL) before it is decoded
			// and its added backlinks derived, so a row no filter wants is
			// never decoded or migrated. A predicate that throws fails.
			const decodeRows = (rows: ReadonlyArray<unknown>) =>
				Stream.fromIterable(rows).pipe(
					Stream.map((row) => parseJsonFields(row as Record<string, unknown>)),
					Stream.filterEffect((row) =>
						Effect.try({
							try: () =>
								matcher({
									id: String(row.id),
									tag: String(row.tag),
									occurredAt: Date.parse(String(row.occurred_at)),
									payload: row.payload,
									ancestors: (row.flat_ids ?? []) as ReadonlyArray<string>,
									backlinkPaths: parsePaths(row.backlink_paths),
								}),
							catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
						})
					),
					Stream.mapEffect((row) => decodeEntry(row)),
					// Reported and left out when the subscriber asks
					// (`options.onUndecodable`); otherwise the stream dies.
					Stream.mapEffect((decoded) =>
						reportUndecodable(
							decodeStoredEvent(eventRegistry, decoded, eventPosition),
							options?.onUndecodable
						)
					),
					Stream.filterMap(Filter.fromPredicateOption(identity)),
					Stream.mapEffect(migrator.apply)
				)

			/** Rows of the filters' tags in `(after, upTo]`, in sequence order. */
			const rowsBetween = (after: number, upTo: number) =>
				sql.unsafe(
					`SELECT id, tag, payload, backlinks, flat_ids, backlink_paths, sequence_number, occurred_at, persisted_at, synced_at, rev
								FROM ${table}
								WHERE sequence_number > ? AND sequence_number <= ?
								  AND tag IN (${placeholders(tags)})
								ORDER BY sequence_number ASC`,
					[after, upTo, ...tags]
				)

			// History by tag and sequence range only, matched in JS, as on
			// Postgres. SQLite doesn't stream, so this reads the whole range.
			const history =
				start >= cutoff
					? Stream.empty
					: Stream.fromEffect(rowsBetween(start, cutoff)).pipe(Stream.flatMap(decodeRows))

			// Live: a notification of one of the filters' tags reads the range
			// from the last one read up to it. Rows are published after their
			// commit, and SQLite has one writer, so every number below a
			// notified one is committed: a notification that arrives late
			// was read with the range and is dropped.
			const readUpTo = yield* Ref.make(cutoff)
			const notified = Stream.fromSubscription(notifications).pipe(
				Stream.filter((n) => n.sequence_number > cutoff)
			)
			const bounded =
				until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
			const live = untilHeld
				? Stream.empty
				: bounded.pipe(
						Stream.filter((n) => tagSet.has(n.tag)),
						Stream.groupedWithin(100, Duration.millis(200)),
						Stream.mapEffect((chunk) =>
							Effect.gen(function* () {
								const after = yield* Ref.get(readUpTo)
								const upTo = Math.max(...chunk.map((n) => n.sequence_number))
								if (upTo <= after) return []
								yield* Ref.set(readUpTo, upTo)
								return yield* rowsBetween(after, upTo)
							})
						),
						Stream.flatMap(decodeRows),
						Stream.tap((e) =>
							Effect.logDebug("Live event delivered", {
								eventTag: e.tag,
								sequenceNumber: sequenceOf(e),
							})
						)
					)

			return Stream.concat(history, live).pipe(
				Stream.mapError(
					(e) =>
						new PersistedStorageError({
							cause: e,
							message: "error in sqlite subscribe",
						})
				),
				Stream.map((event) => ({
					event,
					position: event.stored.position,
				})),
				// Unregister subscription when the stream ends
				Stream.ensuring(
					Ref.update(activeSubscriptionsRef, (subs) =>
						subs.filter((s) => s.id !== subId)
					).pipe(
						Effect.tap(() =>
							Effect.logDebug("SQLite subscription unregistered", {
								subId,
							})
						)
					)
				)
			)
		}).pipe(
			Effect.withSpan("graph_eventstore.sqlite.subscribe", {
				attributes: { "eventstore.table": table },
			})
			// TS limitation, re-confirmed after take 4's EventRegistry/
			// ChainBacklinks tightening (TS2322): the store's EventStore.subscribe
			// member is typed per concrete filter expression F
			// (`TagsOfFilter<F>`), but this factory builds one implementation shared by
			// every caller's F, so its return (over the full `keyof Reg["events"]
			// & string`) cannot narrow to the caller's own F without this cast.
			// Same family as Postgres's subscribe (takes 2/3/4).
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
		)) as any

	const head = {
		current: latestSequenceNumber,
		changes: Stream.unwrap(
			Effect.gen(function* () {
				yield* Effect.logDebug("Creating SQLite subscription to latest sequence numbers")

				// Attach BEFORE reading the head, and before returning: a stream
				// that attached at its first pull would miss every number
				// published in between. The subscription lives in a scope of its
				// own, closed when the stream ends.
				const scope = yield* Scope.make()
				const subscription = yield* PubSub.subscribe(notificationPubSub).pipe(
					Scope.provide(scope)
				)
				const head = yield* latestSequenceNumber.pipe(
					Effect.onError(() => Scope.close(scope, Exit.void))
				)

				return Stream.make(head).pipe(
					Stream.concat(
						Stream.fromSubscription(subscription).pipe(
							Stream.map((n) => n.sequence_number),
							// Published while the head was read: already in `head`.
							Stream.filter((n) => n > head)
						)
					),
					Stream.ensuring(Scope.close(scope, Exit.void))
				)
			})
		),
	}

	return { subscribe, head }
}
