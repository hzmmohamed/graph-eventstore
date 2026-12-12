// AE03: a filter `Filter.tag` made narrows with `.tracesTo(id, { via })`,
// `.only(id, …)` and `.where({ field: value })`, and each narrowing is the
// data form a store reads (`lineage`, `ids`, `payloadPredicate`).
import { describe, expect, it } from "vitest"

import { filterMatcher } from "../FilterMatch.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { Filter, shipping } from "./fluentFixture.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { MatchableEvent } from "../FilterMatch.js"
import type { FilterExpr, LineageEventFilter } from "../LineageEventFilter.js"

const pkg1 = "pkg-1" as EventIdBrand<"PackageRegistered">
const pkg2 = "pkg-2" as EventIdBrand<"PackageRegistered">
const depot = "depot-1" as EventIdBrand<"DepotOpened">
const ann = "ann" as EventIdBrand<"AccountOpened">

/** The leaf a one-tag filter is. */
const leafOf = <F extends FilterExpr<typeof shipping>>(filter: F): LineageEventFilter<typeof shipping> => {
	if (filter._tag !== "LineageEventFilter") throw new Error(`not a leaf: ${filter._tag}`)
	return filter as never
}

/** A scan of `pkg`, with its stored backlink paths. */
const scanOf = (pkg: string, id = `scan-${pkg}`): MatchableEvent => ({
	id,
	tag: "PackageScanned",
	occurredAt: 0,
	payload: { at: "Hub", by: "ann" },
	ancestors: [`assignment-${pkg}`, pkg, "courier-1", "depot-1", "shift-1"],
	backlinkPaths: {
		assignment: { _id: `assignment-${pkg}`, package: { _id: pkg }, courier: { _id: "courier-1" } },
		shift: { _id: "shift-1", courier: { _id: "courier-1", depot: { _id: "depot-1" } } },
	},
})

describe("Filter.tag(…).tracesTo", () => {
	it("is the data form: the ancestor's tag from the path, the ids and the path", () => {
		const fluent = Filter.tag("PackageScanned").tracesTo(pkg1, { via: "assignment.package" })
		const data = makeLineageEventFilter(shipping, "PackageScanned", {
			lineage: { PackageRegistered: { ids: [pkg1], via: "assignment.package" } },
		})
		expect(fluent).toEqual(data)
		expect(leafOf(fluent).lineage).toEqual({ PackageRegistered: { ids: [pkg1], via: "assignment.package" } })
	})

	// The regression the study's sketch found: a method named like the data
	// field replaced it, and the filter matched every event of the tag.
	it("narrows: a filter over the first package does not admit the second's scans", () => {
		const matches = filterMatcher(Filter.tag("PackageScanned").tracesTo(pkg1, { via: "assignment.package" }))
		expect(matches(scanOf(pkg1))).toBe(true)
		expect(matches(scanOf(pkg2))).toBe(false)
	})

	it("takes several ids (all of them) and composes with another lineage", () => {
		const both = Filter.tag("PackageScanned")
			.tracesTo([pkg1], { via: "assignment.package" })
			.tracesTo(depot, { via: "shift.courier.depot" })
		expect(leafOf(both).lineage).toEqual({
			PackageRegistered: { ids: [pkg1], via: "assignment.package" },
			DepotOpened: { ids: [depot], via: "shift.courier.depot" },
		})
		expect(filterMatcher(both)(scanOf(pkg1))).toBe(true)
		const again = Filter.tag("PackageScanned")
			.tracesTo(pkg1, { via: "assignment.package" })
			.tracesTo(pkg2, { via: "assignment.package" })
		expect(leafOf(again).lineage).toEqual({ PackageRegistered: { ids: [pkg1, pkg2], via: "assignment.package" } })
	})

	it("is path-free with anyRole (DR-06)", () => {
		const any = Filter.tag("ShiftStarted").tracesTo(ann, { anyRole: "AccountOpened" })
		expect(leafOf(any).lineage).toEqual({ AccountOpened: { ids: [ann], anyRole: true } })
	})

	it("refuses one ancestor tag through two paths in one leaf", () => {
		expect(() =>
			Filter.tag("ShiftStarted")
				.tracesTo(ann, { via: "supervisor" })
				.tracesTo(ann, { via: "courier.account" })
		).toThrow(/two different paths/)
	})

	it("refuses a path the registry does not have (an untyped caller)", () => {
		expect(() => Filter.tag("PackageScanned").tracesTo(pkg1, { via: "assignment.pakage" as never })).toThrow(
			/does not lead anywhere/
		)
	})

	it("names the ancestor under each member when the path ends at a union", () => {
		const notes = Filter.tag("NoteAdded").tracesTo(pkg1, { via: "subject" })
		expect(leafOf(notes).lineage).toEqual({
			PackageRegistered: { ids: [pkg1], via: "subject" },
			DepotOpened: { ids: [pkg1], via: "subject" },
		})
		const note = (subject: string): MatchableEvent => ({
			id: `note-${subject}`,
			tag: "NoteAdded",
			occurredAt: 0,
			payload: { text: "t" },
			ancestors: [subject],
			backlinkPaths: { subject: { _id: subject } },
		})
		expect(filterMatcher(notes)(note(pkg1))).toBe(true)
		expect(filterMatcher(notes)(note(pkg2))).toBe(false)
	})

	it("narrows each leaf of a filter over several tags", () => {
		const filter = Filter.tag(["ShiftStarted", "CourierOnboarded"]).tracesTo(ann, { anyRole: "AccountOpened" })
		expect(filter._tag).toBe("FilterOr")
		if (filter._tag !== "FilterOr") return
		expect(filter.filters.map((f) => (f._tag === "LineageEventFilter" ? f.lineage : undefined))).toEqual([
			{ AccountOpened: { ids: [ann], anyRole: true } },
			{ AccountOpened: { ids: [ann], anyRole: true } },
		])
	})

	it("leaves the filter it narrows as it was", () => {
		const base = Filter.tag("PackageScanned")
		base.tracesTo(pkg1, { via: "assignment.package" })
		expect(base).toEqual(makeLineageEventFilter(shipping, "PackageScanned"))
	})
})

describe("Filter.tag(…).only and .where", () => {
	it("only: exactly these events, by id", () => {
		const only = Filter.tag("PackageRegistered").only(pkg1, pkg2)
		expect(only).toEqual(makeLineageEventFilter(shipping, "PackageRegistered", { ids: [pkg1, pkg2] }))
	})

	it("where: payload equality as JSON Logic, every field at once", () => {
		expect(leafOf(Filter.tag("PackageRegistered").where({ ref: "P-1" })).payloadPredicate).toEqual({
			"==": [{ var: "ref" }, "P-1"],
		})
		const two = Filter.tag("PackageRegistered").where({ ref: "P-1", weight: 2 })
		expect(leafOf(two).payloadPredicate).toEqual({
			and: [{ "==": [{ var: "ref" }, "P-1"] }, { "==": [{ var: "weight" }, 2] }],
		})
		const matches = filterMatcher(two)
		const registered = (ref: string, weight: number): MatchableEvent => ({
			id: ref,
			tag: "PackageRegistered",
			occurredAt: 0,
			payload: { ref, weight },
			ancestors: [],
		})
		expect(matches(registered("P-1", 2))).toBe(true)
		expect(matches(registered("P-1", 3))).toBe(false)
	})

	it("where: joins the payload option's predicate", () => {
		const filter = Filter.tag("PackageRegistered", { payload: { ">": [{ var: "weight" }, 1] } }).where({ ref: "P-1" })
		expect(leafOf(filter).payloadPredicate).toEqual({
			and: [{ ">": [{ var: "weight" }, 1] }, { "==": [{ var: "ref" }, "P-1"] }],
		})
	})
})
