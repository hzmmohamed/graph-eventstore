/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Array as Arr, Cause, Effect, Stream, SubscriptionRef } from "effect"
import { Sequenced } from "./StoreCapabilities.js"
import type { Chunk, Duration, Scope } from "effect"

import { or } from "./Filter.js"
import { EventStoreReader } from "./EventStore.js"
import type { PersistedStorageError } from "./StoreErrors.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LiveEventNode } from "./GraphNode.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import type { Position } from "./Position.js"

// ─── Live strategy ──────────────────────────────────────────────────────────

export type LiveStrategy =
	| { readonly mode: "subscribe" }
	| { readonly mode: "poll"; readonly interval: Duration.Input }
	/**
	 * Follow newly held events (any runtime; never rewrites). The only mode for
	 * the KV store.
	 *
	 * A fold projector (`build()`) folds each arrival into its current state:
	 * the cost of an arrival does not grow with the store. That is sound
	 * because handlers are idempotent (delivery is at-least-once) and do not
	 * depend on delivery order, except the causal order backlinks guarantee.
	 * Opaque projections (`buildStream`, `executeLiveProjection`) cannot fold,
	 * so they re-run once per burst of arrivals.
	 */
	| {
			readonly mode: "changes"
			/**
			 * Coalesce bursts — a chain append delivers one event per node.
			 * Default 100ms.
			 */
			readonly debounce?: Duration.Input
	  }

// ─── Built projector ────────────────────────────────────────────────────────

export interface BuiltInMemoryProjector<A> {
	/** One-shot: query all matching events, transform, return result. */
	readonly execute: Effect.Effect<A, never, EventStoreReader>

	/**
	 * Long-running: replay history then tail for updates.
	 * Returns a SubscriptionRef that holds the latest projected state.
	 *
	 * - `{ mode: "subscribe" }` — uses EventStoreReader.subscribe (Postgres only)
	 * - `{ mode: "poll", interval }` — polls head.current (works everywhere)
	 * - `{ mode: "changes" }` — follow newly held events (any runtime; never
	 *   rewrites). Fold projectors fold each arrival in; opaque ones re-run.
	 *   The only mode for the KV store.
	 *
	 * Caller controls lifetime via Scope.
	 */
	readonly executeLive: (
		strategy: LiveStrategy
	) => Effect.Effect<
		SubscriptionRef.SubscriptionRef<A>,
		PersistedStorageError,
		EventStoreReader | Sequenced | Scope.Scope
	>
}

// ─── Internal types ─────────────────────────────────────────────────────────

type FoldHandler<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string, A> = (
	state: A,
	event: LiveEventNode<Reg, Tag>
) => Effect.Effect<A, never, EventStoreReader>

type ErasedFoldHandler<A> = (
	state: A,
	event: LiveEventNode<SealedEventRegistry, string>
) => Effect.Effect<A, never, EventStoreReader>

type HandlersMap<
	Reg extends SealedEventRegistry,
	Tags extends readonly (keyof Reg["events"] & string)[],
	A,
> = {
	[Tag in Tags[number]]?: FoldHandler<Reg, Tag, A>
}

interface BuilderConfig<
	Reg extends SealedEventRegistry,
	Tags extends readonly (keyof Reg["events"] & string)[],
	A,
> {
	readonly registry: Reg
	readonly eventTags: Tags
	/** Fold the events after this position (exclusive); undefined: from the beginning. */
	readonly startFrom: Effect.Effect<Position | undefined, never, EventStoreReader>
	readonly initialState: () => A
	readonly handlers: HandlersMap<Reg, Tags, A>
	/** Ancestors every event must trace to, by tag. Empty = the whole store. */
	readonly tracesTo: Readonly<Record<string, ReadonlyArray<string>>>
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const eraseHandlers = <A>(
	handlers: Record<string, unknown>
): Record<string, ErasedFoldHandler<A>> => handlers as Record<string, ErasedFoldHandler<A>>

const lineageFilters = <Reg extends SealedEventRegistry>(config: {
	readonly registry: Reg
	readonly eventTags: ReadonlyArray<keyof Reg["events"] & string>
	readonly tracesTo: Readonly<Record<string, ReadonlyArray<string>>>
}) =>
	config.eventTags.map((tag) =>
		makeLineageEventFilter(config.registry, tag, {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- per-tag lineage records are checked at the call site
			tracesTo: config.tracesTo as any,
		})
	)

// ─── Builder ────────────────────────────────────────────────────────────────

export class InMemoryProjectorBuilder<
	Reg extends SealedEventRegistry,
	Tags extends readonly (keyof Reg["events"] & string)[] = readonly [],
	A = never,
	HasTags extends boolean = false,
	HasState extends boolean = false,
> {
	private constructor(private readonly config: BuilderConfig<Reg, Tags, A>) {}

	static for<Reg extends SealedEventRegistry>(
		registry: Reg
	): InMemoryProjectorBuilder<Reg, [], never, false, false> {
		return new InMemoryProjectorBuilder({
			registry,
			eventTags: [],
			startFrom: Effect.succeed(undefined),
			initialState: () => undefined as never,
			handlers: {},
			tracesTo: {},
		})
	}

	events<const NewTags extends readonly (keyof Reg["events"] & string)[]>(
		tags: NewTags
	): InMemoryProjectorBuilder<Reg, NewTags, A, true, HasState> {
		return new InMemoryProjectorBuilder({
			...this.config,
			eventTags: tags,
			handlers: {} as HandlersMap<Reg, NewTags, A>,
		})
	}

	/** Fold only the events after a position the store issued (exclusive). */
	startFrom(
		effect: Effect.Effect<Position | undefined, never, EventStoreReader>
	): InMemoryProjectorBuilder<Reg, Tags, A, HasTags, HasState> {
		return new InMemoryProjectorBuilder({ ...this.config, startFrom: effect })
	}

	withInitialState<B>(fn: () => B): InMemoryProjectorBuilder<Reg, Tags, B, HasTags, true> {
		const { registry, eventTags, startFrom, tracesTo } = this.config
		return new InMemoryProjectorBuilder<Reg, Tags, B, HasTags, true>({
			registry,
			eventTags,
			startFrom,
			tracesTo,
			initialState: fn,
			handlers: {} as HandlersMap<Reg, Tags, B>,
		})
	}

	/**
	 * Only events that trace to these ancestors, by tag: a per-survey
	 * projection reads and follows its own lineage, not every event of its
	 * tags in the store.
	 */
	tracesTo(
		tracesTo: Readonly<Record<string, ReadonlyArray<string>>>
	): InMemoryProjectorBuilder<Reg, Tags, A, HasTags, HasState> {
		return new InMemoryProjectorBuilder({ ...this.config, tracesTo })
	}

	handle<Tag extends Tags[number]>(
		tag: Tag,
		handler: FoldHandler<Reg, Tag, A>
	): InMemoryProjectorBuilder<Reg, Tags, A, HasTags, HasState> {
		return new InMemoryProjectorBuilder({
			...this.config,
			handlers: { ...this.config.handlers, [tag]: handler },
		})
	}

	/**
	 * Terminal: fold mode.
	 * Requires `.events()` and `.withInitialState()` to have been called.
	 * Folds events one-by-one using registered `.handle()` callbacks.
	 */
	build(
		this: HasTags extends true ? (HasState extends true ? this : never) : never
	): BuiltInMemoryProjector<A> {
		const config = this.config
		const handlers = eraseHandlers<A>(config.handlers as Record<string, unknown>)
		const filters = lineageFilters(config)

		const foldEvent = (
			state: A,
			event: LiveEventNode<SealedEventRegistry, string>
		): Effect.Effect<A, never, EventStoreReader> => {
			const handler = handlers[event.tag]
			return handler ? handler(state, event) : Effect.succeed(state)
		}

		const execute = Effect.gen(function* () {
			const store = yield* EventStoreReader
			const from = yield* config.startFrom
			const stream = yield* store.query(or(...filters), from === undefined ? {} : { from })
			const events = yield* Stream.runCollect(stream).pipe(Effect.map(Arr.fromIterable))
			return yield* Effect.reduce(events, config.initialState, foldEvent)
		}).pipe(Effect.orDie)

		return {
			execute,
			executeLive: (strategy) =>
				strategy.mode === "changes"
					? foldLive(execute, foldEvent, filters, strategy.debounce)
					: makeExecuteLive(execute, config.startFrom, filters, strategy),
		}
	}

	/**
	 * Terminal: stream mode.
	 * Requires `.events()` to have been called.
	 * Passes the typed event stream to the handler — caller does all transformation.
	 */
	buildStream<B>(
		this: HasTags extends true ? this : never,
		handler: (
			stream: Stream.Stream<LiveEventNode<Reg, Tags[number]>, PersistedStorageError>
		) => Effect.Effect<B, never, EventStoreReader>
	): BuiltInMemoryProjector<B> {
		const config = this.config
		const filters = lineageFilters(config)

		const execute = Effect.gen(function* () {
			const store = yield* EventStoreReader
			const from = yield* config.startFrom
			const stream = yield* store.query(or(...filters), from === undefined ? {} : { from })
			return yield* handler(
				stream as unknown as Stream.Stream<LiveEventNode<Reg, Tags[number]>, PersistedStorageError>
			)
		}).pipe(Effect.orDie)

		return {
			execute,
			executeLive: (strategy) => makeExecuteLive(execute, config.startFrom, filters, strategy),
		}
	}
}

// ─── Incremental live fold ──────────────────────────────────────────────────

/**
 * Fold arrivals into the current state: history once, then each arrival.
 *
 * Attaches BEFORE reading history, so an event written in between is folded
 * twice rather than missed. Idempotent handlers absorb the repeat; that is the
 * at-least-once contract every projector already honours.
 */
const foldLive = <A>(
	execute: Effect.Effect<A, never, EventStoreReader>,
	foldEvent: (
		state: A,
		event: LiveEventNode<SealedEventRegistry, string>
	) => Effect.Effect<A, never, EventStoreReader>,
	filters: ReturnType<typeof makeLineageEventFilter>[],
	window: Duration.Input | undefined
): Effect.Effect<
	SubscriptionRef.SubscriptionRef<A>,
	PersistedStorageError,
	EventStoreReader | Sequenced | Scope.Scope
> =>
	Effect.gen(function* () {
		const store = yield* EventStoreReader
		const arrivals = yield* store.subscribe(or(...filters), { from: "now" })
		const ref = yield* SubscriptionRef.make(yield* execute)
		const label = filters.map((f) => f.eventTag).join(",") || "unlabelled projection"

		// One batch per burst, one ref write per batch. A failed batch keeps the
		// previous state and the subscription; the next arrival folds on top.
		const foldBatch = (batch: ReadonlyArray<{ readonly event: unknown }>) =>
			SubscriptionRef.get(ref).pipe(
				Effect.flatMap((state) =>
					Effect.reduce(
						batch,
						() => state,
						(acc, delivered) =>
							foldEvent(acc, delivered.event as LiveEventNode<SealedEventRegistry, string>)
					)
				),
				Effect.flatMap((next) => SubscriptionRef.set(ref, next)),
				Effect.catchCause((cause) =>
					Effect.logError(`live projection fold failed — subscription kept open`).pipe(
						Effect.annotateLogs({
							projection: label,
							cause: Cause.pretty(cause),
						})
					)
				)
			)

		yield* Stream.runForEach(
			arrivals.pipe(Stream.groupedWithin(256, window ?? "100 millis")),
			foldBatch
		).pipe(
			Effect.tapCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.void
					: Effect.logError(`live projection subscription ended — updates have STOPPED`).pipe(
							Effect.annotateLogs({
								projection: label,
								cause: Cause.pretty(cause),
							})
						)
			),
			Effect.forkScoped
		)

		return ref
	})

// ─── Shared executeLive implementation ──────────────────────────────────────

const makeExecuteLive = <A, R = EventStoreReader>(
	execute: Effect.Effect<A, never, R>,
	_startFrom: Effect.Effect<Position | undefined, never, EventStoreReader>,
	filters: ReturnType<typeof makeLineageEventFilter>[],
	strategy: LiveStrategy
): Effect.Effect<
	SubscriptionRef.SubscriptionRef<A>,
	PersistedStorageError,
	R | EventStoreReader | Sequenced | Scope.Scope
> =>
	Effect.gen(function* () {
		const store = yield* EventStoreReader
		const sequenced = yield* Sequenced
		const initialValue = yield* execute
		const ref = yield* SubscriptionRef.make(initialValue)

		// Which projection a log line belongs to. Without it, a dead fold is
		// anonymous and you cannot tell which screen stopped updating.
		const label = filters.map((f) => f.eventTag).join(",") || "unlabelled projection"

		/**
		 * One re-projection, which cannot take the subscription with it.
		 *
		 * `execute` is typed `E = never`, so it cannot *fail* — but every
		 * projector built here ends in `Effect.orDie`, so a store query or
		 * decode error arrives as a DEFECT, and a defect terminates the fiber
		 * just as surely. Unsupervised (as this was), that killed liveness
		 * permanently: the SubscriptionRef stopped being written, the last
		 * value stayed on screen, nothing was logged, and no later notification
		 * was ever processed. Commands kept working, so the app looked frozen
		 * rather than broken, and only a remount — which builds a new
		 * subscription — appeared to fix it.
		 *
		 * The failure unit is one fold, not the subscription. Catching here
		 * leaves the ref on its previous value and keeps the loop alive, so
		 * the next notification simply tries again. Retries are therefore
		 * driven by real writes rather than a timer, which is why this needs no
		 * backoff: a permanently-failing fold logs once per write instead of
		 * spinning.
		 */
		const refold = execute.pipe(
			Effect.flatMap((value) => SubscriptionRef.set(ref, value)),
			Effect.catchCause((cause) =>
				Effect.logError(`live projection fold failed — subscription kept open`).pipe(
					Effect.annotateLogs({
						projection: label,
						cause: Cause.pretty(cause),
					})
				)
			)
		)

		/**
		 * Fork a live loop such that its death is audible.
		 *
		 * Interruption is excluded deliberately: scope close on unmount
		 * interrupts these fibers by design, and logging that as an error would
		 * mean every navigation produced a spurious error line.
		 */
		const forkSupervised = <X, E2, R2>(loop: Effect.Effect<X, E2, R2>) =>
			loop.pipe(
				Effect.tapCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError(`live projection subscription ended — updates have STOPPED`).pipe(
								Effect.annotateLogs({
									projection: label,
									cause: Cause.pretty(cause),
								})
							)
				),
				Effect.forkScoped
			)

		if (strategy.mode === "poll") {
			let lastSeenSeq = yield* sequenced.head.current

			yield* Effect.forever(
				Effect.gen(function* () {
					yield* Effect.sleep(strategy.interval)
					const currentSeq = yield* sequenced.head.current
					if (currentSeq <= lastSeenSeq) return
					yield* refold
					lastSeenSeq = currentSeq
					// A poll tick that cannot read the sequence number must not end
					// the loop — the next tick may well succeed.
				}).pipe(
					Effect.catchCause((cause) =>
						Effect.logError(`live projection poll tick failed`).pipe(
							Effect.annotateLogs({
								projection: label,
								cause: Cause.pretty(cause),
							})
						)
					)
				)
			).pipe(forkSupervised)
		} else if (strategy.mode === "changes") {
			// One refold per ARRIVAL: new events from any runtime, never rewrites.
			// Every tag, not just this projector's, because handlers may read other
			// events through the store, and the old signal covered every write.
			const everyTag = Object.keys(store.registry.events).map((tag) =>
				makeLineageEventFilter(store.registry, tag)
			)
			// Attach before the refold below, so a write landing between the
			// initial fold and here is still seen.
			const arrivals = yield* store.subscribe(or(...everyTag), { from: "now" })
			yield* SubscriptionRef.set(ref, yield* execute)
			yield* Stream.runForEach(
				arrivals.pipe(Stream.debounce(strategy.debounce ?? "100 millis")),
				() => refold
			).pipe(forkSupervised)
		} else {
			// subscribe mode — use Sequenced.head.changes
			const seqStream = sequenced.head.changes
			// Skip the first (current) sequence number — we already have initial state
			const tail = seqStream.pipe(Stream.drop(1))

			yield* Stream.runForEach(tail, () => refold).pipe(forkSupervised)
		}

		return ref
	})

// ─── Public API ─────────────────────────────────────────────────────────────

export const InMemoryProjector = {
	for: InMemoryProjectorBuilder.for,
}

/**
 * Lift ANY one-shot projection Effect into a live SubscriptionRef, using the
 * same strategies as {@link InMemoryProjector}'s `executeLive`.
 *
 * For lineage-scoped projections (direct `query` + `tracesTo` filters,
 * e.g. a per-survey phase fold) that cannot be InMemoryProjector instances but
 * must still re-fold on every store write. Without this, such projections end
 * up refreshed only through UI-side channels (fn reactivity keys), which cover
 * exactly the writes made through that channel and nothing else — not another
 * JS runtime, not replication, not a second command path.
 */
export const executeLiveProjection = <A, R = EventStoreReader>(
	execute: Effect.Effect<A, never, R>,
	strategy: LiveStrategy
) => makeExecuteLive(execute, Effect.succeed(undefined), [], strategy)
