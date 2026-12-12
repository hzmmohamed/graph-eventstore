// Type probes: each `@ts-expect-error` line is a mistake the proposed shapes refuse at compile time, and each
// assignment is a type the shapes infer. `tsgo --noEmit` over this file passing means every probe holds.
import { Effect, Schema as S } from "effect"
import type { ErrorsOf, EventIdBrand, InputOf, RequirementFailed } from "graph-eventstore"
import { Company, CourierOnboarded, events, PackageIsUnassigned, AssignPackage } from "./Company.ts"
import { Commands, define, domains, Model } from "./sketch.ts"
import type { FactInput } from "./sketch.ts"

const { Command, Filter, Id, Query } = Model.kit(events)
declare const pkg: EventIdBrand<"PackageRegistered">
declare const depot: EventIdBrand<"DepotOpened">

// --- P1: the registry literal -------------------------------------------------------------------------------------

// @ts-expect-error `oneFactPer` is required: an event without it does not compile
define({ Org: { DepotOpened: { payload: { name: S.String } } } })
// @ts-expect-error a key that names neither a payload field nor a backlink
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: ["nmae"] } } })
// @ts-expect-error "content" needs an actor backlink (today: `seal()` throws at run time)
define({ Org: { DepotOpened: { payload: { name: S.String }, oneFactPer: "content" } } })
// @ts-expect-error a backlink to a tag no domain defines
define({ Org: { CourierOnboarded: { payload: {}, backlinks: { depot: "DepotOpend" }, oneFactPer: "occurrence" } } })
// @ts-expect-error an actor that is not one of the event's backlinks
define({ Org: { DepotOpened: { payload: {}, actor: ["openedBy"], oneFactPer: "occurrence" } } })
// "content" with an actor backlink is allowed, and a backlink may cross domains.
export const withActor = define({
	Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
	Org: { DepotOpened: { payload: { name: S.String }, backlinks: { openedBy: "AccountOpened" }, actor: ["openedBy"], oneFactPer: "content" } },
})
// The registry type carries each tag's domain, payload and backlinks.
export const domainOfScan: "Shipping" = events.events.PackageScanned.domain
export const scanParents: { assignment: "PackageAssigned"; shift: "ShiftStarted" } = events.events.PackageScanned.backlinks

// Direction B (amend after), made exhaustive: a tag left out does not compile.
const byDomain = domains(events)
export const complete = byDomain({
	Org: ["DepotOpened", "CourierOnboarded"],
	Shipping: ["PackageRegistered", "PackageAssigned", "ShiftStarted", "PackageScanned"],
	Cases: ["CaseOpened", "CaseResolved"],
})
// @ts-expect-error CaseResolved has no domain
byDomain({ Org: ["DepotOpened", "CourierOnboarded"], Shipping: ["PackageRegistered", "PackageAssigned", "ShiftStarted", "PackageScanned"], Cases: ["CaseOpened"] })

// --- P3: filters ---------------------------------------------------------------------------------------------------

Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })
Filter.tag("CaseResolved").tracesTo(depot, { via: "case.about.shift.courier.depot" })
// @ts-expect-error a misspelt path
Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.pakage" })
// @ts-expect-error a path that leads to another tag than the id's
Filter.tag("PackageScanned").tracesTo(pkg, { via: "shift.courier" })
// @ts-expect-error an id of another tag
Filter.tag("PackageRegistered").only(depot)

// --- P2: commands --------------------------------------------------------------------------------------------------

Command.make("Bad", {
	description: "Appends a tag it does not declare.",
	offline: true,
	input: { ref: S.String },
	emits: ["PackageRegistered"],
	// @ts-expect-error DepotOpened is not in `emits`
	handle: (input, chain) => chain.add("depot", { tag: "DepotOpened", payload: { name: input.ref, city: "" }, backlinks: {} }),
})
Command.make("Bad", {
	description: "Gives a requirement a parameter of the wrong tag.",
	offline: true,
	input: { courier: Id.existing("CourierOnboarded") },
	// @ts-expect-error a courier's id where a package's is needed
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.courier })],
	emits: [],
	handle: (_input, chain) => chain,
})
// @ts-expect-error `offline` is required
Command.make("Bad", { description: "", input: {}, emits: [], handle: (_input, chain) => chain })
// @ts-expect-error `description` is required
Query.make("Bad", { params: {}, sources: () => Filter.tag("DepotOpened"), fold: (f) => f.count() })

// The refusals a command may give are in its type.
export const refusals: "PackageAlreadyAssigned" = null as unknown as ErrorsOf<typeof Company.commands, "AssignPackage">
export const none: never = null as unknown as ErrorsOf<typeof Company.commands, "ScanPackage">

// --- P5: derived commands -----------------------------------------------------------------------------------------

export const onboardInput: { readonly name: string; readonly depot: EventIdBrand<"DepotOpened"> } =
	null as unknown as FactInput<typeof events, "CourierOnboarded">
export const sameThroughTheRegistry: { readonly name: string; readonly depot: EventIdBrand<"DepotOpened"> } =
	null as unknown as InputOf<typeof Company.commands, "CourierOnboarded">
// @ts-expect-error a tag the registry does not hold
Command.record("CourierOffboarded", { offline: true })
// The first step of the upgrade: the same derived command, now with a requirement over its own input.
export const guarded = Command.record("PackageAssigned", {
	offline: false,
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
})
export const guardedRefusal: "PackageAlreadyAssigned" = guarded.requirementErrors[0]!.errorTypeName

// --- P7: Commands.run ---------------------------------------------------------------------------------------------

export const run = Effect.gen(function* () {
	const onboarded = yield* Commands.run(CourierOnboarded, { name: "Amira Hassan", depot })
	const courier: EventIdBrand<"CourierOnboarded"> = onboarded.namedIds.courierOnboarded
	const assigned = yield* Commands.run(AssignPackage, { package: pkg, courier })
	return assigned.namedIds.assignment
}).pipe(
	Effect.catchTag("RequirementFailed", (refusal: RequirementFailed) => Effect.succeed(refusal.errorTypeName))
)
// @ts-expect-error an input field is missing
Commands.run(CourierOnboarded, { name: "Amira Hassan" })
