/**
 * The model report (V08): what `Verify.model` did, in the sections of
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.5, as data, as
 * text and as a machine-readable {@link Summary}.
 *
 * - **By construction**: what holds without running (order-independent fold
 *   kinds; event sets converge because ids are content hashes).
 * - **Checked**: what held in every history searched: the rules on one store,
 *   the queries' order-independence, the store laws per store.
 * - **Under merge**: each always and stable rule after replicas merge.
 * - **Reached**: the sometimes rules, and each command's declared events and
 *   refusals with the shortest sequence reaching them.
 * - **Sampled**: what held in the seeded walks beyond the exhaustive depth.
 * - **Left out**: what was not looked at, and no rule depends on it.
 * - **Assumed**: what the run takes for granted.
 * - **Not done**: what the run could not finish. A pass means this section
 *   holds nothing that fails (`allow: { truncated }` lets a budget cut pass).
 *
 * Each line has a mark (`✓`, `✗`, `-`, `⚠`) and whether it fails the run: a
 * rule that needs coordination is marked `✗` and fails only when its
 * declarations contradict it.
 *
 * @module
 */
import { Schema } from "effect"

// ============================================================================
// Sections and lines
// ============================================================================

/** The report's sections, in the order printed. */
export const SECTIONS = [
	"By construction",
	"Checked",
	"Under merge",
	"Reached",
	"Sampled",
	"Left out",
	"Assumed",
	"Not done",
] as const

export type SectionName = (typeof SECTIONS)[number]

/** `✓` held, `✗` broke (or needs coordination), `-` a statement, `⚠` a warning. */
export type Mark = "✓" | "✗" | "-" | "⚠"

/** One line of a section. */
export interface Line {
	readonly mark: Mark
	/** What the line is about: a rule, a query, a store, a command, or a short phrase. */
	readonly subject: string
	/** What happened, after the subject. */
	readonly detail: string
	/** Whether this line fails the run. */
	readonly fails: boolean
	/** Indented lines under it: a counterexample, a coverage breakdown. */
	readonly more: ReadonlyArray<string>
}

export interface Section {
	readonly name: SectionName
	/** What the section covered, printed after its name (`Checked: every history of up to 3 commands …`). */
	readonly scope: string | undefined
	readonly lines: ReadonlyArray<Line>
}

/** A report: the model, its sections in {@link SECTIONS} order, and whether the run passed. */
export interface Report {
	readonly model: string
	/** The first line: the model's commands, queries, rules and stores. */
	readonly header: string
	readonly sections: ReadonlyArray<Section>
	readonly coverage: Coverage
	/** No line fails. */
	readonly passed: boolean
}

/** A line, with defaults: no detail, failing only when marked `✗`, nothing under it. */
export const line = (
	mark: Mark,
	subject: string,
	detail = "",
	options: { readonly fails?: boolean; readonly more?: ReadonlyArray<string> } = {}
): Line => ({ mark, subject, detail, fails: options.fails ?? mark === "✗", more: options.more ?? [] })

// ============================================================================
// The machine-readable summary
// ============================================================================

/** What the run covered, as counts. */
export const Coverage = Schema.Struct({
	/** Sequences the exhaustive search explored. */
	sequences: Schema.Number,
	/** Distinct states it explored from. */
	states: Schema.Number,
	/** Whether the budget cut the search, or an order-independence run, short. */
	truncated: Schema.Boolean,
	/** Sequences the walks drew (every prefix counted once). */
	walked: Schema.Number,
	/** Pairs of branches merged by the two-branch search. */
	mergedPairs: Schema.Number,
	/** Sampled replica schedules re-checked after convergence. */
	schedules: Schema.Number,
	/** (history, parameter) checks of order-independence. */
	orderChecks: Schema.Number,
	/** Generated histories the store laws ran on, summed over the stores. */
	storeHistories: Schema.Number,
})
export type Coverage = typeof Coverage.Type

/** One line of the report, as data. */
export const SummaryLine = Schema.Struct({
	section: Schema.Literals(SECTIONS),
	mark: Schema.Literals(["✓", "✗", "-", "⚠"]),
	subject: Schema.String,
	detail: Schema.String,
	fails: Schema.Boolean,
})
export type SummaryLine = typeof SummaryLine.Type

/**
 * The machine-readable summary a gate reads (the Alchemy amendment): whether
 * the run passed, how many lines fail and how many are not done, what was
 * covered, and every line of every section.
 */
export const Summary = Schema.Struct({
	model: Schema.String,
	passed: Schema.Boolean,
	/** Lines that fail, in every section. */
	failures: Schema.Number,
	/** Lines of *Not done* that fail. */
	notDone: Schema.Number,
	coverage: Coverage,
	lines: Schema.Array(SummaryLine),
})
export type Summary = typeof Summary.Type

/** The report as a {@link Summary}. */
export const summarise = (report: Report): Summary => {
	const lines = report.sections.flatMap((section) =>
		section.lines.map(
			(l): SummaryLine => ({ section: section.name, mark: l.mark, subject: l.subject, detail: l.detail, fails: l.fails })
		)
	)
	return {
		model: report.model,
		passed: report.passed,
		failures: lines.filter((l) => l.fails).length,
		notDone: lines.filter((l) => l.section === "Not done" && l.fails).length,
		coverage: report.coverage,
		lines,
	}
}

// ============================================================================
// Text
// ============================================================================

/**
 * The report as text: the header, then each section that has lines (its name
 * and scope, then one line per entry: mark, subject padded to the section's
 * widest, detail, and the indented lines under it), and the verdict last.
 */
export const render = (report: Report): string => {
	const out = [report.header]
	for (const section of report.sections) {
		if (section.lines.length === 0) continue
		out.push("")
		out.push(section.scope === undefined ? section.name : `${section.name}: ${section.scope}`)
		const width = Math.max(0, ...section.lines.filter((l) => l.detail !== "").map((l) => l.subject.length))
		for (const l of section.lines) {
			out.push(l.detail === "" ? `  ${l.mark} ${l.subject}` : `  ${l.mark} ${l.subject.padEnd(width)}  ${l.detail}`)
			for (const more of l.more) out.push(`      ${more}`)
		}
	}
	out.push("")
	const failing = report.sections.flatMap((section) => section.lines.filter((l) => l.fails).map(() => section.name))
	out.push(
		report.passed
			? "Passed: every check was done and held."
			: `Failed: ${failing.length} line${failing.length === 1 ? "" : "s"} (${[...new Set(failing)].join(", ")}).`
	)
	return out.join("\n")
}
