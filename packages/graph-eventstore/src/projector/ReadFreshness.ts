/**
 * Read-time freshness (inline projections design §5.3–5.5, where it was
 * named `InlineProjections`; renamed for its role, owner 2026-11-05): before
 * a read that carries a freshness requirement waits on checkpoints, the
 * projectors behind what it reads are stepped (`CatchUp.ts`) up to the
 * requirement, bounded per unit and by the request's deadline. What is not
 * settled (a busy lock, a paused row, a setup mismatch, a failure, the
 * deadline) is the caller's to wait for, as before.
 *
 * A `Context.Reference` whose default is disabled: a process that provides no
 * layer reports nothing and waits as today. The event store knows nothing of
 * it; the only coupling is the sequence `append` returns.
 *
 * The requirement is a value (`FreshnessRequirement`): today a unit and a
 * sequence, with the writer's tags when known. It grows into the W2 query
 * registry's per-scope materialization by gaining a scope axis, not a new
 * protocol (roadmap W2, interactive scope audit §6).
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Sequenced } from "../StoreCapabilities.js"
import * as SqlClient from "effect/sql/SqlClient"
import { Clock, Context, Data, Duration, Effect, HashMap, Layer, Option, pipe } from "effect"
import * as Arr from "effect/Array"

import { EventStoreReader } from "../EventStore.js"
import * as CatchUp from "./CatchUp.js"
import type { CatchUpUnit, StepOutcome } from "./CatchUp.js"

// ============================================================================
// The requirement and the report
// ============================================================================

/** What a read needs of one projector before it runs. */
export interface FreshnessRequirement {
	/** The unit: the projector id (the schema it owns). */
	readonly unit: string
	/**
	 * The writer's emitted tags, when known (a command's `emits`): a unit that
	 * handles none of them cannot hold the write and is fresh as it stands.
	 * None: any tag (a token from elsewhere).
	 */
	readonly tags: Option.Option<ReadonlyArray<string>>
	/** The sequence the read must see: a committed token. */
	readonly to: number
}

/** How one unit stands for a read, after `ensure`. */
export type UnitFreshness = Data.TaggedEnum<{
	/** At or past the requirement before any step (or it handles none of the writer's tags). */
	Fresh: { readonly checkpoint: Option.Option<number> }
	/** Stepped up to the requirement here. */
	Applied: { readonly checkpoint: number; readonly steps: number; readonly applied: number }
	/** Someone else holds its lock (the runner, the drain, another request): their NOTIFY wakes the waiter. */
	Busy: {}
	Paused: {}
	SetupMismatch: { readonly detail: string }
	Failed: { readonly message: string }
	/** The deadline came first (a step in flight was interrupted and rolled back). */
	OutOfTime: {}
	/** Stepped to the store's head, which is below the requirement (a token from the future). */
	Unreached: { readonly checkpoint: number }
}>
export const UnitFreshness = Data.taggedEnum<UnitFreshness>()

/** Whether the read may skip waiting on the unit. */
export const isSettled = (outcome: UnitFreshness): boolean =>
	UnitFreshness.$is("Fresh")(outcome) || UnitFreshness.$is("Applied")(outcome)

export interface EnsureReport {
	/** One entry per required unit this process can step; a unit it cannot is absent (the caller waits). */
	readonly byUnit: HashMap.HashMap<string, UnitFreshness>
	readonly elapsed: Duration.Duration
}

export const emptyReport: EnsureReport = { byUnit: HashMap.empty(), elapsed: Duration.zero }

/** The units the report settled: the caller does not wait on them. */
export const settledUnits = (report: EnsureReport): ReadonlySet<string> =>
	new Set(
		Arr.map(
			Arr.filter(HashMap.toEntries(report.byUnit), ([, outcome]) => isSettled(outcome)),
			([unit]) => unit
		)
	)

export interface ReadFreshnessShape {
	readonly enabled: boolean
	/** The units this process can step. */
	readonly units: ReadonlySet<string>
	/**
	 * Steps every required unit it can until it is settled or the deadline.
	 * Never fails: every problem is an outcome, and the caller waits for it.
	 */
	readonly ensure: (
		requirements: ReadonlyArray<FreshnessRequirement>,
		deadline: Duration.Duration
	) => Effect.Effect<EnsureReport>
}

/** Disabled: nothing is stepped, every read waits as before. */
export const disabled: ReadFreshnessShape = {
	enabled: false,
	units: new Set(),
	ensure: () => Effect.succeed(emptyReport),
}

/** The service; absent from the context it is {@link disabled}. */
export const ReadFreshness = Context.Reference<ReadFreshnessShape>(
	"graph-eventstore/projector/ReadFreshness",
	{ defaultValue: () => disabled }
)

// ============================================================================
// Placement (inline projections design §7)
// ============================================================================

/** Every unit's target, by id: a unit without one, or naming an undeclared target, does not compile. */
export type Placement<Units extends ReadonlyArray<CatchUpUnit<string>>, T extends string> = {
	readonly [K in Units[number]["id"]]: T
}

/** A target's means of writing: a `SqlClient` (its own pool and login). */
export type Targets<T extends string, E, R> = {
	readonly [K in T]: Layer.Layer<SqlClient.SqlClient, E, R>
}

/** A unit given to the layer is not INTERACTIVE: the drain owns it. */
export class ReadFreshnessConfigError extends Data.TaggedError("ReadFreshnessConfigError")<{
	readonly detail: string
}> {}

/** At most this many rows per step when a unit declares no requirement (INTERACTIVE's `maxBatch`). */
const DEFAULT_MAX_EVENTS = 200

interface Bound {
	readonly unit: CatchUpUnit<string>
	readonly client: SqlClient.SqlClient
	readonly maxEvents: number
}

/** One requirement per unit: the highest sequence, the union of the tags (none when any requirement has none). */
const mergeRequirements = (
	requirements: ReadonlyArray<FreshnessRequirement>
): ReadonlyArray<FreshnessRequirement> =>
	Arr.map(
		Object.values(Arr.groupBy(requirements, (r) => r.unit)),
		(group): FreshnessRequirement => ({
			unit: group[0].unit,
			to: Math.max(...Arr.map(group, (r) => r.to)),
			tags: Option.map(Option.all(Arr.map(group, (r) => r.tags)), (all) =>
				Arr.dedupe(Arr.flatten(all))
			),
		})
	)

/**
 * The layer: the units this process steps, where each one lives and the
 * targets' clients. Only INTERACTIVE units (or units declaring none) are
 * accepted. `concurrency` bounds the steps in flight per `ensure` (default 2:
 * one or two target connections per request).
 */
export const layer = <
	const Units extends ReadonlyArray<CatchUpUnit<string>>,
	const T extends string,
	E,
	R,
>(options: {
	readonly units: Units
	readonly placement: Placement<Units, T>
	readonly targets: Targets<T, E, R>
	readonly concurrency?: number
}): Layer.Layer<never, E | ReadFreshnessConfigError, R | EventStoreReader | Sequenced> =>
	Layer.effect(
		ReadFreshness,
		Effect.gen(function* () {
			const store = yield* EventStoreReader
			const sequenced = yield* Sequenced
			const refused = Arr.filter(options.units, (u) =>
				Option.exists(u.freshness, (f) => f.tier !== "INTERACTIVE")
			)
			if (Arr.isReadonlyArrayNonEmpty(refused)) {
				return yield* new ReadFreshnessConfigError({
					detail: `not INTERACTIVE, so not stepped at read time: ${Arr.map(refused, (u) => u.id).join(", ")}`,
				})
			}
			// One client per target, built once in the layer's scope.
			const placement: Readonly<Record<string, T>> = options.placement
			const targetNames = Arr.dedupe(Arr.map(options.units, (u) => placement[u.id]))
			const clients: HashMap.HashMap<string, SqlClient.SqlClient> = HashMap.fromIterable(
				yield* Effect.forEach(targetNames, (name) =>
					Effect.map(
						Layer.build(options.targets[name]),
						(context) => [name, Context.get(context, SqlClient.SqlClient)] as const
					)
				)
			)
			const bound = HashMap.fromIterable(
				Arr.map(options.units, (unit): readonly [string, Bound] => [
					unit.id,
					{
						unit,
						client: HashMap.getUnsafe(clients, placement[unit.id]),
						maxEvents: Option.match(unit.freshness, {
							onNone: () => DEFAULT_MAX_EVENTS,
							onSome: (f) => f.maxBatch,
						}),
					},
				])
			)
			return make(bound, store, sequenced, options.concurrency ?? 2)
		})
	)

const make = (
	bound: HashMap.HashMap<string, Bound>,
	store: Context.Service.Shape<typeof EventStoreReader>,
	sequenced: Sequenced["Service"],
	concurrency: number
): ReadFreshnessShape => {
	/** Steps one unit until it reaches `to`, someone else holds it, or the deadline. */
	const ensureUnit = (
		b: Bound,
		requirement: FreshnessRequirement,
		deadlineAt: number
	): Effect.Effect<UnitFreshness> => {
		const loop = (
			steps: number,
			applied: number
		): Effect.Effect<UnitFreshness, CatchUp.StepFailed> =>
			Effect.gen(function* () {
				const remaining = deadlineAt - (yield* Clock.currentTimeMillis)
				if (remaining <= 0) return UnitFreshness.OutOfTime()
				const outcome = yield* b.unit
					.step({ to: requirement.to, maxEvents: b.maxEvents })
					.pipe(
						Effect.provideService(SqlClient.SqlClient, b.client),
						Effect.provideService(EventStoreReader, store),
						Effect.provideService(Sequenced, sequenced),
						Effect.timeoutOption(Duration.millis(remaining))
					)
				return yield* Option.match(outcome, {
					onNone: () => Effect.succeed(UnitFreshness.OutOfTime()),
					onSome: (o: StepOutcome) =>
						CatchUp.StepOutcome.$match(o, {
							UpToDate: ({ checkpoint }) =>
								Effect.succeed(
									checkpoint < requirement.to
										? UnitFreshness.Unreached({ checkpoint })
										: steps === 0
											? UnitFreshness.Fresh({ checkpoint: Option.some(checkpoint) })
											: UnitFreshness.Applied({ checkpoint, steps, applied })
								),
							Advanced: (a) =>
								a.to >= requirement.to
									? Effect.succeed(
											UnitFreshness.Applied({
												checkpoint: a.to,
												steps: steps + 1,
												applied: applied + a.applied,
											})
										)
									: loop(steps + 1, applied + a.applied),
							Busy: () => Effect.succeed(UnitFreshness.Busy()),
							Paused: () => Effect.succeed(UnitFreshness.Paused()),
							SetupMismatch: ({ detail }) =>
								Effect.succeed(UnitFreshness.SetupMismatch({ detail })),
						}),
				})
			})
		return loop(0, 0).pipe(
			Effect.catchTag("StepFailed", (failed) =>
				Effect.as(
					Effect.logWarning(
						`Read freshness: step of ${failed.projectorId} failed; the read waits for it`,
						failed.cause
					),
					UnitFreshness.Failed({ message: String(failed.cause) })
				)
			)
		)
	}

	const handlesAny = (unit: CatchUpUnit<string>, tags: Option.Option<ReadonlyArray<string>>) =>
		Option.match(tags, {
			onNone: () => true,
			onSome: (emitted) => Arr.some(emitted, (tag) => unit.tags.includes(tag)),
		})

	const ensure: ReadFreshnessShape["ensure"] = (requirements, deadline) =>
		Effect.gen(function* () {
			const start = yield* Clock.currentTimeMillis
			const deadlineAt = start + Duration.toMillis(deadline)
			const steppable = Arr.getSomes(
				Arr.map(mergeRequirements(requirements), (r) =>
					Option.map(HashMap.get(bound, r.unit), (b) => [b, r] as const)
				)
			)
			const outcomes = yield* Effect.forEach(
				steppable,
				([b, r]) =>
					Effect.map(
						handlesAny(b.unit, r.tags)
							? ensureUnit(b, r, deadlineAt)
							: Effect.succeed(UnitFreshness.Fresh({ checkpoint: Option.none() })),
						(outcome) => [r.unit, outcome] as const
					),
				{ concurrency }
			)
			const elapsed = Duration.millis((yield* Clock.currentTimeMillis) - start)
			yield* Effect.annotateCurrentSpan({
				"read_freshness.units": steppable.length,
				"read_freshness.outcomes": Arr.map(outcomes, ([unit, o]) => `${unit}:${o._tag}`).join(","),
			})
			return { byUnit: HashMap.fromIterable(outcomes), elapsed }
		}).pipe(Effect.withSpan("read_freshness.ensure"))

	return {
		enabled: true,
		units: new Set(HashMap.keys(bound)),
		ensure,
	}
}

/** For a log line or a span: `unit:Outcome` pairs. */
export const describe = (report: EnsureReport): string =>
	pipe(
		HashMap.toEntries(report.byUnit),
		Arr.map(([unit, outcome]) => `${unit}:${outcome._tag}`),
		Arr.join(",")
	)
