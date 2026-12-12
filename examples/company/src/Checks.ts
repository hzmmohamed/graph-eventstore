/**
 * What `Verify.model` checks the company with (`test/verify.test.ts`), and the model the demo's last step breaks
 * on purpose. Nothing here needs Node: the demo runs `Verify.model` in the browser, on the memory store.
 */
import { DraftEventChain, EventStore, Model } from "graph-eventstore"
import { Effect, Result } from "effect"
import { Verify } from "graph-eventstore-testing"

import { company, Courier, makeCommands, makeOneOpenCasePerScan, makeOpenCase, queries } from "./Company.ts"
import { AResolvedCaseStaysResolved, OneAssignmentPerPackage } from "./Company.ts"

/** The day's start: a depot, a courier on a shift, and one package scanned once. */
const day = () =>
	DraftEventChain.create(company)
			.add("depot", { tag: "DepotOpened", payload: { name: "Cairo East", city: "Cairo" }, backlinks: {} })
			.add("amira", (ctx) => ({
				tag: "CourierOnboarded",
				payload: { name: "Amira Hassan" },
				backlinks: { depot: ctx.refs.depot },
			}))
			.add("pkg", { tag: "PackageRegistered", payload: { ref: "PKG-20261212-0041" }, backlinks: {} })
			.add("assignment", (ctx) => ({
				tag: "PackageAssigned",
				payload: {},
				backlinks: { package: ctx.refs.pkg, courier: ctx.refs.amira },
			}))
			.add("shift", (ctx) => ({
				tag: "ShiftStarted",
				payload: { day: "2026-12-12", everySeconds: 30 },
				backlinks: { courier: ctx.refs.amira },
			}))
			.add("scan", (ctx) => ({
				tag: "PackageScanned",
				payload: { at: "Heliopolis hub", by: "Amira" },
				backlinks: { assignment: ctx.refs.assignment, shift: ctx.refs.shift },
			}))

/** What every checked sequence starts from: a depot, a courier on a shift, and one package scanned once. */
export const setup = Effect.gen(function* () {
	yield* (yield* EventStore).append(day())
})

/** The setup and an open case, so ResolveCase, whose input names a case, is probed too. */
export const probeSetup = Effect.gen(function* () {
	yield* (yield* EventStore).append(
		day().add("case", (ctx) => ({ tag: "CaseOpened", payload: { reason: "LATE" }, backlinks: { about: ctx.refs.scan } }))
	)
})

/** The budget the model is checked with: small enough to run in a browser tab in about a second. */
export const verifyOptions = {
	setup,
	probeSetup,
	commands: { depth: 2, staleness: 1 },
	replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
	walks: { count: 8, length: 4, seed: 1 },
	orders: { histories: 4, maxEvents: 6 },
	storeLaws: { histories: 4, maxEvents: 6 },
} as const

/**
 * The company with one mistake, made on purpose for the demo's last step: `OpenCase` decided offline, while
 * `OneOpenCasePerScan` is declared to survive merges. Two desks offline can each open a case about one scan.
 */
export const OfflineCases = Model.make("Company", {
	registry: company,
	commands: makeCommands(makeOpenCase(true)),
	queries: [...queries],
	rules: [OneAssignmentPerPackage, makeOneOpenCasePerScan("required"), AResolvedCaseStaysResolved],
})

/** `Verify.model` over `model` with {@link verifyOptions}; the courier who scans in a checked sequence is Amira. */
export const verify = (model: typeof OfflineCases) =>
	Verify.model(model, verifyOptions).pipe(Effect.provideService(Courier, { name: "Amira" }))

/** {@link verify} as a promise for the demo: whether it passed, and the report either way. */
export const runVerify = async (model: typeof OfflineCases) => {
	const result = await Effect.runPromise(Effect.result(verify(model)))
	return Result.isSuccess(result)
		? { passed: true, report: result.success }
		: { passed: false, report: (result.failure as Verify.VerifyFailed).report }
}

/** The fixed model and the one with the mistake, for the demo (which imports nothing from `effect` itself). */
export { Company } from "./Company.ts"
