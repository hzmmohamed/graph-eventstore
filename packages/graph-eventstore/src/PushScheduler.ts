/**
 * PushScheduler — which pending work goes next, and why.
 *
 * The worker this feeds used to embody a single assumption: flush everything,
 * as soon as possible, forever. That is wrong for a field app on a metered
 * phone. An FR finishing a survey at a terminal cares that *this* survey is
 * safe; last week's backlog draining first is not neutral, it actively delays
 * the thing they are waiting on.
 *
 * So push becomes **intentional**, closer to ODK: the FR has agency over when
 * bandwidth is spent, and a legible answer to "is my work safe?". The scheduler
 * is where that intent is expressed — a fixed three-rung ladder:
 *
 * | | Tier | Kind | User control |
 * |---|---|---|---|
 * | 2 | standing scopes — active survey, live location (`since`-windowed) | standing | per-tier setting |
 * | 1 | "sync this survey now" | one-shot, preempts | it *is* the user |
 * | 0 | the residual — everything still pending | standing | only the *window* |
 *
 * ## The residual is constructed, not configured
 *
 * {@link make} builds the bottom rung itself and there is no way to remove it.
 * Without it, any event outside every declared scope never uploads — the single
 * most data-loss-shaped thing in the push design, so it is structurally
 * impossible to omit rather than merely defaulted on.
 *
 * What the `backlogInBackground` setting moves is the residual's *window*, not
 * its existence:
 *
 * - on  → `all` — drain the backlog whenever there is a connection
 * - off → `olderThan(deadline)` — the floor: *"work older than N hours uploads
 *         whenever there is a connection, even with background sync off."*
 *
 * That promise is statable without caveats precisely because the off position
 * narrows the window instead of closing the tier.
 *
 * ## Preemption is free
 *
 * Retry here is idempotent re-discovery: a rejected chain is still
 * `is_synced = 0`, so the next pass finds it again. There is no in-flight state
 * to cancel. The worker asks {@link PushSchedulerService.nextBatch} once per
 * iteration, so a live event produced mid-backlog-drain waits at most one
 * submit. **Batch size is therefore a latency knob, not a throughput one** —
 * small batches with frequent re-arbitration, the opposite of the usual
 * instinct.
 *
 * @module
 */
import { Context, DateTime, Duration, Effect, Layer, Match, Option, Ref, Stream } from "effect"

import { EventStore } from "./GraphEventStoreClient.js"
import * as ReplicationStream from "./ReplicationStream.js"

import type { EventChain } from "./EventChain.js"
import type { ChainBounds, PendingChainsOptions } from "./PendingChains.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { PersistedStorageError } from "./GraphEventStoreClient.js"
import type { ReplicationStreamDescriptor } from "./ReplicationStream.js"

// ============================================================================
// Settings
// ============================================================================

/**
 * Per-tier, because "stay online but conserve data" needs exactly this
 * granularity — one global toggle cannot express it.
 *
 * There is deliberately no setting for the deadline floor.
 */
export interface PushSettings {
	/** Upload the survey currently being recorded as it happens. */
	readonly activeSurvey: boolean
	/** Upload GPS fixes from the live window as they arrive. */
	readonly liveLocation: boolean
	/** Drain older work in the background rather than waiting for the floor. */
	readonly backlogInBackground: boolean
}

export const defaultPushSettings: PushSettings = {
	activeSurvey: true,
	liveLocation: true,
	backlogInBackground: true,
}

export interface PushSchedulerConfig {
	/**
	 * How old pending work may get before it uploads regardless of settings.
	 *
	 * Measured on `occurredAt`, which is in the hash preimage and therefore a
	 * stable axis — unlike `persistedAt`. It is NTP-derived on device, so a
	 * broken clock can land events outside every window; they still leave via
	 * the residual with `backlogInBackground` on, which is one more reason the
	 * residual is structural.
	 */
	readonly deadline: Duration.Duration
}

export const defaultPushSchedulerConfig: PushSchedulerConfig = {
	deadline: Duration.hours(4),
}

// ============================================================================
// Tiers
// ============================================================================

/** Which rung a batch came from — for logs and the sync screen. */
export type PushTier = "requested" | "standing" | "residual"

/**
 * The time window a tier applies on top of its lineage selector.
 *
 * Time is a push *selector*, never part of a scope: a scope must be closed
 * under ancestors, and `occurredAt > T` is not (an event at T+1 routinely
 * backlinks one at T−5h). It is safe here only because the unsynced-ancestor
 * closure in `getPendingChains` repairs whatever the selector cuts.
 */
export type PushWindow =
	| { readonly _tag: "all" }
	/** Recent work only — older events demote to the residual automatically. */
	| { readonly _tag: "since"; readonly age: Duration.Duration }
	/** Old work only — the deadline floor. */
	| { readonly _tag: "olderThan"; readonly age: Duration.Duration }
	/**
	 * A fixed span — the one window that is absolute rather than relative.
	 *
	 * `since`/`olderThan` are re-evaluated on every arbitration and mean
	 * something different each time; `between` is pinned at construction. They
	 * are different in kind, which is why this is a variant rather than a
	 * reinterpretation of the other two.
	 *
	 * Exists for a unit of work with a *span*: a survey's GPS trail cannot be
	 * reached by lineage (a fix backlinks the login, not the survey), so the
	 * only thing that identifies "this survey's trail" is when it happened.
	 */
	| {
			readonly _tag: "between"
			readonly from: DateTime.Utc
			readonly to: DateTime.Utc
	  }

export const allWindow: PushWindow = { _tag: "all" }
export const since = (age: Duration.Duration): PushWindow => ({
	_tag: "since",
	age,
})
export const olderThan = (age: Duration.Duration): PushWindow => ({
	_tag: "olderThan",
	age,
})
export const between = (from: DateTime.Utc, to: DateTime.Utc): PushWindow => ({
	_tag: "between",
	from,
	to,
})

/**
 * A descriptor paired with the window it applies through.
 *
 * The unit the scheduler and the sync surfaces both work with. A descriptor
 * stays lineage-only — that is what keeps it a down-set, and therefore safe to
 * *pull* — so anything time-shaped attaches here instead.
 */
export interface PushSelector {
	readonly descriptor: ReplicationStreamDescriptor
	readonly window: PushWindow
}

/**
 * A standing scope on rung 2 — pushed continuously while its setting is on.
 *
 * `kind` names the setting that gates it rather than carrying a boolean,
 * because the setting is user state that outlives any particular descriptor:
 * the active survey changes several times a shift, the preference does not.
 */
export interface StandingScope {
	readonly descriptor: ReplicationStreamDescriptor
	readonly kind: "activeSurvey" | "liveLocation"
	/**
	 * High-volume continuous scopes (live location) want "the last 15 minutes";
	 * everything older is backlog, not live. Omit for scopes that should push
	 * in full.
	 */
	readonly window?: PushWindow
}

/** What the worker submits, plus where it came from. */
export interface PushBatch {
	readonly tier: PushTier
	/** `name@keyprefix` of the descriptor that selected it. */
	readonly source: string
	readonly chains: ReadonlyArray<EventChain>
}

// ============================================================================
// Service
// ============================================================================

export interface PushSchedulerService {
	/**
	 * Replace the rung-2 scopes. Called when the active survey changes — the
	 * ladder is state, not configuration, so this is the normal path.
	 */
	readonly setStanding: (scopes: ReadonlyArray<StandingScope>) => Effect.Effect<void>

	/**
	 * "Sync this survey now." Preempts the standing rungs until the scope has
	 * nothing pending, then retires itself.
	 */
	readonly requestSync: (descriptor: ReplicationStreamDescriptor) => Effect.Effect<void>

	readonly updateSettings: (partial: Partial<PushSettings>) => Effect.Effect<void>

	readonly getSettings: Effect.Effect<PushSettings>

	/** Scopes with an outstanding one-shot request, for the sync screen. */
	readonly getRequested: Effect.Effect<ReadonlyArray<ReplicationStreamDescriptor>>

	/**
	 * The next batch to submit, or `None` when nothing anywhere is eligible.
	 *
	 * Re-arbitrates from scratch every call — that is what makes preemption
	 * cost at most one submit.
	 */
	readonly nextBatch: (
		limit: number,
		/** Event budget, on top of the chain count — see {@link PendingChainsOptions}. */
		maxEvents?: number
	) => Effect.Effect<Option.Option<PushBatch>, PersistedStorageError>

	/**
	 * Pending chains in a scope — the input to `settled | syncing` on the sync
	 * screen. Closed over unsynced ancestors like any other selection, so this
	 * counts what would actually be sent, not what the selector names.
	 */
	readonly pendingChains: (
		descriptor: ReplicationStreamDescriptor
	) => Effect.Effect<ReadonlyArray<EventChain>, PersistedStorageError>
}

export class PushScheduler extends Context.Service<PushScheduler, PushSchedulerService>()(
	"@graph-eventstore/PushScheduler"
) {}

// ============================================================================
// Implementation
// ============================================================================

/**
 * The bottom rung. Empty seeds = no selector = every pending event, which is
 * also why its closure step is a no-op: nothing was excluded for the closure to
 * repair.
 */
export const allPending = ReplicationStream.constant("allPending", [])

/**
 * Seeds are wire-shaped (unbranded ids) while the store's selector is the typed
 * `LineageEventFilter`. They are the same structure — the brand exists to stop
 * an id of the wrong tag being written by hand, and these came out of a
 * descriptor that was already built from typed filters.
 *
 * Note the store matches on tag and lineage only, ignoring `payloadPredicate`.
 * For push that is safe in the direction that matters: a predicate-seeded scope
 * *over-selects*, and over-selecting only means some extra work is prioritised
 * alongside it. It can never drop an event — the residual has it regardless.
 */
const asSelector = (
	descriptor: ReplicationStreamDescriptor
): ReadonlyArray<LineageEventFilter<SealedEventRegistry>> =>
	descriptor.seeds as unknown as ReadonlyArray<LineageEventFilter<SealedEventRegistry>>

/**
 * A chain is in a `since` window if **any** of its events is recent — a live
 * chain that reaches back to an old ancestor is still live work. It is past an
 * `olderThan` deadline if its **earliest** event is, which is what makes the
 * floor's promise about the age of the oldest thing you are still holding.
 */
const inWindow = (window: PushWindow, now: number, bounds: ChainBounds): boolean =>
	Match.value(window).pipe(
		Match.tag("all", () => true),
		Match.tag("since", (w) => bounds.last >= now - Duration.toMillis(w.age)),
		Match.tag("olderThan", (w) => bounds.first <= now - Duration.toMillis(w.age)),
		// Any event inside the span, for the same reason `since` uses `last`: a
		// chain that reaches back to an older ancestor is still this span's work.
		Match.tag("between", (w) => {
			return (
				bounds.last >= DateTime.toEpochMillis(w.from) &&
				bounds.first <= DateTime.toEpochMillis(w.to)
			)
		}),
		Match.exhaustive
	)

/** One rung, flattened: what to select, through which window, at which tier. */
interface Candidate {
	readonly tier: PushTier
	readonly descriptor: ReplicationStreamDescriptor
	readonly window: PushWindow
}

export const make = (
	deviceId: string,
	config: PushSchedulerConfig = defaultPushSchedulerConfig
): Effect.Effect<PushSchedulerService, never, EventStore> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const settingsRef = yield* Ref.make(defaultPushSettings)
		const standingRef = yield* Ref.make<ReadonlyArray<StandingScope>>([])
		const requestedRef = yield* Ref.make<ReadonlyArray<ReplicationStreamDescriptor>>([])

		const select = (descriptor: ReplicationStreamDescriptor, options?: PendingChainsOptions) =>
			store.getPendingChains(
				deviceId,
				ReplicationStream.isUnfiltered(descriptor) ? undefined : asSelector(descriptor),
				options
			)

		/**
		 * The ladder, top rung first. Built fresh per call — the standing scopes
		 * and the settings both move underneath us, and re-reading is cheaper
		 * than invalidating.
		 */
		const ladder = Effect.gen(function* () {
			const settings = yield* Ref.get(settingsRef)
			const standing = yield* Ref.get(standingRef)
			const requested = yield* Ref.get(requestedRef)

			const enabled = (kind: StandingScope["kind"]) =>
				kind === "activeSurvey" ? settings.activeSurvey : settings.liveLocation

			return [
				...requested.map(
					(descriptor): Candidate => ({
						tier: "requested",
						descriptor,
						window: allWindow,
					})
				),
				...standing
					.filter((s) => enabled(s.kind))
					.map(
						(s): Candidate => ({
							tier: "standing",
							descriptor: s.descriptor,
							window: s.window ?? allWindow,
						})
					),
				{
					tier: "residual" as const,
					descriptor: allPending,
					window: settings.backlogInBackground ? allWindow : olderThan(config.deadline),
				},
			]
		})

		const nextBatch = (limit: number, maxEvents?: number) =>
			Effect.gen(function* () {
				const candidates = yield* ladder
				const now = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis))

				/**
				 * `Stream.runHead` is pull-based, so rungs below the first
				 * productive one are never selected against — the arbitration
				 * costs one store query in the common case, not one per rung.
				 */
				return yield* Stream.fromIterable(candidates).pipe(
					Stream.mapEffect((candidate) =>
						// Window and budget go INTO the selection: the store stops once
						// the batch is full instead of materialising the whole backlog
						// for us to slice ten chains off.
						select(candidate.descriptor, {
							admit: (bounds) => inWindow(candidate.window, now, bounds),
							maxChains: limit,
							maxEvents,
						}).pipe(
							Effect.tap((chains) =>
								// A one-shot request with nothing left has done its job.
								// Retiring it here rather than on a timer is what keeps
								// "sync this survey" a request and not a mode.
								candidate.tier === "requested" && chains.length === 0
									? Ref.update(requestedRef, (rs) =>
											rs.filter((r) => r.key !== candidate.descriptor.key)
										)
									: Effect.void
							),
							Effect.map(
								(chains): PushBatch => ({
									tier: candidate.tier,
									source: candidate.descriptor.toString(),
									chains,
								})
							)
						)
					),
					Stream.filter((batch) => batch.chains.length > 0),
					Stream.runHead
				)
			})

		return {
			setStanding: (scopes) => Ref.set(standingRef, scopes),

			requestSync: (descriptor) =>
				Ref.update(requestedRef, (rs) =>
					rs.some((r) => r.key === descriptor.key) ? rs : [...rs, descriptor]
				),

			updateSettings: (partial) =>
				Ref.update(settingsRef, (current) => ({ ...current, ...partial })),

			getSettings: Ref.get(settingsRef),

			getRequested: Ref.get(requestedRef),

			nextBatch,

			pendingChains: (descriptor) => select(descriptor),
		}
	})

export const PushSchedulerLive = (
	deviceId: string,
	config: PushSchedulerConfig = defaultPushSchedulerConfig
): Layer.Layer<PushScheduler, never, EventStore> =>
	Layer.effect(PushScheduler, make(deviceId, config))
