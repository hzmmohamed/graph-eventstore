/**
 * The rule lock (V09, `docs/evaluation/2026-12-10-alchemy-domain-comparison.md`
 * §1.3 and V09): a rule cannot be deleted, weakened or silently downgraded.
 *
 * A lock file per model (`Library.lock.json`, say) holds one {@link Entry}
 * per rule: its name, kind, the query it reads (with `forEach` and `param`),
 * its tag-level footprint (`Footprint.of(rule).reads`), its merge class (the
 * `merge` declaration and the classification under merge) and the source
 * text of its `holds`. {@link compare} fails a run on:
 *
 * - **a missing rule**: locked, no longer in the model;
 * - **a changed kind**: `always` or `stable` turned into another kind;
 * - **a narrower footprint**: a tag the locked rule read and the rule no
 *   longer reads (a wider footprint only makes the lock stale);
 * - **a changed class**: the `merge` declaration, or the classification
 *   under merge (`holds` / `needs-coordination`);
 * - **changed text**: the source of `holds` (whitespace runs collapsed), or
 *   the query, `forEach` or `param` it is checked over.
 *
 * A rule not in the lock, or a wider footprint, is reported as stale (`⚠`)
 * without failing. Predicates are compared as text, not semantically:
 * Alchemy asks a solver whether the new rule allows a state the locked one
 * refused; that is out of scope here.
 *
 * `UPDATE_VERIFY_LOCK=1` rewrites the lock from the model on purpose. It is
 * refused when `CI` or `ALCHEMY_PHASE` is set (the Alchemy amendment): a
 * lock is changed by a person and reviewed, never by the pipeline that
 * checks it. {@link hash} is the lock's hash, an input of `Graph.gate`.
 *
 * {@link check} reads and writes the file with `node:fs`, imported when it
 * runs; nothing else here is Node-only ({@link hash} uses Web Crypto).
 *
 * @module
 */
import { Effect, Schema } from "effect"

import { Footprint } from "../internal/coreSource.js"
import * as Report from "./Report.js"

import type { Model } from "graph-eventstore"
import type { AnyRule } from "../internal/coreSource.js"
import type * as Replicas from "./Replicas.js"

// ============================================================================
// The lock file
// ============================================================================

/** One rule, as locked. */
export const Entry = Schema.Struct({
	name: Schema.String,
	kind: Schema.Literals(["always", "stable", "sometimes"]),
	/** The query the rule is checked over, by name. */
	over: Schema.String,
	forEach: Schema.NullOr(Schema.String),
	param: Schema.NullOr(Schema.String),
	/** The tags the rule reads, sorted; `null` when no parameters reached its sources (it may read anything). */
	footprint: Schema.NullOr(Schema.Array(Schema.String)),
	/** The `merge` declaration, if any. */
	merge: Schema.NullOr(Schema.Literals(["required", "coordinated"])),
	/** The classification under merge: `null` for a sometimes rule, or when the run did not classify it. */
	underMerge: Schema.NullOr(Schema.Literals(["holds", "needs-coordination"])),
	/** The source text of `holds`, whitespace runs collapsed to one space. */
	source: Schema.String,
})
export type Entry = typeof Entry.Type

/** A model's lock: its name and one entry per rule, sorted by name. */
export const LockFile = Schema.Struct({
	model: Schema.String,
	rules: Schema.Array(Entry),
})
export type LockFile = typeof LockFile.Type

/** The environment variable that rewrites the lock instead of checking it. */
export const UPDATE_ENV = "UPDATE_VERIFY_LOCK"

/** Environment variables under which {@link UPDATE_ENV} is refused: CI, and an Alchemy phase run by CI. */
export const REFUSED_UNDER = ["CI", "ALCHEMY_PHASE"] as const

const isSet = (value: string | undefined): boolean => value !== undefined && value !== "" && value !== "0" && value !== "false"

const sourceOf = (rule: AnyRule): string => rule.holds.toString().replace(/\s+/g, " ").trim()

/** One rule's entry, given its classification under merge (if the run made one). */
export const entryOf = (rule: AnyRule, underMerge: Replicas.MergeResult["classification"] | undefined): Effect.Effect<Entry> =>
	Effect.map(Footprint.of(rule), (footprint) => ({
		name: rule.name,
		kind: rule.kind,
		over: rule.over.name,
		forEach: rule.forEach ?? null,
		param: rule.param ?? null,
		footprint: footprint.reads === undefined ? null : [...footprint.reads],
		merge: rule.merge ?? null,
		underMerge: underMerge ?? null,
		source: sourceOf(rule),
	}))

/** The model's lock as it stands, with each rule's classification from `merge` (the run's `Replicas.classify`). */
export const of = (model: Model.Model, merge?: Replicas.MergeReport): Effect.Effect<LockFile> =>
	Effect.map(
		Effect.forEach(model.rules, (rule) =>
			entryOf(rule, merge?.results.find((result) => result.rule === rule.name)?.classification)
		),
		(rules) => ({ model: model.name, rules: [...rules].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) })
	)

/** The lock as the file's text: JSON, two-space indented, keys in schema order, with a final newline. */
export const render = (lock: LockFile): string => `${JSON.stringify(Schema.encodeSync(LockFile)(lock), null, 2)}\n`

/** The lock's hash, `sha256:` and the hex digest of {@link render}: an input of `Graph.gate`. */
export const hash = (lock: LockFile): Effect.Effect<string> =>
	Effect.map(
		Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(render(lock)))),
		(digest) => `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
	)

/** Decodes a lock file's text; throws on JSON or schema errors. */
export const parse = (text: string): LockFile => Schema.decodeUnknownSync(LockFile)(JSON.parse(text))

// ============================================================================
// Comparison
// ============================================================================

/** What differs between the locked rule and the rule now. */
export type Problem = "missing" | "kind" | "footprint" | "class" | "text"

export interface Finding {
	readonly rule: string
	readonly problem: Problem
	readonly detail: string
}

export interface Comparison {
	/** What fails the run: a missing rule, a changed kind, a narrower footprint, a changed class, changed text. */
	readonly failures: ReadonlyArray<Finding>
	/** What only makes the lock stale: a rule not locked, a wider footprint. */
	readonly stale: ReadonlyArray<{ readonly rule: string; readonly detail: string }>
}

const show = (value: unknown): string => (value === null ? "none" : JSON.stringify(value))

/** Compares the locked rules with the rules now (see the module comment). */
export const compare = (locked: LockFile, current: LockFile): Comparison => {
	const failures: Array<Finding> = []
	const stale: Array<{ readonly rule: string; readonly detail: string }> = []
	const now = new Map(current.rules.map((entry) => [entry.name, entry]))
	for (const was of locked.rules) {
		const is = now.get(was.name)
		const fail = (problem: Problem, detail: string) => failures.push({ rule: was.name, problem, detail })
		if (is === undefined) {
			fail("missing", `locked ${was.kind} rule is missing from the model`)
			continue
		}
		if (is.kind !== was.kind) fail("kind", `kind changed from ${was.kind} to ${is.kind}`)
		if (was.footprint !== null) {
			const reads = is.footprint === null ? undefined : new Set(is.footprint)
			const dropped = reads === undefined ? [] : was.footprint.filter((tag) => !reads.has(tag))
			if (dropped.length > 0) fail("footprint", `footprint narrower: no longer reads ${dropped.join(", ")}`)
		}
		if (is.footprint !== null && (was.footprint === null || is.footprint.some((tag) => !was.footprint!.includes(tag)))) {
			if (was.footprint === null) fail("footprint", `footprint narrower: was unbounded, now ${is.footprint.join(", ")}`)
			else stale.push({ rule: was.name, detail: `footprint wider: now also reads ${is.footprint.filter((tag) => !was.footprint!.includes(tag)).join(", ")}` })
		}
		if (is.merge !== was.merge) fail("class", `merge declaration changed from ${show(was.merge)} to ${show(is.merge)}`)
		if (is.underMerge !== null && is.underMerge !== was.underMerge)
			fail("class", `class under merge changed from ${show(was.underMerge)} to ${show(is.underMerge)}`)
		for (const field of ["over", "forEach", "param"] as const)
			if (is[field] !== was[field]) fail("text", `${field} changed from ${show(was[field])} to ${show(is[field])}`)
		if (is.source !== was.source) fail("text", `source changed: was ${was.source}; now ${is.source}`)
	}
	const lockedNames = new Set(locked.rules.map((entry) => entry.name))
	for (const entry of current.rules)
		if (!lockedNames.has(entry.name)) stale.push({ rule: entry.name, detail: `${entry.kind} rule not in the lock` })
	return { failures, stale }
}

// ============================================================================
// Checking a model against its lock file
// ============================================================================

export interface Options {
	/** The lock file's path. */
	readonly path: string
	/** The environment {@link UPDATE_ENV}, `CI` and `ALCHEMY_PHASE` are read from (default `process.env`). */
	readonly env?: Readonly<Record<string, string | undefined>>
}

/** Why `UPDATE_VERIFY_LOCK` is refused in `env`, or `undefined` when it may rewrite the lock. */
export const updateRefusal = (env: Readonly<Record<string, string | undefined>>): string | undefined => {
	const under = REFUSED_UNDER.filter((name) => env[name] !== undefined && env[name] !== "")
	return under.length === 0 ? undefined : `${UPDATE_ENV} is refused when ${under.join(" and ")} ${under.length === 1 ? "is" : "are"} set`
}

/** What {@link check} did, with its report lines. */
export interface Outcome {
	readonly path: string
	/** The lock as the model stands now. */
	readonly current: LockFile
	/** The lock the run was checked against (or wrote), if any. */
	readonly locked: LockFile | undefined
	/** {@link hash} of `locked`: the gate's input. */
	readonly hash: string | undefined
	/** Whether this run rewrote the file. */
	readonly written: boolean
	readonly comparison: Comparison | undefined
	/** The report's lines (they go to *Checked*). */
	readonly lines: ReadonlyArray<Report.Line>
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`

/**
 * Checks `model` against the lock file at `options.path`, or, with
 * `UPDATE_VERIFY_LOCK` set and neither `CI` nor `ALCHEMY_PHASE`, rewrites it.
 * `merge` is the run's classification under merge. A missing file, an
 * unreadable one, a refused update or a failing comparison is a failing line.
 */
export const check = (model: Model.Model, merge: Replicas.MergeReport | undefined, options: Options): Effect.Effect<Outcome> =>
	Effect.gen(function* () {
		const env = options.env ?? globalThis.process?.env ?? {}
		const fs = yield* Effect.promise(() => import("node:fs/promises"))
		const current = yield* of(model, merge)
		const lines: Array<Report.Line> = []
		const base = { path: options.path, current }

		if (isSet(env[UPDATE_ENV])) {
			const refusal = updateRefusal(env)
			if (refusal === undefined) {
				yield* Effect.promise(() => fs.writeFile(options.path, render(current)))
				lines.push(Report.line("⚠", "rule lock", `rewritten (${UPDATE_ENV}): ${plural(current.rules.length, "rule")} in ${options.path}`, { fails: false }))
				return { ...base, locked: current, hash: yield* hash(current), written: true, comparison: undefined, lines } satisfies Outcome
			}
			lines.push(Report.line("✗", "rule lock", `${refusal}; checked against ${options.path} instead`))
		}

		const text = yield* Effect.promise(() =>
			fs.readFile(options.path, "utf8").catch((error: unknown) => {
				if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined
				throw error
			})
		)
		if (text === undefined) {
			lines.push(Report.line("✗", "rule lock", `no lock file at ${options.path}: run once with ${UPDATE_ENV}=1 outside CI`))
			return { ...base, locked: undefined, hash: undefined, written: false, comparison: undefined, lines } satisfies Outcome
		}
		let locked: LockFile
		try {
			locked = parse(text)
		} catch (error) {
			lines.push(Report.line("✗", "rule lock", `${options.path} is not a lock file`, { more: String(error).split("\n") }))
			return { ...base, locked: undefined, hash: undefined, written: false, comparison: undefined, lines } satisfies Outcome
		}
		const comparison = compare(locked, current)
		for (const finding of comparison.failures) lines.push(Report.line("✗", finding.rule, `lock: ${finding.detail}`))
		for (const entry of comparison.stale)
			lines.push(Report.line("⚠", entry.rule, `lock: ${entry.detail} (stale; relock with ${UPDATE_ENV}=1)`, { fails: false }))
		if (comparison.failures.length === 0)
			lines.unshift(Report.line("✓", "rule lock", `${plural(locked.rules.length, "locked rule")} kept (${options.path})`))
		return { ...base, locked, hash: yield* hash(locked), written: false, comparison, lines } satisfies Outcome
	})
