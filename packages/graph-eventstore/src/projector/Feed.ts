/**
 * The shared event feed (docs/plans/2026-10-15-shared-feed-pubsub-implementation.md
 * §4, D1): one reader per process fills a bounded, sequence-indexed WINDOW of
 * decoded events `(lo, hi]` from the store's safe frontier; every projector
 * is a cursor that takes `(cursor, position]` from the window when the window
 * covers it, and from the database (under a catch-up semaphore) when it does
 * not. No events go through a PubSub: the only fan-out is the position's
 * `SubscriptionRef.changes`, a stream of numbers that wakes the cursors.
 *
 * The window's property (property-tested in Feed.test.ts): every stored row
 * with `lo < seq ≤ hi` of a tag this build knows is in `entries` (decoded, or
 * as an `UndecodableEvent` marker), ascending by sequence; `hi` never moves
 * backwards and never passes the safe frontier. A consumer decides between
 * window and database by comparing its cursor with `lo` on one immutable
 * snapshot, so a trim racing a take cannot remove what the take reads (§4.4).
 *
 * The window is a cache. Nothing in it is state: a crash loses it, the
 * checkpoints are in the database, and the next process refills it. With
 * `windowEvents = 0` the reader reads nothing and every take is a database
 * read (the "each consumer reads by sequence" design, §5.4).
 *
 * Built once per process (`layer`), in the runner's scope, when
 * `PROJECTOR_FEED=1`; the runtimes pick it up from context
 * (`Effect.serviceOption(EventFeed)`), and run their old path without it.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Sequenced } from "../StoreCapabilities.js"
import {
	Clock,
	Context,
	Duration,
	Effect,
	HashMap,
	Layer,
	Metric,
	Option,
	Predicate,
	Ref,
	Stream,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"

import type { Scope } from "effect"

import { or } from "../Filter.js"
import { EventStoreReader } from "../EventStore.js"
import { PersistedStorageError } from "../StoreErrors.js"
import type {
	UndecodableEvent,
} from "../EventStore.js"
import type {
	RangeItem,
	RangeRead,
	RangeReadOptions,
} from "../StoreCapabilities.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { ownPositions, sequenceRange } from "../Position.js"
import { toRecord } from "./Freshness.js"
import type { Freshness, Priority, Tier } from "./Freshness.js"
import type { AnyEvent } from "./Lookup.js"
import * as TieredSemaphore from "./TieredSemaphore.js"

// ============================================================================
// The window (pure)
// ============================================================================

/** What a consumer takes: an event, or the marker of a row the store could not decode. */
export type FeedItem = AnyEvent | UndecodableEvent

export const isUndecodable = (item: FeedItem): item is UndecodableEvent =>
	Predicate.isTagged(item, "UndecodableEvent")

export interface Entry {
	readonly seq: number
	readonly tag: string
	readonly item: FeedItem
	/** Estimated in-memory size (`eventOverheadBytes` + stored size × `bytesFactor`). */
	readonly bytes: number
}

export interface WindowState {
	/** Everything stored in `(lo, hi]` is in `entries`. */
	readonly lo: number
	readonly hi: number
	/** Ascending by `seq`, every `seq` in `(lo, hi]`. */
	readonly entries: ReadonlyArray<Entry>
	readonly bytes: number
}

export interface WindowCaps {
	readonly events: number
	readonly bytes: number
}

export const emptyWindow = (at: number): WindowState => ({ lo: at, hi: at, entries: [], bytes: 0 })

const sumBytes = (entries: ReadonlyArray<Entry>) => Arr.reduce(entries, 0, (n, e) => n + e.bytes)

/**
 * Drops from `lo` upwards until both caps hold. A single entry larger than the
 * byte cap stays (the cap is on the sum); `events = 0` empties the window.
 * `lo` becomes the last dropped entry's sequence: nothing between it and the
 * first kept entry was stored, so the property holds.
 */
export const trim = (w: WindowState, caps: WindowCaps): WindowState => {
	const n = w.entries.length
	const byCount = Math.max(0, n - Math.max(0, caps.events))
	// A tight index walk on every fill (the window is up to FEED_WINDOW_EVENTS
	// long): no prefix-sum array, stops at the first entry that may stay.
	let drop = byCount
	let bytes = w.bytes - sumBytes(w.entries.slice(0, byCount))
	while (bytes > caps.bytes && n - drop > 1) {
		const entry = w.entries[drop]
		if (entry === undefined) break
		bytes -= entry.bytes
		drop += 1
	}
	if (drop === 0) return w
	const lastDropped = w.entries[drop - 1]
	if (lastDropped === undefined) return w
	return {
		lo: lastDropped.seq,
		hi: w.hi,
		entries: w.entries.slice(drop),
		bytes,
	}
}

/**
 * Appends the rows of `(w.hi, hi]` (all of them, ascending) and trims.
 * `hi` moves even when the range held no row (burned numbers, unknown tags),
 * so idle cursors advance over it.
 */
export const fill = (
	w: WindowState,
	entries: ReadonlyArray<Entry>,
	hi: number,
	caps: WindowCaps
): WindowState =>
	hi <= w.hi
		? w
		: trim(
				{
					lo: w.lo,
					hi,
					entries: Arr.appendAll(w.entries, entries),
					bytes: w.bytes + sumBytes(entries),
				},
				caps
			)

/** The index of the first entry with `seq > cursor` (binary search; entries ascend). */
const firstAbove = (entries: ReadonlyArray<Entry>, cursor: number): number => {
	// Runs on every take of every consumer: a binary search, not a scan.
	let lo = 0
	let hi = entries.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		const entry = entries[mid]
		if (entry === undefined) break
		if (entry.seq <= cursor) lo = mid + 1
		else hi = mid
	}
	return lo
}

/**
 * The items of `tags` in `(cursor, upTo]`, at most `limit`, from a window that
 * covers the range (`w.lo ≤ cursor`, `upTo ≤ w.hi`). `upTo` of the result is
 * the last item's sequence when `limit` was reached, else `upTo`.
 */
export const takeFromWindow = (
	w: WindowState,
	cursor: number,
	upTo: number,
	tags: ReadonlySet<string>,
	limit: number
): { readonly items: ReadonlyArray<FeedItem>; readonly upTo: number } => {
	const items: Array<FeedItem> = []
	// The hot path: every consumer, every position move. One pass from the
	// cursor, no intermediate arrays, stops at `upTo` or `limit`.
	for (let i = firstAbove(w.entries, cursor); i < w.entries.length; i++) {
		const e = w.entries[i]
		if (e === undefined) break
		if (e.seq > upTo || items.length >= limit) break
		if (tags.has(e.tag)) items.push(e.item)
	}
	const last = items.length >= limit ? items[items.length - 1] : undefined
	return { items, upTo: last === undefined ? upTo : last.sequenceNumber }
}

// ============================================================================
// Config
// ============================================================================

export interface FeedConfig {
	/** Window cap in events (`FEED_WINDOW_EVENTS`, default 5,000); 0 = every take reads the database. */
	readonly windowEvents: number
	/** Window cap in estimated bytes (`FEED_WINDOW_BYTES`, default 64 MB). */
	readonly windowBytes: number
	/** Estimated in-memory size per stored byte (`FEED_BYTES_FACTOR`, default 3). */
	readonly bytesFactor: number
	/**
	 * Estimated in-memory size of a decoded event beyond its stored bytes
	 * (`FEED_EVENT_OVERHEAD_BYTES`): the node, its ghost backlinks, its dates.
	 * Measured (Feed.pg.test.ts, the benchmark): a decoded event costs 2–5 kB
	 * of heap against ~100 B of stored JSON, so the cost is mostly this.
	 */
	readonly eventOverheadBytes: number
	/** Consumers reading the database at once, in all (`FEED_CATCHUP_CONCURRENCY`, default 4). */
	readonly catchUpConcurrency: number
	/**
	 * Of those, reserved per priority (`FEED_CATCHUP_RESERVED`, default
	 * `[1, 1, 0]`, freshness SLA D5): the rest is shared. A replaying
	 * ANALYTIC projector never blocks an INTERACTIVE lane's catch-up.
	 */
	readonly catchUpReserved: readonly [number, number, number]
	/** Rows per reader page. Default 1,000 (the live page). */
	readonly fillBatch: number
	/** The reader rescans at least this often. Default 5 s (the tracker's tick). */
	readonly pollInterval: Duration.Input
	/** Warn when the position has not moved for this long while the store has. Default 2 min. */
	readonly stallWarnAfter: Duration.Input
}

export const defaultConfig: FeedConfig = {
	windowEvents: 5_000,
	windowBytes: 64 * 1024 * 1024,
	bytesFactor: 3,
	eventOverheadBytes: 2_048,
	catchUpConcurrency: 4,
	catchUpReserved: [1, 1, 0],
	fillBatch: 1_000,
	pollInterval: "5 seconds",
	stallWarnAfter: "2 minutes",
}

// ============================================================================
// Consumer settings (the freshness requirement at runtime)
// ============================================================================

/**
 * What a consumer runs with: its projector's freshness requirement
 * (`Freshness.ts`), overridden by the runner's registration (old builders,
 * `FEED_CONSUMER_SETTINGS`) where it gives one. Without a requirement: the
 * feed's behaviour before tiers (no linger, the projector's batch size,
 * the lowest priority, 60 s).
 */
export interface ConsumerSettings {
	readonly tier: Tier
	readonly priority: Priority
	readonly requirementMs: number
	readonly lingerMs: number
	/** Items per take; the projector's own batch size when absent. */
	readonly maxBatch?: number
}

export const defaultConsumerSettings: ConsumerSettings = {
	tier: "ANALYTIC",
	priority: 2,
	requirementMs: 60_000,
	lingerMs: 0,
}

export const settingsOfFreshness = (f: Freshness): ConsumerSettings => {
	const r = toRecord(f)
	return {
		tier: r.tier,
		priority: r.priority,
		requirementMs: r.requirementMs,
		lingerMs: r.lingerMs,
		maxBatch: r.maxBatch,
	}
}

// ============================================================================
// Metrics
// ============================================================================

export const metrics = {
	position: Metric.gauge("projector_feed_position", {
		description: "The feed window's hi: the highest sequence the shared feed holds",
	}),
	lo: Metric.gauge("projector_feed_window_lo", {
		description: "The feed window's lo: a cursor at or above it reads from memory",
	}),
	windowEvents: Metric.gauge("projector_feed_window_events", {
		description: "Events in the shared feed window",
	}),
	windowBytes: Metric.gauge("projector_feed_window_bytes", {
		description:
			"Estimated bytes in the shared feed window (FEED_EVENT_OVERHEAD_BYTES + stored size × FEED_BYTES_FACTOR per event)",
	}),
	capacityEvents: Metric.gauge("projector_feed_window_capacity_events", {
		description: "FEED_WINDOW_EVENTS",
	}),
	capacityBytes: Metric.gauge("projector_feed_window_capacity_bytes", {
		description: "FEED_WINDOW_BYTES",
	}),
	fillDuration: Metric.histogram("projector_feed_fill_duration_seconds", {
		boundaries: Metric.exponentialBoundaries({ start: 0.001, factor: 2, count: 14 }),
		description: "One reader fill: query and decode",
	}),
	rowsRead: Metric.counter("projector_feed_rows_read_total", {
		description: "Rows the feed reader read into the window",
	}),
	reads: Metric.counter("projector_feed_reads_total", {
		description: "Takes by source (window, database, empty)",
	}),
	served: Metric.counter("projector_feed_events_served_total", {
		description: "Events handed to consumers, by source: the window's hit ratio",
	}),
	catchUpQueries: Metric.counter("projector_feed_catchup_queries_total", {
		description: "Database reads of consumers behind the window",
	}),
	catchUpWaiting: Metric.gauge("projector_catchup_waiting", {
		description: "Consumers waiting on the catch-up semaphore",
	}),
	consumers: Metric.gauge("projector_feed_consumers", {
		description: "Consumers by mode (window, catching_up, idle)",
	}),
	// No per-consumer lag or mode: the database probe measures lag, the runner's
	// state gauge carries the mode (docs/plans/2026-10-28-metrics-revision.md §2).
	// The freshness SLA's metrics (freshness SLA §1.1), labelled by projector id.
	applyLatency: Metric.histogram("projector_apply_latency_seconds", {
		boundaries: Metric.boundariesFromIterable([
			0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900,
		]),
		description:
			"Apply latency: an event's persisted_at to the commit of the checkpoint that includes it (database clock), one sample per event",
	}),
	applyWithin: Metric.counter("projector_apply_within_requirement_total", {
		description:
			"Events applied within the projector's requirement (after its first catch-up of the tenure)",
	}),
	applyTotal: Metric.counter("projector_apply_total", {
		description: "Events applied (after its first catch-up of the tenure): the SLI's denominator",
	}),
	currentLatency: Metric.gauge("projector_current_latency_seconds", {
		description: "Age of the oldest event of the projector's tags not yet applied; 0 when none",
	}),
	requirement: Metric.gauge("projector_latency_requirement_seconds", {
		description: "The projector's declared latency requirement",
	}),
	slaPaused: Metric.gauge("projector_sla_paused", {
		description: "1 while the projector's SLA is paused (a .version replay)",
	}),
}

// ============================================================================
// The service
// ============================================================================

export type TakeSource = "window" | "database" | "empty"

export interface FeedTake {
	readonly items: ReadonlyArray<FeedItem>
	/** The new cursor: everything of the tags in `(cursor, upTo]` is in `items`. */
	readonly upTo: number
	readonly source: TakeSource
}

export type ConsumerMode = "window" | "catching_up" | "idle"

export const CONSUMER_MODES: ReadonlyArray<ConsumerMode> = ["window", "catching_up", "idle"]

export interface ConsumerView {
	readonly id: string
	readonly mode: ConsumerMode
	readonly cursor: number
}

/** Counters since the feed started (the runner's one-line summary takes deltas). */
export interface FeedStats {
	readonly fills: number
	readonly rowsRead: number
	readonly catchUpQueries: number
	readonly servedFromWindow: number
	readonly servedFromDatabase: number
	readonly takes: Readonly<Record<TakeSource, number>>
}

const emptyStats: FeedStats = {
	fills: 0,
	rowsRead: 0,
	catchUpQueries: 0,
	servedFromWindow: 0,
	servedFromDatabase: 0,
	takes: { window: 0, database: 0, empty: 0 },
}

export class EventFeed extends Context.Service<
	EventFeed,
	{
		readonly config: FeedConfig
		/** The window's `hi`; at or below the safe frontier. */
		readonly position: SubscriptionRef.SubscriptionRef<number>
		readonly window: Effect.Effect<WindowState>
		/** Waits until the position passes `seq`; returns it. */
		readonly awaitAbove: (seq: number) => Effect.Effect<number>
		/**
		 * The consumer's read of `(cursor, upTo]` (`upTo` clamped to the window's
		 * hi): from the window when `lo ≤ cursor`, else from the database.
		 */
		readonly take: (
			consumer: string,
			cursor: number,
			tags: ReadonlySet<string>,
			upTo: number,
			limit: number,
			priority?: Priority
		) => Effect.Effect<FeedTake, PersistedStorageError>
		/**
		 * A consumer's settings: the runner's override for it (`FeedOptions.settingsFor`)
		 * over its projector's declared requirement, over the defaults.
		 */
		readonly settingsFor: (consumer: string, declared: Option.Option<Freshness>) => ConsumerSettings
		readonly consumers: Ref.Ref<HashMap.HashMap<string, ConsumerView>>
		readonly stats: Effect.Effect<FeedStats>
		readonly catchUpWaiting: Effect.Effect<number>
	}
>()("graph-eventstore/EventFeed") {}

/** `readRange` from `query`, for stores without one (memory: tests). */
const readRangeVia =
	(store: Context.Service.Shape<typeof EventStoreReader>) =>
	(options: RangeReadOptions): Effect.Effect<RangeRead, PersistedStorageError> =>
		Effect.gen(function* () {
			const tags = options.tags ?? Object.keys(store.registry.events)
			const filters = Arr.map(tags, (tag) =>
				makeLineageEventFilter(store.registry, tag, { tracesTo: {} })
			)
			const undecodable = yield* Ref.make<ReadonlyArray<UndecodableEvent>>([])
			const events = yield* store
				.query(or(...filters), {
					...sequenceRange({ after: options.after, upTo: options.upTo }),
					onUndecodable: (u) => Ref.update(undecodable, Arr.append(u)),
				})
				.pipe(ownPositions, Effect.flatMap(Stream.runCollect))
			const all = Arr.sort(
				[
					...Arr.map(
						Arr.fromIterable(events),
						(e): RangeItem => ({
							item: e as AnyEvent,
							storedBytes: JSON.stringify(e.payload ?? null).length + 128,
						})
					),
					...Arr.map(
						yield* Ref.get(undecodable),
						(u): RangeItem => ({ item: u, storedBytes: 128 })
					),
				],
				(a: RangeItem, b: RangeItem) =>
					a.item.sequenceNumber < b.item.sequenceNumber
						? -1
						: a.item.sequenceNumber > b.item.sequenceNumber
							? 1
							: 0
			)
			const items = Arr.take(all, options.limit)
			return {
				items,
				complete:
					all.length > options.limit
						? Option.match(Arr.last(items), {
								onNone: () => options.upTo,
								onSome: (last) => last.item.sequenceNumber,
							})
						: options.upTo,
			}
		})

export interface FeedOptions extends Partial<FeedConfig> {
	/**
	 * Where the window starts: the lowest checkpoint of the process's projectors,
	 * so a restart near the head serves them all from memory. Used when it is
	 * within `windowEvents` of the frontier; else the window starts at the frontier.
	 */
	readonly startAt?: Effect.Effect<Option.Option<number>>
	/** The runner's per-consumer overrides by projector id (old builders' requirement, env). */
	readonly settingsFor?: (consumer: string) => Partial<ConsumerSettings>
}

export const make = (
	options: FeedOptions = {}
): Effect.Effect<
	Context.Service.Shape<typeof EventFeed>,
	PersistedStorageError,
	EventStoreReader | Sequenced | Scope.Scope
> =>
	Effect.gen(function* () {
		const { startAt: _startAt, settingsFor: _settingsFor, ...overrides } = options
		const config: FeedConfig = { ...defaultConfig, ...overrides }
		const settingsFor = (
			consumer: string,
			declared: Option.Option<Freshness>
		): ConsumerSettings => ({
			...Option.match(declared, {
				onNone: () => defaultConsumerSettings,
				onSome: settingsOfFreshness,
			}),
			...options.settingsFor?.(consumer),
		})
		const caps: WindowCaps = { events: config.windowEvents, bytes: config.windowBytes }
		const store = yield* EventStoreReader
		const sequenced = yield* Sequenced
		const readRange = sequenced.readRange ?? readRangeVia(store)
		const frontierNow = sequenced.head.current

		const frontier0 = yield* frontierNow
		const startAt = yield* Option.match(Option.fromNullishOr(options.startAt), {
			onNone: () => Effect.succeed(Option.none<number>()),
			onSome: (e) => e,
		})
		const start = Option.match(
			Option.filter(startAt, (s) => s <= frontier0 && frontier0 - s <= config.windowEvents),
			{ onNone: () => frontier0, onSome: (s) => s }
		)

		const windowRef = yield* Ref.make(emptyWindow(start))
		const position = yield* SubscriptionRef.make(start)
		const consumers = yield* Ref.make(HashMap.empty<string, ConsumerView>())
		const statsRef = yield* Ref.make(emptyStats)
		const catchUpReservedTotal = Arr.reduce(config.catchUpReserved, 0, (n, r) => n + r)
		const catchUp = yield* TieredSemaphore.make(
			config.catchUpReserved,
			Math.max(1, config.catchUpConcurrency - catchUpReservedTotal)
		)
		const waitingRef = yield* Ref.make(0)
		const movedAt = yield* Ref.make(yield* Clock.currentTimeMillis)

		yield* Metric.update(metrics.capacityEvents, config.windowEvents)
		yield* Metric.update(metrics.capacityBytes, config.windowBytes)

		const toEntry = (r: RangeItem): Entry => ({
			seq: r.item.sequenceNumber,
			tag: r.item.tag,
			item: r.item as FeedItem,
			bytes: config.eventOverheadBytes + r.storedBytes * config.bytesFactor,
		})

		const publish = (w: WindowState) =>
			Effect.gen(function* () {
				yield* Ref.set(windowRef, w)
				const before = yield* SubscriptionRef.get(position)
				if (w.hi > before) {
					yield* SubscriptionRef.set(position, w.hi)
					yield* Ref.set(movedAt, yield* Clock.currentTimeMillis)
				}
				yield* Metric.update(metrics.position, w.hi)
				yield* Metric.update(metrics.lo, w.lo)
				yield* Metric.update(metrics.windowEvents, w.entries.length)
				yield* Metric.update(metrics.windowBytes, w.bytes)
			})

		/** One fill; true when the frontier is still ahead (the page was full). */
		const fillStep = Effect.gen(function* () {
			const frontier = yield* frontierNow
			const w = yield* Ref.get(windowRef)
			if (frontier <= w.hi) return false
			if (config.windowEvents <= 0) {
				yield* publish(emptyWindow(frontier))
				return false
			}
			// A range longer than the window (a restore) would be read only to be
			// trimmed: start an empty window `windowEvents` below the frontier.
			const base =
				frontier - w.hi > config.windowEvents ? emptyWindow(frontier - config.windowEvents) : w
			const startedAt = yield* Clock.currentTimeMillis
			const read = yield* readRange({ after: base.hi, upTo: frontier, limit: config.fillBatch })
			yield* publish(fill(base, Arr.map(read.items, toEntry), read.complete, caps))
			const elapsed = (yield* Clock.currentTimeMillis) - startedAt
			yield* Metric.update(metrics.fillDuration, elapsed / 1000)
			yield* Metric.update(metrics.rowsRead, read.items.length)
			yield* Ref.update(statsRef, (s) => ({
				...s,
				fills: s.fills + 1,
				rowsRead: s.rowsRead + read.items.length,
			}))
			return read.complete < frontier
		}).pipe(
			Effect.withSpan("feed.fill", { attributes: { "feed.window_events": config.windowEvents } })
		)

		// A head that cannot hear appends emits once: the wait then lasts the
		// poll interval.
		const awaitFrontierAbove = (hi: number) =>
			Stream.concat(sequenced.head.changes, Stream.never).pipe(
				Stream.filter((f) => f > hi),
				Stream.runHead,
				Effect.timeout(config.pollInterval),
				Effect.ignore
			)

		const reader = fillStep.pipe(
			Effect.flatMap((more) =>
				more ? Effect.void : Effect.flatMap(Ref.get(windowRef), (w) => awaitFrontierAbove(w.hi))
			),
			Effect.catchCause((cause) =>
				Effect.logWarning("feed: the reader's fill failed; retrying in 1 s", cause).pipe(
					Effect.andThen(Effect.sleep("1 second"))
				)
			),
			Effect.forever
		)
		yield* Effect.forkScoped(reader)

		// The stall watchdog, on the position (§5.3): one warning per period.
		const stallMs = Duration.toMillis(Duration.fromInputUnsafe(config.stallWarnAfter))
		yield* Effect.forkScoped(
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const at = yield* Ref.get(movedAt)
				const pos = yield* SubscriptionRef.get(position)
				const head = yield* sequenced.head.current.pipe(Effect.orElseSucceed(() => pos))
				if (now - at > stallMs && head > pos) {
					yield* Effect.logWarning(
						`feed: the position has not advanced for ${Math.round((now - at) / 1000)}s while the store moved on (position ${pos}, head ${head})`
					)
				}
			}).pipe(Effect.delay(Duration.millis(Math.max(1_000, stallMs / 4))), Effect.forever)
		)

		const awaitAbove = (seq: number) =>
			SubscriptionRef.changes(position).pipe(
				Stream.filter((p) => p > seq),
				Stream.runHead,
				Effect.map(Option.getOrElse(() => seq))
			)

		const fromDatabase = (
			cursor: number,
			tags: ReadonlySet<string>,
			upTo: number,
			limit: number,
			priority: Priority
		) =>
			Effect.gen(function* () {
				const acquired = yield* Ref.make(false)
				yield* Ref.update(waitingRef, (n) => n + 1)
				yield* Metric.update(metrics.catchUpWaiting, yield* Ref.get(waitingRef))
				const settleWaiting = Effect.flatMap(Ref.getAndSet(acquired, true), (was) =>
					was
						? Effect.void
						: Effect.flatMap(
								Ref.updateAndGet(waitingRef, (n) => n - 1),
								(n) => Metric.update(metrics.catchUpWaiting, n)
							)
				)
				return yield* catchUp
					.withPermit(
						priority,
						settleWaiting.pipe(
							Effect.andThen(
								readRange({ after: cursor, upTo, tags: Arr.fromIterable(tags), limit })
							)
						)
					)
					.pipe(Effect.ensuring(settleWaiting))
			})

		const take = (
			consumer: string,
			cursor: number,
			tags: ReadonlySet<string>,
			requested: number,
			limit: number,
			priority: Priority = 2
		): Effect.Effect<FeedTake, PersistedStorageError> =>
			Effect.gen(function* () {
				const w = yield* Ref.get(windowRef)
				const upTo = Math.min(requested, w.hi)
				const result: FeedTake =
					upTo <= cursor
						? { items: [], upTo: cursor, source: "empty" }
						: w.lo <= cursor
							? { ...takeFromWindow(w, cursor, upTo, tags, limit), source: "window" }
							: yield* Effect.map(
									// Only database takes are traced: window takes happen on every
									// position move for every consumer.
									fromDatabase(cursor, tags, upTo, limit, priority).pipe(
										Effect.withSpan("feed.take", {
											attributes: {
												"projector.id": consumer,
												"feed.source": "database",
												"feed.cursor": cursor,
												"feed.up_to": upTo,
											},
										})
									),
									(read): FeedTake => ({
										items: Arr.map(read.items, (r) => r.item as FeedItem),
										upTo: read.complete,
										source: "database",
									})
								)
				yield* Metric.update(Metric.withAttributes(metrics.reads, { source: result.source }), 1)
				yield* Effect.when(
					Metric.update(
						Metric.withAttributes(metrics.served, { source: result.source }),
						result.items.length
					),
					Effect.sync(() => result.items.length > 0)
				)
				yield* Effect.when(
					Metric.update(metrics.catchUpQueries, 1),
					Effect.sync(() => result.source === "database")
				)
				yield* Ref.update(statsRef, (s) => ({
					...s,
					catchUpQueries: s.catchUpQueries + (result.source === "database" ? 1 : 0),
					servedFromWindow:
						s.servedFromWindow + (result.source === "window" ? result.items.length : 0),
					servedFromDatabase:
						s.servedFromDatabase + (result.source === "database" ? result.items.length : 0),
					takes: { ...s.takes, [result.source]: s.takes[result.source] + 1 },
				}))
				return result
			})

		yield* Effect.logInfo(
			`feed: started at ${start} (frontier ${frontier0}; window ${config.windowEvents} events / ${Math.round(config.windowBytes / 1024 / 1024)} MB, catch-up ${config.catchUpConcurrency})`
		)

		return {
			config,
			position,
			window: Ref.get(windowRef),
			awaitAbove,
			take,
			settingsFor,
			consumers,
			stats: Ref.get(statsRef),
			catchUpWaiting: Ref.get(waitingRef),
		}
	})

/** The process's feed, over the `EventStoreReader` in context. */
export const layer = (
	options: FeedOptions = {}
): Layer.Layer<EventFeed, PersistedStorageError, EventStoreReader | Sequenced> =>
	Layer.effect(EventFeed, make(options))
