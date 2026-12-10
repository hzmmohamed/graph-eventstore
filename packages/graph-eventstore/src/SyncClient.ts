/**
 * The outbound side of sync: the transport ports, and the worker that drains.
 *
 * This module used to host a `SyncClient` that tracked chains through a
 * submitting/acknowledged/failed lifecycle, with its own retry schedule and an
 * ACK stream for reactive UI. **Nothing ever enqueued into it.** The store's
 * `is_synced` flag plus `getPendingChains` is the queue — discovery is
 * idempotent re-discovery, so a rejected chain is simply found again — and that
 * left the tracker permanently empty, its retry logic unreachable, and its ACK
 * stream silent. Deleted rather than left as a second, wrong answer to "what is
 * pending".
 *
 * What remains is what is actually used: {@link Sender} and {@link Fetcher} as
 * the transport seam, and {@link SyncWorker}, which asks the
 * {@link PushScheduler} what to send and marks what came back.
 *
 * @module
 */
import {
	Cause,
	Context,
	Data,
	Duration,
	Effect,
	Fiber,
	Layer,
	Option,
	Ref,
	Schema,
	SubscriptionRef,
} from "effect"

import { EventStore } from "./GraphEventStoreClient.js"
import { PushScheduler } from "./PushScheduler.js"
import {
	BatchTooLargeError,
	ChainTooLargeError,
	encodedChainBytes,
	type SizedChain,
	splitByBytes,
	SyncPersistenceError,
	SyncProtocol,
} from "./SyncProtocol.js"
import type {
	ChainAck,
	EventNotFoundInRemoteError,
	FetchEventResponse,
	SubmitChainRequest,
	SyncError,
} from "./SyncProtocol.js"

import type { EventChain } from "./EventChain.js"
import type { PushBatch } from "./PushScheduler.js"

// ============================================================================
// Errors
// ============================================================================

/**
 * Error when the sync client is not connected to a transport.
 */
export class TransportNotConnectedError extends Data.TaggedError("TransportNotConnectedError")<{
	readonly message: string
}> {}

/**
 * The call itself failed — offline, timeout, DNS, a 5xx, a dead socket.
 *
 * Distinct from every {@link SyncError} on purpose: a `SyncError` is the hub's
 * verdict about a chain, this is the absence of any verdict. Folding one into
 * the other is how a server outage used to park a day of fieldwork as if the
 * hub had refused it.
 */
export class SubmitTransportError extends Data.TaggedError("SubmitTransportError")<{
	readonly message: string
}> {}

// ============================================================================
// Transport Abstraction
// ============================================================================

/**
 * Sender: pushes local event chains to the remote store.
 * Used by SyncClient for outbound submission.
 */
export interface RemoteEventSender {
	/**
	 * Submit a single chain to the server.
	 */
	readonly submit: (request: SubmitChainRequest) => Effect.Effect<ChainAck, SyncError>

	/**
	 * Submit multiple chains as a batch.
	 * Returns results for each chain in order.
	 *
	 * Fails with {@link SubmitTransportError} when the hub gave no answer at all.
	 * Never fabricate per-chain errors for that case: per-chain errors count
	 * against the events, a transport failure must not.
	 */
	readonly submitBatch: (
		chains: readonly EventChain[]
	) => Effect.Effect<readonly (ChainAck | SyncError)[], SubmitTransportError>
}

/**
 * Fetcher: pulls events from the remote store.
 * Used by EventStore.insertReplicatedEvent to replicate server-owned events locally.
 */
export interface RemoteEventFetcher {
	/**
	 * Fetch a single event by ID from the remote store.
	 */
	readonly fetchEvent: (
		eventId: string
	) => Effect.Effect<FetchEventResponse, EventNotFoundInRemoteError | SyncError>
}

/**
 * Context tag for the remote event sender (outbound).
 */
export class Sender extends Context.Service<Sender, RemoteEventSender>()(
	"@graph-eventstore/RemoteEventSender"
) {}

/**
 * Context tag for the remote event fetcher (inbound).
 */
export class Fetcher extends Context.Service<Fetcher, RemoteEventFetcher>()(
	"@graph-eventstore/RemoteEventFetcher"
) {}

/**
 * @deprecated Use `Sender` and `Fetcher` separately.
 */
export type SyncTransport = RemoteEventSender
/**
 * @deprecated Use `Sender` instead.
 */
export const Transport = Sender

// ============================================================================
// Batches within a byte cap
// ============================================================================

const isBatchTooLarge = Schema.is(BatchTooLargeError)

/** One chain's fate in {@link submitWithinBytes}: the hub's verdict, or not sent. */
type ChainOutcome =
	| { readonly index: number; readonly verdict: ChainAck | SyncError }
	| { readonly index: number; readonly unsent: string }

/**
 * Submit `chains` in batches of at most `maxBytes` (their JSON encoding,
 * `encodedChainBytes`), one after the other, and answer one verdict per chain
 * in the input's order: what a {@link RemoteEventSender.submitBatch} must
 * return.
 *
 * - A chain over the cap alone is never sent: its verdict is a
 *   {@link ChainTooLargeError}, final, so the worker parks it instead of
 *   retrying it forever.
 * - A batch the hub refuses as too large (its cap is lower than ours) is
 *   halved and the halves sent; a single chain it refuses is too large.
 * - A transport failure stops the run. With nothing answered it fails the call
 *   ({@link SubmitTransportError}: counts against no event); after an answer,
 *   the chains not sent get a retryable verdict (not evidence against them)
 *   and the answered ones keep theirs, so their acks are not lost.
 */
export const submitWithinBytes = <E>(options: {
	readonly chains: ReadonlyArray<EventChain>
	readonly maxBytes: number
	/** One SubmitBatch. Fails with `BatchTooLargeError` (the hub's verdict) or a transport failure. */
	readonly send: (
		chains: ReadonlyArray<EventChain>
	) => Effect.Effect<ReadonlyArray<ChainAck | SyncError>, BatchTooLargeError | E>
}): Effect.Effect<ReadonlyArray<ChainAck | SyncError>, SubmitTransportError> => {
	const { batches, oversized } = splitByBytes(options.chains, options.maxBytes, encodedChainBytes)

	const tooLarge = (c: SizedChain<EventChain>, maxBytes: number): ChainOutcome => ({
		index: c.index,
		verdict: new ChainTooLargeError({ chainId: c.chain.chainId, bytes: c.bytes, maxBytes }),
	})

	const sendGroup = (
		group: ReadonlyArray<SizedChain<EventChain>>
	): Effect.Effect<ReadonlyArray<ChainOutcome>> =>
		options.send(group.map((c) => c.chain)).pipe(
			Effect.map((verdicts) =>
				group.map((c, i): ChainOutcome => {
					const verdict = verdicts[i]
					return verdict === undefined
						? { index: c.index, unsent: "the hub answered fewer results than chains" }
						: { index: c.index, verdict }
				})
			),
			Effect.catch((error: BatchTooLargeError | E) => {
				if (isBatchTooLarge(error)) {
					return group.length === 1
						? Effect.succeed(group.map((c) => tooLarge(c, error.maxBytes)))
						: sendGroups([
								group.slice(0, Math.ceil(group.length / 2)),
								group.slice(Math.ceil(group.length / 2)),
							])
				}
				return Effect.succeed(
					group.map((c): ChainOutcome => ({ index: c.index, unsent: String(error) }))
				)
			})
		)

	/** One group after the other; after a transport failure the rest are not sent. */
	const sendGroups = (
		groups: ReadonlyArray<ReadonlyArray<SizedChain<EventChain>>>
	): Effect.Effect<ReadonlyArray<ChainOutcome>> =>
		Effect.reduce(
			groups,
			(): ReadonlyArray<ChainOutcome> => [],
			(done, group) =>
				done.some((o) => "unsent" in o)
					? Effect.succeed([
							...done,
							...group.map((c): ChainOutcome => ({ index: c.index, unsent: "not sent" })),
						])
					: Effect.map(sendGroup(group), (outcomes) => [...done, ...outcomes])
		)

	return Effect.gen(function* () {
		const outcomes = [
			...oversized.map((c) => tooLarge(c, options.maxBytes)),
			...(yield* sendGroups(batches)),
		]
		const firstUnsent = outcomes.find((o) => "unsent" in o)
		if (
			firstUnsent !== undefined &&
			"unsent" in firstUnsent &&
			!outcomes.some((o) => "verdict" in o)
		) {
			return yield* new SubmitTransportError({ message: firstUnsent.unsent })
		}
		const byIndex = new Map(outcomes.map((o) => [o.index, o] as const))
		return options.chains.map((chain, index): ChainAck | SyncError => {
			const outcome = byIndex.get(index)
			return outcome !== undefined && "verdict" in outcome
				? outcome.verdict
				: new SyncPersistenceError({
						chainId: chain.chainId,
						message: `not sent: ${outcome !== undefined && "unsent" in outcome ? outcome.unsent : "no outcome"}`,
						retryable: true,
					})
		})
	})
}

// ============================================================================
// SyncWorker Service
// ============================================================================

/**
 * Configuration for the sync worker loop.
 */
export interface WorkerConfig {
	/**
	 * Max chains to submit per cycle.
	 *
	 * **A latency knob, not a throughput one.** The worker re-arbitrates with
	 * the {@link PushScheduler} once per iteration, so this is the longest a
	 * newly-produced live event can wait behind a backlog drain. Raising it to
	 * "optimize" throughput trades away exactly the property that makes
	 * preemption work.
	 *
	 * Latency is really bounded by the submit's size, which is why
	 * {@link maxEventsPerBatch} caps it in events. Counted in chains alone, a
	 * GPS backlog — one chain per fix — drained ten fixes per round trip.
	 */
	readonly batchSize: number
	/**
	 * Max events per submit. The first chain is sent whole whatever its size;
	 * a chain cannot be split.
	 */
	readonly maxEventsPerBatch: number
	/** Parallel submissions per cycle */
	readonly concurrency: number
	/** Sleep duration when no pending work is found */
	readonly idleInterval: Duration.Duration
}

/**
 * Default worker configuration.
 */
export const defaultWorkerConfig: WorkerConfig = {
	batchSize: 100,
	maxEventsPerBatch: 500,
	concurrency: 3,
	idleInterval: Duration.seconds(5),
}

/**
 * Whether the outbound link is working, as the worker last saw it.
 *
 * The only honest source for "is the server down": the worker is the thing
 * actually talking to the hub, so a second probe would be free to disagree with
 * it. Times are wall-clock epoch ms — this is device-local bookkeeping about
 * attempts, never compared with event `occurredAt`.
 */
export interface SyncHealth {
	/** Last time a submit got any answer from the hub, ack or rejection. */
	readonly lastContactAt: number | null
	/** First transport failure of the current unbroken run; `null` once the hub answers. */
	readonly failingSince: number | null
	/** The most recent transport failure's message. */
	readonly lastFailure: string | null
}

export const initialSyncHealth: SyncHealth = {
	lastContactAt: null,
	failingSince: null,
	lastFailure: null,
}

/**
 * Sync worker service interface.
 * The worker runs automatically; only config updates are exposed.
 */
export interface SyncWorkerService {
	/**
	 * Outbound link health. A `SubscriptionRef`, so a UI can follow `changes`
	 * rather than poll.
	 */
	readonly health: SubscriptionRef.SubscriptionRef<SyncHealth>

	/**
	 * Update worker configuration. Takes effect on the next cycle.
	 */
	readonly updateConfig: (config: Partial<WorkerConfig>) => Effect.Effect<void>

	/**
	 * Read current worker configuration.
	 */
	readonly getConfig: () => Effect.Effect<WorkerConfig>
}

/**
 * Context tag for the sync worker service.
 */
export class SyncWorker extends Context.Service<SyncWorker, SyncWorkerService>()(
	"@graph-eventstore/SyncWorker"
) {}

/**
 * How fresh `lastContactAt` is kept while the link is healthy. Coarser than a
 * submit, finer than anything that reads it (the post-sync pull trigger
 * throttles to 30 s).
 */
const CONTACT_RESOLUTION_MS = 10_000

/** 2 s, doubling, capped at 30 s — reconnects promptly, idles cheaply. */
const backoffFor = (failures: number): Duration.Duration =>
	Duration.millis(Math.min(30_000, 2_000 * 2 ** Math.min(failures - 1, 4)))

// ============================================================================
// One push cycle, and a bounded drain
// ============================================================================

/** What one push cycle did. */
export type PushCycle =
	/** Nothing anywhere is eligible right now. */
	| { readonly _tag: "Idle" }
	/** The hub answered — some chains acked, some possibly rejected. */
	| {
			readonly _tag: "Sent"
			readonly tier: PushBatch["tier"]
			readonly chains: number
			readonly acked: number
			readonly rejectedChains: number
	  }
	/** No answer from the hub. Counts against no event. */
	| { readonly _tag: "Unreachable"; readonly message: string }

const idle: PushCycle = { _tag: "Idle" }

/** How much one cycle may send. */
export type PushBudget = Pick<WorkerConfig, "batchSize" | "maxEventsPerBatch">

/**
 * Ask the scheduler for the next batch, send it, and record the verdicts.
 *
 * The one cycle both the in-app worker and the background drain run, so the
 * two cannot disagree about what "sent" means — which events get marked, and
 * which rejections count against them.
 */
export const pushOnce = (
	budget: PushBudget
): Effect.Effect<PushCycle, never, EventStore | Sender | PushScheduler> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const sender = yield* Sender
		const scheduler = yield* PushScheduler

		// Ask the ladder what goes next — re-arbitrated every cycle,
		// which is what bounds preemption latency to one submit.
		const next = yield* scheduler
			.nextBatch(budget.batchSize, budget.maxEventsPerBatch)
			.pipe(
				Effect.catch((err) =>
					Effect.logWarning(`[SyncWorker] nextBatch failed: ${err.message}`).pipe(
						Effect.as(Option.none<PushBatch>())
					)
				)
			)

		if (Option.isNone(next)) return idle

		const batch = next.value.chains

		yield* Effect.logDebug(
			`[SyncWorker] submitting ${batch.length} chains from ${next.value.tier} tier (${next.value.source})`
		)
		const outcome = yield* sender.submitBatch(batch).pipe(Effect.result)

		if (outcome._tag === "Failure") {
			return {
				_tag: "Unreachable",
				message: outcome.failure.message,
			} satisfies PushCycle
		}

		const results = outcome.success

		// Process results — mark synced events, record rejections
		const ackedEventIds: string[] = []
		const rejected: Array<{
			readonly ids: ReadonlyArray<string>
			readonly error: string
		}> = []
		yield* Effect.forEach(
			results,
			(result, i) => {
				const chain = batch[i]
				if (!result || !chain) return Effect.void
				if ("serverSequence" in result) {
					chain.events.map((e) => ackedEventIds.push(e.id))
					return Effect.void
				}
				// A retryable verdict (the hub's own transient failure, a
				// dependency still in flight) is not evidence against the
				// events. Striking it would park good data during a hub
				// incident — the same failure mode as a transport error.
				if (SyncProtocol.isRetryable(result)) {
					return Effect.logDebug(`[SyncWorker] chain ${chain.chainId} retryable: ${String(result)}`)
				}
				rejected.push({
					ids: chain.events.map((e) => e.id),
					error: String(result),
				})
				return Effect.logWarning(`[SyncWorker] chain ${chain.chainId} rejected: ${String(result)}`)
			},
			{ concurrency: 1 }
		)

		if (ackedEventIds.length > 0) {
			yield* store
				.markEventsSynced(ackedEventIds)
				.pipe(
					Effect.catch((err) =>
						Effect.logWarning(`[SyncWorker] markEventsSynced failed: ${String(err)}`)
					)
				)
		}

		// Count the failure against the events themselves. Without
		// this the loop is a busy-wait on a permanently poisoned
		// chain: discovery finds it again next pass, forever, at warn
		// level, head-of-line blocking everything behind it.
		//
		// Note what does NOT reach here. A whole-call failure —
		// offline, timeout, 5xx — was caught above and yields no
		// per-chain results, so it counts against nothing. That is
		// the intended asymmetry: an FR offline for a day must not
		// come back to a parked backlog. Only a hub that answered,
		// and answered "no", is evidence about the events.
		//
		// The attribution is per CHAIN, not per event, because that
		// is the granularity the hub rejects at — an all-or-nothing
		// submit. One poison event therefore parks its causal
		// neighbours too, and parking them stops the retries that
		// would otherwise have narrowed it down. Acceptable while
		// the alternative is retrying forever; worth revisiting if
		// rejections ever carry an offending event id.
		yield* Effect.forEach(
			rejected,
			(r) =>
				store
					.recordSyncFailure(r.ids, r.error)
					.pipe(
						Effect.catch((err) =>
							Effect.logWarning(`[SyncWorker] recordSyncFailure failed: ${String(err)}`)
						)
					),
			{ concurrency: 1 }
		)

		yield* Effect.logDebug(
			`[SyncWorker] batch result: ${ackedEventIds.length} events acked, ${rejected.length} chains failed out of ${batch.length}`
		)

		return {
			_tag: "Sent",
			tier: next.value.tier,
			chains: batch.length,
			acked: ackedEventIds.length,
			rejectedChains: rejected.length,
		} satisfies PushCycle
	})

/** Why a drain stopped. */
export type DrainStop = "DONE" | "UNREACHABLE" | "DEADLINE"

export interface DrainResult {
	readonly cycles: number
	readonly acked: number
	readonly stoppedBy: DrainStop
}

/**
 * Push cycles back to back until nothing is eligible, the hub stops answering,
 * or the deadline passes — for a caller with a fixed window, like an OS
 * background task, rather than a lifetime.
 *
 * The deadline is checked BEFORE each cycle, so a drain overruns it by at most
 * one submit: size the budget to what fits in the margin.
 */
export const drainPending = (
	options: PushBudget & { readonly deadline: number }
): Effect.Effect<DrainResult, never, EventStore | Sender | PushScheduler> =>
	Effect.gen(function* () {
		let state: { cycles: number; acked: number; stoppedBy: DrainStop | null } = {
			cycles: 0,
			acked: 0,
			stoppedBy: null,
		}
		while (state.stoppedBy === null) {
			state =
				Date.now() >= options.deadline
					? { ...state, stoppedBy: "DEADLINE" as const }
					: yield* pushOnce(options).pipe(
							Effect.map((cycle) => ({
								cycles: state.cycles + 1,
								acked: state.acked + (cycle._tag === "Sent" ? cycle.acked : 0),
								stoppedBy:
									cycle._tag === "Idle"
										? ("DONE" as const)
										: cycle._tag === "Unreachable"
											? ("UNREACHABLE" as const)
											: null,
							}))
						)
		}
		return {
			cycles: state.cycles,
			acked: state.acked,
			stoppedBy: state.stoppedBy ?? "DONE",
		} satisfies DrainResult
	})

/**
 * Layer that starts the sync worker on acquire and stops it on release.
 *
 * The worker is deliberately dumb: it asks the {@link PushScheduler} what to
 * send next, sends it, and marks the results. **All of the "what goes first"
 * judgement lives in the scheduler** — the worker used to hold that decision
 * implicitly (drain everything, oldest-first, always on), which is what made it
 * impossible to say "this survey, now" without rewriting the loop.
 *
 * `None` from the scheduler means nothing anywhere is eligible right now — not
 * that nothing is pending. With background backlog sync off, a device can idle
 * with work in hand until the deadline window opens.
 */
export const SyncWorkerLive = (
	initialConfig: WorkerConfig = defaultWorkerConfig
): Layer.Layer<SyncWorker, never, EventStore | Sender | PushScheduler> =>
	Layer.effect(
		SyncWorker,
		Effect.gen(function* () {
			const configRef = yield* Ref.make<WorkerConfig>(initialConfig)
			const health = yield* SubscriptionRef.make(initialSyncHealth)
			// Consecutive transport failures, for backoff only. Not in `health`:
			// the UI cares when the outage started, not how many times we knocked.
			const transportFailures = yield* Ref.make(0)

			const workerFiber = yield* Effect.gen(function* () {
				yield* Effect.logDebug("[SyncWorker] started")

				return yield* Effect.forever(
					Effect.gen(function* () {
						const cfg = yield* Ref.get(configRef)
						const cycle = yield* pushOnce(cfg)

						if (cycle._tag === "Idle") {
							yield* Effect.sleep(cfg.idleInterval)
							return
						}

						// No answer from the hub: count against nothing, remember when the
						// outage began, and back off. Retrying every 100 ms against a dead
						// server is a battery drain that tells nobody anything new.
						if (cycle._tag === "Unreachable") {
							const now = Date.now()
							const failures = yield* Ref.updateAndGet(transportFailures, (n) => n + 1)
							yield* SubscriptionRef.update(health, (h) => ({
								...h,
								failingSince: h.failingSince ?? now,
								lastFailure: cycle.message,
							}))
							yield* Effect.logWarning(
								`[SyncWorker] batch submission failed (${failures} in a row): ${cycle.message}`
							)
							yield* Effect.sleep(backoffFor(failures))
							return
						}

						yield* Ref.set(transportFailures, 0)
						// Published on a transition, or when the contact stamp is
						// stale — not on every ack. Each publish re-derives the upload
						// link and re-renders every sync token on screen, and during a
						// drain that was once per batch.
						const contactAt = Date.now()
						const previous = yield* SubscriptionRef.get(health)
						if (
							previous.failingSince !== null ||
							previous.lastFailure !== null ||
							previous.lastContactAt === null ||
							contactAt - previous.lastContactAt >= CONTACT_RESOLUTION_MS
						) {
							yield* SubscriptionRef.set(health, {
								lastContactAt: contactAt,
								failingSince: null,
								lastFailure: null,
							})
						}

						// After a productive cycle, wait briefly then check for more
						yield* Effect.sleep(Duration.millis(100))
					})
				)
			}).pipe(
				Effect.onExit((exit) => {
					if (exit._tag === "Success") {
						return Effect.logInfo(
							"[SyncWorker] stopped (success — should not happen with Effect.forever)"
						)
					}
					const isInterrupted = Cause.hasInterruptsOnly(exit.cause)
					const pretty = Cause.pretty(exit.cause)
					return isInterrupted
						? Effect.logDebug(`[SyncWorker] stopped (interrupted): ${pretty}`)
						: Effect.logWarning(`[SyncWorker] stopped (error/defect): ${pretty}`)
				}),
				Effect.forkScoped
			)

			// Teardown is routine — every runtime swap (training in or out) does it,
			// and the swap is already told by the runtime's own log line. Debug.
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => workerFiber.pollUnsafe()).pipe(
					Effect.tap((exit) =>
						Effect.logDebug(
							`[SyncWorker] finalizer: fiber status before interrupt = ${exit === undefined ? "running" : JSON.stringify(exit)}`
						)
					),
					Effect.flatMap(() => Fiber.interrupt(workerFiber)),
					Effect.tap(() => Effect.logDebug("[SyncWorker] fiber interrupted via layer teardown"))
				)
			)

			return {
				health,
				updateConfig: (partial: Partial<WorkerConfig>) =>
					Ref.update(configRef, (current) => ({
						...current,
						...partial,
					})),

				getConfig: () => Ref.get(configRef),
			}
		})
	)
