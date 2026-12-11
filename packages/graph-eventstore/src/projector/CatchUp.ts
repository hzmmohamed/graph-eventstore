/**
 * The projector step (inline projections design §5.1–5.2,
 * docs/plans/2026-11-01-inline-projections-design.md): one bounded
 * transaction on the projector's target that brings its checkpoint row up to
 * a sequence number. Both builders give one (`catchUp` on what they build);
 * read-time freshness (`ReadFreshness.ts`) runs it today, the drain and the
 * backfill will (§8).
 *
 * In one `withTransaction` on the provided `SqlClient`:
 * 1. `pg_try_advisory_xact_lock` on the lease key (`Checkpoint.leaseKey`), so
 *    it excludes the runner's session lease and every other step; held to the
 *    commit, never past it. Not granted: `Busy`.
 * 2. The setup check, without DDL: a projector whose schema is not set up for
 *    this code is `SetupMismatch`.
 * 3. The checkpoint row: `Paused`, or `UpToDate` at or past `to`.
 * 4. Rows of its tags in `(checkpoint, min(to, head)]`, at most `maxEvents`,
 *    through `EventStoreReader` (a committed sequence is settled: appends
 *    commit in sequence order under the append lock; a token above the head
 *    is read only up to the head). Read before the transaction opens, from
 *    the row as it was then, and used when the locked row still says the
 *    same; read again inside otherwise. A read is the step's longest wait
 *    (a batch of large payloads, a store pool shared with other units), and
 *    inside the transaction it left the target session idle in transaction
 *    for its length: RDS's `idle_in_transaction_session_timeout` (60 s)
 *    killed production's backfill there (2026-11-06).
 * 5. The handlers apply them; a row the store cannot decode is recorded and
 *    passed (as the runtimes do).
 * 6. The checkpoint advances with `GREATEST`, epoch untouched
 *    (`advanceCheckpointStep`), and waiters are notified (delivered on commit).
 * 7. After the commit, each applied event is one SLI sample against the
 *    unit's requirement (`projector_apply_within_requirement_total` /
 *    `projector_apply_total`, freshness SLA §1.1), on the database's clock at
 *    both ends: `persisted_at` → the checkpoint write.
 *
 * No setup, no epoch claim, no session, no cursor: every step trusts the row.
 * A failure rolls the transaction back and is `StepFailed`; there is no
 * bisection or poison handling here (that stays with the runner / drain).
 *
 * THE SETTLE (analytics projector performance §5 L4): a unit may defer work
 * its steps found due (a composed projector's whole-network recomputes) to
 * one `settle` per run, which the drain calls after the unit's steps reach
 * the head (and the runner when its lane is idle). It is its own transaction
 * under the same lock and setup check as a step; its pending work is in the
 * projector's tables, so a crash between the steps and the settle loses
 * nothing: the next run settles it.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Sequenced } from "../StoreCapabilities.js"
import * as SqlClient from "effect/sql/SqlClient"
import { Data, DateTime, Duration, Effect, Metric, Option, Order, pipe, Ref, Stream } from "effect"
import * as Arr from "effect/Array"

import type { SealedEventRegistry } from "../EventRegistry.js"
import { or } from "../Filter.js"
import { EventStoreReader, UndecodableEvent } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { ownPositions, sequenceRange, sequenceOf } from "../Position.js"
import { readSetupRecord } from "../ProjectorSetup.js"
import type { SetupRecord } from "../ProjectorSetup.js"
import { retryConflicts } from "../TransientError.js"
import {
	advanceCheckpointStep,
	leaseKey as makeLeaseKey,
	notifyAdvanced,
	readCheckpointState,
} from "./Checkpoint.js"
import * as Consumer from "./Consumer.js"
import { quoteIdent } from "./Emit.js"
import { metrics as feedMetrics } from "./Feed.js"
import type { FeedItem } from "./Feed.js"
import type { Freshness } from "./Freshness.js"
import { FETCH_CONCURRENCY } from "./Lookup.js"
import type { AnyEvent } from "./Lookup.js"
import * as Undecodable from "./Undecodable.js"

// ============================================================================
// The contract
// ============================================================================

export interface StepBound {
	/** Apply up to here: a committed token (clamped to the store's head). */
	readonly to: number
	/** At most this many rows in this transaction (INTERACTIVE: `freshness.maxBatch`). */
	readonly maxEvents: number
	/**
	 * The DDL owner's step (the backfill during a `.version` replay, design
	 * §8): applies a paused row. Every other caller leaves it unset and gets
	 * `Paused`.
	 */
	readonly owner?: boolean
}

/** How a step ended. `Advanced.to < bound.to` means the bound was hit: the caller may step again. */
export type StepOutcome = Data.TaggedEnum<{
	/** The row was at or past the bound's `to` (or the head, for a token above it). */
	UpToDate: { readonly checkpoint: number }
	Advanced: {
		readonly from: number
		readonly to: number
		/** Events whose handler ran. */
		readonly applied: number
		/** Rows passed without effect: undecodable, no handler, or a payload the handler could not read. */
		readonly skipped: number
		/** The database's clock at the checkpoint write (epoch ms). */
		readonly committedAtMs: number
	}
	/** Someone holds the projector's lock: the runner's lease, the drain, another step. */
	Busy: {}
	/** The row is paused (a `.version` replay, an operator). */
	Paused: { readonly checkpoint: number }
	/** The schema is not set up for this code (deploy skew, no setup yet). The step did nothing. */
	SetupMismatch: { readonly detail: string }
}>
export const StepOutcome = Data.taggedEnum<StepOutcome>()

/** The checkpoint a step left the row at, when it answers for `to`: Busy, Paused and SetupMismatch say nothing. */
export const reachedOf: (outcome: StepOutcome) => Option.Option<number> = StepOutcome.$match({
	UpToDate: (o) => Option.some(o.checkpoint),
	Advanced: (o) => Option.some(o.to),
	Busy: () => Option.none(),
	Paused: () => Option.none(),
	SetupMismatch: () => Option.none(),
})

/** How a settle ended. */
export type SettleOutcome = Data.TaggedEnum<{
	/** The deferred work ran (none may have been due). */
	Settled: {}
	/** Someone holds the projector's lock: they settle when their steps end. */
	Busy: {}
	/** The row is paused (a `.version` replay): its owner settles. */
	Paused: {}
	SetupMismatch: { readonly detail: string }
}>
export const SettleOutcome = Data.taggedEnum<SettleOutcome>()

/** The step failed and rolled back (a handler, a SQL error, a read). */
export class StepFailed extends Data.TaggedError("StepFailed")<{
	readonly projectorId: string
	readonly cause: unknown
}> {}

/**
 * The handlers failed on a run of events (a `StepFailed`'s cause when the
 * step got that far): where the row was and which events it was applying,
 * for the drain's log line. One event when the run was cut to one.
 */
export class ApplyFailed extends Data.TaggedError("ApplyFailed")<{
	/** The row's checkpoint: the run is the events after it. */
	readonly checkpoint: number
	readonly firstSequence: number
	readonly lastSequence: number
	/** The run's tags, distinct. */
	readonly tags: ReadonlyArray<string>
	readonly events: number
	readonly cause: unknown
}> {
	override get message() {
		return `applying ${this.events} event(s) ${this.firstSequence}..${this.lastSequence} (${this.tags.join(", ")}) after checkpoint ${this.checkpoint}`
	}
}

/**
 * What the step checks of the setup record, without running DDL. The
 * declared runtime compares its model hash and version (the declaration's DDL
 * text: the same in every bundle). An old builder with a declared setup
 * identity (`withSetupIdentity`: a revision and its tables) compares its
 * setup hash, which is built from that identity and so the same in every
 * bundle. One without (a setup hash of its function's source text, which
 * esbuild renames per bundle) only requires a completed setup.
 */
export type SetupExpectation = Data.TaggedEnum<{
	Model: { readonly modelHash: string; readonly version: number }
	Hash: { readonly hash: string }
	Recorded: {}
}>
export const SetupExpectation = Data.taggedEnum<SetupExpectation>()

/** What a unit's setup did (the DDL owner's entry: the backfill and the deploy step). */
export interface SetupReport {
	/** The DDL ran (the setup changed since it last ran here). */
	readonly ran: boolean
	/** A declared `.version` bump: the tables were truncated and the checkpoint reset. */
	readonly replay: boolean
}

/** One projector's catch-up unit: its identity and its step. */
export interface CatchUpUnit<Id extends string = string> {
	readonly id: Id
	readonly name: string
	readonly schema: string
	readonly tags: ReadonlyArray<string>
	/** The declared requirement, when the builder knows it (the old builders' is given by id: `withFreshness`). */
	readonly freshness: Option.Option<Freshness>
	/** One bounded step, in a transaction of the provided `SqlClient` (the unit's target). */
	readonly step: (
		bound: StepBound
	) => Effect.Effect<StepOutcome, StepFailed, SqlClient.SqlClient | EventStoreReader | Sequenced>
	/**
	 * The DDL owner's entry (design §5.1): the projector's setup, gated as the
	 * runner's (a no-op when unchanged). Never run inline or by the drain.
	 */
	readonly setup: Effect.Effect<SetupReport, unknown, SqlClient.SqlClient | EventStoreReader | Sequenced>
	/**
	 * The work its steps deferred (a composed projector's whole-network
	 * recomputes), run once after a run's steps: one transaction, the step's
	 * lock and setup check. Absent: the steps do everything.
	 */
	readonly settle?: (bound: {
		readonly owner?: boolean
	}) => Effect.Effect<SettleOutcome, StepFailed, SqlClient.SqlClient | EventStoreReader | Sequenced>
}

/**
 * The parents a run of events backlinks to, outside the run, read into the
 * store's cache together (one batched read: the Postgres store's lookups
 * requested at once) before handlers that run one event at a time fetch them
 * one by one. A parent that cannot be read is left to the handler that
 * fetches it, which fails as it would have.
 *
 * Bounded at `FETCH_CONCURRENCY` (Lookup.ts), not unbounded: a run is up to a
 * unit's `maxBatch` (1,000 for ANALYTIC) events, each with its own distinct
 * parents (2026-11-06: production steps with ~1–3 batched reads imply runs
 * with up to a few thousand distinct external parents). Unbounded requested
 * every one of them into the cache's batched read at once, decoding — and
 * holding in memory — the whole set simultaneously (apps/projectors-drain's
 * OOM at 1 GB, the same day). Bounded, the store's batched read still
 * coalesces a wave's misses into one query; only the wave held at once
 * shrinks to the bound.
 */
export const prefetchParents = (
	events: ReadonlyArray<AnyEvent>
): Effect.Effect<void, never, EventStoreReader> =>
	Effect.flatMap(EventStoreReader, (store) => {
		const inRun = new Set<string>(Arr.map(events, (e) => e.id))
		const parents = Arr.dedupe(
			Arr.filter(
				Arr.flatMap(events, (e) => Object.values(e.parents as Readonly<Record<string, string>>)),
				(id) => !inRun.has(id)
			)
		)
		return Effect.forEach(parents, (id) => Effect.exit(store.getById(id)), {
			concurrency: FETCH_CONCURRENCY,
			discard: true,
		})
	})

/** The unit with a declared requirement (the old builders', from the runner's table). */
export const withFreshness = <Id extends string>(
	unit: CatchUpUnit<Id>,
	freshness: Freshness
): CatchUpUnit<Id> => ({ ...unit, freshness: Option.some(freshness) })

/** What a builder's handlers did with a run of events, in the step's transaction. */
export interface Applied {
	readonly applied: number
	readonly skipped: number
}

export interface UnitSpec<Id extends string> {
	readonly id: Id
	readonly name: string
	readonly schema: string
	readonly registry: SealedEventRegistry
	readonly tags: ReadonlyArray<string>
	readonly freshness: Option.Option<Freshness>
	readonly setup: Effect.Effect<SetupExpectation, unknown>
	/** The setup's DDL, gated (the unit's `setup`). */
	readonly install: Effect.Effect<SetupReport, unknown, SqlClient.SqlClient | EventStoreReader | Sequenced>
	/**
	 * An event whose handler must see the writes before it committed (the
	 * declared runtime's `sequential`): a step ends before it, and the next
	 * one starts with it.
	 */
	readonly runsAlone: (event: AnyEvent) => boolean
	/** Runs the handlers of `events` (sequence order) in the step's transaction, `search_path` set. */
	readonly apply: (
		events: Arr.NonEmptyReadonlyArray<AnyEvent>
	) => Effect.Effect<Applied, unknown, SqlClient.SqlClient | EventStoreReader | Sequenced>
	/** The deferred work (`CatchUpUnit.settle`), in a transaction with `search_path` set. */
	readonly settle?: Effect.Effect<void, unknown, SqlClient.SqlClient | EventStoreReader | Sequenced>
	/** After the commit: rows of its tags it passed as undecodable (the builder's tracker). */
	readonly onUndecodable?: (event: UndecodableEvent) => Effect.Effect<void>
	/** After the commit: the events applied (the builder's counters). */
	readonly onApplied?: (applied: number) => Effect.Effect<void>
}

// ============================================================================
// Metrics
// ============================================================================

const metrics = {
	steps: Metric.counter("projector_steps_total", {
		description: "Projector steps (inline catch-up, drain) by outcome",
		incremental: true,
	}),
	settles: Metric.counter("projector_settles_total", {
		description: "Projector settles (the work a run's steps deferred) by outcome",
		incremental: true,
	}),
	duration: Metric.histogram("projector_step_duration_seconds", {
		boundaries: Metric.boundariesFromIterable([
			0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
		]),
		description: "Duration of a projector step, its read to the commit",
	}),
}

// ============================================================================
// The step
// ============================================================================

const isEvent = (item: FeedItem): item is AnyEvent => !(item instanceof UndecodableEvent)

const bySequence: Order.Order<FeedItem> = Order.mapInput(
	Order.Number,
	(item) => sequenceOf(item)
)

/** Rows of the tags in `(after, …]`, sequence order, and how far they are complete. */
interface Read {
	readonly items: ReadonlyArray<FeedItem>
	/** Every row of the tags in `(after, complete]` is in `items`. */
	readonly complete: number
}

/** A step's read taken before its transaction: `(from, upTo]`, already cut. */
interface PreRead {
	readonly from: number
	readonly upTo: number
	readonly taken: Read
}

const mismatchOf = (
	expected: SetupExpectation,
	record: Option.Option<SetupRecord>
): Option.Option<string> =>
	Option.match(record, {
		onNone: () => Option.some("no setup recorded: the projector's DDL owner has not run it here"),
		onSome: (r) =>
			r.hash === ""
				? Option.some("its setup is incomplete (a concurrent index build is unfinished)")
				: SetupExpectation.$match(expected, {
						Recorded: () => Option.none(),
						Hash: (h) =>
							r.hash === h.hash
								? Option.none()
								: Option.some(`recorded setup ${r.hash}, this code declares ${h.hash}`),
						Model: (m) =>
							r.modelHash === m.modelHash && r.version === m.version
								? Option.none()
								: Option.some(
										`recorded model ${r.modelHash ?? "none"} v${r.version}, this code declares ${m.modelHash} v${m.version}`
									),
					}),
	})

export const makeUnit = <const Id extends string>(spec: UnitSpec<Id>): CatchUpUnit<Id> => {
	const { id, schema } = spec
	const leaseKey = makeLeaseKey(schema, id)
	const filters = Arr.map(spec.tags, (tag) =>
		makeLineageEventFilter(spec.registry, tag, { tracesTo: {} })
	)
	const latency = Consumer.applyLatencyOf(id)
	const requirementMs = Option.map(spec.freshness, (f) => Duration.toMillis(f.requirement))
	const within = Metric.withAttributes(feedMetrics.applyWithin, { projector: id })
	const total = Metric.withAttributes(feedMetrics.applyTotal, { projector: id })
	/** The SLI's samples: events committed at `committedAtMs` within the requirement, of all. */
	const recordSli = (events: ReadonlyArray<AnyEvent>, committedAtMs: number) =>
		Option.match(requirementMs, {
			onNone: () => Effect.void,
			onSome: (ms) =>
				Effect.all(
					[
						Metric.update(total, events.length),
						Metric.update(
							within,
							Arr.filter(events, (e) => committedAtMs - DateTime.toEpochMillis(e.stored.persistedAt) <= ms)
								.length
						),
					],
					{ discard: true }
				),
		})
	// The setup matched once: this process's code and the schema agree until
	// it is redeployed (a later replay pauses the row, which the step reads).
	const setupMatched = Ref.makeUnsafe(false)

	const tryLock = Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{
			locked: boolean
		}>`SELECT pg_try_advisory_xact_lock(hashtextextended(${leaseKey}, 0)) AS locked`.withoutTransform.pipe(
			Effect.map((rows) => rows[0]?.locked === true)
		)
	)

	const setSearchPath = Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.asVoid(sql`SET LOCAL search_path TO ${sql.literal(quoteIdent(schema))}, public`)
	)

	const setupMismatch = Effect.gen(function* () {
		if (yield* Ref.get(setupMatched)) return Option.none<string>()
		const detail = mismatchOf(yield* spec.setup, yield* readSetupRecord(schema, id))
		if (Option.isNone(detail)) yield* Ref.set(setupMatched, true)
		return detail
	})

	/** `(after, upTo]` of the tags, at most `limit` rows: a range read where the store has one (Postgres). */
	const read = (after: number, upTo: number, limit: number) =>
		Effect.flatMap(Effect.all([EventStoreReader, Sequenced]), ([store, sequenced]) =>
			Option.match(Option.fromNullishOr(sequenced.readRange), {
				onSome: (readRange) =>
					Effect.map(
						readRange({ after, upTo, tags: spec.tags, limit }),
						(r): Read => ({ items: Arr.map(r.items, (i) => i.item), complete: r.complete })
					),
				onNone: () =>
					Effect.gen(function* () {
						const unreadable = yield* Ref.make<ReadonlyArray<UndecodableEvent>>([])
						const stream = yield* ownPositions(
							store.query(or(...filters), {
								...sequenceRange({ after, upTo }),
								onUndecodable: (u) => Ref.update(unreadable, Arr.append(u)),
							})
						)
						const events: ReadonlyArray<AnyEvent> = yield* Stream.runCollect(
							Stream.take(stream, limit)
						)
						const complete = pipe(
							Arr.last(events),
							Option.filter(() => events.length >= limit),
							Option.match({ onNone: () => upTo, onSome: (e) => sequenceOf(e) })
						)
						const skipped = Arr.filter(
							yield* Ref.get(unreadable),
							(u) => u.sequenceNumber <= complete
						)
						return { items: Arr.sort([...events, ...skipped], bySequence), complete }
					}),
			})
		)

	/**
	 * Ends the read before an event that runs alone (its handler must see the
	 * writes before it committed), or right after it when it comes first.
	 */
	const cut = (r: Read): Read => {
		const alone = (item: FeedItem) => isEvent(item) && spec.runsAlone(item)
		const end = Option.exists(Arr.head(r.items), alone)
			? Option.some(1)
			: Arr.findFirstIndex(r.items, alone)
		return pipe(
			end,
			Option.flatMap((i) =>
				Option.map(Option.fromNullishOr(r.items[i]), (next) => [i, next] as const)
			),
			Option.match({
				onNone: () => r,
				onSome: ([i, next]) => ({ items: Arr.take(r.items, i), complete: sequenceOf(next) - 1 }),
			})
		)
	}

	/**
	 * The step's read, taken before its transaction (no lock, no transaction
	 * held while the store answers): `(from, upTo]` from the row as it is
	 * now. Nothing to read (paused, at the bound or the head) or a failure:
	 * none, and the transaction reads for itself.
	 */
	const preRead = (
		bound: StepBound
	): Effect.Effect<Option.Option<PreRead>, never, SqlClient.SqlClient | EventStoreReader | Sequenced> =>
		Effect.gen(function* () {
			const state = yield* readCheckpointState(schema, id)
			const from = Option.match(state, { onNone: () => 0, onSome: (s) => s.checkpoint })
			const paused = Option.exists(state, (s) => s.paused) && bound.owner !== true
			if (paused || from >= bound.to) return Option.none<PreRead>()
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const upTo = Math.min(bound.to, yield* sequenced.head.current)
			if (upTo <= from) return Option.none<PreRead>()
			const taken = cut(yield* read(from, upTo, Math.max(1, bound.maxEvents)))
			return Option.some<PreRead>({ from, upTo, taken })
		}).pipe(Effect.orElseSucceed(() => Option.none<PreRead>()))

	const recordUndecodable = (rows: ReadonlyArray<UndecodableEvent>) =>
		Arr.isReadonlyArrayNonEmpty(rows)
			? Effect.andThen(
					Undecodable.ensureTable(schema),
					Effect.forEach(rows, (u) => Undecodable.record(schema, id, u), { discard: true })
				)
			: Effect.void

	const inTransaction = (bound: StepBound, prefetched: Option.Option<PreRead>) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			if (!(yield* tryLock)) return StepOutcome.Busy()
			const mismatch = yield* setupMismatch
			if (Option.isSome(mismatch)) return StepOutcome.SetupMismatch({ detail: mismatch.value })
			const state = Option.getOrElse(yield* readCheckpointState(schema, id), () => ({
				checkpoint: 0,
				paused: false,
			}))
			if (state.paused && bound.owner !== true)
				return StepOutcome.Paused({ checkpoint: state.checkpoint })
			if (state.checkpoint >= bound.to)
				return StepOutcome.UpToDate({ checkpoint: state.checkpoint })
			// The read taken before the lock holds when the row has not moved since.
			const ready = Option.filter(prefetched, (p) => p.from === state.checkpoint)
			// A token is a committed sequence; one above the head (a client's) is read to the head.
			const upTo = yield* Option.match(ready, {
				onSome: (p) => Effect.succeed(p.upTo),
				onNone: () => Effect.map(sequenced.head.current, (head) => Math.min(bound.to, head)),
			})
			if (upTo <= state.checkpoint) return StepOutcome.UpToDate({ checkpoint: state.checkpoint })

			const taken = yield* Option.match(ready, {
				onSome: (p) => Effect.succeed(p.taken),
				onNone: () => Effect.map(read(state.checkpoint, upTo, Math.max(1, bound.maxEvents)), cut),
			})
			yield* setSearchPath
			const undecodable = Arr.filter(taken.items, (i): i is UndecodableEvent => !isEvent(i))
			const events = Arr.filter(taken.items, isEvent)
			yield* recordUndecodable(undecodable)
			const applied: Applied = Arr.isReadonlyArrayNonEmpty(events)
				? yield* spec.apply(events).pipe(
						Effect.mapError(
							(cause) =>
								new ApplyFailed({
									checkpoint: state.checkpoint,
									firstSequence: sequenceOf(Arr.headNonEmpty(events)),
									lastSequence: sequenceOf(Arr.lastNonEmpty(events)),
									tags: Arr.dedupe(Arr.map(events, (e) => e.tag)),
									events: events.length,
									cause,
								})
						)
					)
				: { applied: 0, skipped: 0 }
			// The bound was hit: the next event is no younger than the last one read.
			const oldestPending =
				taken.complete < upTo
					? Option.getOrNull(
							Option.map(Arr.last(events), (e) => DateTime.toEpochMillis(e.stored.persistedAt))
						)
					: null
			const written = yield* advanceCheckpointStep({
				schema,
				projectorId: id,
				sequenceNumber: taken.complete,
				oldestPendingPersistedAtMs: oldestPending,
			})
			yield* notifyAdvanced(schema, written.checkpoint)
			yield* sql.afterCommit(
				Effect.all(
					[
						Consumer.recordApplied(latency, taken.items),
						recordSli(events, written.committedAtMs),
						Effect.forEach(undecodable, (u) => spec.onUndecodable?.(u) ?? Effect.void, {
							discard: true,
						}),
						spec.onApplied?.(applied.applied) ?? Effect.void,
					],
					{ discard: true }
				)
			)
			return StepOutcome.Advanced({
				from: state.checkpoint,
				to: written.checkpoint,
				applied: applied.applied,
				skipped: applied.skipped + undecodable.length,
				committedAtMs: written.committedAtMs,
			})
		})

	const step: CatchUpUnit<Id>["step"] = (bound) =>
		Effect.flatMap(preRead(bound), (prefetched) =>
			Effect.flatMap(SqlClient.SqlClient, (sql) =>
				sql.withTransaction(inTransaction(bound, prefetched))
			)
		).pipe(
			// A deadlock or serialization failure rolled the whole step back: it
			// is rerun from its read (idempotent handlers, a forward-only row).
			retryConflicts({ label: "projector step" }),
			Effect.mapError((cause) => new StepFailed({ projectorId: id, cause })),
			Effect.timed,
			Effect.tap(([duration, outcome]) =>
				Effect.all(
					[
						Metric.update(
							Metric.withAttributes(metrics.steps, { projector: id, outcome: outcome._tag }),
							1
						),
						Metric.update(
							Metric.withAttributes(metrics.duration, { projector: id }),
							Duration.toMillis(duration) / 1000
						),
						Effect.annotateCurrentSpan({ "step.outcome": outcome._tag }),
					],
					{ discard: true }
				)
			),
			Effect.map(([, outcome]) => outcome),
			Effect.tapError(() =>
				Metric.update(Metric.withAttributes(metrics.steps, { projector: id, outcome: "Failed" }), 1)
			),
			Effect.withSpan("projector.step", {
				attributes: {
					"projector.id": id,
					"projector.schema": schema,
					"step.to": bound.to,
					"step.max_events": bound.maxEvents,
				},
			})
		)

	const settleIn = (
		bound: { readonly owner?: boolean },
		body: Effect.Effect<void, unknown, SqlClient.SqlClient | EventStoreReader | Sequenced>
	) =>
		Effect.gen(function* () {
			if (!(yield* tryLock)) return SettleOutcome.Busy()
			const mismatch = yield* setupMismatch
			if (Option.isSome(mismatch)) return SettleOutcome.SetupMismatch({ detail: mismatch.value })
			const paused = Option.exists(yield* readCheckpointState(schema, id), (s) => s.paused)
			if (paused && bound.owner !== true) return SettleOutcome.Paused()
			yield* setSearchPath
			yield* body
			return SettleOutcome.Settled()
		})

	const settle = Option.map(
		Option.fromNullishOr(spec.settle),
		(body): NonNullable<CatchUpUnit<Id>["settle"]> =>
			(bound) =>
				Effect.flatMap(SqlClient.SqlClient, (sql) =>
					sql.withTransaction(settleIn(bound, body))
				).pipe(
					retryConflicts({ label: "projector settle" }),
					Effect.mapError((cause) => new StepFailed({ projectorId: id, cause })),
					Effect.tap((outcome) =>
						Metric.update(
							Metric.withAttributes(metrics.settles, { projector: id, outcome: outcome._tag }),
							1
						)
					),
					Effect.withSpan("projector.settle", { attributes: { "projector.id": id } })
				)
	)

	return {
		id,
		name: spec.name,
		schema,
		tags: spec.tags,
		freshness: spec.freshness,
		step,
		setup: spec.install,
		...Option.match(settle, { onNone: () => ({}), onSome: (s) => ({ settle: s }) }),
	}
}
