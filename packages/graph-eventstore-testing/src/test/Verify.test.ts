/**
 * `Verify.model` on the library fixture (V08, first half): the report of
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.5, and its
 * machine-readable summary, as snapshots (review round 1, C-19). Then what
 * fails the run: a broken rule, a declaration contradicted under merge, and a
 * search cut short at its budget unless `allow: { truncated: true }`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { Rule } from "graph-eventstore"
import * as Verify from "../Verify.js"
import { library, Library, OneOpenLoanPerBook, OpenLoans, options } from "./libraryModel.js"

// ============================================================================
// Tests
// ============================================================================

describe("Verify.model", () => {
	it.effect("the library fixture passes, with the report of §3.5", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			expect(result.report.passed).toBe(true)
			expect(result.text).toMatchSnapshot()
		})
	)

	it.effect("the machine-readable summary is a Schema value, round-tripped and snapshot-tested", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			const encoded = Verify.encodeSummary(result.summary)
			const json = JSON.parse(JSON.stringify(encoded)) as unknown
			expect(S.decodeUnknownSync(Verify.Report.Summary)(json)).toEqual(result.summary)
			expect(result.summary).toMatchObject({ model: "Library", passed: true, failures: 0, notDone: 0 })
			expect(json).toMatchSnapshot()
		})
	)

	it.effect("a broken rule fails the run, with the counterexample in the report", () =>
		Effect.gen(function* () {
			const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
			const error = yield* Effect.flip(Verify.model(library([NoLoanEver], [OpenLoans]), { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			expect(error._tag).toBe("VerifyFailed")
			expect(error.report.summary.passed).toBe(false)
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toContainEqual(["Checked", "NoLoanEver"])
			expect(error.message).toContain("✗ NoLoanEver")
			expect(error.message).toContain("always: broken by LoanBook {book: #0, member: #0}")
		})
	)

	it.effect("a rule declared merge: required that breaks under merge fails the run; coordinated does not", () =>
		Effect.gen(function* () {
			const required = Rule.always("OneOpenLoanPerBook", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open <= 1,
				merge: "required",
			})
			const error = yield* Effect.flip(Verify.model(library([required], [OpenLoans]), options))
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toEqual([["Under merge", "OneOpenLoanPerBook"]])
			expect(error.message).toContain('contradiction: declared merge: "required", but broken under merge')

			const passed = yield* Verify.model(library([OneOpenLoanPerBook], [OpenLoans]), options)
			const line = passed.summary.lines.find((l) => l.section === "Under merge")
			expect(line).toMatchObject({ mark: "✗", detail: "always, coordinated: needs coordination", fails: false })
		})
	)

	it.effect("a search cut short at its budget fails, unless allow: { truncated: true }", () =>
		Effect.gen(function* () {
			const tight = { ...options, commands: { ...options.commands, budget: 5 } }
			const error = yield* Effect.flip(Verify.model(Library, tight))
			const notDone = error.report.summary.lines.filter((l) => l.section === "Not done")
			expect(notDone).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "✗", fails: true }),
			])
			expect(error.report.summary.coverage.truncated).toBe(true)

			const allowed = yield* Verify.model(Library, { ...tight, allow: { truncated: true } })
			expect(allowed.summary.passed).toBe(true)
			expect(allowed.summary.lines.filter((l) => l.section === "Not done")).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "⚠", fails: false }),
			])
		})
	)
})
