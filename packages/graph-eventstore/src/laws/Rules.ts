/**
 * Checking rules (`Rule.ts`, V06) over the command explorer's histories (V05).
 *
 * A **history** is what the store holds after an explored sequence of
 * commands (the setup alone included). Every sequence the explorer reached is
 * replayed ({@link Explore.replay}) and every rule is checked there, shortest
 * histories first, so a counterexample is a shortest one:
 *
 * - **always**: for each `forEach` event of the history, the rule's query
 *   answer (its sources read from the store, folded in `(occurredAt, id)`
 *   order, as `Queries.run` does) satisfies `holds`.
 * - **stable**: for every pair of downward-closed subsets `D1 ⊆ D2` of the
 *   history's DAG (`Orders.downSets`: the pasts a replica may hold) and each
 *   `forEach` event in `D1`, `holds({ before, after })` of the answers over
 *   `D1` and `D2`. A query's sources are a per-event property (a lineage leaf
 *   reads the event's ancestors, which every down-set holding it holds), so
 *   the answer over a down-set folds the history's sources inside it, and the
 *   pairs reduce to pairs of distinct source sets, one inside the other.
 * - **sometimes**: the first history, shortest first, with a `forEach` event
 *   whose answer satisfies `holds`. None after an exhaustive exploration is
 *   `Unreachable`; none after a truncated one or a walk is `NotReached`.
 *
 * Before any history is generated, the commands' and rules' footprints
 * (`Footprint.of`, probed over `probeSetup`'s store, by default `setup`'s)
 * give two static checks:
 *
 * - **Skipping.** The cone of influence: the tags the rules read (their
 *   queries' sources and `forEach` tags), then every command emitting one of
 *   them, then the tags those commands read (their context filters and their
 *   event-id inputs), to a fixed point. A command outside the cone emits
 *   nothing any rule or any command in the cone reads, so it is not explored
 *   ({@link CheckOptions.skip}); the report names it. A rule whose sources no
 *   probe reached, or a command no probe reached, keeps every command in.
 * - **The unpinned-filter lint.** A command that emits a tag an always or
 *   stable rule's query reads *can break* the rule; if it pins no filter
 *   over the rule's source tags, two stale runs of it are not ordered by the
 *   store and the rule is unprotected ({@link Unpinned}). {@link check} fails
 *   with {@link UnpinnedFilter} before exploring ({@link CheckOptions.lint}).
 *
 * Both are tag-level and therefore conservative: a command emitting a source
 * tag may not reach the rule's instances (another book's loans), and a pin
 * over a source tag may anchor elsewhere than the rule's parameter. The lint
 * can fire on a safe command and skipping can keep an irrelevant one; neither
 * drops a command that can affect a rule.
 *
 * {@link failuresHere} checks the rules on one store as it stands: `laws/Replicas.ts`
 * re-checks them on merged replicas (V07). Out of scope here: the model report (V08).
 *
 * @module
 */
import { Data, DateTime, Effect, Schema, Stream } from "effect"

import * as Footprint from "../Footprint.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { paramsFor } from "../RuleParams.js"
import { eventIdFields } from "../StoreSchemas.js"
import * as Explore from "./Explore.js"
import * as Orders from "./Orders.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { LiveEventNode } from "../GraphNode.js"
import type { FilterExpr } from "../LineageEventFilter.js"
import type { AnyRule, Kind } from "../Rule.js"

// ============================================================================
// Options and results
// ============================================================================

/** What the checker reads of a model: its commands and its rules. */
export interface RuleModel {
	readonly commands: Explore.AnyCommandRegistry
	readonly rules: ReadonlyArray<AnyRule>
}

export interface CheckOptions extends Explore.ExploreOptions {
	/**
	 * The histories to check: an exploration already made (by `Explore.run` or
	 * `Explore.walk`, with the same `setup`). Default: `Explore.run` with these
	 * options.
	 */
	readonly exploration?: Explore.Exploration
	/** The most down-sets enumerated per history for a stable rule (default 10 000). */
	readonly downSets?: number
	/**
	 * Explore only the commands that can affect a rule (the cone of influence,
	 * see the module comment); default true. Ignored with `exploration`.
	 */
	readonly skip?: boolean
	/**
	 * What {@link check} does when the unpinned-filter lint fires: `"fail"`
	 * (default) fails with {@link UnpinnedFilter} before any history is
	 * generated; `"warn"` reports the findings and checks the rules anyway.
	 * {@link evaluate} always reports them.
	 */
	readonly lint?: "fail" | "warn"
	/** Generated inputs per command when probing footprints (`Footprint.DEFAULT_PROBES` by default). */
	readonly probes?: number
	/**
	 * The store footprints are probed over (`Footprint.ProbeOptions.setup`):
	 * default `setup`. A command whose event-id input names a tag the setup
	 * holds no event of cannot be probed over it; give a richer store here
	 * (a loan for a command that takes one) without changing where the
	 * exploration starts.
	 */
	readonly probeSetup?: Effect.Effect<unknown, unknown, EventStore>
}

/**
 * The unpinned-filter lint's finding: `command` can break `rule` (it emits
 * `emits`, tags the rule's query reads) and pins no filter over the rule's
 * `sources`. `probed` is false when no probe of the command reached
 * `captureContext`: its pins are then unknown, not absent, and {@link check}
 * does not fail on it.
 */
export interface Unpinned {
	readonly command: string
	readonly rule: string
	readonly emits: ReadonlyArray<string>
	readonly sources: ReadonlyArray<string>
	readonly probed: boolean
}

/** The lint fired (see {@link CheckOptions.lint}); no history was generated. */
export class UnpinnedFilter extends Data.TaggedError("UnpinnedFilter")<{
	readonly findings: ReadonlyArray<Unpinned>
}> {
	override get message(): string {
		return this.findings.map(describeUnpinned).join("\n")
	}
}

/** One lint finding as a line of text. */
export const describeUnpinned = (finding: Unpinned): string =>
	`${finding.command} can break ${finding.rule}: it emits ${finding.emits.join(", ")}, which the rule reads, and ` +
	(finding.probed
		? `pins no filter over the rule's sources (${finding.sources.join(", ")})`
		: `no probe reached its captureContext, so its pins are unknown (a \`probeSetup\` with events its inputs can name lets it be probed)`)

/** Where an always or stable rule fails in one history: the instance and its answers. */
export type Failure =
	| {
			readonly _tag: "Always"
			readonly params: unknown
			readonly answer: unknown
	  }
	| {
			readonly _tag: "Stable"
			readonly params: unknown
			/** The ids of the query's source events in the smaller down-set, and its answer. */
			readonly before: { readonly sources: ReadonlyArray<string>; readonly answer: unknown }
			/** The same in the larger one. */
			readonly after: { readonly sources: ReadonlyArray<string>; readonly answer: unknown }
	  }

/** Where an always or stable rule fails, in a shortest history. */
export type Counterexample = Failure & { readonly history: ReadonlyArray<Explore.Step> }

/** How one rule fared. */
export type Verdict =
	/** An always or stable rule with no counterexample in the histories checked. */
	| { readonly _tag: "Holds" }
	| { readonly _tag: "Broken"; readonly counterexample: Counterexample }
	/** A sometimes rule, with the shortest history reaching it. */
	| {
			readonly _tag: "Reached"
			readonly history: ReadonlyArray<Explore.Step>
			readonly params: unknown
			readonly answer: unknown
	  }
	/** A sometimes rule no history reached, after an exhaustive exploration. */
	| { readonly _tag: "Unreachable" }
	/** A sometimes rule no history reached, after a truncated exploration or a walk. */
	| { readonly _tag: "NotReached" }

export interface RuleResult {
	readonly rule: string
	readonly kind: Kind
	readonly verdict: Verdict
	/** `(history, forEach event)` instances checked. */
	readonly checks: number
	/** Distinct inputs `holds` was called with (answers, or before-and-after pairs, repeat across histories). */
	readonly distinct: number
}

export interface RulesReport {
	/** One per rule, in the model's order. */
	readonly results: ReadonlyArray<RuleResult>
	/** The unpinned-filter lint's findings, by command then rule. */
	readonly lint: ReadonlyArray<Unpinned>
	/** Commands not explored because they cannot affect a rule (see {@link CheckOptions.skip}), in registry order. */
	readonly skipped: ReadonlyArray<string>
	/** Histories checked: every explored sequence, and the setup alone. */
	readonly histories: number
	readonly exploration: Explore.Exploration
	/** The report as text (see {@link describe}). */
	readonly text: string
}

/** A rule broken, or a sometimes rule not reached: the report names the shortest history. */
export class RuleBroken extends Data.TaggedError("RuleBroken")<{
	readonly rule: string
	readonly kind: Kind
	readonly report: RulesReport
}> {
	override get message(): string {
		return this.report.text
	}
}

// ============================================================================
// Footprints: the lint and the cone of influence
// ============================================================================

/** What the static checks read: each rule's footprint and each explored command's. */
interface Footprints {
	readonly rules: ReadonlyArray<Footprint.RuleFootprint>
	readonly commands: ReadonlyArray<Footprint.CommandFootprint>
}

const footprintsOf = (model: RuleModel, options: CheckOptions) =>
	Effect.gen(function* () {
		const names = options.commands ?? Object.keys(model.commands.commands)
		const setup = options.probeSetup ?? options.setup
		const commands = yield* Effect.forEach(names, (name) => {
			const command = model.commands.commands[name]
			return command === undefined
				? Effect.die(new Error(`Rules: no command "${name}" in the registry`))
				: Footprint.of(command, model.commands.eventRegistry, {
						...(options.probes === undefined ? {} : { probes: options.probes }),
						...(setup === undefined ? {} : { setup }),
					})
		})
		const rules = yield* Effect.forEach(model.rules, (rule) => Footprint.of(rule))
		return { rules, commands } satisfies Footprints
	})

const lintOf = (model: RuleModel, footprints: Footprints): ReadonlyArray<Unpinned> =>
	footprints.commands.flatMap((command) =>
		model.rules.flatMap((rule, i): ReadonlyArray<Unpinned> => {
			const sources = footprints.rules[i]!.sources
			if (rule.kind === "sometimes" || sources === undefined) return []
			const emits = command.emits.filter((tag) => sources.includes(tag))
			if (emits.length === 0) return []
			if (command.pins.some((shape) => sources.includes(shape.tag))) return []
			return [{ command: command.command, rule: rule.name, emits, sources, probed: command.probes.captured > 0 }]
		})
	)

/**
 * The unpinned-filter lint over `model`'s commands (`options.commands`, or
 * all) and its always and stable rules, from their footprints alone: no
 * history is generated. Commands are probed over `options.probeSetup`'s
 * store (by default `options.setup`'s).
 */
export const lint = (model: RuleModel, options: CheckOptions = {}): Effect.Effect<ReadonlyArray<Unpinned>> =>
	Effect.map(footprintsOf(model, options), (footprints) => lintOf(model, footprints))

/** The commands in the rules' cone of influence (see the module comment), in the order given. */
const coneOf = (model: RuleModel, footprints: Footprints, options: CheckOptions): ReadonlyArray<string> => {
	const all = footprints.commands.map((command) => command.command)
	if (footprints.rules.some((rule) => rule.reads === undefined)) return all
	const everyTag = Object.keys(model.commands.eventRegistry.events)
	const read = new Set(footprints.rules.flatMap((rule) => rule.reads!))
	const inCone = new Set<string>()
	for (let grew = true; grew; ) {
		grew = false
		for (const command of footprints.commands) {
			if (inCone.has(command.command) || !command.emits.some((tag) => read.has(tag))) continue
			inCone.add(command.command)
			grew = true
			const definition = model.commands.commands[command.command]!
			const reads =
				command.probes.captured === 0
					? everyTag
					: [
							...command.reads,
							...eventIdFields(definition.inputSchema as Schema.Top).map(([, tag]) => tag),
							...Object.values(options.inputs?.[command.command]?.ids ?? {}),
						]
			for (const tag of reads) read.add(tag)
		}
	}
	return all.filter((name) => inCone.has(name))
}

// ============================================================================
// One history
// ============================================================================

type StoredNode = LiveEventNode<SealedEventRegistry>

/** A history as the checker reads it: its events in sequence order, as a DAG. */
interface HistoryView {
	readonly events: ReadonlyArray<StoredNode>
	readonly dag: Orders.Dag
}

const readHistory = (registry: SealedEventRegistry) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const nodes = (yield* Effect.forEach(Object.keys(registry.events), (tag) =>
			Effect.orDie(Effect.flatMap(store.queryStream(makeLineageEventFilter(registry, tag, {})), Stream.runCollect))
		))
			.flat()
			.sort((a, b) => a.sequenceNumber - b.sequenceNumber) as ReadonlyArray<StoredNode>
		const index = new Map(nodes.map((node, i) => [node.id as string, i]))
		const dag: Orders.Dag = {
			events: nodes.map((node) => ({
				// A backlink is one id or a list of them.
				parents: Object.fromEntries(
					Object.entries(node.encodedBacklinks as Readonly<Record<string, string | ReadonlyArray<string>>>).flatMap(
						([role, ids]) =>
							(typeof ids === "string" ? [ids] : ids).map((id, i) => [`${role}#${i}`, index.get(id)!] as const)
					)
				),
			})),
		}
		return { events: nodes, dag } satisfies HistoryView
	})

const byOccurredAtThenId = (a: StoredNode, b: StoredNode): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** One `forEach` instance of a rule in a history: its parameters and its sources' history indices, sorted. */
interface Instance {
	readonly id: string | undefined
	readonly params: unknown
	/** History indices of the source events, in `(occurredAt, id)` order. */
	readonly sources: ReadonlyArray<number>
}

const instancesOf = (rule: AnyRule, view: HistoryView) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const index = new Map(view.events.map((node, i) => [node.id as string, i]))
		const ids =
			rule.forEach === undefined
				? [undefined]
				: view.events.filter((node) => node.tag === rule.forEach).map((node) => node.id as string)
		return yield* Effect.forEach(ids, (id) =>
			Effect.gen(function* () {
				const params = paramsFor(rule, id)
				const sources = rule.over.sources(params) as FilterExpr<SealedEventRegistry>
				const read = Array.from(yield* Effect.orDie(Effect.flatMap(store.queryStream(sources), Stream.runCollect)))
				const sorted = (read as ReadonlyArray<StoredNode>).slice().sort(byOccurredAtThenId)
				return { id, params, sources: sorted.map((node) => index.get(node.id as string)!) } satisfies Instance
			})
		)
	})

// ============================================================================
// The check
// ============================================================================

/** The state of one rule across histories. */
interface Tracker {
	readonly rule: AnyRule
	verdict: Verdict | undefined
	checks: number
	distinct: number
	/** `holds` results already computed, by rule input (ids are content hashes, so they repeat across histories). */
	readonly seen: Map<string, boolean>
}

/** The down-sets of a history's DAG, as sets of indices (at most `limit`). */
const downSetsOf = (view: HistoryView, limit: number): ReadonlyArray<ReadonlySet<number>> =>
	[...Orders.downSets(view.dag, { limit })].map((set) => new Set(set))

/** What checking one rule in one history found: a failure, a sometimes rule reached, or nothing. */
type Found =
	| { readonly _tag: "Fails"; readonly failure: Failure }
	| { readonly _tag: "Reached"; readonly params: unknown; readonly answer: unknown }
	| undefined

/**
 * Checks `tracker`'s rule in one history (the store in context, read as
 * `view`), counting its checks and caching `holds` across histories; stops at
 * the first instance that fails an always or stable rule, or reaches a
 * sometimes rule.
 */
const checkView = (tracker: Tracker, view: HistoryView, downSets: ReadonlyArray<ReadonlySet<number>>) =>
	Effect.gen(function* () {
		const { rule } = tracker
		const node = (i: number) => view.events[i]!
		const ids = (indices: ReadonlyArray<number>) => indices.map((i) => node(i).id as string)
		const fold = rule.over.fold
		const holds = rule.holds as (value: unknown, params: unknown) => boolean
		for (const instance of yield* instancesOf(rule, view)) {
			tracker.checks++
			const answerOf = (sources: ReadonlyArray<number>) => fold.run(sources.map(node))
			/** `holds` of `value`, computed once per key across histories. */
			const decide = (key: string, value: () => unknown): boolean => {
				const cached = tracker.seen.get(key)
				if (cached !== undefined) return cached
				tracker.distinct++
				const result = holds(value(), instance.params)
				tracker.seen.set(key, result)
				return result
			}
			const paramsKey = JSON.stringify(instance.params)

			if (rule.kind === "always" || rule.kind === "sometimes") {
				const key = `${paramsKey}|${ids(instance.sources).join(",")}`
				const answer = answerOf(instance.sources)
				const ok = decide(key, () => answer)
				if (rule.kind === "always" && !ok)
					return { _tag: "Fails", failure: { _tag: "Always", params: instance.params, answer } } satisfies Found
				if (rule.kind === "sometimes" && ok) return { _tag: "Reached", params: instance.params, answer } satisfies Found
				continue
			}

			// stable: the distinct source sets of the down-sets holding the
			// instance's event, each pair one inside the other.
			const at = instance.id === undefined ? undefined : view.events.findIndex((n) => n.id === instance.id)
			const projections = new Map<string, ReadonlyArray<number>>()
			for (const set of downSets) {
				if (at !== undefined && !set.has(at)) continue
				const inside = instance.sources.filter((i) => set.has(i))
				projections.set(inside.join(","), inside)
			}
			const sets = [...projections.values()].sort((a, b) => a.length - b.length)
			const members = new Map(sets.map((set) => [set, new Set(set)]))
			for (const before of sets) {
				for (const after of sets) {
					const larger = members.get(after)!
					if (after.length < before.length || !before.every((i) => larger.has(i))) continue
					const key = `${paramsKey}|${ids(before).join(",")}|${ids(after).join(",")}`
					const answers = { before: answerOf(before), after: answerOf(after) }
					if (!decide(key, () => answers))
						return {
							_tag: "Fails",
							failure: {
								_tag: "Stable",
								params: instance.params,
								before: { sources: ids(before), answer: answers.before },
								after: { sources: ids(after), answer: answers.after },
							},
						} satisfies Found
				}
			}
		}
		return undefined as Found
	})

/**
 * Checks every always and stable rule on the store in context, as one
 * history (a merged replica, say: `laws/Replicas.ts` re-checks the rules
 * after replicas converge, V07): per rule, in order, its first failure, or
 * `undefined` when it holds there. A sometimes rule is `undefined`.
 * `downSets` caps the down-sets enumerated for a stable rule (default 10 000).
 */
export const failuresHere = (
	rules: ReadonlyArray<AnyRule>,
	registry: SealedEventRegistry,
	options: { readonly downSets?: number } = {}
): Effect.Effect<ReadonlyArray<Failure | undefined>, never, EventStore> =>
	Effect.gen(function* () {
		const view = yield* readHistory(registry)
		const downSets = rules.some((rule) => rule.kind === "stable") ? downSetsOf(view, options.downSets ?? 10_000) : []
		return yield* Effect.forEach(rules, (rule) =>
			rule.kind === "sometimes"
				? Effect.succeed(undefined)
				: Effect.map(
						checkView({ rule, verdict: undefined, checks: 0, distinct: 0, seen: new Map() }, view, downSets),
						(found) => (found?._tag === "Fails" ? found.failure : undefined)
					)
		)
	})

/** A rule's query answer at `params` on the store in context (its sources folded in `(occurredAt, id)` order). */
export const answerHere = (rule: AnyRule, params: unknown): Effect.Effect<unknown, never, EventStore> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const sources = rule.over.sources(params) as FilterExpr<SealedEventRegistry>
		const read = Array.from(yield* Effect.orDie(Effect.flatMap(store.queryStream(sources), Stream.runCollect)))
		return rule.over.fold.run((read as ReadonlyArray<StoredNode>).slice().sort(byOccurredAtThenId))
	})

/**
 * Checks every rule of `model` over the explored histories and reports each
 * one's verdict, with the lint's findings and the commands skipped; never
 * fails (see {@link check}).
 */
export const evaluate = (model: RuleModel, options: CheckOptions = {}): Effect.Effect<RulesReport> =>
	Effect.flatMap(footprintsOf(model, options), (footprints) => evaluateWith(model, options, footprints))

const evaluateWith = (model: RuleModel, options: CheckOptions, footprints: Footprints): Effect.Effect<RulesReport> =>
	Effect.gen(function* () {
		const findings = lintOf(model, footprints)
		const explored =
			options.exploration !== undefined || options.skip === false
				? footprints.commands.map((command) => command.command)
				: coneOf(model, footprints, options)
		const skipped =
			options.exploration !== undefined
				? []
				: footprints.commands.map((command) => command.command).filter((name) => !explored.includes(name))
		const exploration =
			options.exploration ?? (yield* Explore.run(model.commands, { ...options, commands: explored }))
		const registry = model.commands.eventRegistry
		const limit = options.downSets ?? 10_000
		// Shortest first, in the order explored among equals.
		const histories = [[], ...exploration.sequences]
			.map((steps, order) => ({ steps, order }))
			.sort((a, b) => a.steps.length - b.steps.length || a.order - b.order)
			.map(({ steps }) => steps)
		const trackers: Array<Tracker> = model.rules.map((rule) => ({ rule, verdict: undefined, checks: 0, distinct: 0, seen: new Map() }))
		const needsDownSets = model.rules.some((rule) => rule.kind === "stable")

		for (const history of histories) {
			const open = trackers.filter((tracker) => tracker.verdict === undefined)
			if (open.length === 0) break
			yield* Explore.replay(
				model.commands,
				history,
				Effect.gen(function* () {
					const view = yield* readHistory(registry)
					const downSets = needsDownSets ? downSetsOf(view, limit) : []
					for (const tracker of open) {
						const found = yield* checkView(tracker, view, downSets)
						if (found?._tag === "Fails") tracker.verdict = { _tag: "Broken", counterexample: { ...found.failure, history } }
						if (found?._tag === "Reached") tracker.verdict = { _tag: "Reached", history, params: found.params, answer: found.answer }
					}
				}),
				options
			)
		}

		const exhaustive = !exploration.truncated && exploration.seed === undefined
		const results = trackers.map(
			({ rule, verdict, checks, distinct }): RuleResult => ({
				rule: rule.name,
				kind: rule.kind,
				checks,
				distinct,
				verdict:
					verdict ??
					(rule.kind === "sometimes" ? { _tag: exhaustive ? "Unreachable" : "NotReached" } : { _tag: "Holds" }),
			})
		)
		const partial = { results, lint: findings, skipped, histories: histories.length, exploration }
		return { ...partial, text: describe(partial) }
	})

/**
 * {@link evaluate}, failing with {@link UnpinnedFilter} before any history is
 * generated when the lint fires on a probed command (unless `lint: "warn"`),
 * and with {@link RuleBroken} (the first rule, in the model's order, that is
 * broken or not reached) when any rule fails.
 */
export const check = (
	model: RuleModel,
	options: CheckOptions = {}
): Effect.Effect<RulesReport, RuleBroken | UnpinnedFilter> =>
	Effect.gen(function* () {
		const footprints = yield* footprintsOf(model, options)
		const fatal = lintOf(model, footprints).filter((finding) => finding.probed)
		if ((options.lint ?? "fail") === "fail" && fatal.length > 0) return yield* new UnpinnedFilter({ findings: fatal })
		const report = yield* evaluateWith(model, options, footprints)
		const failed = report.results.find((result) => !passed(result.verdict))
		return failed === undefined
			? report
			: yield* new RuleBroken({ rule: failed.rule, kind: failed.kind, report })
	})

const passed = (verdict: Verdict): boolean => verdict._tag === "Holds" || verdict._tag === "Reached"

// ============================================================================
// The report
// ============================================================================

const show = (value: unknown): string => JSON.stringify(value) ?? String(value)

const showHistory = (history: ReadonlyArray<Explore.Step>): string =>
	history.length === 0 ? "the setup alone" : history.map(Explore.formatStep).join(" → ")

/**
 * The report as text: the histories covered, then one line per rule (`✓`
 * passed, `✗` failed) and, for a failure or a reached sometimes rule, the
 * shortest history (an event-id input as `#n`, as `Explore.report` prints
 * it), the parameters and the answers.
 */
export const describe = (report: Omit<RulesReport, "text">): string => {
	const { exploration } = report
	const covered =
		exploration.seed === undefined
			? `${exploration.sequences.length} explored sequences${exploration.truncated ? " (truncated at the budget)" : ""}`
			: `${exploration.sequences.length} walked sequences (seed ${exploration.seed})`
	const lines = [`Rules over ${report.histories} histories: the setup and ${covered}`]
	if (report.skipped.length > 0) lines.push(`  skipped (cannot affect a rule): ${report.skipped.join(", ")}`)
	for (const finding of report.lint) lines.push(`  ⚠ ${describeUnpinned(finding)}`)
	const width = Math.max(0, ...report.results.map((result) => result.rule.length))
	for (const result of report.results) {
		const name = result.rule.padEnd(width)
		const { verdict } = result
		switch (verdict._tag) {
			case "Holds":
				lines.push(
					`  ✓ ${name}  ${result.kind}: holds (${result.checks} checks, ${result.distinct} distinct ${result.kind === "stable" ? "down-set pairs" : "answers"})`
				)
				break
			case "Reached":
				lines.push(`  ✓ ${name}  sometimes: reached by ${showHistory(verdict.history)}`)
				lines.push(`      at ${show(verdict.params)}: ${show(verdict.answer)}`)
				break
			case "Unreachable":
				lines.push(`  ✗ ${name}  sometimes: unreachable in every explored history`)
				break
			case "NotReached":
				lines.push(`  ✗ ${name}  sometimes: not reached (the exploration was not exhaustive)`)
				break
			case "Broken": {
				const example = verdict.counterexample
				lines.push(`  ✗ ${name}  ${result.kind}: broken by ${showHistory(example.history)}`)
				if (example._tag === "Always") lines.push(`      at ${show(example.params)}: ${show(example.answer)}`)
				else {
					lines.push(`      at ${show(example.params)}`)
					lines.push(`      before  sources ${show(example.before.sources)}: ${show(example.before.answer)}`)
					lines.push(`      after   sources ${show(example.after.sources)}: ${show(example.after.answer)}`)
				}
				break
			}
		}
	}
	return lines.join("\n")
}
