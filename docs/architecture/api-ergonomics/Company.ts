/**
 * The shipping company (`examples/company/src/Company.ts`), rewritten in the shape
 * `docs/architecture/api-ergonomics.md` recommends. A sketch: it type-checks against `./sketch.ts`, a thin layer
 * over today's library, and `./day.test.ts` runs the demo's day on it. Comments marked `was:` quote today's code.
 *
 *   Org        a depot is opened; couriers are onboarded at it
 *   Shipping   a package is registered, assigned to a courier; a courier starts a shift; a scan backlinks the
 *              assignment and the shift (two parents)
 *   Cases      a case is opened about a scan, then resolved
 */
import { DateTime, Effect, Schema as S } from "effect"
import { Actor } from "graph-eventstore"
import { Api } from "graph-eventstore-api"

import { define, Model, namesOf, refuse, Rule } from "./sketch.ts"

// =====================================================================================================================
// Events: one literal, grouped by domain. Per event: `payload` and `oneFactPer` are required; `backlinks`
// (default: none, a root event), `actor` and `description` are optional.
//
// was: new EventRegistry()
//        .add("DepotOpened", { identity: { key: ["name"] }, domain: "Org", payload: S.Struct({ … }), backlinks: {} })
//        …seven more, each repeating its domain…
//        .seal()
// =====================================================================================================================

export const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])

export const events = define({
	Org: {
		DepotOpened: {
			payload: { name: S.String, city: S.String },
			oneFactPer: ["name"], // two recordings of the depot named "Cairo East" are one depot
		},
		CourierOnboarded: {
			description: "a courier's onboarding at a depot", // optional: Command.record's sentence is made from it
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
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" }, // a backlink may cross domains
			oneFactPer: ["package", "courier"], // a key may name backlinks as well as payload fields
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

export const tableName = "company_events"

/** Who scans a package: the courier, from the request. */
export const Courier = Actor.Service<{ readonly name: string }>()

const { Command, Requirement, Query, Filter, Id } = Model.kit(events)

// =====================================================================================================================
// Queries: a description, parameters, sources and a fold.
//
// was: Query.make("Scans", {
//        params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "A package's scans, in order." }),
//        sources: ({ pkg }) =>
//          Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } }),
//        …
// =====================================================================================================================

/** A package's assignments: more than one would break `OneAssignmentPerPackage`. */
export const CurrentAssignment = Query.make("CurrentAssignment", {
	description: "Who a package is assigned to.",
	params: { pkg: Id("PackageRegistered") },
	// "PackageAssigned events that trace to pkg via package". The ancestor's tag is the id's own; `via` is
	// completed and checked against the registry ("pakage" does not compile).
	sources: ({ pkg }) => Filter.tag("PackageAssigned").tracesTo(pkg, { via: "package" }),
	fold: (f) => f.list((assignment) => ({ id: assignment.id, courier: assignment.parents.courier })),
	bound: { events: 100 },
})

export const Scans = Query.make("Scans", {
	description: "A package's scans, in order.",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) => Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})

export type TimelineEntry =
	| { readonly kind: "registered"; readonly id: string; readonly ref: string }
	| { readonly kind: "assigned"; readonly id: string; readonly courier: string }
	| { readonly kind: "scanned"; readonly id: string; readonly at: string; readonly by: string }
	| { readonly kind: "caseOpened"; readonly id: string; readonly reason: string }
	| { readonly kind: "caseResolved"; readonly id: string; readonly case: string; readonly outcome: string }

/** Everything that happened to a package, from its registration on: no aggregate holds it. */
export const PackageTimeline = Query.make("PackageTimeline", {
	description: "Everything that happened to a package.",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) =>
		Filter.or(
			Filter.tag("PackageRegistered").only(pkg), // was: Filter.tag("PackageRegistered", { ids: [pkg] })
			Filter.tag("PackageAssigned").tracesTo(pkg, { via: "package" }),
			Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
			Filter.tag("CaseOpened").tracesTo(pkg, { via: "about.assignment.package" }),
			Filter.tag("CaseResolved").tracesTo(pkg, { via: "case.about.assignment.package" })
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
					return { occurredAt, kind: "caseResolved", id: event.id, case: event.parents.case, outcome: event.payload.outcome }
			}
		}),
	bound: { events: 10_000 },
})

export type CaseEntry = { readonly opened: string } | { readonly resolved: string }

export const openCases = (entries: ReadonlyArray<CaseEntry>): ReadonlyArray<string> => {
	const resolved = new Set(entries.flatMap((entry) => ("resolved" in entry ? [entry.resolved] : [])))
	return entries.flatMap((entry) => ("opened" in entry && !resolved.has(entry.opened) ? [entry.opened] : []))
}

export const CasesAboutScan = Query.make("CasesAboutScan", {
	description: "The cases opened about a scan.",
	params: { scan: Id("PackageScanned") },
	sources: ({ scan }) =>
		Filter.or(
			Filter.tag("CaseOpened").tracesTo(scan, { via: "about" }),
			Filter.tag("CaseResolved").tracesTo(scan, { via: "case.about" })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 1_000 },
})

export const CasesByDepot = Query.make("CasesByDepot", {
	description: "The cases about a depot's scans.",
	params: { depot: Id("DepotOpened") },
	sources: ({ depot }) =>
		Filter.or(
			Filter.tag("CaseOpened").tracesTo(depot, { via: "about.shift.courier.depot" }),
			Filter.tag("CaseResolved").tracesTo(depot, { via: "case.about.shift.courier.depot" })
		),
	fold: (f) =>
		f.list((event): CaseEntry => (event.tag === "CaseOpened" ? { opened: event.id } : { resolved: event.parents.case })),
	bound: { events: 10_000 },
})

export const CaseResolution = Query.make("CaseResolution", {
	description: "Whether a case was resolved.",
	params: { case: Id("CaseOpened") },
	sources: (params) => Filter.tag("CaseResolved").tracesTo(params.case, { via: "case" }),
	fold: (f) => f.exists(),
	bound: { events: 100 },
})

// =====================================================================================================================
// Requirements: named once, by what must hold. "PackageIsUnassigned: over CurrentAssignment, holds when there
// is none, otherwise refuse with PackageAlreadyAssigned."
//
// was: Requirement.make(
//        { name: "Package is unassigned", description: "The package has no assignment yet.",
//          errorTypeName: "PackageAlreadyAssigned", defaultMessage: "This package is already assigned to a courier." },
//        { over: CurrentAssignment, holds: (assignments) => assignments.length === 0 })
// =====================================================================================================================

export const PackageIsUnassigned = Requirement.make("PackageIsUnassigned", {
	over: CurrentAssignment,
	holds: (assignments) => assignments.length === 0,
	otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned to a courier."),
})

export const NoOpenCase = Requirement.make("NoOpenCase", {
	over: CasesAboutScan,
	holds: (entries) => openCases(entries).length === 0,
	otherwise: refuse("CaseAlreadyOpen", "This scan already has an open case."),
})

export const CaseIsOpen = Requirement.make("CaseIsOpen", {
	over: CaseResolution,
	holds: (resolved) => !resolved,
	otherwise: refuse("CaseAlreadyResolved", "This case was already resolved."),
})

// =====================================================================================================================
// Facts recorded from elsewhere: nothing to decide, so no command is written. The command is derived from the
// event: its name is the tag, its input is the payload fields and the backlinks (as ids of stored events).
//
// was, for each of the four:
//   export const OnboardCourier = Command.make("OnboardCourier", { offline: true })
//     .withInput(S.Struct({ depot: eventIdSchema(company, "DepotOpened"), name: S.String })
//       .annotate({ description: "Onboards a courier at a depot." }))
//     .emits(["CourierOnboarded"])
//     .handler(({ payload }, chain) =>
//       chain.add("courier", { tag: "CourierOnboarded", payload: { name: payload.name }, backlinks: { depot: payload.depot } }))
//     .build()
// =====================================================================================================================

export const DepotOpened = Command.record("DepotOpened", { offline: true }) //             input: { name, city }
export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true }) //   input: { name, depot }
export const PackageRegistered = Command.record("PackageRegistered", { offline: true }) // input: { ref }
export const ShiftStarted = Command.record("ShiftStarted", { offline: true }) //           input: { day, everySeconds, courier }

// =====================================================================================================================
// Commands: something is decided. One definition; `description`, `offline`, `input`, `emits` and `handle` are
// required, `requires` is optional.
// =====================================================================================================================

/** Online only: two dispatchers deciding offline could give one package to two couriers. */
export const AssignPackage = Command.make("AssignPackage", {
	description: "Assigns a package to a courier; refused if it is assigned already.",
	offline: false,
	input: { package: Id.existing("PackageRegistered"), courier: Id.existing("CourierOnboarded") },
	// was: .require("unassigned", PackageIsUnassigned, (input) => ({ pkg: input.package }))
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
	emits: ["PackageAssigned"],
	// was: .handler(({ payload }, chain) => …)   where `payload` was the command's input
	handle: (input, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: input.package, courier: input.courier },
		}),
})

/** Offline: a courier's phone records a scan without a network. The courier comes from the request. */
export const ScanPackage = Command.make("ScanPackage", {
	description: "Records that the courier scanned a package at a place, on a shift.",
	offline: true,
	input: { assignment: Id.existing("PackageAssigned"), shift: Id.existing("ShiftStarted"), at: S.String },
	emits: ["PackageScanned"],
	// A handler that reads a service returns an Effect; the service joins what running the command needs.
	// was: .uses(Courier).handlerEffect(({ payload }, chain) => Effect.map(Effect.service(Courier), …))
	handle: (input, chain) =>
		Effect.map(Effect.service(Courier), (courier) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: input.at, by: courier.name },
				backlinks: { assignment: input.assignment, shift: input.shift },
			})
		),
})

/** `OpenCase`, decided online (the model's) or offline (the demo's mistake, which `Verify` finds). */
export const makeOpenCase = (offline: boolean) =>
	Command.make("OpenCase", {
		description: "Opens a case about a scan; refused if the scan has an open case.",
		offline,
		input: { about: Id.existing("PackageScanned"), reason: CaseReason },
		requires: (input) => [NoOpenCase.for({ scan: input.about })],
		emits: ["CaseOpened"],
		handle: (input, chain) =>
			chain.add("case", { tag: "CaseOpened", payload: { reason: input.reason }, backlinks: { about: input.about } }),
	})

export const OpenCase = makeOpenCase(false)

export const ResolveCase = Command.make("ResolveCase", {
	description: "Resolves an open case with an outcome.",
	offline: true,
	input: { case: Id.existing("CaseOpened"), outcome: S.String },
	requires: (input) => [CaseIsOpen.for({ case: input.case })],
	emits: ["CaseResolved"],
	handle: (input, chain) =>
		chain.add("resolution", { tag: "CaseResolved", payload: { outcome: input.outcome }, backlinks: { case: input.case } }),
})

// =====================================================================================================================
// Rules: `underMerge` says what `Verify`'s report says: the rule "holds" when replicas merge, or it
// "needsCoordination" (the commands that can break it are online only).
//
// was: merge: "coordinated"   and   merge: "required"
// =====================================================================================================================

export const OneAssignmentPerPackage = Rule.always("OneAssignmentPerPackage", {
	over: CurrentAssignment,
	forEach: "PackageRegistered",
	holds: (assignments) => assignments.length <= 1,
	underMerge: "needsCoordination",
})

export const OneOpenCasePerScan = Rule.always("OneOpenCasePerScan", {
	over: CasesAboutScan,
	forEach: "PackageScanned",
	holds: (entries) => openCases(entries).length <= 1,
	underMerge: "needsCoordination",
})

export const AResolvedCaseStaysResolved = Rule.stable("AResolvedCaseStaysResolved", {
	over: CaseResolution,
	forEach: "CaseOpened",
	holds: ({ before, after }) => !before || after,
	underMerge: "holds",
})

// =====================================================================================================================
// The model and its Api: each command and query is listed once, by value.
//
// was: new CommandRegistry(company).add(OpenDepot).add(…)…, then `commandNames` and `queryNames` as two more
//      lists of strings, then Api.make(Company, { expose: { commands: [...commandNames], queries: [...queryNames] } })
// =====================================================================================================================

export const commands = [
	DepotOpened,
	CourierOnboarded,
	PackageRegistered,
	AssignPackage,
	ShiftStarted,
	ScanPackage,
	OpenCase,
	ResolveCase,
] as const

export const queries = [CurrentAssignment, Scans, PackageTimeline, CasesAboutScan, CasesByDepot, CaseResolution] as const

export const Company = Model.make("Company", {
	events,
	commands,
	queries,
	rules: [OneAssignmentPerPackage, OneOpenCasePerScan, AResolvedCaseStaysResolved],
})

/** Every command and query a client may reach (DR-10: nothing else). `namesOf` stands in for exposure by value. */
export const CompanyApi = Api.make(Company, { expose: { commands: namesOf(commands), queries: namesOf(queries) } })
