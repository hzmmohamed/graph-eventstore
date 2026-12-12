// The day of `src/Day.ts` on the memory store, through the in-process client of `CompanyApi`: every call but the
// refused one appends, the refusal names its requirement, and the queries answer what the demo shows.
import { DateTime, Effect, Result } from "effect"
import { Queries } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { describe, expect, it } from "vitest"

import {
	CasesAboutScan,
	CasesByDepot,
	company,
	CurrentAssignment,
	openCases,
	PackageTimeline,
	Scans,
} from "../src/Company.ts"
import { runCall, steps } from "../src/Day.ts"
import type { Ids } from "../src/Day.ts"

const day = Effect.gen(function* () {
	const ids: Record<string, string> = {}
	const outcomes: Array<{ readonly command: string; readonly refused?: string }> = []
	const openAtDepot: Array<number> = []
	for (const step of steps) {
		for (const call of step.calls) {
			const result = yield* Effect.result(runCall(call, ids as Ids))
			if (Result.isSuccess(result)) {
				if (call.saveAs !== undefined) ids[call.saveAs] = Object.values(result.success.namedIds)[0]!
				outcomes.push({ command: call.command })
			} else {
				outcomes.push({ command: call.command, refused: (result.failure as { errorTypeName?: string }).errorTypeName })
			}
		}
		const cases = yield* Queries.run(CasesByDepot, { depot: ids["depot"] as never })
		openAtDepot.push(openCases(cases.value).length)
	}
	const pkg = ids["pkg41"] as never
	return {
		ids,
		outcomes,
		openAtDepot,
		assignment: (yield* Queries.run(CurrentAssignment, { pkg })).value,
		scans: (yield* Queries.run(Scans, { pkg })).value,
		timeline: (yield* Queries.run(PackageTimeline, { pkg })).value,
		casesAboutHub: (yield* Queries.run(CasesAboutScan, { scan: ids["scanHub"] as never })).value,
	}
}).pipe(Effect.provide(InMemoryStoreLayer(company)))

describe("a day at Cairo East", () => {
	it("runs every step, refuses the second assignment, and the queries follow", async () => {
		const result = await Effect.runPromise(day)

		expect(result.outcomes.filter((o) => o.refused !== undefined)).toEqual([
			{ command: "AssignPackage", refused: "PackageAlreadyAssigned" },
		])
		expect(result.outcomes).toHaveLength(13)
		// One open case after step 5, until step 7 resolves it.
		expect(result.openAtDepot).toEqual([0, 0, 0, 0, 1, 1, 0])

		expect(result.assignment).toEqual([{ id: result.ids["assign41"], courier: result.ids["amira"] }])
		expect(result.scans).toEqual([
			{ id: result.ids["scanDepot"], at: "Cairo East depot", by: "Amira" },
			{ id: result.ids["scanHub"], at: "Heliopolis hub", by: "Amira" },
		])
		expect(result.timeline.map((entry) => [DateTime.formatIso(DateTime.makeUnsafe(entry.occurredAt)).slice(11, 16), entry.kind])).toEqual([
			["07:30", "registered"],
			["07:55", "assigned"],
			["08:12", "scanned"],
			["10:47", "scanned"],
			["11:02", "caseOpened"],
			["11:45", "caseResolved"],
		])
		expect(openCases(result.casesAboutHub)).toEqual([])
	})

	it("gives the same ids on every run: they are content addresses", async () => {
		const [first, second] = await Promise.all([Effect.runPromise(day), Effect.runPromise(day)])
		expect(second.ids).toEqual(first.ids)
	})
})
