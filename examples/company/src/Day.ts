/**
 * A day at the Cairo East depot: the commands the in-browser demo runs, step by step, and that
 * `test/day.test.ts` runs on the memory store. Each call names the command, the time it runs at (its events'
 * `occurredAt`), its input from the ids earlier calls returned, and who runs it.
 *
 * The ids are content addresses, so the same day gives the same ids on every run: nobody picks one.
 */
import { Clock, Effect } from "effect"
import { Api } from "graph-eventstore-api"

import { CompanyApi, Courier } from "./Company.ts"
import type { commandNames } from "./Company.ts"

/** The date of the day: every call runs on it. */
export const date = "2026-12-12"

/** The ids earlier calls returned, by the name each call saved its event under. */
export type Ids = Readonly<Record<string, string>>

/** One command call of the day. */
export interface Call {
	readonly command: (typeof commandNames)[number]
	/** The time of day it runs at, `HH:MM` (UTC): its events' `occurredAt`. */
	readonly at: string
	/** Its input, from the ids earlier calls returned. */
	readonly input: (ids: Ids) => Record<string, unknown>
	/** The name the event it appends is saved under, for later calls. */
	readonly saveAs?: string
	/** The courier running it, for `ScanPackage` (the Worker reads it from `x-courier`). */
	readonly courier?: string
	/** A note on an input field, shown beside it in the demo's code ("// the Heliopolis scan"). */
	readonly notes?: Readonly<Record<string, string>>
	/** The call is meant to be refused, with this requirement error. */
	readonly refusedWith?: string
}

/** A step of the story: what happens, in words, and the calls that make it happen. */
export interface Step {
	readonly title: string
	readonly story: string
	/** How an aggregate-based design would do the same. */
	readonly aggregates: string
	readonly calls: ReadonlyArray<Call>
}

export const steps: ReadonlyArray<Step> = [
	{
		title: "Open the Cairo East depot",
		story: "The depot opens and two couriers are onboarded at it. Each courier's event backlinks the depot's.",
		aggregates: "A Depot aggregate would own its couriers' list, and every onboarding would load and lock it.",
		calls: [
			{ command: "OpenDepot", at: "07:00", input: () => ({ name: "Cairo East", city: "Cairo" }), saveAs: "depot" },
			{
				command: "OnboardCourier",
				at: "07:05",
				input: (ids) => ({ depot: ids["depot"], name: "Amira Hassan" }),
				saveAs: "amira",
				notes: { depot: "Cairo East" },
			},
			{
				command: "OnboardCourier",
				at: "07:06",
				input: (ids) => ({ depot: ids["depot"], name: "Youssef Nabil" }),
				saveAs: "youssef",
				notes: { depot: "Cairo East" },
			},
		],
	},
	{
		title: "Register two packages",
		story: "Two packages arrive. A package is a root event: its id is the id of the event that registered it.",
		aggregates: "Each package would be an aggregate with its own stream, created empty and then appended to.",
		calls: [
			{ command: "RegisterPackage", at: "07:30", input: () => ({ ref: "PKG-20261212-0041" }), saveAs: "pkg41" },
			{ command: "RegisterPackage", at: "07:31", input: () => ({ ref: "PKG-20261212-0042" }), saveAs: "pkg42" },
		],
	},
	{
		title: "Assign them, start Amira's shift",
		story:
			"Dispatch gives PKG-0041 to Amira and PKG-0042 to Youssef; Amira starts her shift. An assignment has two parents: the package and the courier.",
		aggregates: "The assignment would live in one aggregate, Package or Courier, and the other would hold a copy.",
		calls: [
			{
				command: "AssignPackage",
				at: "07:55",
				input: (ids) => ({ package: ids["pkg41"], courier: ids["amira"] }),
				saveAs: "assign41",
				notes: { package: "PKG-0041", courier: "Amira Hassan" },
			},
			{
				command: "AssignPackage",
				at: "07:57",
				input: (ids) => ({ package: ids["pkg42"], courier: ids["youssef"] }),
				saveAs: "assign42",
				notes: { package: "PKG-0042", courier: "Youssef Nabil" },
			},
			{
				command: "StartShift",
				at: "08:00",
				input: (ids) => ({ courier: ids["amira"], day: date, everySeconds: 30 }),
				saveAs: "shift",
				notes: { courier: "Amira Hassan" },
			},
		],
	},
	{
		title: "Scan PKG-0041 along the way",
		story: "Amira scans PKG-0041 at the depot and at the Heliopolis hub. A scan backlinks the assignment and the shift.",
		aggregates: "A scan touches the package and the shift: one aggregate would own it, or a saga would keep both in step.",
		calls: [
			{
				command: "ScanPackage",
				at: "08:12",
				input: (ids) => ({ assignment: ids["assign41"], shift: ids["shift"], at: "Cairo East depot" }),
				saveAs: "scanDepot",
				courier: "Amira",
				notes: { assignment: "PKG-0041 → Amira", shift: "Amira's shift" },
			},
			{
				command: "ScanPackage",
				at: "10:47",
				input: (ids) => ({ assignment: ids["assign41"], shift: ids["shift"], at: "Heliopolis hub" }),
				saveAs: "scanHub",
				courier: "Amira",
				notes: { assignment: "PKG-0041 → Amira", shift: "Amira's shift" },
			},
		],
	},
	{
		title: "A customer reports PKG-0041 late",
		story: "Support opens a case about the last scan. The case is an event that backlinks the scan. There is no Package aggregate to load.",
		aggregates: "The case would live inside the Package aggregate, and opening it would load the package's whole history.",
		calls: [
			{
				command: "OpenCase",
				at: "11:02",
				input: (ids) => ({ about: ids["scanHub"], reason: "LATE" }),
				saveAs: "case",
				notes: { about: "the Heliopolis scan" },
			},
		],
	},
	{
		title: "Assign PKG-0041 again: refused",
		story: "Dispatch tries to give PKG-0041 to Youssef. AssignPackage requires the package to have no assignment yet.",
		aggregates: "The Package aggregate refuses in its decide. Here the refusal names the query it read.",
		calls: [
			{
				command: "AssignPackage",
				at: "11:20",
				input: (ids) => ({ package: ids["pkg41"], courier: ids["youssef"] }),
				notes: { package: "PKG-0041", courier: "Youssef Nabil" },
				refusedWith: "PackageAlreadyAssigned",
			},
		],
	},
	{
		title: "Resolve the case",
		story: "The package is delivered and support resolves the case. The resolution backlinks the case; the open count drops back.",
		aggregates: "The Package aggregate would change the case's state in place; here the resolution is one more event.",
		calls: [
			{
				command: "ResolveCase",
				at: "11:45",
				input: (ids) => ({ case: ids["case"], outcome: "Delivered" }),
				saveAs: "resolution",
				notes: { case: "the LATE case" },
			},
		],
	},
]

/** The time of day `at` on {@link date}, in epoch milliseconds. */
export const timeOf = (at: string): number => Date.parse(`${date}T${at}:00Z`)

/** `effect` with the clock stopped at `at` on {@link date}: what its events' `occurredAt` will be. */
export const atTime =
	(at: string) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Clock.clockWith((clock) => {
			const millis = timeOf(at)
			const stopped: Clock.Clock = Object.assign(Object.create(clock) as Clock.Clock, {
				currentTimeMillisUnsafe: () => millis,
				currentTimeMillis: Effect.succeed(millis),
				currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
				currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
			})
			return Effect.provideService(effect, Clock.Clock, stopped)
		})

/** The in-process client of `CompanyApi`: the same procedures the Worker serves, called directly. */
export const client = Api.clientInProcess(CompanyApi)

/** Runs one call through the in-process client, at its time, with its courier. */
export const runCall = (call: Call, ids: Ids) => {
	const procedure = client[call.command] as (
		input: unknown
	) => Effect.Effect<CommandResult, unknown, Api.Requirements<typeof CompanyApi>>
	return procedure(call.input(ids)).pipe(
		atTime(call.at),
		Effect.provideService(Courier, { name: call.courier ?? "unknown" })
	)
}

/** What a command's procedure answers (`Api`'s command result). */
export interface CommandResult {
	readonly ids: ReadonlyArray<string>
	readonly namedIds: Readonly<Record<string, string>>
	readonly insertedIds: ReadonlyArray<string>
	readonly position: string
}
