/**
 * The in-browser demo's state, step by step: the day of `Day.ts` run on one memory store, with a snapshot after
 * each step of what the demo draws (the DAG's events, each call's outcome, the queries' answers). Pure data, no
 * UI: `docs-site/.vitepress/theme/demo/` renders it, `test/story.test.ts` checks it.
 *
 * The ids are content addresses and the clock is stopped per call, so the snapshots are the same on every run.
 */
import { DateTime, Effect, Result, Stream } from "effect"
import { EventStoreReader, Model, Queries } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { CasesByDepot, company, CurrentAssignment, openCases, PackageTimeline, Scans } from "./Company.ts"
import { runCall, steps } from "./Day.ts"
import type { Call, Ids } from "./Day.ts"

// ============================================================================
// What a snapshot holds
// ============================================================================

/** The domains of the DAG's colours (`--demo-domain-*`). */
export type Domain = "Org" | "Shipping" | "Cases"

/** One event as the DAG draws it. */
export interface DagEvent {
	readonly id: string
	/** Four hex characters of the id's digest: what the demo prints. */
	readonly short: string
	readonly tag: string
	/** The tag, short: `Registered`, `Courier`, … (the phone and the lanes). */
	readonly shortTag: string
	readonly domain: Domain
	/** The payload in a few words: `Cairo East · Cairo`, `0041 → Amira`. */
	readonly label: string
	/** Its backlinks: the role and the parent's id, in declaration order. */
	readonly parents: ReadonlyArray<{ readonly role: string; readonly id: string }>
	/** Its position in the store, from 1. */
	readonly position: number
	/** `HH:MM` (UTC). */
	readonly time: string
}

/** What one call of a step did. */
export type Outcome =
	| {
			readonly _tag: "Appended"
			readonly call: Call
			readonly input: Record<string, unknown>
			readonly ids: ReadonlyArray<string>
			/** The store position after the call. */
			readonly position: number
	  }
	| {
			readonly _tag: "Refused"
			readonly call: Call
			readonly input: Record<string, unknown>
			readonly requirementName: string
			readonly errorTypeName: string
			readonly message: string
	  }

/** One line of PKG-0041's timeline. */
export interface TimelineLine {
	readonly time: string
	readonly text: string
	readonly kind: "registered" | "assigned" | "scanned" | "caseOpened" | "caseResolved"
}

/** The queries the demo shows, answered after a step. */
export interface QueryAnswers {
	/** `CasesByDepot` for Cairo East: how many are open. */
	readonly openCases: number
	/** `Scans` of PKG-0041. */
	readonly scans: ReadonlyArray<{ readonly id: string; readonly at: string; readonly by: string; readonly time: string }>
	/** `PackageTimeline` of PKG-0041. */
	readonly timeline: ReadonlyArray<TimelineLine>
	/** `CurrentAssignment` of PKG-0041: who holds it, by name and id. */
	readonly assignment: ReadonlyArray<{ readonly id: string; readonly courier: string }>
}

export type QueryName = keyof QueryAnswers

/** The demo after a step. */
export interface Snapshot {
	/** The step, from 1; 0 is the empty store before the day. */
	readonly step: number
	/** Every event in the store, by position. */
	readonly events: ReadonlyArray<DagEvent>
	/** This step's calls and what each did. */
	readonly outcomes: ReadonlyArray<Outcome>
	/** The events this step appended. */
	readonly appended: ReadonlyArray<string>
	/** The events a refused call's requirement read (the demo rings them). */
	readonly readByRefusal: ReadonlyArray<string>
	readonly queries: QueryAnswers
	/** The queries whose answer this step changed. */
	readonly changed: ReadonlyArray<QueryName>
	/** The ids the day's calls saved, by name. */
	readonly ids: Ids
}

// ============================================================================
// Display helpers
// ============================================================================

export { shortId } from "./ShortId.ts"
import { shortId } from "./ShortId.ts"

const shortTags: Record<string, string> = {
	DepotOpened: "Depot",
	CourierOnboarded: "Courier",
	PackageRegistered: "Registered",
	PackageAssigned: "Assigned",
	ShiftStarted: "Shift",
	PackageScanned: "Scanned",
	CaseOpened: "Case",
	CaseResolved: "Resolved",
}

/** `PKG-20261212-0041` → `0041`. */
const refTail = (ref: string) => ref.split("-").at(-1) ?? ref

/** `Amira Hassan` → `Amira`. */
const firstName = (name: string) => name.split(" ")[0] ?? name

const timeOf = (iso: string) => iso.slice(11, 16)

// ============================================================================
// Reading the store
// ============================================================================

const allTags = Object.keys(company.events) as Array<keyof typeof company.events & string>
const { Filter } = Model.kit(company)

interface Stored {
	readonly id: string
	readonly tag: string
	readonly payload: Record<string, unknown>
	readonly parents: Record<string, string>
	readonly occurredAt: string
}

const readAll = Effect.gen(function* () {
	const store = yield* EventStoreReader
	const stream = yield* store.query(Filter.tag(allTags))
	const events = yield* Stream.runCollect(stream)
	return new Map<string, Stored>(
		Array.from(events, (event) => [
			event.id,
			{
				id: event.id,
				tag: event.tag,
				payload: event.payload as Record<string, unknown>,
				parents: event.parents as Record<string, string>,
				occurredAt: DateTime.formatIso(event.occurredAt),
			},
		])
	)
})

const labelOf = (event: Stored, byId: ReadonlyMap<string, Stored>): string => {
	const p = event.payload
	const parent = (role: string) => byId.get(event.parents[role] ?? "")
	switch (event.tag) {
		case "DepotOpened":
			return `${p["name"]} · ${p["city"]}`
		case "CourierOnboarded":
			return String(p["name"])
		case "PackageRegistered":
			return String(p["ref"])
		case "PackageAssigned":
			return `${refTail(String(parent("package")?.payload["ref"]))} → ${firstName(String(parent("courier")?.payload["name"]))}`
		case "ShiftStarted":
			return `${firstName(String(parent("courier")?.payload["name"]))} · every ${p["everySeconds"]} s`
		case "PackageScanned":
			return String(p["at"])
		case "CaseOpened":
			return String(p["reason"])
		case "CaseResolved":
			return String(p["outcome"])
		default:
			return ""
	}
}

const dagEvent = (event: Stored, position: number, byId: ReadonlyMap<string, Stored>): DagEvent => ({
	id: event.id,
	short: shortId(event.id),
	tag: event.tag,
	shortTag: shortTags[event.tag] ?? event.tag,
	domain: ((company.events as Record<string, { domain?: string }>)[event.tag]?.domain ?? "Org") as Domain,
	label: labelOf(event, byId),
	parents: Object.keys((company.events as Record<string, { backlinks: object }>)[event.tag]?.backlinks ?? {}).flatMap(
		(role) => (event.parents[role] === undefined ? [] : [{ role, id: event.parents[role]! }])
	),
	position,
	time: timeOf(event.occurredAt),
})

const answer = (ids: Ids, byId: ReadonlyMap<string, Stored>) =>
	Effect.gen(function* () {
		const pkg = ids["pkg41"]
		const depot = ids["depot"]
		const nameOf = (id: string) => String(byId.get(id)?.payload["name"] ?? "")
		const atOf = (id: string) => timeOf(byId.get(id)?.occurredAt ?? "")
		const cases = depot === undefined ? [] : (yield* Queries.run(CasesByDepot, { depot: depot as never })).value
		if (pkg === undefined) return { openCases: openCases(cases).length, scans: [], timeline: [], assignment: [] }
		const scans = (yield* Queries.run(Scans, { pkg: pkg as never })).value
		const timeline = (yield* Queries.run(PackageTimeline, { pkg: pkg as never })).value
		const assignment = (yield* Queries.run(CurrentAssignment, { pkg: pkg as never })).value
		return {
			openCases: openCases(cases).length,
			scans: scans.map((scan) => ({ ...scan, time: atOf(scan.id) })),
			timeline: timeline.map((entry): TimelineLine => {
				const time = timeOf(entry.occurredAt)
				switch (entry.kind) {
					case "registered":
						return { time, kind: entry.kind, text: "Registered" }
					case "assigned":
						return { time, kind: entry.kind, text: `Assigned to ${nameOf(entry.courier)}` }
					case "scanned":
						return { time, kind: entry.kind, text: `Scanned, ${entry.at}` }
					case "caseOpened":
						return { time, kind: entry.kind, text: `Case opened: ${entry.reason}` }
					case "caseResolved":
						return { time, kind: entry.kind, text: `Case resolved: ${entry.outcome}` }
				}
			}),
			assignment: assignment.map((a) => ({ id: a.id, courier: nameOf(a.courier) })),
		} satisfies QueryAnswers
	})

// ============================================================================
// The day, snapshot by snapshot
// ============================================================================

const queryNames: ReadonlyArray<QueryName> = ["openCases", "scans", "timeline", "assignment"]

/** Runs the day on a fresh memory store: one snapshot before it (step 0) and one after each step. */
export const snapshots: Effect.Effect<ReadonlyArray<Snapshot>> = Effect.gen(function* () {
	const ids: Record<string, string> = {}
	const positions = new Map<string, number>()
	let byId: ReadonlyMap<string, Stored> = new Map()
	let queries: QueryAnswers = yield* answer(ids, byId)
	const result: Array<Snapshot> = [
		{ step: 0, events: [], outcomes: [], appended: [], readByRefusal: [], queries, changed: [], ids: {} },
	]
	for (const [index, step] of steps.entries()) {
		const outcomes: Array<Outcome> = []
		const appended: Array<string> = []
		for (const call of step.calls) {
			const input = call.input(ids)
			const run = yield* Effect.result(runCall(call, ids))
			if (Result.isSuccess(run)) {
				for (const id of run.success.insertedIds) {
					positions.set(id, positions.size + 1)
					appended.push(id)
				}
				if (call.saveAs !== undefined) ids[call.saveAs] = Object.values(run.success.namedIds)[0]!
				outcomes.push({ _tag: "Appended", call, input, ids: run.success.insertedIds, position: positions.size })
			} else {
				const failure = run.failure as { requirementName?: string; errorTypeName?: string; message?: string; _tag?: string }
				outcomes.push({
					_tag: "Refused",
					call,
					input,
					requirementName: failure.requirementName ?? failure._tag ?? "unknown",
					errorTypeName: failure.errorTypeName ?? failure._tag ?? "unknown",
					message: failure.message ?? "",
				})
			}
		}
		byId = yield* readAll
		const previous = queries
		queries = yield* answer(ids, byId)
		const refused = outcomes.some((o) => o._tag === "Refused")
		result.push({
			step: index + 1,
			events: [...positions.entries()].map(([id, position]) => dagEvent(byId.get(id)!, position, byId)),
			outcomes,
			appended,
			// The refusal's requirement read CurrentAssignment(PKG-0041): the assignment it found.
			readByRefusal: refused ? queries.assignment.map((a) => a.id) : [],
			queries,
			changed: queryNames.filter((name) => JSON.stringify(previous[name]) !== JSON.stringify(queries[name])),
			ids: { ...ids },
		})
	}
	return result
}).pipe(Effect.provide(InMemoryStoreLayer(company)), Effect.orDie)

/** The snapshots, as a promise: what the demo awaits once. */
export const loadSnapshots = (): Promise<ReadonlyArray<Snapshot>> => Effect.runPromise(snapshots)
