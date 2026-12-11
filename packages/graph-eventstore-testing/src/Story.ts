/**
 * A minimal story (V08, second half): **given** a chain, **when** a command,
 * **then** the events it appends or its refusal, on a fresh memory store,
 * strict about what is not asserted. A counterexample of `Verify.model` is
 * printed as one ({@link fromCounterexample}), to paste into a test.
 *
 *     yield* Story.make(Library)
 *       .given((chain) => chain
 *         .add("ba1", { tag: "BookAdded", payload: { title: "…", isbn: "…" }, backlinks: {} })
 *         .add("mr1", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} }))
 *       .when("LoanBook", { book: Story.ref("ba1"), member: Story.ref("mr1") })
 *       .then({ bl1: "BookLoaned" })
 *       .run()
 *
 * - **Given** runs at logical time 0 (`Explore.EPOCH`), as `Verify.model`'s
 *   setup does, so the same chain gets the same ids. Each named node of the
 *   chain is a ref; `given(setup)` takes an effect instead (names nothing).
 * - **When** runs the command as the explorer does (`Explore.runDecision`):
 *   its logical time is how many earlier accepted commands had the same name
 *   and input, and `{ stale: n }` decides it against the store as it was `n`
 *   commands back (the given counts as the first position). An input value
 *   `Story.ref(name)` is the id of a named event, anywhere in the input.
 * - **Then** is strict. Every `when` is followed by exactly one of `then`
 *   (the events it appended, in chain order, by tag: a record names them as
 *   refs for later inputs, a list does not), `refused` (the violated
 *   requirements' `errorTypeName`s, in declaration order) or `conflict` (the
 *   optimistic lock). An outcome that differs, or a `when` with nothing
 *   asserted, fails the story.
 * - **Rules.** After the last step every always and stable rule of the model
 *   is checked on the store (`Rules.failuresHere`); a broken one fails the
 *   story with its instance and answer. A counterexample's story therefore
 *   fails the way `Verify.model` did.
 *
 * {@link mermaid} draws a played story's DAG. Out of scope (later todos):
 * clocks, stubs and the rest of Alchemy's `Story`.
 *
 * @module
 */
import { Clock, Data, Effect, Stream } from "effect"
import { DraftEventChain, EventStore, makeLineageEventFilter, Sequenced } from "graph-eventstore"
import { sequenceOf } from "graph-eventstore/internal"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import * as Explore from "./laws/Explore.js"
import * as Rules from "./laws/Rules.js"

import type { SealedEventRegistry } from "graph-eventstore"
import type { AnyRule } from "./internal/coreSource.js"

// ============================================================================
// Refs
// ============================================================================

const RefTypeId: unique symbol = Symbol.for("graph-eventstore-testing/Story/Ref")

/** The id of a named event, resolved when the step runs. */
export interface Ref {
	readonly [RefTypeId]: typeof RefTypeId
	readonly name: string
}

/** The id of the event named `name` (a named node of the given chain, or a name a `then` bound). */
export const ref = (name: string): Ref => ({ [RefTypeId]: RefTypeId, name })

export const isRef = (value: unknown): value is Ref =>
	typeof value === "object" && value !== null && (value as { [RefTypeId]?: unknown })[RefTypeId] === RefTypeId

// ============================================================================
// The story
// ============================================================================

/** What a story reads of a model: its commands and its rules (a `Model.Model` is one). */
export interface StoryModel {
	readonly name?: string
	readonly commands: Explore.AnyCommandRegistry
	readonly rules: ReadonlyArray<AnyRule>
}

/** What a `when` is expected to do. */
export type Expected =
	| { readonly _tag: "Events"; readonly events: ReadonlyArray<readonly [name: string | undefined, tag: string]> }
	| { readonly _tag: "Refused"; readonly errorTypeNames: ReadonlyArray<string> }
	| { readonly _tag: "Conflict" }

/** One event of a given written as data (what {@link fromCounterexample} prints): backlinks name earlier events. */
export interface GivenEvent {
	readonly name: string
	readonly tag: string
	/** The encoded payload. */
	readonly payload: unknown
	/** Role → the name of an earlier event of the given, or a list of them. */
	readonly backlinks: Readonly<Record<string, string | ReadonlyArray<string>>>
}

export type Given =
	| { readonly _tag: "Chain"; readonly build: (chain: DraftEventChain<SealedEventRegistry, {}, {}, never>) => unknown }
	| { readonly _tag: "Setup"; readonly setup: Effect.Effect<unknown, unknown, EventStore> }
	| { readonly _tag: "Events"; readonly events: ReadonlyArray<GivenEvent> }

export interface When {
	readonly command: string
	readonly input: unknown
	/** How many commands back its snapshot is (0: the current store). */
	readonly stale: number
	readonly expected: Expected | undefined
	/**
	 * When nothing is expected (a story built by the shrinker), the prefix the
	 * appended events are bound under: `${bind}0`, `${bind}1`, … in chain order.
	 */
	readonly bind?: string
}

/** A story: a model, what is given, and the steps. Immutable; each method returns a new story. */
export class Story<Reg extends SealedEventRegistry = SealedEventRegistry, Commands extends string = string> {
	constructor(
		readonly model: StoryModel,
		readonly givens: ReadonlyArray<Given> = [],
		readonly steps: ReadonlyArray<When> = []
	) {}

	/** Appends a chain built from an empty one, at logical time 0; its named nodes become refs. */
	given(build: (chain: DraftEventChain<Reg, {}, {}, never>) => unknown): Story<Reg, Commands>
	/** Runs an effect on the store at logical time 0 (a model's setup, say); it names nothing. */
	given(setup: Effect.Effect<unknown, unknown, EventStore>): Story<Reg, Commands>
	given(
		buildOrSetup: ((chain: DraftEventChain<Reg, {}, {}, never>) => unknown) | Effect.Effect<unknown, unknown, EventStore>
	): Story<Reg, Commands> {
		const given: Given =
			typeof buildOrSetup === "function"
				? { _tag: "Chain", build: buildOrSetup as never }
				: { _tag: "Setup", setup: buildOrSetup }
		return new Story(this.model, [...this.givens, given], this.steps)
	}

	/** Runs `command` with `input` (refs resolved), against the store `stale` commands back. */
	when(command: Commands, input: unknown, options: { readonly stale?: number } = {}): Story<Reg, Commands> {
		return new Story(this.model, this.givens, [...this.steps, { command, input, stale: options.stale ?? 0, expected: undefined }])
	}

	/**
	 * The last `when` appended exactly these events, in chain order: a record
	 * (`{ bl1: "BookLoaned" }`) names each as a ref, a list only gives tags.
	 */
	// The step is named after given/when/then; a story is not a promise, and `await story` fails here rather than hanging.
	// oxlint-disable-next-line unicorn/no-thenable
	then(events: Readonly<Record<string, string>> | ReadonlyArray<string>): Story<Reg, Commands> {
		if (typeof events === "function") throw new Error("Story: a story is not a promise; run it with `.run()` or `Story.run`")
		const list: ReadonlyArray<readonly [string | undefined, string]> = Array.isArray(events)
			? (events as ReadonlyArray<string>).map((tag) => [undefined, tag] as const)
			: Object.entries(events)
		return this.expect({ _tag: "Events", events: list })
	}

	/** The last `when` was refused, violating exactly these requirements (`errorTypeName`s, in declaration order). */
	refused(...errorTypeNames: ReadonlyArray<string>): Story<Reg, Commands> {
		return this.expect({ _tag: "Refused", errorTypeNames })
	}

	/** The last `when` met the optimistic lock: its stale snapshot no longer held. */
	conflict(): Story<Reg, Commands> {
		return this.expect({ _tag: "Conflict" })
	}

	/** Plays the story and fails with {@link StoryFailed} on the first outcome that differs, or a rule broken at the end. */
	run(options: PlayOptions = {}): Effect.Effect<Played, StoryFailed> {
		return run(this, options)
	}

	private expect(expected: Expected): Story<Reg, Commands> {
		const last = this.steps.at(-1)
		if (last === undefined) throw new Error("Story: an outcome needs a `when` before it")
		if (last.expected !== undefined) throw new Error(`Story: the outcome of ${last.command} is already asserted`)
		return new Story(this.model, this.givens, [...this.steps.slice(0, -1), { ...last, expected }])
	}
}

type ModelRegistry<M extends StoryModel> = M["commands"]["eventRegistry"]
type ModelCommands<M extends StoryModel> = keyof M["commands"]["commands"] & string

/** A story of `model`, with nothing given yet. */
export const make = <M extends StoryModel>(model: M): Story<ModelRegistry<M>, ModelCommands<M>> => new Story(model)

// ============================================================================
// Playing a story
// ============================================================================

export interface PlayOptions {
	/** The most down-sets enumerated for a stable rule (default 10 000). */
	readonly downSets?: number
}

/** One event of a played story, in sequence order. */
export interface PlayedEvent {
	readonly id: string
	readonly tag: string
	/** The encoded payload. */
	readonly payload: unknown
	/** Role → parent id(s). */
	readonly parents: Readonly<Record<string, string | ReadonlyArray<string>>>
	/** The step (0-based) that appended it; `undefined` for the given. */
	readonly step: number | undefined
}

/** What playing a story did. */
export interface Played {
	/** Each step as the explorer records one (input with ids, snapshot, time, outcome). */
	readonly steps: ReadonlyArray<Explore.Step>
	/** Every event, in sequence order. */
	readonly events: ReadonlyArray<PlayedEvent>
	/** Name → id, for every ref the story bound. */
	readonly refs: ReadonlyMap<string, string>
	/** The first step whose outcome was not the one asserted (or nothing asserted), and why. */
	readonly problem: { readonly step: number; readonly reason: string } | undefined
	/** The always and stable rules broken on the final store, in the model's order (only when every step ran). */
	readonly broken: ReadonlyArray<{ readonly rule: string; readonly failure: Rules.Failure }>
}

/** A story did not go as written: a step's outcome, or a rule broken at the end. */
export class StoryFailed extends Data.TaggedError("StoryFailed")<{
	readonly story: string
	/** The step (0-based) that differed; `undefined` for a rule broken at the end. */
	readonly step: number | undefined
	readonly reason: string
	readonly broken: ReadonlyArray<{ readonly rule: string; readonly failure: Rules.Failure }>
	readonly played: Played
}> {
	override get message(): string {
		return `${this.story}: ${this.step === undefined ? "" : `step ${this.step + 1}: `}${this.reason}`
	}
}

const show = (value: unknown): string => JSON.stringify(value) ?? String(value)

/** A rule failure in one line. */
export const describeFailure = (rule: string, failure: Rules.Failure): string =>
	failure._tag === "Always"
		? `${rule} broken (always) at ${show(failure.params)}: ${show(failure.answer)}`
		: `${rule} broken (stable) at ${show(failure.params)}: ${show(failure.before.answer)} before, ${show(failure.after.answer)} after`

/** Every event of the store in context, in sequence order, with its encoded payload and parents. */
const storedEvents = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const nodes = (yield* Effect.forEach(Object.keys(registry.events), (tag) =>
			Effect.orDie(Effect.flatMap(store.query(makeLineageEventFilter(registry, tag, {}), { decode: false }), Stream.runCollect))
		))
			.flat()
			.sort((a, b) => sequenceOf(a) - sequenceOf(b))
		return nodes.map((node) => ({
			id: node.id as string,
			tag: node.tag as string,
			sequence: sequenceOf(node),
			payload: node.encodedPayload as unknown,
			parents: node.parents as Readonly<Record<string, string | ReadonlyArray<string>>>,
		}))
	})

/** `value` with every ref replaced by its id; the first unknown name when one is not bound. */
const resolve = (value: unknown, refs: ReadonlyMap<string, string>): { readonly value: unknown } | { readonly unknown: string } => {
	let missing: string | undefined
	const go = (v: unknown): unknown => {
		if (isRef(v)) {
			const id = refs.get(v.name)
			if (id === undefined) missing ??= v.name
			return id
		}
		if (Array.isArray(v)) return v.map(go)
		if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, go(x)]))
		return v
	}
	const out = go(value)
	return missing === undefined ? { value: out } : { unknown: missing }
}

const describeOutcome = (outcome: Explore.Outcome): string => {
	switch (outcome._tag) {
		case "Accepted":
			return outcome.events.length === 0 ? "appended no events" : `appended ${outcome.events.map((e) => e.tag).join(", ")}`
		case "Refused":
			return `refused ${outcome.violations.map((v) => v.errorTypeName).join(", ")}`
		case "Conflict":
			return `a conflict (expected sequence ${outcome.expectedSequence}, found ${outcome.actualSequence})`
	}
}

const describeExpected = (expected: Expected): string => {
	switch (expected._tag) {
		case "Events":
			return expected.events.length === 0 ? "no events" : expected.events.map(([, tag]) => tag).join(", ")
		case "Refused":
			return `refused ${expected.errorTypeNames.join(", ")}`
		case "Conflict":
			return "a conflict"
	}
}

/** Whether `outcome` is what was expected; the reason when not. */
const mismatch = (expected: Expected | undefined, outcome: Explore.Outcome): string | undefined => {
	if (expected === undefined) return `nothing asserted, and it ${describeOutcome(outcome)}`
	const ok =
		expected._tag === "Events"
			? outcome._tag === "Accepted" &&
				outcome.events.length === expected.events.length &&
				outcome.events.every((event, i) => event.tag === expected.events[i]![1])
			: expected._tag === "Refused"
				? outcome._tag === "Refused" &&
					outcome.violations.length === expected.errorTypeNames.length &&
					outcome.violations.every((v, i) => v.errorTypeName === expected.errorTypeNames[i])
				: outcome._tag === "Conflict"
	return ok ? undefined : `expected ${describeExpected(expected)}, but it ${describeOutcome(outcome)}`
}

/**
 * Plays `story` on a fresh memory store without failing: every step's
 * outcome, the events, the refs, the first step that differed from its
 * assertion (a step with nothing asserted and no `bind` counts), and the
 * rules broken at the end. It stops at the first step that cannot run (an
 * unknown command or ref, a snapshot further back than the story goes).
 */
export const play = <Reg extends SealedEventRegistry, Commands extends string>(
	story: Story<Reg, Commands>,
	options: PlayOptions = {}
): Effect.Effect<Played> =>
	Effect.gen(function* () {
		const { commands, rules } = story.model
		const registry = commands.eventRegistry
		const store = yield* EventStore
		const sequenced = yield* Sequenced
		const position = Effect.orDie(sequenced.head.current)
		const refs = new Map<string, string>()
		const atTimeZero = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(Clock.Clock, Explore.fixedClock(0)))

		for (const given of story.givens) {
			if (given._tag === "Setup") yield* Effect.orDie(atTimeZero(given.setup))
			else {
				const chain =
					given._tag === "Chain"
						? given.build(DraftEventChain.create(registry))
						: given.events.reduce(
								(chain, event) =>
									(chain as DraftEventChain<SealedEventRegistry, {}, {}, never>).add(event.name as never, ((ctx: { refs: Record<string, unknown> }) => ({
										tag: event.tag,
										payload: event.payload,
										backlinks: Object.fromEntries(
											Object.entries(event.backlinks).map(([role, names]) => [
												role,
												typeof names === "string" ? ctx.refs[names] : names.map((name) => ctx.refs[name]),
											])
										),
									})) as never) as unknown,
								DraftEventChain.create(registry) as unknown
							)
				const result = yield* Effect.orDie(atTimeZero(store.append(chain as never)))
				for (const [name, id] of Object.entries(result.namedIds as Record<string, string>)) refs.set(name, id)
			}
		}

		const positions = [yield* position]
		const steps: Array<Explore.Step> = []
		const keys: Array<string> = []
		const stepOf = new Map<string, number>()
		let problem: Played["problem"]
		let complete = true

		for (const [i, when] of story.steps.entries()) {
			const command = commands.commands[when.command]
			if (command === undefined) {
				problem = { step: i, reason: `no command "${when.command}" in the model` }
				complete = false
				break
			}
			if (when.stale > positions.length - 1) {
				problem = { step: i, reason: `stale ${when.stale}, but only ${positions.length - 1} commands run before it` }
				complete = false
				break
			}
			const resolved = resolve(when.input, refs)
			if ("unknown" in resolved) {
				problem = { step: i, reason: `no event named "${resolved.unknown}"` }
				complete = false
				break
			}
			const input = resolved.value as Readonly<Record<string, unknown>>
			const snapshot = Explore.snapshotAt(positions, when.stale)
			const key = `${when.command} ${JSON.stringify(input)}`
			const time = steps.filter((step, j) => keys[j] === key && step.outcome._tag === "Accepted").length
			const before = yield* storedEvents(registry)
			const { outcome } = yield* Explore.runDecision({ model: { command }, input, snapshot }, time)
			positions.push(yield* position)

			// The picks the report prints (`#n`): an id field's index among its tag's events at the snapshot.
			const visible = before.filter((event) => event.sequence <= snapshot)
			const picks: Record<string, number> = {}
			if (typeof input === "object" && input !== null)
				for (const [field, value] of Object.entries(input)) {
					const event = typeof value === "string" ? visible.find((e) => e.id === value) : undefined
					if (event !== undefined) picks[field] = visible.filter((e) => e.tag === event.tag).findIndex((e) => e.id === value)
				}
			steps.push({ plan: { command: when.command, input: 0, picks, lag: when.stale }, input, snapshot, time, outcome })
			keys.push(key)

			if (outcome._tag === "Accepted") {
				for (const [k, event] of outcome.events.entries()) {
					stepOf.set(event.id, i)
					const name =
						when.expected?._tag === "Events" ? when.expected.events[k]?.[0] : when.bind === undefined ? undefined : `${when.bind}${k}`
					if (name !== undefined) refs.set(name, event.id)
				}
			}
			if (problem === undefined && !(when.expected === undefined && when.bind !== undefined)) {
				const reason = mismatch(when.expected, outcome)
				if (reason !== undefined) problem = { step: i, reason: `${Explore.formatStep(steps[i]!)}: ${reason}` }
			}
		}

		const events = (yield* storedEvents(registry)).map(
			({ id, tag, payload, parents }): PlayedEvent => ({ id, tag, payload, parents, step: stepOf.get(id) })
		)
		const failures = complete
			? yield* Rules.failuresHere(rules, registry, options.downSets === undefined ? {} : { downSets: options.downSets })
			: []
		const broken = failures.flatMap((failure, i) => (failure === undefined ? [] : [{ rule: rules[i]!.name, failure }]))
		return { steps, events, refs, problem, broken } satisfies Played
	}).pipe(Effect.provide(InMemoryStoreLayer(story.model.commands.eventRegistry)))

/** Plays `story` (see {@link play}); fails with {@link StoryFailed} on the first step that differed, or a rule broken at the end. */
export const run = <Reg extends SealedEventRegistry, Commands extends string>(
	story: Story<Reg, Commands>,
	options: PlayOptions = {}
): Effect.Effect<Played, StoryFailed> =>
	Effect.flatMap(play(story, options), (played) => {
		const name = story.model.name ?? "story"
		if (played.problem !== undefined)
			return Effect.fail(
				new StoryFailed({ story: name, step: played.problem.step, reason: played.problem.reason, broken: played.broken, played })
			)
		if (played.broken.length > 0)
			return Effect.fail(
				new StoryFailed({
					story: name,
					step: undefined,
					reason: played.broken.map(({ rule, failure }) => describeFailure(rule, failure)).join("; "),
					broken: played.broken,
					played,
				})
			)
		return Effect.succeed(played)
	})

// ============================================================================
// Counterexamples as stories
// ============================================================================

/** Short names for ids: a tag's capitals, lower-cased, and a count per tag (`BookLoaned` → `bl1`), as the under-merge report names them. */
const aliasesOf = (events: ReadonlyArray<{ readonly id: string; readonly tag: string }>): ReadonlyMap<string, string> => {
	const names = new Map<string, string>()
	const counts = new Map<string, number>()
	for (const { id, tag } of events) {
		const prefix = (tag.match(/[A-Z]/g) ?? [tag.charAt(0)]).join("").toLowerCase()
		const n = (counts.get(prefix) ?? 0) + 1
		counts.set(prefix, n)
		names.set(id, `${prefix}${n}`)
	}
	return names
}

/** `value` with every string that is a known id replaced by a ref to its alias. */
const withRefs = (value: unknown, aliases: ReadonlyMap<string, string>): unknown => {
	if (typeof value === "string") {
		const alias = aliases.get(value)
		return alias === undefined ? value : ref(alias)
	}
	if (Array.isArray(value)) return value.map((v) => withRefs(v, aliases))
	if (typeof value === "object" && value !== null && !isRef(value))
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRefs(v, aliases)]))
	return value
}

/** A value as source text: JSON, with refs as `Story.ref("name")`. */
const source = (value: unknown): string => {
	if (isRef(value)) return `Story.ref(${JSON.stringify(value.name)})`
	if (Array.isArray(value)) return `[${value.map(source).join(", ")}]`
	if (typeof value === "object" && value !== null) {
		const entries = Object.entries(value)
		return entries.length === 0
			? "{}"
			: `{ ${entries.map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${source(v)}`).join(", ")} }`
	}
	return JSON.stringify(value) ?? "undefined"
}

/**
 * `story` as source text to paste into a test: `Story.make(<model name>)`,
 * then each step. A given must be data (`Events`, as {@link fromCounterexample}
 * writes it); a chain or an effect cannot be printed back.
 */
export const render = <Reg extends SealedEventRegistry, Commands extends string>(story: Story<Reg, Commands>): string => {
	const lines = [`Story.make(${story.model.name ?? "model"})`]
	for (const given of story.givens) {
		if (given._tag !== "Events") throw new Error(`Story.render: a given ${given._tag === "Chain" ? "chain" : "effect"} cannot be printed`)
		lines.push("\t.given((chain) => chain")
		for (const event of given.events) {
			const links = Object.entries(event.backlinks)
			const body = (backlinks: string) => `{ tag: ${JSON.stringify(event.tag)}, payload: ${source(event.payload)}, backlinks: ${backlinks} }`
			lines.push(
				links.length === 0
					? `\t\t.add(${JSON.stringify(event.name)}, ${body("{}")})`
					: `\t\t.add(${JSON.stringify(event.name)}, (ctx) => (${body(
							`{ ${links
								.map(([role, names]) => `${role}: ${typeof names === "string" ? `ctx.refs.${names}` : `[${names.map((n) => `ctx.refs.${n}`).join(", ")}]`}`)
								.join(", ")} }`
						)}))`
			)
		}
		lines.push("\t)")
	}
	for (const when of story.steps) {
		lines.push(`\t.when(${JSON.stringify(when.command)}, ${source(when.input)}${when.stale > 0 ? `, { stale: ${when.stale} }` : ""})`)
		const expected = when.expected
		if (expected === undefined) continue
		if (expected._tag === "Events")
			lines.push(
				expected.events.every(([name]) => name !== undefined)
					? `\t.then(${source(Object.fromEntries(expected.events))})`
					: `\t.then(${source(expected.events.map(([, tag]) => tag))})`
			)
		else if (expected._tag === "Refused") lines.push(`\t.refused(${expected.errorTypeNames.map((n) => JSON.stringify(n)).join(", ")})`)
		else lines.push("\t.conflict()")
	}
	return lines.join("\n")
}

/** A counterexample as a story: the story, its source text, its DAG in Mermaid, and how it played. */
export interface CounterexampleStory {
	readonly story: Story
	readonly text: string
	readonly mermaid: string
	readonly played: Played
}

/**
 * Writes the history of a counterexample (`Rules.Counterexample`, or any
 * explored sequence) as a story of `model`: the setup's events as a given
 * chain (each named after its tag, `ba1`, `mr1`, …), each step as a `when`
 * with its event-id inputs as refs and its stale snapshot, and each outcome
 * asserted (the events it appended named the same way). Played, it reaches
 * the same store, so a rule the history breaks fails the story the same way.
 */
export const fromCounterexample = (
	model: StoryModel,
	history: ReadonlyArray<Explore.Step>,
	options: PlayOptions & { readonly setup?: Effect.Effect<unknown, unknown, EventStore> } = {}
): Effect.Effect<CounterexampleStory> =>
	Effect.gen(function* () {
		// Play the history as recorded (ids literal), to read what it appends.
		const raw = new Story(
			model,
			options.setup === undefined ? [] : [{ _tag: "Setup", setup: options.setup }],
			history.map((step, i) => ({ command: step.plan.command, input: step.input, stale: step.plan.lag, expected: undefined, bind: `#${i}.` }))
		)
		const recorded = yield* play(raw, options)
		const aliases = aliasesOf(recorded.events)
		const given = recorded.events.filter((event) => event.step === undefined)
		const story = new Story(
			model,
			given.length === 0
				? []
				: [
						{
							_tag: "Events",
							events: given.map(
								(event): GivenEvent => ({
									name: aliases.get(event.id)!,
									tag: event.tag,
									payload: event.payload,
									backlinks: Object.fromEntries(
										Object.entries(event.parents).map(([role, ids]) => [
											role,
											typeof ids === "string" ? aliases.get(ids)! : ids.map((id) => aliases.get(id)!),
										])
									),
								})
							),
						},
					],
			recorded.steps.map((step): When => {
				const outcome = step.outcome
				const expected: Expected =
					outcome._tag === "Accepted"
						? { _tag: "Events", events: outcome.events.map((event) => [aliases.get(event.id), event.tag] as const) }
						: outcome._tag === "Refused"
							? { _tag: "Refused", errorTypeNames: outcome.violations.map((v) => v.errorTypeName) }
							: { _tag: "Conflict" }
				return { command: step.plan.command, input: withRefs(step.input, aliases), stale: step.plan.lag, expected }
			})
		)
		const played = yield* play(story, options)
		return { story, text: render(story), mermaid: mermaid(played, aliases), played }
	})

// ============================================================================
// Mermaid
// ============================================================================

/**
 * A played story's DAG as a Mermaid flowchart: one node per event (its
 * alias and tag), grouped by the step that appended it (the given first),
 * an edge from each event to each parent labelled with the backlink's role,
 * and the events a broken rule's instance names marked `broken`.
 */
export const mermaid = (played: Played, aliases: ReadonlyMap<string, string> = aliasesOf(played.events)): string => {
	const name = (id: string) => aliases.get(id) ?? `e_${id.slice(-8)}`
	const lines = ["flowchart BT"]
	const node = (event: PlayedEvent) => `    ${name(event.id)}["${name(event.id)} · ${event.tag}"]`
	const given = played.events.filter((event) => event.step === undefined)
	if (given.length > 0) lines.push(`  subgraph given["given"]`, ...given.map(node), "  end")
	for (const [i, step] of played.steps.entries()) {
		const appended = played.events.filter((event) => event.step === i)
		const label = `${i + 1}. ${Explore.formatStep(step)}${step.outcome._tag === "Accepted" ? "" : ` · ${step.outcome._tag.toLowerCase()}`}`
		lines.push(`  subgraph step${i + 1}["${label.replaceAll('"', "#quot;")}"]`)
		if (appended.length === 0) lines.push(`    step${i + 1}_none[" "]`, `    style step${i + 1}_none fill:none,stroke:none`)
		lines.push(...appended.map(node), "  end")
	}
	for (const event of played.events)
		for (const [role, ids] of Object.entries(event.parents))
			for (const id of typeof ids === "string" ? [ids] : ids) lines.push(`  ${name(event.id)} -->|${role}| ${name(id)}`)
	const marked = new Set(
		played.broken.flatMap(({ failure }) =>
			typeof failure.params === "object" && failure.params !== null
				? Object.values(failure.params).filter((v): v is string => typeof v === "string" && aliases.has(v))
				: []
		)
	)
	if (marked.size > 0) {
		lines.push("  classDef broken stroke:#c00,stroke-width:3px")
		lines.push(`  class ${[...marked].map(name).join(",")} broken`)
	}
	return lines.join("\n")
}
