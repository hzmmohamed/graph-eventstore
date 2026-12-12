// The demo's state per step (`src/Story.ts`): what the DAG holds, what each step appended or refused, and what
// the queries answer, as the mockups draw it (design/demo/demo.html, 1A and 2A–2D). And the command card's tabs
// (`src/Requests.ts`).
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"

import { render, text } from "../src/Requests.ts"
import { shortId, snapshots } from "../src/Story.ts"
import type { Snapshot } from "../src/Story.ts"

let story: ReadonlyArray<Snapshot>
beforeAll(async () => {
	story = await Effect.runPromise(snapshots)
})

const tags = (s: Snapshot) => s.events.map((e) => e.tag)
const appendedTags = (s: Snapshot) => s.appended.map((id) => s.events.find((e) => e.id === id)!.tag)

describe("the story, step by step", () => {
	it("starts from an empty store and has a snapshot per step", () => {
		expect(story.map((s) => s.step)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
		expect(story[0]!.events).toEqual([])
	})

	it("appends what each step says, in store order", () => {
		expect(story.map(appendedTags)).toEqual([
			[],
			["DepotOpened", "CourierOnboarded", "CourierOnboarded"],
			["PackageRegistered", "PackageRegistered"],
			["PackageAssigned", "PackageAssigned", "ShiftStarted"],
			["PackageScanned", "PackageScanned"],
			["CaseOpened"],
			[],
			["CaseResolved"],
		])
		expect(story.map((s) => s.events.length)).toEqual([0, 3, 5, 8, 10, 11, 11, 12])
		expect(story[7]!.events.map((e) => e.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
	})

	it("step 5's DAG is the mockup's: eleven events, labels, times and backlinks", () => {
		const s = story[5]!
		expect(tags(s)).toEqual([
			"DepotOpened",
			"CourierOnboarded",
			"CourierOnboarded",
			"PackageRegistered",
			"PackageRegistered",
			"PackageAssigned",
			"PackageAssigned",
			"ShiftStarted",
			"PackageScanned",
			"PackageScanned",
			"CaseOpened",
		])
		expect(s.events.map((e) => e.label)).toEqual([
			"Cairo East · Cairo",
			"Amira Hassan",
			"Youssef Nabil",
			"PKG-20261212-0041",
			"PKG-20261212-0042",
			"0041 → Amira",
			"0042 → Youssef",
			"Amira · every 30 s",
			"Cairo East depot",
			"Heliopolis hub",
			"LATE",
		])
		expect(s.events.map((e) => e.time)).toEqual([
			"07:00",
			"07:05",
			"07:06",
			"07:30",
			"07:31",
			"07:55",
			"07:57",
			"08:00",
			"08:12",
			"10:47",
			"11:02",
		])
		const byTag = (tag: string, n = 0) => s.events.filter((e) => e.tag === tag)[n]!
		// A scan has two parents; the case points at the Heliopolis scan.
		expect(byTag("PackageScanned", 1).parents).toEqual([
			{ role: "assignment", id: byTag("PackageAssigned").id },
			{ role: "shift", id: byTag("ShiftStarted").id },
		])
		expect(byTag("CaseOpened").parents).toEqual([{ role: "about", id: byTag("PackageScanned", 1).id }])
		expect(s.events.map((e) => e.domain)).toEqual([
			"Org",
			"Org",
			"Org",
			"Shipping",
			"Shipping",
			"Shipping",
			"Shipping",
			"Shipping",
			"Shipping",
			"Shipping",
			"Cases",
		])
		expect(s.changed).toEqual(["openCases", "timeline"])
		expect(s.queries.openCases).toBe(1)
		expect(s.queries.scans.map((x) => [x.at, x.by, x.time])).toEqual([
			["Cairo East depot", "Amira", "08:12"],
			["Heliopolis hub", "Amira", "10:47"],
		])
		expect(s.queries.timeline.map((l) => `${l.time} ${l.text}`)).toEqual([
			"07:30 Registered",
			"07:55 Assigned to Amira Hassan",
			"08:12 Scanned, Cairo East depot",
			"10:47 Scanned, Heliopolis hub",
			"11:02 Case opened: LATE",
		])
	})

	it("step 6 is refused by its requirement and appends nothing; the assignment it read is ringed", () => {
		const s = story[6]!
		expect(s.outcomes).toHaveLength(1)
		expect(s.outcomes[0]).toMatchObject({
			_tag: "Refused",
			errorTypeName: "PackageAlreadyAssigned",
			requirementName: "unassigned",
		})
		expect(s.appended).toEqual([])
		expect(s.changed).toEqual([])
		expect(s.readByRefusal).toEqual([s.ids["assign41"]])
		expect(s.queries.assignment).toEqual([{ id: s.ids["assign41"], courier: "Amira Hassan" }])
	})

	it("step 7 resolves the case: the open count drops back", () => {
		const s = story[7]!
		expect(story.map((x) => x.queries.openCases)).toEqual([0, 0, 0, 0, 0, 1, 1, 0])
		expect(s.changed).toEqual(["openCases", "timeline"])
		expect(s.queries.timeline.at(-1)).toEqual({ time: "11:45", kind: "caseResolved", text: "Case resolved: Delivered" })
	})

	it("is the same on every run: ids are content addresses", async () => {
		const again = await Effect.runPromise(snapshots)
		expect(again.map((s) => s.events.map((e) => e.id))).toEqual(story.map((s) => s.events.map((e) => e.id)))
		expect(story[5]!.events.every((e) => /^[0-9a-f]{4}$/.test(e.short) && e.short === shortId(e.id))).toBe(true)
	})
})

describe("the command card's tabs", () => {
	it("shows step 5's OpenCase as TypeScript, HTTP and MCP, from CompanyApi", () => {
		const outcome = story[5]!.outcomes[0]!
		const scan = shortId(story[5]!.ids["scanHub"]!)
		expect(text(render(outcome, "TypeScript"))).toBe(
			`OpenCase({\n  about: "${scan}…",  // the Heliopolis scan\n  reason: "LATE",\n})`
		)
		expect(text(render(outcome, "HTTP"))).toBe(
			[
				"POST /commands/OpenCase",
				"content-type: application/json",
				"",
				`{ "about": "${scan}…", "reason": "LATE" }`,
				"→ 200  graph-commit-token: <position 11>",
				"# nothing is sent: it runs here",
			].join("\n")
		)
		expect(text(render(outcome, "MCP"))).toContain('"name": "OpenCase"')
	})

	it("shows the refusal with the error catalogue's status", () => {
		const http = text(render(story[6]!.outcomes[0]!, "HTTP"))
		expect(http).toContain('→ 409  {"_tag":"RequirementFailed","errorTypeName":"PackageAlreadyAssigned"}')
	})

	it("sends the courier as the Worker reads it, for a scan", () => {
		expect(text(render(story[4]!.outcomes[0]!, "HTTP"))).toContain("x-courier: Amira")
	})
})
