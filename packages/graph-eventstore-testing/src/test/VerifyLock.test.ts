/**
 * The rule lock and `require` on the library fixture (V09): the fixture's
 * lock (`Library.lock.json`) is kept by the model as it stands; deleting,
 * weakening or downgrading a rule fails the run with the rule named;
 * `UPDATE_VERIFY_LOCK=1` rewrites a lock outside CI and is refused under `CI`
 * or `ALCHEMY_PHASE`; `require` pins what must hold by construction and under
 * merge.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { Rule } from "graph-eventstore"
import * as Verify from "../Verify.js"
import { ABookCanBeLoaned, AReturnedLoanStaysReturned, library, Library, OpenLoans, options } from "./libraryModel.js"

const lockPath = fileURLToPath(new URL("./Library.lock.json", import.meta.url))
/** No environment: neither an update nor CI, whatever the test runner's environment holds. */
const quiet = { path: lockPath, env: {} }

const failingLines = (error: Verify.VerifyFailed) =>
	error.report.summary.lines.filter((l) => l.fails).map((l) => [l.section, l.subject, l.detail] as const)

const withTempDir = <A, E>(f: (dir: string) => Effect.Effect<A, E>) =>
	Effect.acquireUseRelease(
		Effect.sync(() => mkdtempSync(join(tmpdir(), "ges-lock-"))),
		f,
		(dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
	)

describe("Verify.model with a rule lock", () => {
	it.effect("the library fixture keeps its lock; the report carries the lock's hash", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, { ...options, lock: quiet })
			expect(result.report.passed).toBe(true)
			expect(result.summary.lines).toContainEqual(
				expect.objectContaining({ section: "Checked", subject: "rule lock", mark: "✓", fails: false })
			)
			expect(result.lock?.hash).toBe(yield* Verify.Lock.hash(Verify.Lock.parse(readFileSync(lockPath, "utf8"))))
			expect(result.lock?.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
			expect(result.lock?.locked).toEqual(result.lock?.current)
		})
	)

	it.effect("weakening a fixture rule fails the run with the rule named", () =>
		Effect.gen(function* () {
			const weakened = Rule.always("OneOpenLoanPerBook", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open <= 2,
				merge: "coordinated",
			})
			const error = yield* Effect.flip(
				Verify.model(library([weakened, AReturnedLoanStaysReturned, ABookCanBeLoaned]), { ...options, lock: quiet })
			)
			expect(failingLines(error)).toEqual([
				["Checked", "OneOpenLoanPerBook", "lock: source changed: was (open) => open <= 1; now (open) => open <= 2"],
			])
			expect(error.message).toContain("✗ OneOpenLoanPerBook")
		})
	)

	it.effect("deleting a rule, or downgrading it to sometimes, fails with the rule named", () =>
		Effect.gen(function* () {
			const deleted = yield* Effect.flip(Verify.model(library([AReturnedLoanStaysReturned, ABookCanBeLoaned]), { ...options, lock: quiet }))
			expect(failingLines(deleted)).toEqual([["Checked", "OneOpenLoanPerBook", "lock: locked always rule is missing from the model"]])

			const downgraded = Rule.sometimes("OneOpenLoanPerBook", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open <= 1 })
			const error = yield* Effect.flip(
				Verify.model(library([downgraded, AReturnedLoanStaysReturned, ABookCanBeLoaned]), { ...options, lock: quiet })
			)
			expect(failingLines(error).map(([, subject, detail]) => [subject, detail])).toEqual([
				["OneOpenLoanPerBook", "lock: kind changed from always to sometimes"],
				["OneOpenLoanPerBook", 'lock: merge declaration changed from "coordinated" to none'],
			])
		})
	)

	it.effect("UPDATE_VERIFY_LOCK=1 writes the lock outside CI, and is refused with CI=1 or ALCHEMY_PHASE set", () =>
		withTempDir((dir) =>
			Effect.gen(function* () {
				const path = join(dir, "Library.lock.json")
				const missing = yield* Effect.flip(Verify.model(Library, { ...options, lock: { path, env: {} } }))
				expect(failingLines(missing)).toEqual([
					["Checked", "rule lock", `no lock file at ${path}: run once with UPDATE_VERIFY_LOCK=1 outside CI`],
				])

				const refused = yield* Effect.flip(Verify.model(Library, { ...options, lock: { path, env: { UPDATE_VERIFY_LOCK: "1", CI: "1" } } }))
				expect(failingLines(refused).map(([, subject, detail]) => [subject, detail])).toEqual([
					["rule lock", `UPDATE_VERIFY_LOCK is refused when CI is set; checked against ${path} instead`],
					["rule lock", `no lock file at ${path}: run once with UPDATE_VERIFY_LOCK=1 outside CI`],
				])
				const alchemy = yield* Effect.flip(
					Verify.model(Library, { ...options, lock: { path, env: { UPDATE_VERIFY_LOCK: "1", ALCHEMY_PHASE: "plan" } } })
				)
				expect(failingLines(alchemy)[0]?.[2]).toContain("UPDATE_VERIFY_LOCK is refused when ALCHEMY_PHASE is set")

				const written = yield* Verify.model(Library, { ...options, lock: { path, env: { UPDATE_VERIFY_LOCK: "1" } } })
				expect(written.lock?.written).toBe(true)
				expect(readFileSync(path, "utf8")).toBe(readFileSync(lockPath, "utf8"))
				const checked = yield* Verify.model(Library, { ...options, lock: { path, env: {} } })
				expect(checked.lock?.hash).toBe(written.lock?.hash)
			})
		)
	)
})

describe("Verify.model with require", () => {
	it.effect("a query required by construction must have an order-independent fold kind", () =>
		Effect.gen(function* () {
			const passed = yield* Verify.model(Library, { ...options, require: { byConstruction: ["MemberCount"] } })
			expect(passed.report.passed).toBe(true)
			const error = yield* Effect.flip(Verify.model(Library, { ...options, require: { byConstruction: ["OpenLoans", "Nope"] } }))
			expect(failingLines(error)).toEqual([
				["By construction", "OpenLoans", "required by construction: a reduce fold is only checked, not order-independent by construction"],
				["By construction", "Nope", "required by construction: no such query in the model"],
			])
		})
	)

	it.effect("a rule required under merge must hold under merge", () =>
		Effect.gen(function* () {
			const passed = yield* Verify.model(Library, { ...options, require: { underMerge: ["AReturnedLoanStaysReturned"] } })
			expect(passed.report.passed).toBe(true)
			const error = yield* Effect.flip(Verify.model(Library, { ...options, require: { underMerge: ["OneOpenLoanPerBook", "ABookCanBeLoaned"] } }))
			expect(failingLines(error)).toEqual([
				["Under merge", "OneOpenLoanPerBook", "required under merge, but needs coordination"],
				["Under merge", "ABookCanBeLoaned", "required under merge: a sometimes rule is not checked under merge"],
			])
		})
	)
})
