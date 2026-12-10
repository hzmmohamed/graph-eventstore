import { describe, expect, it } from "vitest"
import { DateTime, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { filterMatcher, windowContains } from "../FilterMatch.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Root", { group: "Test", payload: S.Struct({}), backlinks: {} })
	.add("Leaf", {
		group: "Test",
		payload: S.Struct({ n: S.Number }),
		backlinks: { root: "Root" },
	})

const at = (ms: number) => DateTime.makeUnsafe(ms)
const rootId = "root-1" as EventIdBrand<"Root">

const leaf = (
	n: number,
	occurredAt: number,
	ancestors: ReadonlyArray<string> = [rootId],
	id = `leaf-${n}`
) => ({
	id,
	tag: "Leaf",
	occurredAt,
	payload: { n },
	ancestors,
})

describe("windowContains", () => {
	it("is half-open and treats a missing end as open", () => {
		const inWindow = windowContains({ from: at(10), to: at(20) })
		expect([9, 10, 19, 20].map(inWindow)).toEqual([false, true, true, false])
		expect(windowContains(undefined)(-1e15)).toBe(true)
		expect(windowContains({ from: at(10) })(1e15)).toBe(true)
	})
})

describe("filterMatcher", () => {
	it("pairs each filter's window with its own payload predicate", () => {
		const matches = filterMatcher([
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 1] },
				occurredAt: { from: at(0), to: at(100) },
			}),
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 2] },
				occurredAt: { from: at(100), to: at(200) },
			}),
		])
		expect(matches(leaf(1, 50))).toBe(true)
		expect(matches(leaf(2, 150))).toBe(true)
		// n=1 inside the SECOND filter's window: no single filter accepts it.
		expect(matches(leaf(1, 150))).toBe(false)
	})

	it("requires every filter's lineage (pooled, as the stores do today)", () => {
		const matches = filterMatcher([
			makeLineageEventFilter(registry, "Leaf", {
				tracesTo: { Root: [rootId] },
			}),
		])
		expect(matches(leaf(1, 0))).toBe(true)
		expect(matches(leaf(1, 0, ["root-2"]))).toBe(false)
	})

	it("rejects other tags; admitsWithoutPayload ignores the predicate", () => {
		const matches = filterMatcher([
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 9] },
			}),
		])
		expect(matches({ ...leaf(1, 0), tag: "Root" })).toBe(false)
		expect(matches(leaf(1, 0))).toBe(false)
		expect(
			matches.admitsWithoutPayload({
				id: "leaf-1",
				tag: "Leaf",
				occurredAt: 0,
				ancestors: [],
			})
		).toBe(true)
	})

	it("matches a filter's ids per filter; empty ids match nothing", () => {
		const leafId = (id: string) => id as EventIdBrand<"Leaf">
		const matches = filterMatcher([
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 1] },
				ids: [leafId("leaf-a")],
			}),
			makeLineageEventFilter(registry, "Leaf", { payload: { "==": [{ var: "n" }, 2] } }),
		])
		expect(matches(leaf(1, 0, [rootId], "leaf-a"))).toBe(true)
		expect(matches(leaf(1, 0, [rootId], "leaf-b"))).toBe(false)
		// The second filter names no ids: any id, its own predicate.
		expect(matches(leaf(2, 0, [rootId], "leaf-b"))).toBe(true)
		const none = filterMatcher([makeLineageEventFilter(registry, "Leaf", { ids: [] })])
		expect(none(leaf(1, 0))).toBe(false)
		expect(none.admitsWithoutPayload(leaf(1, 0))).toBe(false)
	})
})
