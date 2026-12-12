/**
 * The shipping company's model: a synthetic company, deep enough that its DAG has more than one level
 * (`docs/architecture/alchemy-integration.md` §3.4 for the Worker, `design/demo/decision.md` item 4 for its size).
 *
 *   Org        a depot is opened; couriers are onboarded at it
 *   Shipping   a package is registered, assigned to a courier; a courier starts a shift; a scan backlinks the
 *              assignment and the shift (two parents)
 *   Cases      a case is opened about a scan, then resolved
 *
 * There are no aggregates: a package's history is a query over the events that trace to it. `CompanyApi` is what
 * the Worker (`src/Api.ts`) serves and what the in-browser demo runs on the memory store.
 */
import { DateTime, Effect, Schema as S } from "effect"
import { Actor, CommandRegistry, eventIdSchema, Model, Registry, Rule } from "graph-eventstore"
import { Api } from "graph-eventstore-api"

// ============================================================================
// Events
// ============================================================================

export const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])

/**
 * The events, one literal grouped by domain. Per event, `payload` and `oneFactPer` (what makes two recordings one
 * fact) are required; `backlinks` (default: none, a root event), `actor` and `description` are optional.
 */
export const company = Registry.define({
	Org: {
		DepotOpened: {
			payload: { name: S.String, city: S.String },
			oneFactPer: ["name"],
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
		},
	},
	Shipping: {
		PackageRegistered: {
			payload: { ref: S.String },
			oneFactPer: ["ref"],
		},
		PackageAssigned: {
			payload: {},
			// A backlink may cross domains, and a key may name backlinks as well as payload fields: one assignment of
			// a package to a courier is one fact, however often it is recorded.
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
			oneFactPer: ["package", "courier"],
		},
		ShiftStarted: {
			payload: { day: S.String, everySeconds: S.Int },
			backlinks: { courier: "CourierOnboarded" },
			oneFactPer: ["courier", "day"],
		},
		PackageScanned: {
			payload: { at: S.String, by: S.String },
			backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
			oneFactPer: ["assignment", "shift", "at"],
		},
	},
	Cases: {
		CaseOpened: {
			payload: { reason: CaseReason },
			backlinks: { about: "PackageScanned" },
			oneFactPer: ["about", "reason"],
		},
		CaseResolved: {
			payload: { outcome: S.String },
			backlinks: { case: "CaseOpened" },
			oneFactPer: ["case"],
		},
	},
})

/** The store's table: the deploy step applies its schema (L07; `test/dev.test.ts` stands in for it until then). */
export const tableName = "company_events"

/** Who scans a package: the courier, from the request (`src/Api.ts` reads it from a header). */
export const Courier = Actor.Service<{ readonly name: string }>()

const { Command, Requirement, Query, Filter, Id } = Model.kit(company)

// ============================================================================
// Queries: sources computed from parameters, and a fold. Every one is a `list` or an `exists`, so each is
// order-independent by construction.
// ============================================================================

/** A package's assignments: more than one would break `OneAssignmentPerPackage`. */
export const CurrentAssignment = Query.make("CurrentAssignment", {
	params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "Who a package is assigned to." }),
	sources: ({ pkg }) => Filter.tag("PackageAssigned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "package" } } }),
	fold: (f) => f.list((assignment) => ({ id: assignment.id, courier: assignment.parents.courier })),
	bound: { events: 100 },
})

/** A package's scans, in order. */
export const Scans = Query.make("Scans", {
	params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "A package's scans, in order." }),
	sources: ({ pkg }) =>
		Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})

/** One line of a package's timeline. */
export type TimelineEntry =
	| { readonly kind: "registered"; readonly id: string; readonly ref: string }
	| { readonly kind: "assigned"; readonly id: string; readonly courier: string }
	| { readonly kind: "scanned"; readonly id: string; readonly at: string; readonly by: string }
	| { readonly kind: "caseOpened"; readonly id: string; readonly reason: string }
	| { readonly kind: "caseResolved"; readonly id: string; readonly case: string; readonly outcome: string }

/** Everything that happened to a package, from its registration on: no aggregate holds it. */
export const PackageTimeline = Query.make("PackageTimeline", {
	params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "Everything that happened to a package." }),
	sources: ({ pkg }) =>
		Filter.or(
			Filter.tag("PackageRegistered", { ids: [pkg] }),
			Filter.tag("PackageAssigned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "package" } } }),
			Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } }),
			Filter.tag("CaseOpened", { tracesTo: { PackageRegistered: { ids: [pkg], via: "about.assignment.package" } } }),
			Filter.tag("CaseResolved", {
				tracesTo: { PackageRegistered: { ids: [pkg], via: "case.about.assignment.package" } },
			})
		),
	fold: (f) =>
		f.list((event): { readonly occurredAt: string } & TimelineEntry => {
			const occurredAt = DateTime.formatIso(event.occurredAt)
			switch (event.tag) {
				case "PackageRegistered":
					return { occurredAt, kind: "registered", id: event.id, ref: event.payload.ref }
				case "PackageAssigned":
					return { occurredAt, kind: "assigned", id: event.id, courier: event.parents.courier }
				case "PackageScanned":
					return { occurredAt, kind: "scanned", id: event.id, at: event.payload.at, by: event.payload.by }
				case "CaseOpened":
					return { occurredAt, kind: "caseOpened", id: event.id, reason: event.payload.reason }
				case "CaseResolved":
					return {
						occurredAt,
						kind: "caseResolved",
						id: event.id,
						case: event.parents.case,
						outcome: event.payload.outcome,
					}
			}
		}),
	bound: { events: 10_000 },
})

/** A case event, as the case queries list it: an opening, or the resolution of a case. */
export type CaseEntry = { readonly opened: string } | { readonly resolved: string }

/** The cases still open in a list of case entries. */
export const openCases = (entries: ReadonlyArray<CaseEntry>): ReadonlyArray<string> => {
	const resolved = new Set(entries.flatMap((entry) => ("resolved" in entry ? [entry.resolved] : [])))
	return entries.flatMap((entry) => ("opened" in entry && !resolved.has(entry.opened) ? [entry.opened] : []))
}

/** The cases about a scan, opened and resolved (`openCases` gives the open ones). */
export const CasesAboutScan = Query.make("CasesAboutScan", {
	params: S.Struct({ scan: Id("PackageScanned") }).annotate({ description: "The cases opened about a scan." }),
	sources: ({ scan }) =>
		Filter.or(
			Filter.tag("CaseOpened", { tracesTo: { PackageScanned: { ids: [scan], via: "about" } } }),
			Filter.tag("CaseResolved", { tracesTo: { PackageScanned: { ids: [scan], via: "case.about" } } })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 1_000 },
})

/** The cases about packages scanned on the shifts of a depot's couriers (`openCases` gives the open ones). */
export const CasesByDepot = Query.make("CasesByDepot", {
	params: S.Struct({ depot: Id("DepotOpened") }).annotate({ description: "The cases about a depot's scans." }),
	sources: ({ depot }) =>
		Filter.or(
			Filter.tag("CaseOpened", { tracesTo: { DepotOpened: { ids: [depot], via: "about.shift.courier.depot" } } }),
			Filter.tag("CaseResolved", {
				tracesTo: { DepotOpened: { ids: [depot], via: "case.about.shift.courier.depot" } },
			})
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 10_000 },
})

/** Whether a case was resolved. */
export const CaseResolution = Query.make("CaseResolution", {
	params: S.Struct({ case: Id("CaseOpened") }).annotate({ description: "Whether a case was resolved." }),
	sources: (params) => Filter.tag("CaseResolved", { tracesTo: { CaseOpened: { ids: [params.case], via: "case" } } }),
	fold: (f) => f.exists(),
	bound: { events: 100 },
})

// ============================================================================
// Requirements: a condition on a query's answer, checked where a command runs
// ============================================================================

export const PackageIsUnassigned = Requirement.make(
	{
		name: "Package is unassigned",
		description: "The package has no assignment yet.",
		errorTypeName: "PackageAlreadyAssigned",
		defaultMessage: "This package is already assigned to a courier.",
	},
	{ over: CurrentAssignment, holds: (assignments) => assignments.length === 0 }
)

export const NoOpenCase = Requirement.make(
	{
		name: "No open case",
		description: "The scan has no open case.",
		errorTypeName: "CaseAlreadyOpen",
		defaultMessage: "This scan already has an open case.",
	},
	{ over: CasesAboutScan, holds: (entries) => openCases(entries).length === 0 }
)

export const CaseIsOpen = Requirement.make(
	{
		name: "Case is open",
		description: "The case has not been resolved.",
		errorTypeName: "CaseAlreadyResolved",
		defaultMessage: "This case was already resolved.",
	},
	{ over: CaseResolution, holds: (resolved) => !resolved }
)

// ============================================================================
// Commands: an input naming an event decodes only if the store holds it (`eventIdSchema`)
// ============================================================================

export const OpenDepot = Command.make("OpenDepot", { offline: true })
	.withInput(S.Struct({ name: S.String, city: S.String }).annotate({ description: "Opens a depot in a city." }))
	.emits(["DepotOpened"])
	.handler(({ payload }, chain) => chain.add("depot", { tag: "DepotOpened", payload, backlinks: {} }))
	.build()

export const OnboardCourier = Command.make("OnboardCourier", { offline: true })
	.withInput(
		S.Struct({ depot: eventIdSchema(company, "DepotOpened"), name: S.String }).annotate({
			description: "Onboards a courier at a depot.",
		})
	)
	.emits(["CourierOnboarded"])
	.handler(({ payload }, chain) =>
		chain.add("courier", { tag: "CourierOnboarded", payload: { name: payload.name }, backlinks: { depot: payload.depot } })
	)
	.build()

export const RegisterPackage = Command.make("RegisterPackage", { offline: true })
	.withInput(S.Struct({ ref: S.String }).annotate({ description: "Registers a package by its reference." }))
	.emits(["PackageRegistered"])
	.handler(({ payload }, chain) =>
		chain.add("pkg", { tag: "PackageRegistered", payload: { ref: payload.ref }, backlinks: {} })
	)
	.build()

/** Online only: two dispatchers deciding offline could give one package to two couriers. */
export const AssignPackage = Command.make("AssignPackage", { offline: false })
	.withInput(
		S.Struct({
			package: eventIdSchema(company, "PackageRegistered"),
			courier: eventIdSchema(company, "CourierOnboarded"),
		}).annotate({ description: "Assigns a package to a courier; refused if it is assigned already." })
	)
	.emits(["PackageAssigned"])
	.require("unassigned", PackageIsUnassigned, (input) => ({ pkg: input.package }))
	.handler(({ payload }, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: payload.package, courier: payload.courier },
		})
	)
	.build()

export const StartShift = Command.make("StartShift", { offline: true })
	.withInput(
		S.Struct({ courier: eventIdSchema(company, "CourierOnboarded"), day: S.String, everySeconds: S.Int }).annotate({
			description: "Starts a courier's shift on a day, scanning every so many seconds.",
		})
	)
	.emits(["ShiftStarted"])
	.handler(({ payload }, chain) =>
		chain.add("shift", {
			tag: "ShiftStarted",
			payload: { day: payload.day, everySeconds: payload.everySeconds },
			backlinks: { courier: payload.courier },
		})
	)
	.build()

/** Offline: a courier's phone records a scan without a network. The courier comes from the request. */
export const ScanPackage = Command.make("ScanPackage", { offline: true })
	.withInput(
		S.Struct({
			assignment: eventIdSchema(company, "PackageAssigned"),
			shift: eventIdSchema(company, "ShiftStarted"),
			at: S.String,
		}).annotate({ description: "Records that the courier scanned a package at a place, on a shift." })
	)
	.emits(["PackageScanned"])
	.uses(Courier)
	.handlerEffect(({ payload }, chain) =>
		Effect.map(Effect.service(Courier), (courier) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: payload.at, by: courier.name },
				backlinks: { assignment: payload.assignment, shift: payload.shift },
			})
		)
	)
	.build()

const openCaseInput = S.Struct({ about: eventIdSchema(company, "PackageScanned"), reason: CaseReason }).annotate({
	description: "Opens a case about a scan; refused if the scan has an open case.",
})

/**
 * `OpenCase`, decided online or offline. The model's is online (`offline: false`): two desks deciding offline
 * could both open a case about one scan, which `OneOpenCasePerScan` forbids. The demo's last step builds the
 * offline one on purpose, so `Verify` shows the merge that breaks the rule.
 */
export const makeOpenCase = (offline: boolean) =>
	Command.make("OpenCase", { offline })
		.withInput(openCaseInput)
		.emits(["CaseOpened"])
		.require("noOpenCase", NoOpenCase, ({ about }) => ({ scan: about }))
		.handler(({ payload }, chain) =>
			chain.add("case", { tag: "CaseOpened", payload: { reason: payload.reason }, backlinks: { about: payload.about } })
		)
		.build()

export const OpenCase = makeOpenCase(false)

export const ResolveCase = Command.make("ResolveCase", { offline: true })
	.withInput(
		S.Struct({ case: eventIdSchema(company, "CaseOpened"), outcome: S.String }).annotate({
			description: "Resolves an open case with an outcome.",
		})
	)
	.emits(["CaseResolved"])
	.require("open", CaseIsOpen, (input) => ({ case: input.case }))
	.handler(({ payload }, chain) =>
		chain.add("resolution", {
			tag: "CaseResolved",
			payload: { outcome: payload.outcome },
			backlinks: { case: payload.case },
		})
	)
	.build()

// ============================================================================
// Rules: conditions on queries, over every event of a tag
// ============================================================================

/** A package has at most one assignment; under merge it needs coordination (AssignPackage is online). */
export const OneAssignmentPerPackage = Rule.always("OneAssignmentPerPackage", {
	over: CurrentAssignment,
	forEach: "PackageRegistered",
	holds: (assignments) => assignments.length <= 1,
	merge: "coordinated",
})

/** A scan has at most one open case. `merge` says how it must fare when replicas merge (`makeOneOpenCasePerScan`). */
export const makeOneOpenCasePerScan = (merge: Rule.Merge) =>
	Rule.always("OneOpenCasePerScan", {
		over: CasesAboutScan,
		forEach: "PackageScanned",
		holds: (entries) => openCases(entries).length <= 1,
		merge,
	})

/** OpenCase is online, so the rule is coordinated. */
export const OneOpenCasePerScan = makeOneOpenCasePerScan("coordinated")

/** A resolved case stays resolved, and still does after replicas merge. */
export const AResolvedCaseStaysResolved = Rule.stable("AResolvedCaseStaysResolved", {
	over: CaseResolution,
	forEach: "CaseOpened",
	holds: ({ before, after }) => !before || after,
	merge: "required",
})

// ============================================================================
// The model and its Api
// ============================================================================

export const queries = [CurrentAssignment, Scans, PackageTimeline, CasesAboutScan, CasesByDepot, CaseResolution] as const

/** The commands, with `OpenCase` as given (the model's own is online). */
export const makeCommands = (openCase: typeof OpenCase = OpenCase) =>
	new CommandRegistry(company)
		.add(OpenDepot)
		.add(OnboardCourier)
		.add(RegisterPackage)
		.add(AssignPackage)
		.add(StartShift)
		.add(ScanPackage)
		.add(openCase)
		.add(ResolveCase)

export const Company = Model.make("Company", {
	registry: company,
	commands: makeCommands(),
	queries: [...queries],
	rules: [OneAssignmentPerPackage, OneOpenCasePerScan, AResolvedCaseStaysResolved],
})

/** Every command and query a client of the Worker may reach (DR-10: nothing else). */
export const commandNames = [
	"OpenDepot",
	"OnboardCourier",
	"RegisterPackage",
	"AssignPackage",
	"StartShift",
	"ScanPackage",
	"OpenCase",
	"ResolveCase",
] as const

export const queryNames = [
	"CurrentAssignment",
	"Scans",
	"PackageTimeline",
	"CasesAboutScan",
	"CasesByDepot",
	"CaseResolution",
] as const

export const CompanyApi = Api.make(Company, { expose: { commands: [...commandNames], queries: [...queryNames] } })
