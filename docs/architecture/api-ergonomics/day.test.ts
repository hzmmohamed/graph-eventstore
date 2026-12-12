// The demo's day (`src/Day.ts`) run on the rewritten model through `Commands.run`, beside the same day on today's
// model: the same refusal, the same answers and, because ids are content addresses, the same event ids. Also
// `Verify.model` over the rewritten model and over the one with the demo's mistake (`./Checks.ts`).
import { Effect, Result } from "effect"
import { Queries, Registry } from "graph-eventstore"
import type { EventStore } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { Ai, Http } from "graph-eventstore-api"
import type { Verify } from "graph-eventstore-testing"
import { describe, expect, it } from "vitest"

import * as Today from "../src/Company.ts"
import { atTime, runCall, steps } from "../src/Day.ts"
import { OfflineCases, verify } from "./Checks.ts"
import * as Next from "./Company.ts"
import { Commands } from "./sketch.ts"

/** Today's command names, as the rewrite names them: the four plain facts are named by their tag. */
const renamed: Record<string, keyof typeof Next.Company.commands.commands> = {
	OpenDepot: "DepotOpened",
	OnboardCourier: "CourierOnboarded",
	RegisterPackage: "PackageRegistered",
	StartShift: "ShiftStarted",
	AssignPackage: "AssignPackage",
	ScanPackage: "ScanPackage",
	OpenCase: "OpenCase",
	ResolveCase: "ResolveCase",
}

const dayOn = (which: "today" | "next") =>
	Effect.gen(function* () {
		const ids: Record<string, string> = {}
		const refused: Array<string> = []
		for (const step of steps)
			for (const call of step.calls) {
				const run =
					which === "today"
						? runCall(call, ids)
						: Commands.run(Next.Company.commands.commands[renamed[call.command]!], call.input(ids) as never).pipe(
								atTime(call.at),
								Effect.provideService(Next.Courier, { name: call.courier ?? "unknown" })
							)
				const result = yield* Effect.result(run as Effect.Effect<{ readonly namedIds: Record<string, string> }, unknown, EventStore>)
				if (Result.isSuccess(result)) {
					if (call.saveAs !== undefined) ids[call.saveAs] = Object.values(result.success.namedIds)[0]!
				} else refused.push(`${call.command}: ${(result.failure as { errorTypeName?: string }).errorTypeName}`)
			}
		const pkg = ids["pkg41"] as never
		const timeline = which === "today" ? Today.PackageTimeline : Next.PackageTimeline
		const byDepot = which === "today" ? Today.CasesByDepot : Next.CasesByDepot
		return {
			ids,
			refused,
			timeline: (yield* Queries.run(timeline, { pkg })).value,
			cases: (yield* Queries.run(byDepot, { depot: ids["depot"] as never })).value,
		}
	}).pipe(Effect.provide(InMemoryStoreLayer(which === "today" ? Today.company : Next.events)))

describe("the rewritten company", () => {
	it("describes the same registry as today's", () => {
		expect(Registry.fingerprint(Next.events)).toBe(Registry.fingerprint(Today.company))
		expect(Object.fromEntries(Object.entries(Next.events.events).map(([tag, e]) => [tag, [e.domain, e.identity]]))).toEqual(
			Object.fromEntries(Object.entries(Today.company.events).map(([tag, e]) => [tag, [e.domain, e.identity]]))
		)
	})

	it("runs the day to the same ids, refusal and answers", async () => {
		const [today, next] = await Promise.all([Effect.runPromise(dayOn("today")), Effect.runPromise(dayOn("next"))])
		expect(next.refused).toEqual(["AssignPackage: PackageAlreadyAssigned"])
		expect(next.refused).toEqual(today.refused)
		expect(Object.keys(next.ids)).toHaveLength(12)
		expect(next.ids).toEqual(today.ids)
		expect(next.timeline).toEqual(today.timeline)
		expect(next.cases).toEqual(today.cases)
	})

	it("derives a command's input from its event, and names it by the tag", () => {
		const { CourierOnboarded } = Next.Company.commands.commands
		expect(CourierOnboarded.name).toBe("CourierOnboarded")
		expect(CourierOnboarded.emits).toEqual(["CourierOnboarded"])
		expect(Object.keys((CourierOnboarded.inputSchema as unknown as { fields: object }).fields)).toEqual(["name", "depot"])
		expect(Next.CompanyApi.exposed.commands).toContain("CourierOnboarded")
	})

	it("appears in the generated surfaces as a command named by its tag", () => {
		const document = Http.openApi(Next.CompanyApi) as unknown as {
			readonly paths: Record<string, { readonly post?: { readonly description?: string } }>
		}
		expect(document.paths["/commands/CourierOnboarded"]?.post?.description).toBe("Records a courier's onboarding at a depot.")
		expect(document.paths["/commands/DepotOpened"]?.post?.description).toBe("Records DepotOpened.")
		const tools = Ai.toToolkit(Next.CompanyApi).tools as Record<string, { readonly name: string; readonly description?: string }>
		expect(tools["CourierOnboarded"]?.name).toBe("CourierOnboarded")
		expect(tools["CourierOnboarded"]?.description).toBe("Records a courier's onboarding at a depot.")
	})

	it("keeps its rules under Verify.model", async () => {
		const result = await Effect.runPromise(Effect.result(verify(Next.Company)))
		if (Result.isFailure(result)) throw new Error(String(result.failure))
		expect(result.success.report.passed).toBe(true)
	}, 120_000)

	it("finds the merge that breaks OneOpenCasePerScan when OpenCase runs offline", async () => {
		const result = await Effect.runPromise(Effect.result(verify(OfflineCases)))
		if (!Result.isFailure(result)) throw new Error("expected Verify to fail")
		const merged = (result.failure as Verify.VerifyFailed).report.merge?.results.find((r) => r.rule === "OneOpenCasePerScan")
		expect(merged?.classification).toBe("needs-coordination")
		expect(merged?.counterexample?._tag).toBe("TwoBranches")
	}, 120_000)
})
