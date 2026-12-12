/**
 * What `Verify.model` checks the company with (`examples/company/src/Checks.ts`), in the recommended shape. A
 * sketch over `./sketch.ts`.
 */
import { Effect } from "effect"
import { Verify } from "graph-eventstore-testing"

import {
	AResolvedCaseStaysResolved,
	AssignPackage,
	CasesAboutScan,
	commands,
	Company,
	Courier,
	CourierOnboarded,
	DepotOpened,
	events,
	makeOpenCase,
	OneAssignmentPerPackage,
	openCases,
	OpenCase,
	PackageRegistered,
	queries,
	ScanPackage,
	ShiftStarted,
} from "./Company.ts"
import { Commands, Model, Rule } from "./sketch.ts"

/**
 * What every checked sequence starts from, written as the commands a client would run, each id from the one
 * before. The courier who scans is Amira.
 *
 * was: DraftEventChain.create(company)
 *        .add("depot", { tag: "DepotOpened", payload: { name: "Cairo East", city: "Cairo" }, backlinks: {} })
 *        .add("amira", (ctx) => ({ tag: "CourierOnboarded", payload: { … }, backlinks: { depot: ctx.refs.depot } }))
 *        …four more, then `(yield* EventStore).append(day())`
 */
export const setup = Effect.gen(function* () {
	const depot = (yield* Commands.run(DepotOpened, { name: "Cairo East", city: "Cairo" })).namedIds.depotOpened
	const amira = (yield* Commands.run(CourierOnboarded, { name: "Amira Hassan", depot })).namedIds.courierOnboarded
	const pkg = (yield* Commands.run(PackageRegistered, { ref: "PKG-20261212-0041" })).namedIds.packageRegistered
	const assignment = (yield* Commands.run(AssignPackage, { package: pkg, courier: amira })).namedIds.assignment
	const shift = (yield* Commands.run(ShiftStarted, { day: "2026-12-12", everySeconds: 30, courier: amira })).namedIds.shiftStarted
	return (yield* Commands.run(ScanPackage, { assignment, shift, at: "Heliopolis hub" })).namedIds.scan
}).pipe(Effect.provideService(Courier, { name: "Amira" }), Effect.orDie)

/** The setup and an open case, so ResolveCase, whose input names a case, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const scan = yield* setup
	yield* Commands.run(OpenCase, { reason: "LATE", about: scan })
}).pipe(Effect.orDie)

/**
 * The budget: small enough to run in a browser tab in about a second. The study proposes that
 * graph-eventstore-testing name such budgets (`Verify.budget.small`); here it is today's options, written out.
 */
export const small = {
	commands: { depth: 2, staleness: 1 },
	replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
	walks: { count: 8, length: 4, seed: 1 },
	orders: { histories: 4, maxEvents: 6 },
	storeLaws: { histories: 4, maxEvents: 6 },
} as const

/**
 * The company with one mistake, made on purpose for the demo's last step: `OpenCase` decided offline, while
 * `OneOpenCasePerScan` is declared to hold when replicas merge.
 */
export const OfflineCases = Model.make("Company", {
	events,
	commands: [...commands.filter((command) => command.name !== "OpenCase"), makeOpenCase(true)],
	queries,
	rules: [
		OneAssignmentPerPackage,
		Rule.always("OneOpenCasePerScan", {
			over: CasesAboutScan,
			forEach: "PackageScanned",
			holds: (entries) => openCases(entries).length <= 1,
			underMerge: "holds",
		}),
		AResolvedCaseStaysResolved,
	],
})

/** `Verify.model` over a model of the company, with the small budget. */
export const verify = (model: typeof Company | typeof OfflineCases) =>
	Verify.model(model, { ...small, setup, probeSetup }).pipe(Effect.provideService(Courier, { name: "Amira" }))
