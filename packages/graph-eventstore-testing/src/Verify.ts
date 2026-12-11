/**
 * `Verify.model(model, options)`: the single test of a model (V08,
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.7), composing
 * the laws (V03–V07) and printing the report of §3.5 (`laws/Report.ts`).
 *
 *     it.effect("the library keeps its rules", () =>
 *       Verify.model(Library, {
 *         setup,
 *         commands: { depth: 3, staleness: 1 },
 *         replicas: { count: 3, branch: 1, schedules: 20 },
 *         walks: { count: 50, length: 8, seed: 1 },
 *         stores: [{ name: "memory", layer: InMemoryStoreLayer }],
 *       }))
 *
 * One run does, in order:
 *
 * 1. **Rules on one store** (`Rules.evaluate`): every sequence of up to
 *    `depth` commands from the setup, each decided against a snapshot up to
 *    `staleness` commands back, with the commands no rule can see skipped
 *    (the cone of influence) and the unpinned-filter lint. Always and stable
 *    rules go to *Checked*, sometimes rules and the outcomes table to
 *    *Reached*.
 * 2. **Order-independence** (`OrderIndependence.orderIndependent`) of every
 *    query of the model and every rule's query: an `exists`, `count` or
 *    `list` fold is *By construction*; any other runs over generated
 *    histories, at the parameters `queries[name].params` gives, or, for a
 *    rule's query with `forEach`, at each event of that tag. A query with
 *    parameters and neither is *Not done*.
 * 3. **The store laws** (`StoreLaws`) on each store of `stores` (the memory
 *    store by default), over generated histories: idempotence, order, missing
 *    parent, filter algebra, agreement and conformance, convergence,
 *    positions. Evolution needs two registry revisions and is *Left out*.
 * 4. **Under merge** (`Replicas.classify`): each always and stable rule after
 *    replicas merge, with its counterexample; a contradiction with a `merge`
 *    or `offline` declaration fails.
 * 5. **Walks** (`Explore.walk`, then `Rules.evaluate` over them): seeded
 *    sequences beyond the exhaustive depth, *Sampled*.
 *
 * **A pass means the whole check was done.** The run fails with
 * {@link VerifyFailed} when any line fails: a rule broken or not reached, a
 * query order-dependent, a store law violated, a declaration contradicted
 * under merge, replicas that do not converge, or anything *Not done*: a
 * search the budget cut short (unless `allow: { truncated: true }`), a lint
 * that could not probe a command, a query with no parameters to check at.
 * The report is on the success and on the failure, as text and as a
 * {@link Report.Summary} (a `Schema` value, the gate's input).
 *
 * Every broken rule's counterexample (in *Checked* and in *Sampled*) is
 * shrunk (`laws/Shrink.ts`) and printed under its line as a story
 * (`Story.ts`) to paste into a test; {@link ModelReport.counterexamples}
 * also holds its DAG in Mermaid. An under-merge counterexample is not a
 * story: it holds on one store, and its line says what one store does
 * instead.
 *
 * **The rule lock and `require`** (V09, `laws/Lock.ts`). With `lock: path`,
 * after the run under merge, every rule is compared with the model's lock
 * file: a rule deleted, a kind changed, a narrower footprint, a changed merge
 * class or changed source text fails, under *Checked*, with the rule named.
 * `UPDATE_VERIFY_LOCK=1` rewrites the file instead, and is refused when `CI`
 * or `ALCHEMY_PHASE` is set. {@link ModelReport.lock} carries the lock's
 * hash, a `Graph.gate` input. `require: { byConstruction, underMerge }` pins
 * expectations: each query named must be order-independent by construction,
 * each rule named must hold under merge, or the run fails.
 *
 * @module
 */
import { Data, Effect, Schema } from "effect"
import * as fc from "fast-check"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { paramsFor } from "./internal/coreSource.js"
import * as Explore from "./laws/Explore.js"
import * as History from "./laws/History.js"
import * as Lock from "./laws/Lock.js"
import * as OrderIndependence from "./laws/OrderIndependence.js"
import * as Replicas from "./laws/Replicas.js"
import * as Report from "./laws/Report.js"
import * as Rules from "./laws/Rules.js"
import * as Shrink from "./laws/Shrink.js"
import * as StoreLaws from "./laws/StoreLaws.js"
import * as Story from "./Story.js"

import type { EventStore, Model, Query } from "graph-eventstore"
import type { AnyRule, FoldKind } from "./internal/coreSource.js"
import type * as Orders from "./laws/Orders.js"

export { Lock, Report }

// ============================================================================
// Options
// ============================================================================

/** A store the store laws run on: a name for the report and a layer per registry. */
export interface Store {
	readonly name: string
	readonly layer: StoreLaws.StoreLayer
}

/** How one query's order-independence is checked. */
export interface QueryOptions {
	/** The parameter values to check each generated history at. */
	readonly params?: (history: OrderIndependence.GeneratedHistory) => ReadonlyArray<unknown>
	/**
	 * The cells of the answer an event touches: two causally unrelated events
	 * with disjoint footprints commute, so one order per class runs. The
	 * report names it as an assumption.
	 */
	readonly footprint?: (event: OrderIndependence.QueryEvent, index: number) => ReadonlyArray<string>
}

export interface ModelOptions {
	/** Runs on the empty store before every sequence, on every replica (seed events, say). */
	readonly setup?: Effect.Effect<unknown, unknown, EventStore>
	/** The store command footprints are probed over (default `setup`'s): one holding what every event-id input names. */
	readonly probeSetup?: Effect.Effect<unknown, unknown, EventStore>
	/** Per command name: how its inputs are formed (`Explore.CommandInputs`). */
	readonly inputs?: Readonly<Record<string, Explore.CommandInputs>>
	/** The exhaustive search (default depth 3, staleness 1, budget 10 000). */
	readonly commands?: {
		readonly depth?: number
		readonly staleness?: number
		readonly budget?: number
		/** The most down-sets per history for a stable rule (default 10 000). */
		readonly downSets?: number
		/** Generated inputs per command when probing footprints. */
		readonly probes?: number
	}
	/** Replicas under merge (default 3 replicas, branches of 1 command, 20 schedules, seed 0). */
	readonly replicas?: {
		readonly count?: number
		readonly branch?: number
		readonly budget?: number
		readonly schedules?: number
		readonly steps?: number
		readonly seed?: number
	}
	/** Seeded walks beyond the exhaustive depth (default 50 walks of up to 8 commands, seed 1). */
	readonly walks?: {
		readonly count?: number
		readonly length?: number
		readonly seed?: number
	}
	/** Arrival orders for order-independence (`Orders.ChooseOptions`) and the histories they run on (default 20 of up to 10 events). */
	readonly orders?: Orders.ChooseOptions & { readonly histories?: number; readonly maxEvents?: number }
	/** Per query name: its parameters and footprint for order-independence. */
	readonly queries?: Readonly<Record<string, QueryOptions>>
	/** The stores the store laws run on (default the memory store). */
	readonly stores?: ReadonlyArray<Store>
	/** The store laws' histories (default 10 of up to 8 events, seed 0). */
	readonly storeLaws?: { readonly histories?: number; readonly maxEvents?: number; readonly seed?: number }
	/** What may be left unfinished and still pass: `truncated`, a search the budget cut short. */
	readonly allow?: { readonly truncated?: boolean }
	/** The model's rule lock file (`Lock.check`): its path, or its path and the environment to read. */
	readonly lock?: string | Lock.Options
	/**
	 * Expectations pinned: the queries that must be order-independent by
	 * construction, and the always or stable rules that must hold under merge.
	 * A name that does not get there (or is not in the model) fails the run.
	 */
	readonly require?: {
		readonly byConstruction?: ReadonlyArray<string>
		readonly underMerge?: ReadonlyArray<string>
	}
}

// ============================================================================
// Results
// ============================================================================

/** A broken rule's counterexample, shrunk, as a story and as a DAG. */
export interface Counterexample {
	readonly section: "Checked" | "Sampled"
	readonly rule: string
	/** The shrunk counterexample. */
	readonly counterexample: Rules.Counterexample
	/** Commands in the history before shrinking. */
	readonly from: number
	/** The story's source text (`Story.render`): pasted into a test, it fails the same way. */
	readonly story: string
	/** The counterexample's DAG as a Mermaid flowchart (`Story.mermaid`). */
	readonly mermaid: string
}

/** What `Verify.model` returns: the report as data, text and summary, and what each law returned. */
export interface ModelReport {
	readonly report: Report.Report
	readonly text: string
	readonly summary: Report.Summary
	readonly rules: Rules.RulesReport
	readonly merge: Replicas.MergeReport | undefined
	readonly walks: Rules.RulesReport
	readonly queries: ReadonlyArray<OrderIndependence.QueryLawReport>
	/** Every broken rule's counterexample, shrunk, with its story, in report order. */
	readonly counterexamples: ReadonlyArray<Counterexample>
	/** The rule lock's check (with `lock`): the lock now, the lock checked against and its hash, the gate's input. */
	readonly lock: Lock.Outcome | undefined
}

/** `Verify.model` found a line that fails: the report says which. */
export class VerifyFailed extends Data.TaggedError("VerifyFailed")<{
	readonly model: string
	readonly report: ModelReport
}> {
	override get message(): string {
		return this.report.text
	}
}

/** The summary as JSON-ready data, encoded by its schema. */
export const encodeSummary = Schema.encodeSync(Report.Summary)

// ============================================================================
// Verify.model
// ============================================================================

const show = (value: unknown): string => JSON.stringify(value) ?? String(value)

const showHistory = (history: ReadonlyArray<Explore.Step>): string =>
	history.length === 0 ? "the setup alone" : history.map(Explore.formatStep).join(" → ")

const plural = (n: number, word: string, many = `${word}s`): string => `${n} ${n === 1 ? word : many}`

/** A broken always or stable rule's counterexample, as the lines under it. */
const counterexampleLines = (example: Rules.Counterexample): ReadonlyArray<string> =>
	example._tag === "Always"
		? [`at ${show(example.params)}: ${show(example.answer)}`]
		: [
				`at ${show(example.params)}`,
				`before  sources ${show(example.before.sources)}: ${show(example.before.answer)}`,
				`after   sources ${show(example.after.sources)}: ${show(example.after.answer)}`,
			]

/**
 * Each broken always or stable rule's counterexample of a rules report,
 * shrunk and written as a story.
 */
const counterexamplesOf = (
	model: Model.Model,
	report: Rules.RulesReport,
	section: Counterexample["section"],
	options: ModelOptions
): Effect.Effect<ReadonlyArray<Counterexample>> =>
	Effect.forEach(
		report.results.flatMap((result) => (result.verdict._tag === "Broken" ? [{ rule: result.rule, example: result.verdict.counterexample }] : [])),
		({ rule, example }) =>
			Effect.gen(function* () {
				const common = {
					...(options.setup === undefined ? {} : { setup: options.setup }),
					...(options.commands?.downSets === undefined ? {} : { downSets: options.commands.downSets }),
				}
				const shrunk = yield* Shrink.counterexample(model, rule, example, {
					...common,
					...(options.inputs === undefined ? {} : { inputs: options.inputs }),
				})
				const story = yield* Story.fromCounterexample(model, shrunk.counterexample.history, common)
				return {
					section,
					rule,
					counterexample: shrunk.counterexample,
					from: shrunk.from,
					story: story.text,
					mermaid: story.mermaid,
				} satisfies Counterexample
			})
	)

/** The always and stable rules' lines of a rules report, a broken one with its shrunk counterexample and story. */
const ruleLines = (report: Rules.RulesReport, where: string, examples: ReadonlyArray<Counterexample>): ReadonlyArray<Report.Line> =>
	report.results.flatMap((result): ReadonlyArray<Report.Line> => {
		const { verdict } = result
		if (result.kind === "sometimes") return []
		const shrunk = examples.find((example) => example.rule === result.rule)
		if (verdict._tag === "Broken") {
			const example = shrunk?.counterexample ?? verdict.counterexample
			const length = example.history.length
			return [
				Report.line("✗", result.rule, `${result.kind}: broken by ${showHistory(example.history)}`, {
					more: [
						...counterexampleLines(example),
						...(shrunk !== undefined && shrunk.from > length
							? [`shrunk from ${plural(shrunk.from, "command")} to ${plural(length, "command")}`]
							: []),
						...(shrunk === undefined ? [] : ["story:", ...shrunk.story.split("\n").map((l) => `  ${l.replaceAll("\t", "  ")}`)]),
					],
				}),
			]
		}
		return [
			Report.line(
				"✓",
				result.rule,
				`${result.kind}: ${where} (${plural(result.checks, "check")}, ${result.distinct} distinct ${result.kind === "stable" ? "down-set pairs" : "answers"})`
			),
		]
	})

/** Every query the model exposes or a rule reads, once, by name. */
const queriesOf = (model: Model.Model): ReadonlyArray<Query<string, unknown, unknown>> => {
	const byName = new Map<string, Query<string, unknown, unknown>>()
	for (const query of model.queries as ReadonlyArray<Query<string, unknown, unknown>>) byName.set(query.name, query)
	for (const rule of model.rules) if (!byName.has(rule.over.name)) byName.set(rule.over.name, rule.over)
	return [...byName.values()]
}

const paramFields = (query: Query<string, unknown, unknown>): ReadonlyArray<string> =>
	Object.keys((query.params as { readonly fields?: Record<string, unknown> }).fields ?? {})

/** The parameters a query is checked at: given, from a rule's `forEach`, `{}` when it takes none, or none found. */
const paramsOf = (
	query: Query<string, unknown, unknown>,
	rules: ReadonlyArray<AnyRule>,
	given: QueryOptions | undefined
): { readonly params: (history: OrderIndependence.GeneratedHistory) => ReadonlyArray<unknown>; readonly from: string } | undefined => {
	if (given?.params !== undefined) return { params: given.params, from: "the given parameters" }
	if (paramFields(query).length === 0) return { params: () => [{}], from: "no parameters" }
	const rule = rules.find((r) => r.over.name === query.name && r.forEach !== undefined)
	if (rule === undefined) return undefined
	const tag = rule.forEach!
	return {
		params: ({ plan, ids }) => plan.events.flatMap((event, i) => (event.tag === tag ? [paramsFor(rule, ids[i])] : [])),
		from: `each ${tag}, as ${rule.name} reads it`,
	}
}

/** The store laws on one store over generated histories: the first violation, or the tally. */
const storeLaws = (registry: Model.Model["registry"], store: Store, options: ModelOptions) =>
	Effect.gen(function* () {
		const histories = options.storeLaws?.histories ?? 10
		const seed = options.storeLaws?.seed ?? 0
		const plans = fc.sample(History.accepted(registry, { maxEvents: options.storeLaws?.maxEvents ?? 8 }).arbitrary, {
			numRuns: histories,
			seed,
		})
		const tally = StoreLaws.emptyTally()
		const choose: Orders.ChooseOptions = { exhaustiveUpTo: 6, samples: 20, seed }
		for (const [h, plan] of plans.entries()) {
			yield* StoreLaws.idempotence(registry, store.layer, plan)
			const coverage = yield* StoreLaws.order(registry, store.layer, plan, choose)
			const tried = yield* StoreLaws.missingParent(registry, store.layer, plan, { seed: seed + h })
			const filters = yield* StoreLaws.filters(registry, store.layer, plan, "algebra", { seed: seed + h })
			yield* StoreLaws.filters(registry, store.layer, plan, "agreement", { seed: seed + h })
			yield* StoreLaws.filters(registry, store.layer, plan, "conformance", { seed: seed + h })
			yield* StoreLaws.convergence(registry, store.layer, plan, { seed: seed + h })
			const positions = yield* StoreLaws.positions(registry, store.layer, plan, { seed: seed + h })
			StoreLaws.record(tally, plan, coverage, tried, { filters, converged: true, positions })
		}
		return { tally, choose }
	})

/**
 * Verifies `model`: the rules on one store, the queries' order-independence,
 * the store laws, the rules under merge and the walks (see the module
 * comment). Succeeds with the report when every line passes; fails with
 * {@link VerifyFailed}, carrying the same report, otherwise.
 */
export const model = (model: Model.Model, options: ModelOptions = {}): Effect.Effect<ModelReport, VerifyFailed> =>
	Effect.gen(function* () {
		const depth = options.commands?.depth ?? 3
		const staleness = options.commands?.staleness ?? 1
		const allowTruncated = options.allow?.truncated === true
		const common = {
			...(options.setup === undefined ? {} : { setup: options.setup }),
			...(options.inputs === undefined ? {} : { inputs: options.inputs }),
		}
		const ruleModel: Rules.RuleModel = { commands: model.commands, rules: model.rules }
		const sections: Record<Report.SectionName, Array<Report.Line>> = {
			"By construction": [],
			Checked: [],
			"Under merge": [],
			Reached: [],
			Sampled: [],
			"Left out": [],
			Assumed: [],
			"Not done": [],
		}
		const scopes: Partial<Record<Report.SectionName, string>> = {}
		let truncated = false

		// 1. Rules on one store.
		const rules = yield* Rules.evaluate(ruleModel, {
			...common,
			depth,
			staleness,
			...(options.commands?.budget === undefined ? {} : { budget: options.commands.budget }),
			...(options.commands?.downSets === undefined ? {} : { downSets: options.commands.downSets }),
			...(options.commands?.probes === undefined ? {} : { probes: options.commands.probes }),
			...(options.probeSetup === undefined ? {} : { probeSetup: options.probeSetup }),
			lint: "warn",
		})
		const exploration = rules.exploration
		scopes.Checked =
			`every history of up to ${plural(depth, "command")} from the setup, each snapshot up to ${plural(staleness, "command")} stale ` +
			`(${plural(exploration.sequences.length, "sequence")}, ${plural(exploration.states, "distinct state")})`
		const checkedExamples = yield* counterexamplesOf(model, rules, "Checked", options)
		sections.Checked.push(...ruleLines(rules, "on one store", checkedExamples))
		for (const finding of rules.lint) {
			if (finding.probed)
				sections.Checked.push(
					Report.line("✗", finding.rule, `can be broken by ${finding.command}, which pins no filter over its sources`, {
						more: [Rules.describeUnpinned(finding)],
					})
				)
			else
				sections["Not done"].push(
					Report.line("✗", `lint of ${finding.command}`, `no probe reached its captureContext: give a probeSetup with events its inputs name`)
				)
		}
		if (exploration.truncated) {
			truncated = true
			sections["Not done"].push(
				Report.line(
					allowTruncated ? "⚠" : "✗",
					"exhaustive search",
					`stopped at the budget after ${plural(exploration.sequences.length, "sequence")}${allowTruncated ? " (allowed: truncated)" : ""}`,
					{ fails: !allowTruncated }
				)
			)
		}
		for (const name of rules.skipped)
			sections["Left out"].push(Report.line("-", `command ${name}`, "emits nothing a rule, or a command a rule depends on, reads"))

		for (const result of rules.results) {
			if (result.kind !== "sometimes") continue
			const { verdict } = result
			if (verdict._tag === "Reached")
				sections.Reached.push(
					Report.line("✓", result.rule, showHistory(verdict.history), { more: [`at ${show(verdict.params)}: ${show(verdict.answer)}`] })
				)
			else if (verdict._tag === "Unreachable")
				sections.Reached.push(Report.line("✗", result.rule, "unreachable in every explored history"))
			else if (verdict._tag === "NotReached")
				sections.Reached.push(Report.line("✗", result.rule, "not reached (the search was cut short)"))
		}
		for (const command of exploration.outcomes) {
			const rows = [
				...command.events.map((event) => ({ label: `emits ${event.name}`, shortest: event.shortest })),
				...command.refusals.map((refusal) => ({ label: `refuses ${refusal.name}`, shortest: refusal.shortest })),
			]
			const reached = rows.filter((row) => row.shortest !== undefined).length
			sections.Reached.push(
				Report.line(reached === rows.length ? "✓" : "⚠", command.command, `${reached} of ${rows.length} declared outcomes reached`, {
					fails: false,
					more: rows.map(
						(row) =>
							`${row.label}: ${row.shortest === undefined ? (exploration.truncated ? "not reached" : "unreachable") : showHistory(row.shortest)}`
					),
				})
			)
		}

		// 2. Order-independence of the queries.
		const queryReports: Array<OrderIndependence.QueryLawReport> = []
		const readByRule = new Set(model.rules.map((rule) => rule.over.name))
		let orderChecks = 0
		for (const query of queriesOf(model)) {
			const kind = query.fold.kind as FoldKind
			if (OrderIndependence.byConstruction.has(kind)) {
				sections["By construction"].push(Report.line("✓", query.name, `order-independent: a ${kind} fold`))
			} else {
				const given = options.queries?.[query.name]
				const params = paramsOf(query, model.rules, given)
				if (params === undefined) {
					sections["Not done"].push(
						Report.line("✗", `query ${query.name}`, `order-independence: no parameters to check it at (give queries.${query.name}.params)`)
					)
				} else {
					const outcome = yield* Effect.result(
						OrderIndependence.orderIndependent(query as never, {
							registry: model.registry,
							params: params.params as never,
							histories: options.orders?.histories ?? 20,
							history: { maxEvents: options.orders?.maxEvents ?? 10 },
							...(options.orders?.exhaustiveUpTo === undefined ? {} : { exhaustiveUpTo: options.orders.exhaustiveUpTo }),
							...(options.orders?.samples === undefined ? {} : { samples: options.orders.samples }),
							...(options.orders?.seed === undefined ? {} : { seed: options.orders.seed }),
							...(given?.footprint === undefined ? {} : { footprint: given.footprint as never }),
						})
					)
					if (outcome._tag === "Failure")
						sections.Checked.push(
							Report.line("✗", query.name, "order-dependent", { more: outcome.failure.message.split("\n") })
						)
					else {
						const report = outcome.success
						queryReports.push(report)
						orderChecks += report.checks.length
						const cut = report.checks.filter((stats) => stats.truncated).length
						sections.Checked.push(
							Report.line(
								"✓",
								query.name,
								`order-independent at ${params.from}: ${OrderIndependence.summarise(report.checks)}`
							)
						)
						if (cut > 0) {
							truncated = true
							sections["Not done"].push(
								Report.line(
									allowTruncated ? "⚠" : "✗",
									`query ${query.name}`,
									`order-independence: ${plural(cut, "check")} cut short at maxRuns${allowTruncated ? " (allowed: truncated)" : ""}`,
									{ fails: !allowTruncated }
								)
							)
						}
						if (given?.footprint !== undefined)
							sections.Assumed.push(
								Report.line("-", `${query.name}'s footprint`, "events with disjoint footprints commute in its fold")
							)
					}
				}
			}
			if (!readByRule.has(query.name))
				sections["Left out"].push(Report.line("-", `query ${query.name}`, "no rule reads it (its order-independence is checked)"))
		}
		sections["By construction"].push(
			Report.line("✓", "event sets converge", "ids are content hashes; append is idempotent (checked on each store below)")
		)
		for (const name of options.require?.byConstruction ?? []) {
			const query = queriesOf(model).find((q) => q.name === name)
			if (query === undefined) sections["By construction"].push(Report.line("✗", name, "required by construction: no such query in the model"))
			else if (!OrderIndependence.byConstruction.has(query.fold.kind as FoldKind))
				sections["By construction"].push(
					Report.line("✗", name, `required by construction: a ${query.fold.kind} fold is only checked, not order-independent by construction`)
				)
		}

		// 3. The store laws on each store.
		const stores = options.stores ?? [{ name: "memory", layer: InMemoryStoreLayer }]
		let storeHistories = 0
		for (const store of stores) {
			const outcome = yield* Effect.result(storeLaws(model.registry, store, options))
			if (outcome._tag === "Failure") {
				const violation = outcome.failure
				sections.Checked.push(
					Report.line("✗", store.name, `store law ${violation.law} violated`, { more: violation.message.split("\n") })
				)
			} else {
				const { tally, choose } = outcome.success
				storeHistories += tally.histories
				const lines = StoreLaws.describeTally(store.name, tally, choose).split("\n")
				sections.Checked.push(
					Report.line(
						"✓",
						store.name,
						`idempotence, order, missing parent, filters, convergence, positions on ${plural(tally.histories, "generated history", "generated histories")} (${plural(tally.events, "event")})`,
						{ more: lines.slice(1).map((l) => l.trim()) }
					)
				)
			}
		}
		sections["Left out"].push(Report.line("-", "registry evolution", "needs two registry revisions (StoreLaws.evolution)"))

		// 4. Under merge.
		let merge: Replicas.MergeReport | undefined
		if (model.rules.some((rule) => rule.kind !== "sometimes")) {
			const replicas = options.replicas ?? {}
			const outcome = yield* Effect.result(
				Replicas.classify(ruleModel, {
					...common,
					replicas: replicas.count ?? 3,
					...(replicas.branch === undefined ? {} : { branch: replicas.branch }),
					...(replicas.budget === undefined ? {} : { budget: replicas.budget }),
					...(replicas.schedules === undefined ? {} : { schedules: replicas.schedules }),
					...(replicas.steps === undefined ? {} : { steps: replicas.steps }),
					...(replicas.seed === undefined ? {} : { seed: replicas.seed }),
					...(options.commands?.downSets === undefined ? {} : { downSets: options.commands.downSets }),
				})
			)
			if (outcome._tag === "Failure")
				sections["Under merge"].push(
					Report.line("✗", "replicas", "did not converge", { more: outcome.failure.message.split("\n") })
				)
			else {
				merge = outcome.success
				const [header, ...rest] = merge.text.split("\n")
				scopes["Under merge"] = header!.replace(/^Under merge: /, "")
				// Each rule's line of the under-merge text starts with `  ✓` or `  ✗`; what follows it, indented, is its counterexample.
				const groups: Array<Array<string>> = []
				for (const text of rest) {
					if (/^ {2}[✓✗] /.test(text)) groups.push([])
					else if (groups.length > 0) groups.at(-1)!.push(text.replace(/^ {6}/, ""))
				}
				for (const [i, result] of merge.results.entries()) {
					const declared = result.declared === undefined ? "" : `, ${result.declared}`
					const holds = result.classification === "holds"
					sections["Under merge"].push(
						Report.line(
							holds ? "✓" : "✗",
							result.rule,
							`${result.kind}${declared}: ${holds ? "holds under merge" : "needs coordination"}`,
							{ fails: result.contradiction !== undefined, more: groups[i] ?? [] }
						)
					)
				}
			}
		}

		for (const name of options.require?.underMerge ?? []) {
			const rule = model.rules.find((r) => r.name === name)
			const result = merge?.results.find((r) => r.rule === name)
			if (rule === undefined) sections["Under merge"].push(Report.line("✗", name, "required under merge: no such rule in the model"))
			else if (rule.kind === "sometimes")
				sections["Under merge"].push(Report.line("✗", name, "required under merge: a sometimes rule is not checked under merge"))
			else if (result === undefined)
				sections["Under merge"].push(Report.line("✗", name, "required under merge: the replicas did not classify it"))
			else if (result.classification !== "holds")
				sections["Under merge"].push(Report.line("✗", name, "required under merge, but needs coordination"))
		}

		// The rule lock.
		let lock: Lock.Outcome | undefined
		if (options.lock !== undefined) {
			lock = yield* Lock.check(model, merge, typeof options.lock === "string" ? { path: options.lock } : options.lock)
			sections.Checked.push(...lock.lines)
		}

		// 5. Walks.
		const walkOptions = options.walks ?? {}
		const walked = yield* Explore.walk(model.commands, {
			...common,
			seed: walkOptions.seed ?? 1,
			walks: walkOptions.count ?? 50,
			depth: walkOptions.length ?? 8,
			staleness,
			commands: Object.keys(model.commands.commands).filter((name) => !rules.skipped.includes(name)),
		})
		const walks = yield* Rules.evaluate(ruleModel, {
			...common,
			exploration: walked,
			...(options.commands?.downSets === undefined ? {} : { downSets: options.commands.downSets }),
			...(options.probeSetup === undefined ? {} : { probeSetup: options.probeSetup }),
			lint: "warn",
		})
		scopes.Sampled =
			`${plural(walkOptions.count ?? 50, "walk")} of up to ${plural(walkOptions.length ?? 8, "command")}, each snapshot up to ` +
			`${plural(staleness, "command")} stale (seed ${walkOptions.seed ?? 1}; ${plural(walked.sequences.length, "sequence")})`
		const sampledExamples = yield* counterexamplesOf(model, walks, "Sampled", options)
		sections.Sampled.push(...ruleLines(walks, "in every walk", sampledExamples))

		// What the run takes for granted.
		sections.Assumed.unshift(
			Report.line("-", "payload values are sampled from their schemas, not solved for: a boundary no sample hits is not tried"),
			Report.line("-", "an event-id input ranges over the ids its snapshot holds; other fields over the given values and seeds"),
			Report.line("-", "a command's time is fixed per command; clock skew between replicas is not explored"),
			Report.line("-", "skipping and the unpinned-filter lint read tag-level footprints, probed over the setup"),
			Report.line("-", "the store laws run on generated histories of the registry, not only those the commands reach")
		)

		const ordered = Report.SECTIONS.map(
			(name): Report.Section => ({ name, scope: scopes[name], lines: sections[name] })
		)
		const coverage: Report.Coverage = {
			sequences: exploration.sequences.length,
			states: exploration.states,
			truncated,
			walked: walked.sequences.length,
			mergedPairs: merge?.pairs ?? 0,
			schedules: merge?.schedules ?? 0,
			orderChecks,
			storeHistories,
		}
		const report: Report.Report = {
			model: model.name,
			header:
				`${model.name}: ${plural(Object.keys(model.commands.commands).length, "command")}, ` +
				`${plural(model.queries.length, "query", "queries")}, ${plural(model.rules.length, "rule")}; ` +
				`stores ${stores.map((store) => store.name).join(", ")}`,
			sections: ordered,
			coverage,
			passed: ordered.every((section) => section.lines.every((l) => !l.fails)),
		}
		const result: ModelReport = {
			report,
			text: Report.render(report),
			summary: Report.summarise(report),
			rules,
			merge,
			walks,
			queries: queryReports,
			counterexamples: [...checkedExamples, ...sampledExamples],
			lock,
		}
		return report.passed ? result : yield* new VerifyFailed({ model: model.name, report: result })
	}).pipe(Effect.withSpan("Verify.model", { attributes: { "model.name": model.name } }))
