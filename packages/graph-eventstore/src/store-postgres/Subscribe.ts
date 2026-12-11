/**
 * The Postgres store's live delivery and subscriptions: the safe frontier and
 * its LISTEN session (`live`), `subscribe`, and the safe head.
 */
import {
	Filter,
	DateTime,
	Deferred,
	Duration,
	Effect,
	identity,
	Option,
	Ref,
	Schedule,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import { seqPositionFor, sequenceOf, sequenceStart } from "../Position.js"
import type { Position } from "../Position.js"
import { filterMatcher } from "../FilterMatch.js"
import { describeSqlError } from "./SqlErrors.js"
import { makeLiveFrontier, runListenSession, watchSubscription } from "./LiveDelivery.js"
import type { HighWaterMark, LiveFrontier } from "./LiveDelivery.js"
import { PersistedStorageError } from "../StoreErrors.js"
import { type FilterExpr } from "../LineageEventFilter.js"
import { leavesOf } from "../FilterLeaves.js"
import type { SubscribeOptions } from "../Position.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type * as SqlError from "effect/sql/SqlError"
import { notifyChannelOf } from "./Schema.js"
import { decodeEntry, decodeOrReport } from "./Decode.js"
import type { PgStoreConfig } from "./Config.js"
import { type Backlinks } from "./Backlinks.js"

export const startLiveDelivery = <Reg extends SealedEventRegistry>(config: PgStoreConfig<Reg>) =>
	Effect.gen(function* () {
		const { sql, table, cycleInterval, livePollInterval, gapTimeout, live } = config

		// ================================================================
		// Live delivery: safe frontier + LISTEN as a wake-up only
		// ================================================================
		// Live subscriptions read by sequence from their own high-water
		// mark up to the store-wide SAFE FRONTIER (see PostgresLiveDelivery).
		// The frontier tracker scans on every NOTIFY on this table's own
		// channel (`notifyChannelOf`; the payload is ignored), on a periodic tick, and after
		// every LISTEN (re)connect. A lost notification, a reconnect window
		// or a dead LISTEN socket therefore costs at most one poll interval
		// of latency, never an event.
		// The store's background loops (this frontier, the LISTEN cycle, the
		// backlink backfill) are forkScoped: they live exactly as long as the
		// store's layer. forkChild died with the short-lived construction fiber
		// (live delivery silently stopped); forkDetach outlived the store, and
		// the LISTEN loop's open socket kept a finished CLI process alive.

		// Retry schedule for transient DB errors during live reads.
		// Exponential backoff capped at 30s, with jitter. If all retries
		// are exhausted the stream dies, propagating to the projector's
		// own retry loop.
		const liveQueryRetrySchedule = Schedule.max([
			Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
				Schedule.jittered
			),
			Schedule.recurs(10),
		])

		/** The frontier's loop and the LISTEN session; only with `live` (the default). */
		const startLive = Effect.gen(function* () {
			const liveFrontier = yield* makeLiveFrontier({
				sql,
				table,
				pollInterval: livePollInterval,
				gapTimeout,
			})
			yield* liveFrontier.run.pipe(
				Effect.withSpan("graph_eventstore.live_frontier", {
					attributes: { "db.table": table },
				}),
				Effect.forkScoped({ startImmediately: true })
			)

			// A notification only wakes the frontier: it reads what committed.
			const onNotification = (_raw: string) => liveFrontier.wake

			// Resolved by the first LISTEN session, so a fresh store hears
			// appends made right after it is built.
			const firstListen = yield* Deferred.make<void>()

			// One LISTEN session per cycle on a connection owned by this store.
			// It is cycled proactively (idle appliances drop silent TCP), fails
			// fast on a broken or unresponsive socket, and closes without an
			// UNLISTEN round-trip. Subscribers do not depend on it for
			// correctness: every (re)connect triggers a rescan, and the poll
			// covers whatever happens between sessions.
			yield* runListenSession({
				config: sql.config,
				channel: notifyChannelOf(table),
				cycleInterval,
				pingInterval: Duration.seconds(30),
				pingTimeout: Duration.seconds(10),
				onNotification,
				onListening: liveFrontier.wake.pipe(
					Effect.andThen(Deferred.succeed(firstListen, undefined))
				),
			}).pipe(
				Effect.tap(() => Effect.logInfo("LISTEN session cycled, reconnecting")),
				Effect.tapError((e) =>
					Effect.logWarning(
						`LISTEN connection lost (${e.reason}); reconnecting. Live delivery continues on the ${Duration.format(livePollInterval)} poll meanwhile.`,
						e.cause
					)
				),
				Effect.retry(
					Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
						Schedule.jittered
					)
				),
				Effect.repeat(Schedule.forever),
				Effect.withSpan("graph_eventstore.listen_cycle_loop", {
					attributes: {
						"listen.cycle_interval_ms": Duration.toMillis(cycleInterval),
					},
				}),
				Effect.forkScoped({ startImmediately: true })
			)
			yield* Deferred.await(firstListen).pipe(
				Effect.timeoutOption("5 seconds"),
				Effect.tap(
					Option.match({
						onNone: () =>
							Effect.logWarning(
								"LISTEN not established within 5s; live delivery starts on the poll"
							),
						onSome: () => Effect.void,
					})
				)
			)
			return liveFrontier
		})
		const liveFrontier: Option.Option<LiveFrontier> = live
			? Option.some(yield* startLive)
			: Option.none()
		/** A live subscription's frontier: there is none without `live`. */
		const requireLive = Option.match(liveFrontier, {
			onSome: Effect.succeed,
			onNone: () =>
				Effect.die(
					new Error(
						`eventstore ${table}: live subscriptions need the live machinery (PostgresStoreOptions.live is false)`
					)
				),
		})

		return { liveQueryRetrySchedule, liveFrontier, requireLive }
	})

/** A store's {@link startLiveDelivery}. */
export type LiveDeliveryOf = Effect.Success<ReturnType<typeof startLiveDelivery<SealedEventRegistry>>>

export const makeSubscribe = <Reg extends SealedEventRegistry>(
	config: PgStoreConfig<Reg>,
	deps: {
		readonly instanceId: string
		readonly eventPosition: (seq: number) => Position
		readonly delivery: LiveDeliveryOf
		readonly migrator: Backlinks<Reg>["migrator"]
		readonly latestSequenceNumber: Effect.Effect<number, PersistedStorageError>
	}
) => {
	const { eventRegistry, sql, table, stallWarnAfter } = config
	const { instanceId, eventPosition, migrator, latestSequenceNumber } = deps
	const { liveQueryRetrySchedule, liveFrontier, requireLive } = deps.delivery

	let subscriptionCounter = 0
	const liveBatchSize = 1_000

	const subscribe = ((
		filter: FilterExpr<SealedEventRegistry>,
		options?: SubscribeOptions
	) =>
		Effect.gen(function* () {
			const subscription = `sub-${++subscriptionCounter}`
			const liveFrontier = yield* requireLive
			// The backlog ends at the safe frontier, not MAX(sequence_number):
			// nothing at or below it can still appear, so neither the backlog
			// nor the live reads after it can overtake an in-flight write.
			const cutoff = yield* liveFrontier.refresh.pipe(
				Effect.mapError(
					(e) =>
						new PersistedStorageError({
							message: describeSqlError(e),
							cause: e,
						})
				)
			)
			const start = sequenceStart(options?.from, instanceId, cutoff)
			const positionOf = seqPositionFor(instanceId)
			const matcher = filterMatcher(filter)
			const tags = [...new Set(leavesOf(filter).map((f) => f.eventTag))]
			const until = options?.until
			const liveStart = Math.max(start, cutoff)

			const hwm = yield* Ref.make<HighWaterMark>({
				seq: start,
				at: yield* Clock.currentTimeMillis,
			})
			const markHwm = (seq: number) =>
				Effect.flatMap(Clock.currentTimeMillis, (at) => Ref.set(hwm, { seq, at }))

			// A row is matched as stored (its stored payload, ancestors and
			// backlink paths, T23), before it is decoded: a row the filter
			// does not select is passed over, the high-water mark with it. A
			// row that does not decode is reported and left out when the
			// subscriber asks (`options.onUndecodable`; the high-water mark
			// still passes it); otherwise the stream fails with the named
			// defect. A predicate that throws fails the stream.
			const decodeRow = (row: unknown) =>
				decodeEntry(row).pipe(
					Effect.flatMap((e) =>
						Effect.try({
							try: () =>
								matcher({
									id: e.id,
									tag: e.tag,
									occurredAt: DateTime.toEpochMillis(e.occurred_at),
									payload: e.payload,
									ancestors: e.flat_ids,
									backlinkPaths:
										((row as { backlink_paths?: Record<string, unknown> | null })
											.backlink_paths ?? {}),
								}),
							catch: (cause) => new PersistedStorageError({ message: String(cause), cause }),
						}).pipe(
							Effect.flatMap((selected) =>
								selected
									? decodeOrReport(eventRegistry, e, eventPosition, options?.onUndecodable)
									: Effect.succeed(Option.none())
							),
							Effect.tap((node) =>
								Option.isNone(node) ? markHwm(e.sequence_number) : Effect.void
							)
						)
					),
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.succeed(Option.none()),
							onSome: (node) => Effect.map(migrator.apply(node), Option.some),
						})
					)
				)

			// History by tag and sequence range, matched in JS by the
			// reference matcher, as the live reads are.
			const history =
				start >= cutoff
					? Stream.empty
					: sql`
										SELECT id, tag, payload, backlinks, flat_ids, backlink_paths, sequence_number, occurred_at, persisted_at, synced_at, rev
										FROM ${sql(table)}
										WHERE sequence_number > ${start} AND sequence_number <= ${cutoff}
										  AND tag IN ${sql.in(tags)}
										ORDER BY sequence_number ASC
									`.stream.pipe(
							Stream.mapEffect(decodeRow),
							Stream.filterMap(Filter.fromPredicateOption(identity)),
							Stream.tap((event) => markHwm(sequenceOf(event)))
						)

			// Live: read by sequence from the high-water mark up to the safe
			// frontier, whenever the frontier moves. Notification payloads
			// play no part, so a lost NOTIFY can delay an event but never
			// skip it, and nothing past a missing number is delivered early.
			const untilSequence = (
				known: Option.Option<number>
			): Effect.Effect<Option.Option<number>, SqlError.SqlError> =>
				until === undefined || Option.isSome(known)
					? Effect.succeed(known)
					: sql<{ sequence_number: string | number }>`
										SELECT sequence_number FROM ${sql(table)} WHERE id = ${until} LIMIT 1
									`.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => Number(r.sequence_number))))

			const frontierAbove = (seq: number) =>
				SubscriptionRef.changes(liveFrontier.frontier).pipe(
					Stream.filter((f) => f > seq),
					Stream.runHead,
					Effect.map(Option.getOrElse(() => seq))
				)

			const liveStep = (state: {
				readonly hwm: number
				readonly until: Option.Option<number>
			}) =>
				Effect.gen(function* () {
					const known = yield* untilSequence(state.until)
					if (Option.exists(known, (u) => u <= state.hwm)) {
						return Option.none()
					}
					const frontier = yield* frontierAbove(state.hwm)
					// `until` may have arrived while we waited.
					const untilSeq = yield* untilSequence(known)
					const bound = Option.match(untilSeq, {
						onNone: () => frontier,
						onSome: (u) => Math.min(u, frontier),
					})
					if (bound <= state.hwm) return Option.none()
					const rows = yield* sql<{ sequence_number: string | number }>`
									SELECT id, tag, payload, backlinks, flat_ids, backlink_paths, sequence_number, occurred_at, persisted_at, synced_at, rev
									FROM ${sql(table)}
									WHERE sequence_number > ${state.hwm} AND sequence_number <= ${bound}
									  AND tag IN ${sql.in(tags)}
									ORDER BY sequence_number ASC
									LIMIT ${liveBatchSize}
								`.pipe(Effect.retry(liveQueryRetrySchedule))
					const next =
						rows.length === liveBatchSize
							? Number(rows[rows.length - 1].sequence_number)
							: bound
					yield* markHwm(next)
					return Option.some([rows, { hwm: next, until: untilSeq }] as const)
				})

			const live = Stream.fromEffectDrain(markHwm(liveStart)).pipe(
				Stream.concat(
					Stream.paginate({ hwm: liveStart, until: Option.none<number>() }, (state) =>
						Effect.map(
							liveStep(state),
							Option.match({
								onNone: () => [[], Option.none()] as const,
								onSome: ([rows, next]) => [rows, Option.some(next)] as const,
							})
						)
					)
				),
				Stream.mapEffect(decodeRow),
				Stream.filterMap(Filter.fromPredicateOption(identity))
			)

			yield* watchSubscription({
				subscription: `${subscription} [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? ", …" : ""}]`,
				table,
				hwm,
				view: liveFrontier.view,
				globalMax: latestSequenceNumber,
				stallAfter: stallWarnAfter,
			}).pipe(Effect.forkScoped)

			return Stream.concat(history, live).pipe(
				Stream.mapError(
					(e) =>
						new PersistedStorageError({
							message: describeSqlError(e),
							cause: e,
						})
				),
				Stream.map((event) => ({
					event,
					position: event.stored.position,
				}))
			)
			// TS limitation, re-confirmed after take 4's EventRegistry/
			// ChainBacklinks tightening (TS2322): the store's EventStore.subscribe
			// member is typed per concrete filter expression F (`TagsOfFilter<F>`,
			// Filters>`), but this factory builds one implementation shared by
			// every caller's F, so its return (over the full `keyof Reg["events"]
			// & string`) cannot narrow to the caller's own F without this cast.
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see above
		}).pipe(Effect.withSpan("graph_eventstore.subscribe"))) as any
	// The safe head. With `live`, the live tracker's frontier
	// (PostgresLiveDelivery): every sequence number at or below it is
	// committed or will never appear, so a projector may checkpoint up to
	// it without passing over an in-flight write. `current` scans now;
	// `changes` follows the tracker, which lags the highest number by at
	// most a poll interval. Without `live` (a step reads a committed
	// token), the highest number, once.
	const head = Option.match(liveFrontier, {
		onSome: (f) => ({
			current: f.refresh.pipe(
				Effect.mapError(
					(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
				)
			),
			changes: SubscriptionRef.changes(f.frontier),
		}),
		onNone: () => ({
			current: latestSequenceNumber,
			changes: Stream.fromEffect(latestSequenceNumber),
		}),
	})

	return { subscribe, head }
}
