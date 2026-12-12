// The browser bundle's entry for `test/browser.test.ts`: the day on the memory store, then `Verify.model` over
// the company and over `OfflineCases`, reported to a global the sandbox reads. Nothing here may need Node.
import { Effect, Result } from "effect"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { OfflineCases, verify } from "../../src/Checks.ts"
import { Company, company } from "../../src/Company.ts"
import { runCall, steps } from "../../src/Day.ts"

const day = Effect.gen(function* () {
	const ids: Record<string, string> = {}
	let appended = 0
	for (const call of steps.flatMap((step) => step.calls)) {
		const result = yield* Effect.result(runCall(call, ids))
		if (Result.isSuccess(result)) {
			appended += result.success.insertedIds.length
			if (call.saveAs !== undefined) ids[call.saveAs] = Object.values(result.success.namedIds)[0]!
		}
	}
	return appended
}).pipe(Effect.provide(InMemoryStoreLayer(company)))

const report = (globalThis as unknown as { report: (value: unknown) => void }).report

Effect.runPromise(
	Effect.gen(function* () {
		const appended = yield* day
		const holds = yield* Effect.result(verify(Company))
		const broken = yield* Effect.result(verify(OfflineCases))
		return {
			appended,
			holds: Result.isSuccess(holds) && holds.success.report.passed,
			brokenUnderMerge: Result.isFailure(broken)
				? (broken.failure as { report?: { merge?: { results: ReadonlyArray<{ rule: string; contradiction?: string }> } } })
						.report?.merge?.results.filter((r) => r.contradiction !== undefined)
						.map((r) => r.rule)
				: [],
		}
	})
).then(report, (error: unknown) => report({ error: String(error) }))
