/**
 * A projector's cursor over the shared feed (shared feed plan §4.1, §4.4),
 * its freshness at runtime (freshness SLA §3), the process-wide batch
 * permits (§3.3), and the old builders' producer on the feed (feed plan T6).
 *
 * A consumer holds no events: its cursor is the lane's, a take reads
 * `(cursor, position]` from the window or the database, and the next take
 * starts strictly above the last one's `upTo`. So a slow consumer costs the
 * others nothing (feed plan §4.5).
 *
 * Freshness: an idle lane that wakes to items of its tags lingers at most
 * `lingerMs` (from that moment, not on a fixed schedule), less when
 * `maxBatch` of them are already visible; it never lingers for an idle
 * advance or in catch-up. Its batches take their transaction permit at the
 * projector's priority, one lower when bulk tags dominate the batch. Every
 * committed event is one apply-latency sample on the database clock
 * (`persisted_at` → the checkpoint write's `clock_timestamp()`), the SLI
 * counts it once the lane has reached the position in this tenure
 * (`caughtUpOnce`, D4), nothing is sampled while the SLA is paused (a
 * `.version` replay), and a ticker reports the age of the oldest event not
 * yet applied, 0 when there is none.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { sequenceOf } from "../Position.js"
import {
	Clock,
	Context,
	DateTime,
	Duration,
	Effect,
	HashMap,
	Layer,
	Metric,
	Option,
	Ref,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"

import type { Scope } from "effect"

import type { PersistedStorageError } from "../StoreErrors.js"
import { CONSUMER_MODES, EventFeed, isUndecodable, metrics, takeFromWindow } from "./Feed.js"
import type { ConsumerMode, ConsumerSettings, FeedItem, FeedTake } from "./Feed.js"
import { lower } from "./Freshness.js"
import type { Freshness, Priority } from "./Freshness.js"
import * as TieredSemaphore from "./TieredSemaphore.js"

// ============================================================================
// Apply latency
// ============================================================================

/** The apply-latency histogram of one projector (`projector_apply_latency_seconds`). */
export const applyLatencyOf = (projector: string) =>
	Metric.withAttributes(metrics.applyLatency, { projector: projector })

const persistedMs = (item: FeedItem): Option.Option<number> =>
	isUndecodable(item) ? Option.none() : Option.some(DateTime.toEpochMillis(item.stored.persistedAt))

/**
 * persisted_at → now (the local clock) for the events among `items`: the old
 * lane's measurement, kept for the comparison with the feed's.
 */
export const recordApplied = (
	histogram: Metric.Histogram<number>,
	items: ReadonlyArray<FeedItem>
): Effect.Effect<void> =>
	Effect.flatMap(Clock.currentTimeMillis, (now) =>
		Effect.forEach(
			Arr.getSomes(Arr.map(items, persistedMs)),
			(at) => Metric.update(histogram, Math.max(0, now - at) / 1000),
			{ discard: true }
		)
	)

// ============================================================================
// The consumer
// ============================================================================

export interface FeedConsumer {
	readonly id: string
	readonly tags: ReadonlySet<string>
	readonly settings: ConsumerSettings
	/** Items per take: the settings' `maxBatch`, else the projector's own batch size. */
	readonly limit: (fallback: number) => number
	/** The feed's position now. */
	readonly position: Effect.Effect<number>
	/** Waits until the position passes `cursor`; returns it. */
	readonly awaitAbove: (cursor: number) => Effect.Effect<number>
	/** An idle lane's wait: the position past `cursor`, then the linger when items of its tags woke it. */
	readonly wake: (cursor: number) => Effect.Effect<void>
	/** Reads `(cursor, upTo]` of the consumer's tags, at most `limit` items. */
	readonly take: (
		cursor: number,
		upTo: number,
		limit: number
	) => Effect.Effect<FeedTake, PersistedStorageError>
	/** The lane is at the position (the console's `idle`; ends the tenure's catch-up for the SLI). */
	readonly idle: (cursor: number) => Effect.Effect<void>
	/** The batch's permit priority: the projector's, one lower when bulk tags are most of it. */
	readonly priorityOf: (items: ReadonlyArray<FeedItem>) => Priority
	/** Runs `effect` under a batch permit (as is without `BatchPermits`). */
	readonly withBatchPermit: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
		priority?: Priority
	) => Effect.Effect<A, E, R>
	/**
	 * The batch is committed at `committedAtMs` (the database's clock; the
	 * local one when None): its samples, the SLI, the clock skew; nothing is
	 * in flight any more.
	 */
	readonly committed: (
		items: ReadonlyArray<FeedItem>,
		committedAtMs: Option.Option<number>
	) => Effect.Effect<void>
	/** The SLA is paused (a replay): no samples, `projector_sla_paused` 1. */
	readonly setPaused: (paused: boolean) => Effect.Effect<void>
	/** persisted_at of the first event of its tags above `seq`, when the window covers it. */
	readonly pendingAfter: (seq: number) => Effect.Effect<Option.Option<number>>
}

/** A database read is a catch-up; a take that found nothing is idle; else the window serves it. */
const modeOf = (take: FeedTake): ConsumerMode =>
	take.source === "database" ? "catching_up" : take.items.length === 0 ? "idle" : "window"

/**
 * Registers a consumer with the feed for as long as the scope (a tenure)
 * lasts; the console and the summary read the registry. `freshness` is the
 * projector's declared requirement; the runner may override it per id.
 */
export const make = (
	feed: Context.Service.Shape<typeof EventFeed>,
	options: {
		readonly id: string
		readonly tags: ReadonlyArray<string>
		readonly freshness?: Freshness
		readonly bulkTags?: ReadonlyArray<string>
	}
): Effect.Effect<FeedConsumer, never, Scope.Scope> =>
	Effect.gen(function* () {
		const { id } = options
		const tags: ReadonlySet<string> = new Set(options.tags)
		const bulk: ReadonlySet<string> = new Set(options.bulkTags ?? [])
		const settings = feed.settingsFor(id, Option.fromNullishOr(options.freshness))
		const projector = { projector: id }
		const histogram = Metric.withAttributes(metrics.applyLatency, { ...projector })
		const within = Metric.withAttributes(metrics.applyWithin, { ...projector })
		const total = Metric.withAttributes(metrics.applyTotal, { ...projector })
		const current = Metric.withAttributes(metrics.currentLatency, { ...projector })
		const pausedGauge = Metric.withAttributes(metrics.slaPaused, { ...projector })

		const readCursor = yield* Ref.make(0)
		const inflight = yield* Ref.make(Option.none<number>())
		const lastDatabaseOldest = yield* Ref.make(Option.none<number>())
		const caughtUpOnce = yield* Ref.make(false)
		const paused = yield* Ref.make(false)
		const skewMs = yield* Ref.make(0)

		yield* Metric.update(
			Metric.withAttributes(metrics.requirement, { ...projector }),
			settings.requirementMs / 1000
		)
		yield* Metric.update(pausedGauge, 0)

		const report = (mode: ConsumerMode, cursor: number) =>
			Effect.gen(function* () {
				yield* Ref.update(feed.consumers, HashMap.set(id, { id, mode, cursor }))
				const all = Arr.fromIterable(HashMap.values(yield* Ref.get(feed.consumers)))
				yield* Effect.forEach(
					CONSUMER_MODES,
					(m) =>
						Metric.update(
							Metric.withAttributes(metrics.consumers, { mode: m }),
							Arr.filter(all, (c) => c.mode === m).length
						),
					{ discard: true }
				)
			})

		yield* Effect.acquireRelease(report("idle", 0), () =>
			Ref.update(feed.consumers, HashMap.remove(id))
		)

		/** Events of my tags above `cursor` in the window, up to `cap`; None when the window does not cover it. */
		const mineAbove = (cursor: number, cap: number) =>
			Effect.map(feed.window, (w) =>
				w.lo <= cursor
					? Option.some(takeFromWindow(w, cursor, w.hi, tags, cap).items)
					: Option.none()
			)

		const pendingAfter = (seq: number) =>
			Effect.map(mineAbove(seq, 1), (items) =>
				Option.flatMap(items, (found) => Option.flatMap(Arr.head(found), persistedMs))
			)

		const lingerMs = settings.lingerMs
		const cap = settings.maxBatch ?? Number.MAX_SAFE_INTEGER
		const wake = (cursor: number) =>
			Effect.gen(function* () {
				yield* feed.awaitAbove(cursor)
				if (lingerMs <= 0) return
				// Linger only for items of my tags in the window: never for an idle
				// advance (nothing to coalesce), never in catch-up (plenty to take).
				const visible = Option.getOrElse(
					Option.map(yield* mineAbove(cursor, cap), (items) => items.length),
					() => 0
				)
				if (visible === 0 || visible >= cap) return
				yield* Effect.raceFirst(
					Effect.sleep(Duration.millis(lingerMs)),
					SubscriptionRef.changes(feed.position).pipe(
						Stream.mapEffect(() => mineAbove(cursor, cap)),
						Stream.filter((items) => Option.exists(items, (found) => found.length >= cap)),
						Stream.runHead,
						Effect.asVoid
					)
				)
			})

		const take = (cursor: number, upTo: number, limit: number) =>
			feed.take(id, cursor, tags, upTo, limit, settings.priority).pipe(
				Effect.tap((t) =>
					Effect.gen(function* () {
						yield* Ref.set(readCursor, t.upTo)
						const oldest = Option.flatMap(Arr.head(t.items), persistedMs)
						if (Option.isSome(oldest)) yield* Ref.set(inflight, oldest)
						if (t.source === "database") {
							yield* Ref.set(lastDatabaseOldest, Option.flatMap(Arr.last(t.items), persistedMs))
						}
						yield* report(modeOf(t), t.upTo)
					})
				)
			)

		const committed = (items: ReadonlyArray<FeedItem>, committedAtMs: Option.Option<number>) =>
			Effect.gen(function* () {
				const local = yield* Clock.currentTimeMillis
				if (Option.isSome(committedAtMs)) yield* Ref.set(skewMs, committedAtMs.value - local)
				const at = Option.getOrElse(committedAtMs, () => local)
				yield* Ref.set(inflight, Option.none())
				if (yield* Ref.get(paused)) return
				const counted = yield* Ref.get(caughtUpOnce)
				yield* Effect.forEach(
					Arr.getSomes(Arr.map(items, persistedMs)),
					(persisted) =>
						Effect.gen(function* () {
							const latencyMs = Math.max(0, at - persisted)
							yield* Metric.update(histogram, latencyMs / 1000)
							if (counted) {
								yield* Metric.update(total, 1)
								if (latencyMs <= settings.requirementMs) yield* Metric.update(within, 1)
							}
						}),
					{ discard: true }
				)
			})

		// The current latency, every second: the oldest event of my tags not yet
		// applied (in flight, else the first above the read cursor), 0 when none.
		const oldestPending = Effect.gen(function* () {
			const flying = yield* Ref.get(inflight)
			if (Option.isSome(flying)) return flying
			const cursor = yield* Ref.get(readCursor)
			if ((yield* SubscriptionRef.get(feed.position)) <= cursor) return Option.none<number>()
			const w = yield* feed.window
			return w.lo <= cursor ? yield* pendingAfter(cursor) : yield* Ref.get(lastDatabaseOldest)
		})
		yield* Effect.forkScoped(
			Effect.gen(function* () {
				const oldest = yield* oldestPending
				const now = (yield* Clock.currentTimeMillis) + (yield* Ref.get(skewMs))
				yield* Metric.update(
					current,
					Option.getOrElse(
						Option.map(oldest, (at) => Math.max(0, now - at) / 1000),
						() => 0
					)
				)
			}).pipe(Effect.delay("1 second"), Effect.forever)
		)

		return {
			id,
			tags,
			settings,
			limit: (fallback) => settings.maxBatch ?? fallback,
			position: SubscriptionRef.get(feed.position),
			awaitAbove: feed.awaitAbove,
			wake,
			take,
			idle: (cursor) =>
				Ref.set(caughtUpOnce, true).pipe(
					Effect.andThen(Ref.set(readCursor, cursor)),
					Effect.andThen(report("idle", cursor))
				),
			priorityOf: (items) => {
				if (bulk.size === 0 || items.length === 0) return settings.priority
				const bulky = Arr.filter(items, (i) => bulk.has(i.tag)).length
				return bulky * 2 > items.length ? lower(settings.priority) : settings.priority
			},
			withBatchPermit: (effect, priority) => withBatchPermit(effect, priority ?? settings.priority),
			committed,
			setPaused: (p) =>
				Ref.set(paused, p).pipe(Effect.andThen(Metric.update(pausedGauge, p ? 1 : 0))),
			pendingAfter,
		}
	})

// ============================================================================
// Batch permits
// ============================================================================

const permitHeld = Context.Reference<boolean>("graph-eventstore/projector/Consumer/permitHeld", {
	defaultValue: () => false,
})

export const batchWaitingGauge = Metric.gauge("projector_batch_waiting", {
	description:
		"Lanes waiting on the batch semaphore (BATCH_CONCURRENCY): the target pool's pressure",
})

export const batchInUseGauge = Metric.gauge("projector_batch_in_use", {
	description: "Lanes holding a batch permit (a handler transaction in flight)",
})

/**
 * The process-wide bound on handler transactions in flight
 * (`BATCH_CONCURRENCY`, default 8, freshness SLA D5: `[2, 2, 1]` reserved per
 * priority + 3 shared): the number that sizes the target pool.
 */
export class BatchPermits extends Context.Service<
	BatchPermits,
	{
		readonly withPermit: <A, E, R>(
			effect: Effect.Effect<A, E, R>,
			priority?: Priority
		) => Effect.Effect<A, E, R>
		readonly waiting: Effect.Effect<number>
		readonly inUse: Effect.Effect<number>
	}
>()("graph-eventstore/BatchPermits") {}

/** `permits` in all, of which `reserved[p]` only priorities ≤ p take; the rest shared. */
export const makeBatchPermits = (
	permits: number,
	reserved: readonly [number, number, number] = [2, 2, 1]
): Effect.Effect<Context.Service.Shape<typeof BatchPermits>> =>
	Effect.gen(function* () {
		const reservedTotal = reserved[0] + reserved[1] + reserved[2]
		const tiered = yield* TieredSemaphore.make(reserved, Math.max(1, permits - reservedTotal))
		const waiting = yield* Ref.make(0)
		const inUse = yield* Ref.make(0)
		const bump = (ref: Ref.Ref<number>, gauge: Metric.Gauge<number>, by: number) =>
			Effect.flatMap(
				Ref.updateAndGet(ref, (n) => n + by),
				(n) => Metric.update(gauge, n)
			)

		// Re-entrant per fiber: a holder that nests (a free handler's transaction
		// inside its commit) never waits on itself.
		const withPermit = <A, E, R>(
			effect: Effect.Effect<A, E, R>,
			priority: Priority = 2
		): Effect.Effect<A, E, R> =>
			Effect.flatMap(Effect.service(permitHeld), (held) =>
				held
					? effect
					: Effect.gen(function* () {
							const acquired = yield* Ref.make(false)
							yield* bump(waiting, batchWaitingGauge, 1)
							const leaveQueue = Effect.flatMap(Ref.getAndSet(acquired, true), (was) =>
								was ? Effect.void : bump(waiting, batchWaitingGauge, -1)
							)
							return yield* tiered
								.withPermit(
									priority,
									leaveQueue.pipe(
										Effect.andThen(bump(inUse, batchInUseGauge, 1)),
										Effect.andThen(Effect.provideService(effect, permitHeld, true)),
										Effect.ensuring(bump(inUse, batchInUseGauge, -1))
									)
								)
								.pipe(Effect.ensuring(leaveQueue))
						})
			)

		return { withPermit, waiting: Ref.get(waiting), inUse: Ref.get(inUse) }
	})

export const batchPermitsLayer = (
	permits: number,
	reserved: readonly [number, number, number] = [2, 2, 1]
): Layer.Layer<BatchPermits> => Layer.effect(BatchPermits, makeBatchPermits(permits, reserved))

/** Runs `effect` under a batch permit when the process has the semaphore, as is otherwise. */
export const withBatchPermit = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	priority: Priority = 2
): Effect.Effect<A, E, R> =>
	Effect.flatMap(Effect.serviceOption(BatchPermits), (permits) =>
		Option.match(permits, {
			onNone: () => effect,
			onSome: (p) => p.withPermit(effect, priority),
		})
	)

// ============================================================================
// The old builders on the feed (feed plan T6)
// ============================================================================

export interface QueueProducerOptions<E, R> {
	readonly consumer: FeedConsumer
	/** The cursor to read from (the checkpoint; the free builder re-reads it, as before). */
	readonly from: number
	readonly batchSize: number
	/** Hands one item to the builder's queue, in sequence order. */
	readonly offer: (item: FeedItem) => Effect.Effect<void>
	/** Whether the builder's checkpoint reaches this item once it is handled. */
	readonly awaitsCommit: (item: FeedItem) => boolean
	/** Resolves when the builder's queue is empty (back-pressure: one batch queued at a time). */
	readonly awaitDrained: Effect.Effect<void>
	readonly isDrained: Effect.Effect<boolean>
	readonly checkpoint: Effect.Effect<number>
	/** The idle advance: the checkpoint write the gap filler used to make. */
	readonly advance: (seq: number) => Effect.Effect<void, E, R>
	/** Runs before an idle advance over `(after, upTo]` (the unknown-tags warning). */
	readonly beforeAdvance: (after: number, upTo: number) => Effect.Effect<void>
	/** How often an idle builder checks for an advance. Default 1 s. */
	readonly idleTick?: Duration.Input
}

/**
 * The old builders' producer and gap filler, on the feed: pulls a batch of
 * the projector's tags, queues it, waits for the queue to drain, pulls again.
 * The idle advance replaces the gap filler: once the queue is empty and the
 * checkpoint has reached the last queued item that needs a commit, the
 * checkpoint moves to the read cursor (every event of the tags up to it was
 * queued, and it is at or below the safe frontier). Their apply latency is
 * not sampled (their handlers commit per event, out of the producer's
 * sight); the current-latency gauge is.
 */
export const runQueueProducer = <E, R>(
	options: QueueProducerOptions<E, R>
): Effect.Effect<never, E | PersistedStorageError, R> =>
	Effect.gen(function* () {
		const { consumer } = options
		const readCursor = yield* Ref.make(options.from)
		const lastAwaited = yield* Ref.make(0)
		const idleTick = options.idleTick ?? "1 second"

		const produce = (cursor: number) =>
			Effect.gen(function* () {
				yield* options.awaitDrained
				yield* consumer.wake(cursor)
				const position = yield* consumer.position
				const taken = yield* consumer.take(cursor, position, consumer.limit(options.batchSize))
				const awaited = Arr.filter(taken.items, options.awaitsCommit)
				// Before the offers: the idle advance must not pass an item in flight.
				yield* Option.match(Arr.last(awaited), {
					onNone: () => Effect.void,
					onSome: (last) => Ref.set(lastAwaited, sequenceOf(last)),
				})
				yield* Effect.forEach(taken.items, options.offer, { discard: true })
				yield* Ref.set(readCursor, taken.upTo)
				// Between batches, every other fiber gets a turn (as the declared lanes do).
				yield* Effect.yieldNow
				return taken.upTo
			})

		const idleAdvance = Effect.gen(function* () {
			const drained = yield* options.isDrained
			const checkpoint = yield* options.checkpoint
			const cursor = yield* Ref.get(readCursor)
			if (!drained || checkpoint < (yield* Ref.get(lastAwaited))) return
			// Everything queued is committed: nothing of ours is in flight.
			yield* consumer.committed([], Option.none())
			if (cursor <= checkpoint) return
			yield* consumer.idle(cursor)
			yield* options.beforeAdvance(checkpoint, cursor)
			yield* options.advance(cursor)
		}).pipe(Effect.delay(idleTick), Effect.forever)

		const produceForever = (cursor: number): Effect.Effect<never, E | PersistedStorageError, R> =>
			Effect.flatMap(produce(cursor), produceForever)
		return yield* Effect.raceFirst(produceForever(options.from), idleAdvance)
	})
