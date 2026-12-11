/**
 * The command explorer (V05): every sequence of up to `depth`
 * commands on the memory store, each decided against a snapshot up to
 * `staleness` commands back, with each command's outcome.
 *
 * - **Plans, not ids.** A {@link CommandPlan} names a command, an index into
 *   its base inputs, an index per event-id input into the ids of that field's
 *   tag (in sequence order, so an index keeps naming the same event as the
 *   store grows) and a lag. It is interpreted at run time against the store.
 * - **Event-id inputs come from the store.** A field built with
 *   `eventIdSchema(registry, tag)` (or named in {@link CommandInputs.ids})
 *   takes every id of its tag the snapshot holds; the other fields come from
 *   {@link CommandInputs.values} or are drawn from the input schema's
 *   arbitrary by seed.
 * - **Time belongs to the command.** Each command runs under a fixed clock:
 *   its logical time is how many earlier accepted commands had the same name
 *   and input. Two orders of the same commands then append the same events
 *   with the same ids.
 * - **Concurrency is a stale snapshot.** A command with lag `l` captures its
 *   context at the position the store had `l` commands back and appends with
 *   `validatedAgainst` that context, as a concurrent writer would. The memory
 *   store checks the lock inside the write (T21), so a `Conflict` is a legal
 *   outcome, not a failure.
 * - **Outcomes.** `Accepted` (the events appended), `Refused` (every
 *   violation) or `Conflict` (the optimistic lock).
 * - **Reductions.** A visited state is keyed by the sorted ids of the events
 *   at each snapshot a later command may still read, so two orders reaching
 *   the same events are explored on from once. Two fresh (lag 0) commands
 *   whose emitted events match none of each other's context filters
 *   (`filterMatcher`) are independent: once one order is explored the other
 *   is skipped (sleep sets).
 * - **Bounds.** `budget` caps the sequences explored; `truncated` says it was
 *   reached.
 * - **Outcomes table.** Per command, each event it declares and each refusal
 *   its requirements declare, with the shortest sequence that reaches it, so
 *   an unreachable refusal is visible; {@link report} prints it.
 * - **Seeded walks.** {@link walk} draws random sequences for depths beyond
 *   exhaustive search, reproducible from their seed.
 *
 * Replicas (V07) run commands the same way, in `Replicas.ts`. Rules (V06) are checked by `Rules.ts` over
 * the sequences explored here, each read back with {@link replay}.
 *
 * @module
 */
import { Sequenced } from "../StoreCapabilities.js"
import { Arbitrary, Clock, DateTime, Effect, Layer, Option, Result, Schema, Stream } from "effect"

import { isCanonicalValue } from "../EventHash.js"
import { filterMatcher } from "../FilterMatch.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { ownPositions, sequencePosition, sequenceRange, sequenceOf } from "../Position.js"
import { eventIdFields } from "../StoreSchemas.js"

import type { RequirementViolation } from "../CommandBuilder.js"
import type { AnyCommandDefinition } from "../CommandRegistry.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { MatchableEvent } from "../FilterMatch.js"
import type { CaptureOptions, ReadContext } from "../ReadContext.js"
import type { Duration } from "effect"
import type { FilterExpr } from "../LineageEventFilter.js"

// ============================================================================
// Plans and outcomes
// ============================================================================

/** One command to run, interpreted at run time against the store. */
export interface CommandPlan {
	readonly command: string
	/** Index into the command's base inputs (the `values` combinations times the seeds). */
	readonly input: number
	/** Event-id field → index into the ids of its tag at the snapshot, in sequence order. */
	readonly picks: Readonly<Record<string, number>>
	/** How many commands back the snapshot is: 0 decides against the current store. */
	readonly lag: number
}

/** What one command did. */
export type Outcome =
	| {
			readonly _tag: "Accepted"
			/** The events the command appended, in chain order. */
			readonly events: ReadonlyArray<{ readonly id: string; readonly tag: string }>
	  }
	| {
			readonly _tag: "Refused"
			/** Every violated requirement, in declaration order. */
			readonly violations: ReadonlyArray<RequirementViolation>
	  }
	| {
			readonly _tag: "Conflict"
			readonly expectedSequence: number
			readonly actualSequence: number
	  }

/** One command of an explored sequence. */
export interface Step {
	readonly plan: CommandPlan
	/** The encoded input the command ran with. */
	readonly input: unknown
	/** The sequence number its context was captured at. */
	readonly snapshot: number
	/** Its logical time, in seconds after {@link EPOCH}. */
	readonly time: number
	readonly outcome: Outcome
}

/** The result of {@link run}. */
export interface Exploration {
	/** Every sequence explored, each once, in the order the search reached them. */
	readonly sequences: ReadonlyArray<ReadonlyArray<Step>>
	/** Distinct states (see the module comment) the search went on from. */
	readonly states: number
	/** Sequences not explored on from because their state was already explored at least as far. */
	readonly visitedSkips: number
	/** Commands not run because an independent order already covered them. */
	readonly independentSkips: number
	/** Whether `budget` stopped the search before it was exhaustive. */
	readonly truncated: boolean
	/** The seed of {@link walk}; `undefined` for an exhaustive {@link run}. */
	readonly seed: number | undefined
	/** Per command explored: what it can do, and the shortest sequence that does it (see {@link report}). */
	readonly outcomes: ReadonlyArray<CommandOutcomes>
}

/** One row of the outcomes table: an event or a refusal, and the shortest sequence reaching it. */
export interface Reached {
	/** The event tag or the refusal's `errorTypeName`. */
	readonly name: string
	/** The fewest commands ending in it (the first found among equals); `undefined` when none did. */
	readonly shortest: ReadonlyArray<Step> | undefined
}

/** One command's part of the outcomes table. */
export interface CommandOutcomes {
	readonly command: string
	/** Each tag the command declares in `.emits([...])`. */
	readonly events: ReadonlyArray<Reached>
	/** Each refusal its requirements declare (`errorTypeName`), in declaration order. */
	readonly refusals: ReadonlyArray<Reached>
	/** The shortest sequence ending in this command's `Conflict`, if any. */
	readonly conflict: ReadonlyArray<Step> | undefined
}

// ============================================================================
// Options
// ============================================================================

/** How one command's inputs are formed. */
export interface CommandInputs {
	/**
	 * Fields that hold an event id, with the tag the id is drawn from. Fields
	 * built with `eventIdSchema(registry, tag)` are found without this.
	 */
	readonly ids?: Readonly<Record<string, string>>
	/** Encoded values to try for other fields; every combination is a base input. */
	readonly values?: Readonly<Record<string, ReadonlyArray<unknown>>>
	/** How many seeds draw the remaining fields from the input schema (default 1). */
	readonly seeds?: number
}

export interface ExploreOptions {
	/** The most commands in a sequence (default 3). */
	readonly depth?: number
	/** The most commands back a snapshot may be (default 1; 0 is sequential). */
	readonly staleness?: number
	/** The most sequences explored before the search stops, `truncated` (default 10 000). */
	readonly budget?: number
	/** The commands explored, by name (default: every command of the registry). */
	readonly commands?: ReadonlyArray<string>
	/** Per command name: how its inputs are formed. */
	readonly inputs?: Readonly<Record<string, CommandInputs>>
	/** Runs on the empty store before every sequence (seed events, say). */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore>
}

/** Options of {@link walk}: those of {@link run} but the budget, and the seed. */
export interface WalkOptions extends Omit<ExploreOptions, "budget"> {
	/** The seed every draw comes from. */
	readonly seed: number
	/** How many walks (default 100). */
	readonly walks?: number
	/** The most commands in a walk (default 10). */
	readonly depth?: number
}

/** What the explorer reads of a command registry. */
export interface AnyCommandRegistry {
	readonly eventRegistry: SealedEventRegistry
	readonly commands: Readonly<Record<string, AnyCommandDefinition>>
}

/** Logical time 0 (2026-01-01T00:00:00Z); one tick is one second. */
export const EPOCH = Date.UTC(2026, 0, 1)

// ============================================================================
// Snapshots
// ============================================================================

/**
 * The position a command with `lag` decides against: the store's position
 * `lag` commands back. Until positions land (PR65–PR72) a position is a
 * sequence number; this is the one line that changes then.
 */
export const snapshotAt = (positions: ReadonlyArray<number>, lag: number): number =>
	positions[positions.length - 1 - lag]!

type AnyFilters = Readonly<Record<string, FilterExpr<SealedEventRegistry>>>

/**
 * The store, with every `captureContext` taken at `sequence` (as the store
 * would have captured it then) and its filters passed to `onCapture`.
 */
const snapshotStore = (sequence: number, onCapture: (filters: AnyFilters) => void) =>
	Layer.effect(
		EventStore,
		Effect.map(Effect.service(EventStore), (store) => ({
			...store,
			captureContext: ((filters: AnyFilters, options?: CaptureOptions<AnyFilters>) => {
				onCapture(filters)
				return Effect.map(
					Effect.all(
						Object.fromEntries(
							Object.entries(filters).map(([key, filter]) => [key, ownPositions(store.query(filter, sequenceRange({ upTo: sequence })))])
						)
					),
					(streams) =>
						({
							streams,
							at: sequencePosition(sequence),
							filters,
							...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
						}) as unknown as ReadContext<SealedEventRegistry>
				)
			}) as typeof store.captureContext,
		}))
	)

/** A clock that stands still at logical time `time` (shared with `Replicas.ts`). */
export const fixedClock = (time: number) => {
	const millis = EPOCH + time * 1000
	const nanos = BigInt(millis) * 1_000_000n
	return {
		currentTimeMillisUnsafe: () => millis,
		currentTimeMillis: Effect.succeed(millis),
		currentTimeNanosUnsafe: () => nanos,
		currentTimeNanos: Effect.succeed(nanos),
		monotonicTimeNanosUnsafe: () => nanos,
		monotonicTimeNanos: Effect.succeed(nanos),
		sleep: (_: Duration.Duration) => Effect.void,
	}
}

// ============================================================================
// Inputs
// ============================================================================

/** A command with its inputs formed (shared with `Replicas.ts`). */
export interface CommandModel {
	readonly command: AnyCommandDefinition
	/** Event-id field → tag. */
	readonly ids: ReadonlyArray<readonly [string, string]>
	/** Encoded inputs without their id fields. */
	readonly bases: ReadonlyArray<Readonly<Record<string, unknown>>>
}

/** The struct fields of a command's input schema, or none when it is not a struct. */
const fieldsOf = (command: AnyCommandDefinition): Readonly<Record<string, Schema.Top>> =>
	(command.inputSchema as { readonly fields?: Record<string, Schema.Top> }).fields ?? {}

/** How many times a non-canonical draw is drawn again, and the seed step between draws. */
const CANONICAL_REDRAWS = 16
const REDRAW_STRIDE = 1_000_003

/** A command's inputs: its event-id fields and its base inputs (shared with `Replicas.ts`). */
export const modelOf = (command: AnyCommandDefinition, inputs: CommandInputs = {}) =>
	Effect.gen(function* () {
		const fields = fieldsOf(command)
		const detected = eventIdFields(command.inputSchema as Schema.Top)
		const ids = Object.entries({ ...Object.fromEntries(detected), ...inputs.ids })
		const fixed = Object.entries(inputs.values ?? {})
		const taken = new Set([...ids.map(([key]) => key), ...fixed.map(([key]) => key)])
		const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => !taken.has(key)))

		// The remaining fields, drawn by seed and encoded (redrawn while a
		// string is one an append would refuse).
		const drawn: Array<Record<string, unknown>> = []
		if (Object.keys(rest).length === 0) drawn.push({})
		else {
			const schema = Schema.Struct(rest) as unknown as Schema.Codec<unknown, unknown, unknown, unknown>
			const arbitrary = Arbitrary.schema(schema)
			const encode = Schema.encodeUnknownEffect(schema)
			for (let seed = 0; seed < (inputs.seeds ?? 1); seed++) {
				for (let retry = 0; retry <= CANONICAL_REDRAWS; retry++) {
					const [value] = yield* Effect.orDie(
Arbitrary.sampleEffect(arbitrary, { count: 1, seed: seed + retry * REDRAW_STRIDE }))
					const encoded = yield* Effect.option(encode(value) as Effect.Effect<unknown, unknown>)
					if (Option.isSome(encoded) && isCanonicalValue(encoded.value)) {
						drawn.push(encoded.value as Record<string, unknown>)
						break
					}
				}
			}
		}
		const bases = fixed.reduce<ReadonlyArray<Record<string, unknown>>>(
			(acc, [key, values]) => acc.flatMap((base) => values.map((value) => ({ ...base, [key]: value }))),
			drawn
		)
		return { command, ids, bases } satisfies CommandModel
	})

/** Every combination of one index per entry, each below its bound. */
const combinations = (bounds: ReadonlyArray<number>): ReadonlyArray<ReadonlyArray<number>> =>
	bounds.reduce<ReadonlyArray<ReadonlyArray<number>>>(
		(acc, bound) => acc.flatMap((prefix) => Array.from({ length: bound }, (_, i) => [...prefix, i])),
		[[]]
	)

// ============================================================================
// The store as seen by the explorer
// ============================================================================

interface StoredEvent {
	readonly sequence: number
	readonly matchable: MatchableEvent
}

/** Every event in the store, in sequence order, with its ancestor closure. */
const eventsOf = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const tags = Object.keys(registry.events)
		const nodes = (yield* Effect.forEach(tags, (tag) =>
			Effect.orDie(Effect.flatMap(store.query(makeLineageEventFilter(registry, tag, {}), { decode: false }), Stream.runCollect))
		))
			.flat()
			.sort((a, b) => sequenceOf(a) - sequenceOf(b))
		const ancestors = new Map<string, ReadonlyArray<string>>()
		return nodes.map((node): StoredEvent => {
			const parents = Object.values(node.parents)
			const closure = [...new Set(parents.flatMap((parent) => [parent, ...(ancestors.get(parent) ?? [])]))]
			ancestors.set(node.id, closure)
			return {
				sequence: sequenceOf(node),
				matchable: {
					id: node.id,
					tag: node.tag,
					occurredAt: DateTime.toEpochMillis(node.occurredAt),
					payload: node.encodedPayload,
					ancestors: closure,
				},
			}
		})
	})

// ============================================================================
// Running one command
// ============================================================================

/** A plan interpreted against a state: the concrete command it stands for. */
interface Decision {
	readonly plan: CommandPlan
	readonly model: CommandModel
	readonly input: Readonly<Record<string, unknown>>
	readonly snapshot: number
	/** Command and input: what "the same command" means for time and independence. */
	readonly key: string
}

/** What running a decision told the search, besides its outcome. */
interface Effects {
	readonly emitted: ReadonlyArray<MatchableEvent>
	readonly filters: ReadonlyArray<FilterExpr<SealedEventRegistry>>
}

/**
 * Runs one command on the store in context, its context captured at
 * `snapshot` and its clock standing at `time` (shared with `Replicas.ts`).
 */
export const runDecision = (
	decision: Pick<Decision, "input" | "snapshot"> & { readonly model: Pick<CommandModel, "command"> },
	time: number
) =>
	Effect.gen(function* () {
		const filters: Array<FilterExpr<SealedEventRegistry>> = []
		const result = yield* (
			decision.model.command.execute(decision.input) as Effect.Effect<
				Result.Result<{ readonly insertedIds: ReadonlyArray<string> }, { readonly _tag: string }>,
				unknown,
				EventStore
			>
		).pipe(
			Effect.provide(snapshotStore(decision.snapshot, (captured) => filters.push(...Object.values(captured)))),
			// The clock the store stamps `occurredAt` from.
			Effect.provideService(Clock.Clock, fixedClock(time)),
			Effect.orDie
		)
		if (Result.isSuccess(result)) {
			const store = yield* EventStore
			const events = yield* Effect.forEach(result.success.insertedIds, (id) =>
				Effect.map(Effect.orDie(store.getById(id)), (node) => ({ id: node.id as string, tag: node.tag as string }))
			)
			return { outcome: { _tag: "Accepted", events } as Outcome, filters }
		}
		const failure = result.failure as
			| { readonly _tag: "RequirementFailed"; readonly violations: ReadonlyArray<RequirementViolation> }
			| { readonly _tag: "OptimisticLockError"; readonly expectedSequence: number; readonly actualSequence: number }
			| { readonly _tag: string }
		switch (failure._tag) {
			case "RequirementFailed":
				return {
					outcome: { _tag: "Refused", violations: (failure as { violations: ReadonlyArray<RequirementViolation> }).violations } as Outcome,
					filters,
				}
			case "OptimisticLockError": {
				const { expectedSequence, actualSequence } = failure as { expectedSequence: number; actualSequence: number }
				return { outcome: { _tag: "Conflict", expectedSequence, actualSequence } as Outcome, filters }
			}
			default:
				return yield* Effect.die(
					new Error(`Command "${decision.model.command.name}" did not decide on input ${JSON.stringify(decision.input)}: ${String(failure)}`)
				)
		}
	})

// ============================================================================
// The search
// ============================================================================

/** A command of a sequence, with what replaying it needs. */
interface Taken {
	readonly decision: Decision
	readonly time: number
	readonly step: Step
}

/** What a state looks like to the search, read from the store after replaying a sequence. */
interface StateView {
	/** The position after the setup and after each command. */
	readonly positions: ReadonlyArray<number>
	readonly events: ReadonlyArray<StoredEvent>
}

/** A fresh command run once from a state, for the independence test. */
interface Done extends Effects {
	readonly key: string
}

/** Neither's emitted events match the other's context filters (`filterMatcher`). */
const independent = (a: Effects, b: Effects): boolean => {
	const touches = (events: ReadonlyArray<MatchableEvent>, filters: ReadonlyArray<FilterExpr<SealedEventRegistry>>) =>
		filters.some((filter) => {
			const matches = filterMatcher(filter)
			return events.some((event) => matches(event))
		})
	return !touches(a.emitted, b.filters) && !touches(b.emitted, a.filters)
}

/** How many accepted commands of `sequence` had this key: the next one's logical time. */
const timeOf = (sequence: ReadonlyArray<Taken>, key: string): number =>
	sequence.filter((taken) => taken.decision.key === key && taken.step.outcome._tag === "Accepted").length

/** The ids at each snapshot a later command may read, and the logical clocks in use. */
const stateKey = (view: StateView, sequence: ReadonlyArray<Taken>, staleness: number): string => {
	const windows = Array.from({ length: Math.min(staleness, view.positions.length - 1) + 1 }, (_, lag) => {
		const at = snapshotAt(view.positions, lag)
		return view.events
			.filter((event) => event.sequence <= at)
			.map((event) => event.matchable.id)
			.sort()
			.join(",")
	})
	const clocks = [
		...new Set(sequence.filter((taken) => taken.step.outcome._tag === "Accepted").map((t) => t.decision.key)),
	]
		.map((key) => `${key}#${timeOf(sequence, key)}`)
		.sort()
	return JSON.stringify([windows, clocks])
}

/** The commands of a search, how a sequence is replayed, and the decisions a state offers. */
const searchSpace = (registry: AnyCommandRegistry, options: ExploreOptions) =>
	Effect.gen(function* () {
		const staleness = options.staleness ?? 1
		const eventRegistry = registry.eventRegistry
		const names = options.commands ?? Object.keys(registry.commands)
		const models = yield* Effect.forEach(names, (name) => {
			const command = registry.commands[name]
			return command === undefined
				? Effect.die(new Error(`Explore: no command "${name}" in the registry`))
				: modelOf(command, options.inputs?.[name])
		})

		/**
		 * Replays `sequence` on a fresh store, then runs `then` on it. The setup
		 * runs at logical time 0, so its events have the same ids on every replay
		 * and every run.
		 */
		const onReplay = <A>(
			sequence: ReadonlyArray<Taken>,
			then: (positions: ReadonlyArray<number>) => Effect.Effect<A, never, EventStore>
		): Effect.Effect<A> =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const sequenced = yield* Sequenced
				const position = Effect.orDie(sequenced.head.current)
				if (options.setup !== undefined)
					yield* Effect.orDie(options.setup).pipe(Effect.provideService(Clock.Clock, fixedClock(0)))
				const positions = [yield* position]
				for (const taken of sequence) {
					yield* runDecision(taken.decision, taken.time)
					positions.push(yield* position)
				}
				return yield* then(positions)
			}).pipe(Effect.provide(InMemoryStoreLayer(eventRegistry)))

		/** The state after replaying a sequence, as the search sees it. */
		const viewOf = (positions: ReadonlyArray<number>) =>
			Effect.map(eventsOf(eventRegistry), (events): StateView => ({ positions, events }))

		/** The decisions a state offers, each plan once per distinct snapshot. */
		const decisionsAt = (view: StateView): ReadonlyArray<Decision> => {
			const decisions: Array<Decision> = []
			const lags = Math.min(staleness, view.positions.length - 1)
			for (const model of models) {
				const seen = new Set<number>()
				for (let lag = 0; lag <= lags; lag++) {
					const snapshot = snapshotAt(view.positions, lag)
					if (seen.has(snapshot)) continue
					seen.add(snapshot)
					const pools = model.ids.map(([, tag]) =>
						view.events
							.filter((event) => event.sequence <= snapshot && event.matchable.tag === tag)
							.map((event) => event.matchable.id)
					)
					for (const [index, base] of model.bases.entries()) {
						for (const picks of combinations(pools.map((pool) => pool.length))) {
							const input = {
								...base,
								...Object.fromEntries(model.ids.map(([key], i) => [key, pools[i]![picks[i]!]])),
							}
							decisions.push({
								plan: {
									command: model.command.name,
									input: index,
									picks: Object.fromEntries(model.ids.map(([key], i) => [key, picks[i]!])),
									lag,
								},
								model,
								input,
								snapshot,
								key: `${model.command.name} ${JSON.stringify(input)}`,
							})
						}
					}
				}
			}
			return decisions
		}

		return { staleness, eventRegistry, models, onReplay, viewOf, decisionsAt }
	})

/**
 * Explores every sequence of up to `depth` commands of `registry` on a fresh
 * memory store per sequence (see the module comment).
 */
export const run = (registry: AnyCommandRegistry, options: ExploreOptions = {}): Effect.Effect<Exploration> =>
	Effect.gen(function* () {
		const depth = options.depth ?? 3
		const budget = options.budget ?? 10_000
		const { staleness, eventRegistry, models, onReplay, viewOf, decisionsAt } = yield* searchSpace(registry, options)

		const sequences: Array<ReadonlyArray<Step>> = []
		const visited = new Map<string, Array<{ readonly remaining: number; readonly sleep: ReadonlySet<string> }>>()
		let visitedSkips = 0
		let independentSkips = 0
		let truncated = false

		const explore = (sequence: ReadonlyArray<Taken>, sleep: ReadonlyArray<Done>): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (sequence.length >= depth || truncated) return
				const view = yield* onReplay(sequence, viewOf)

				// A state already explored at least as far, with no more asleep, is skipped.
				const key = stateKey(view, sequence, staleness)
				const remaining = depth - sequence.length
				const asleep = new Set(sleep.map((done) => done.key))
				const seen = visited.get(key) ?? []
				if (seen.some((entry) => entry.remaining >= remaining && [...entry.sleep].every((k) => asleep.has(k)))) {
					visitedSkips++
					return
				}
				visited.set(key, [...seen, { remaining, sleep: asleep }])

				const current = snapshotAt(view.positions, 0)
				const done: Array<Done> = []
				for (const decision of decisionsAt(view)) {
					const fresh = decision.snapshot === current
					if (fresh && asleep.has(decision.key)) {
						independentSkips++
						continue
					}
					if (sequences.length >= budget) {
						truncated = true
						return
					}
					const time = timeOf(sequence, decision.key)
					const { outcome, effects } = yield* onReplay(sequence, () =>
						Effect.gen(function* () {
							const { outcome, filters } = yield* runDecision(decision, time)
							const emitted = (yield* eventsOf(eventRegistry))
								.filter((event) => event.sequence > current)
								.map((event) => event.matchable)
							return { outcome, effects: { emitted, filters } }
						})
					)
					const step: Step = { plan: decision.plan, input: decision.input, snapshot: decision.snapshot, time, outcome }
					const next = [...sequence, { decision, time, step }]
					sequences.push(next.map((taken) => taken.step))

					// Sleep sets: a fresh command independent of this one stays
					// asleep below it, since the other order already ran.
					const childSleep = fresh
						? [...sleep, ...done].filter((other) => other.key !== decision.key && independent(other, effects))
						: []
					yield* explore(next, childSleep)
					if (fresh) done.push({ key: decision.key, ...effects })
				}
			})

		yield* explore([], [])
		return {
			sequences,
			states: visited.size,
			visitedSkips,
			independentSkips,
			truncated,
			seed: undefined,
			outcomes: outcomesOf(models, sequences),
		}
	})

// ============================================================================
// Replay
// ============================================================================

/**
 * Replays an explored sequence on a fresh memory store of `registry`: the
 * setup at logical time 0, then each step's command with its input, snapshot
 * and logical time, as the search ran it (ids and sequence numbers come out
 * the same). Then runs `then` on that store. The rules checker (V06) reads
 * each history this way.
 */
export const replay = <A, E>(
	registry: AnyCommandRegistry,
	steps: ReadonlyArray<Step>,
	then: Effect.Effect<A, E, EventStore>,
	options: Pick<ExploreOptions, "setup"> = {}
): Effect.Effect<A, E> =>
	Effect.gen(function* () {
		if (options.setup !== undefined)
			yield* Effect.orDie(options.setup).pipe(Effect.provideService(Clock.Clock, fixedClock(0)))
		for (const step of steps) {
			const command = registry.commands[step.plan.command]
			if (command === undefined) return yield* Effect.die(new Error(`Explore.replay: no command "${step.plan.command}" in the registry`))
			yield* runDecision(
				{ model: { command }, input: step.input as Readonly<Record<string, unknown>>, snapshot: step.snapshot },
				step.time
			)
		}
		return yield* then
	}).pipe(Effect.provide(InMemoryStoreLayer(registry.eventRegistry)))

// ============================================================================
// Seeded walks
// ============================================================================

/** A small seeded generator (mulberry32): the same seed gives the same draws. */
const generator = (seed: number) => {
	let state = seed >>> 0
	return (bound: number): number => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = state
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * bound)
	}
}

/**
 * Random walks for depths beyond exhaustive search: `walks` sequences of up
 * to `depth` commands, each command drawn uniformly from the decisions its
 * state offers (every plan, input, id pick and lag, as {@link run} would
 * try). The draws come from `seed` alone, so a walk is reproducible from its
 * seed. Each prefix of a walk is a sequence of the result, once; `truncated`
 * is false, and the outcomes table says what the walks reached, not what is
 * reachable.
 */
export const walk = (
	registry: AnyCommandRegistry,
	options: WalkOptions
): Effect.Effect<Exploration> =>
	Effect.gen(function* () {
		const depth = options.depth ?? 10
		const walks = options.walks ?? 100
		const { staleness, models, onReplay, viewOf, decisionsAt } = yield* searchSpace(registry, options)
		const draw = generator(options.seed)

		const sequences: Array<ReadonlyArray<Step>> = []
		const recorded = new Set<string>()
		const states = new Set<string>()
		for (let w = 0; w < walks; w++) {
			const sequence: Array<Taken> = []
			while (sequence.length < depth) {
				const taken = yield* onReplay(sequence, (positions) =>
					Effect.gen(function* () {
						const view = yield* viewOf(positions)
						states.add(stateKey(view, sequence, staleness))
						const decisions = decisionsAt(view)
						if (decisions.length === 0) return undefined
						const decision = decisions[draw(decisions.length)]!
						const time = timeOf(sequence, decision.key)
						const { outcome } = yield* runDecision(decision, time)
						const step: Step = { plan: decision.plan, input: decision.input, snapshot: decision.snapshot, time, outcome }
						return { decision, time, step } satisfies Taken
					})
				)
				if (taken === undefined) break
				sequence.push(taken)
				const steps = sequence.map((t) => t.step)
				const key = JSON.stringify(steps.map((step) => step.plan))
				if (!recorded.has(key)) {
					recorded.add(key)
					sequences.push(steps)
				}
			}
		}
		return {
			sequences,
			states: states.size,
			visitedSkips: 0,
			independentSkips: 0,
			truncated: false,
			seed: options.seed,
			outcomes: outcomesOf(models, sequences),
		}
	})

// ============================================================================
// The outcomes table
// ============================================================================

/** The fewest commands that end with `reaches` true of their last step, or `undefined`. */
const shortest = (
	sequences: ReadonlyArray<ReadonlyArray<Step>>,
	command: string,
	reaches: (outcome: Outcome) => boolean
): ReadonlyArray<Step> | undefined => {
	let best: ReadonlyArray<Step> | undefined
	for (const sequence of sequences) {
		const last = sequence[sequence.length - 1]!
		if (last.plan.command !== command || !reaches(last.outcome)) continue
		if (best === undefined || sequence.length < best.length) best = sequence
	}
	return best
}

const outcomesOf = (
	models: ReadonlyArray<CommandModel>,
	sequences: ReadonlyArray<ReadonlyArray<Step>>
): ReadonlyArray<CommandOutcomes> =>
	models.map(({ command }) => ({
		command: command.name,
		events: command.emits.map((tag: string) => ({
			name: tag,
			shortest: shortest(
				sequences,
				command.name,
				(outcome) => outcome._tag === "Accepted" && outcome.events.some((event) => event.tag === tag)
			),
		})),
		refusals: [...new Set(command.requirementErrors.map((error: { errorTypeName: string }) => error.errorTypeName))].map(
			(name) => ({
				name,
				shortest: shortest(
					sequences,
					command.name,
					(outcome) =>
						outcome._tag === "Refused" && outcome.violations.some((violation) => violation.errorTypeName === name)
				),
			})
		),
		conflict: shortest(sequences, command.name, (outcome) => outcome._tag === "Conflict"),
	}))

/** One step as the report prints it: the command, its input with event ids as `#pick`, and its lag. */
export const formatStep = (step: Step): string => {
	const input =
		typeof step.input === "object" && step.input !== null
			? `{${Object.entries(step.input)
					.map(([key, value]) => `${key}: ${key in step.plan.picks ? `#${step.plan.picks[key]}` : JSON.stringify(value)}`)
					.join(", ")}}`
			: JSON.stringify(step.input)
	return `${step.plan.command} ${input}${step.plan.lag > 0 ? ` (stale ${step.plan.lag})` : ""}`
}

/**
 * The outcomes table as text: per command, each event it declares and each
 * refusal it declares, with the shortest sequence reaching it (`→` between
 * commands, an event-id input as `#n`, the n-th id of its tag in sequence
 * order), and a conflict when one was reached. A row no sequence reached says
 * `unreachable` after an exhaustive search, `not reached` after a truncated
 * one or a walk.
 */
export const report = (exploration: Exploration): string => {
	const complete = !exploration.truncated && exploration.seed === undefined
	const missing = complete ? "unreachable" : "not reached"
	const header =
		exploration.seed === undefined
			? `Explored ${exploration.sequences.length} sequences, ${exploration.states} states` +
				(exploration.truncated ? " (truncated at the budget)" : "")
			: `Walked ${exploration.sequences.length} sequences from seed ${exploration.seed}, ${exploration.states} states`
	const row = (label: string, reached: ReadonlyArray<Step> | undefined) =>
		`  ${label}: ${reached === undefined ? missing : reached.map(formatStep).join(" → ")}`
	const lines = [header]
	for (const command of exploration.outcomes) {
		lines.push(command.command)
		for (const event of command.events) lines.push(row(`emits ${event.name}`, event.shortest))
		for (const refusal of command.refusals) lines.push(row(`refuses ${refusal.name}`, refusal.shortest))
		if (command.conflict !== undefined) lines.push(row("conflict", command.conflict))
	}
	return lines.join("\n")
}
