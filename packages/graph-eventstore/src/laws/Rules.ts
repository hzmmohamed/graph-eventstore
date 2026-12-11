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
 * Out of scope here: skipping commands that cannot affect a rule and the
 * unpinned-filter lint (both from `Footprint`, PR71), rules under merge (V07),
 * the model report (V08).
 *
 * @module
 */
import { Data, DateTime, Effect, Stream } from "effect"

import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { paramsFor } from "../RuleParams.js"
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
}

/** Where an always or stable rule fails, in a shortest history. */
export type Counterexample =
	| {
			readonly _tag: "Always"
			readonly history: ReadonlyArray<Explore.Step>
			readonly params: unknown
			readonly answer: unknown
	  }
	| {
			readonly _tag: "Stable"
			readonly history: ReadonlyArray<Explore.Step>
			readonly params: unknown
			/** The ids of the query's source events in the smaller down-set, and its answer. */
			readonly before: { readonly sources: ReadonlyArray<string>; readonly answer: unknown }
			/** The same in the larger one. */
			readonly after: { readonly sources: ReadonlyArray<string>; readonly answer: unknown }
	  }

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

/**
 * Checks every rule of `model` over the explored histories and reports each
 * one's verdict; never fails (see {@link check}).
 */
export const evaluate = (model: RuleModel, options: CheckOptions = {}): Effect.Effect<RulesReport> =>
	Effect.gen(function* () {
		const exploration = options.exploration ?? (yield* Explore.run(model.commands, options))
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
					const node = (i: number) => view.events[i]!
					const ids = (indices: ReadonlyArray<number>) => indices.map((i) => node(i).id as string)
					const downSets = needsDownSets ? [...Orders.downSets(view.dag, { limit })].map((set) => new Set(set)) : []
					for (const tracker of open) {
						const { rule } = tracker
						const fold = rule.over.fold
						const holds = rule.holds as (value: unknown, params: unknown) => boolean
						for (const instance of yield* instancesOf(rule, view)) {
							if (tracker.verdict !== undefined) break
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
									tracker.verdict = {
										_tag: "Broken",
										counterexample: { _tag: "Always", history, params: instance.params, answer },
									}
								if (rule.kind === "sometimes" && ok)
									tracker.verdict = { _tag: "Reached", history, params: instance.params, answer }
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
							search: for (const before of sets) {
								for (const after of sets) {
									const larger = members.get(after)!
									if (after.length < before.length || !before.every((i) => larger.has(i))) continue
									const key = `${paramsKey}|${ids(before).join(",")}|${ids(after).join(",")}`
									const answers = { before: answerOf(before), after: answerOf(after) }
									if (!decide(key, () => answers)) {
										tracker.verdict = {
											_tag: "Broken",
											counterexample: {
												_tag: "Stable",
												history,
												params: instance.params,
												before: { sources: ids(before), answer: answers.before },
												after: { sources: ids(after), answer: answers.after },
											},
										}
										break search
									}
								}
							}
						}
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
		const partial = { results, histories: histories.length, exploration }
		return { ...partial, text: describe(partial) }
	})

/**
 * {@link evaluate}, failing with {@link RuleBroken} (the first rule, in the
 * model's order, that is broken or not reached) when any rule fails.
 */
export const check = (model: RuleModel, options: CheckOptions = {}): Effect.Effect<RulesReport, RuleBroken> =>
	Effect.flatMap(evaluate(model, options), (report) => {
		const failed = report.results.find((result) => !passed(result.verdict))
		return failed === undefined
			? Effect.succeed(report)
			: Effect.fail(new RuleBroken({ rule: failed.rule, kind: failed.kind, report }))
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
