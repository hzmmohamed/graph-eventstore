import { describe, expect, it } from "vitest"
import { DateTime, Schema as S } from "effect"
import { JsonLogicError } from "json-logic-effect"

import { EventRegistry } from "../EventRegistry.js"
import { and, or, tag } from "../Filter.js"
import { filterMatcher, PredicateEvaluationError, windowContains } from "../FilterMatch.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { MatchableEvent } from "../FilterMatch.js"
import type { FilterExpr } from "../LineageEventFilter.js"

const Named = S.Struct({ name: S.String })

const registry = new EventRegistry()
	.add("Root", { domain: "Test", payload: S.Struct({}), backlinks: {} })
	.add("Leaf", {
		domain: "Test",
		payload: S.Struct({ n: S.Number }),
		backlinks: { root: "Root" },
	})
	.add("Note", { domain: "Test", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("Account", { domain: "Test", payload: Named, backlinks: {} })
	// An account reaches a shift two ways: as its courier and as its actor.
	.add("Shift", {
		domain: "Test",
		payload: Named,
		backlinks: { courier: "Account", actor: "Account" },
	})
	.add("Handover", { domain: "Test", payload: Named, backlinks: { shift: "Shift" } })

type Reg = typeof registry

const at = (ms: number) => DateTime.makeUnsafe(ms)
const root1 = "root-1" as EventIdBrand<"Root">
const root2 = "root-2" as EventIdBrand<"Root">
const alice = "alice" as EventIdBrand<"Account">
const bob = "bob" as EventIdBrand<"Account">

const leaf = (
	n: number,
	occurredAt: number,
	ancestors: ReadonlyArray<string> = [root1],
	id = `leaf-${n}`
): MatchableEvent => ({ id, tag: "Leaf", occurredAt, payload: { n }, ancestors })

const note = (n: number): MatchableEvent => ({
	id: `note-${n}`,
	tag: "Note",
	occurredAt: 0,
	payload: { n },
	ancestors: [],
})

/** A shift whose courier is `courier` and actor `actor`, with its stored backlink paths. */
const shift = (courier: string, actor: string): MatchableEvent => ({
	id: `shift-${courier}-${actor}`,
	tag: "Shift",
	occurredAt: 0,
	payload: { name: "s" },
	ancestors: [courier, actor],
	backlinkPaths: { courier: { _id: courier }, actor: { _id: actor } },
})

const leafWith = (options: Parameters<typeof makeLineageEventFilter<Reg, "Leaf">>[2]) =>
	makeLineageEventFilter(registry, "Leaf", options)
const n = (value: number) => ({ "==": [{ var: "n" }, value] }) as never

describe("windowContains", () => {
	it("is half-open and treats a missing end as open", () => {
		const inWindow = windowContains({ from: at(10), to: at(20) })
		expect([9, 10, 19, 20].map(inWindow)).toEqual([false, true, true, false])
		expect(windowContains(undefined)(-1e15)).toBe(true)
		expect(windowContains({ from: at(10) })(1e15)).toBe(true)
	})
})

describe("filterMatcher: the reference semantics (contract rule 3)", () => {
	const byLineage = or(
		leafWith({ tracesTo: { Root: [root1] } }),
		leafWith({ tracesTo: { Root: [root2] } })
	)
	const byPredicate = or(
		leafWith({ payload: n(1) }),
		makeLineageEventFilter(registry, "Note", { payload: n(2) })
	)
	const both = and(leafWith({ tracesTo: { Root: [root1] } }), leafWith({ payload: n(1) }))
	const leafIdA = ["leaf-a" as EventIdBrand<"Leaf">]

	const cases: ReadonlyArray<
		readonly [name: string, expr: FilterExpr<Reg>, event: MatchableEvent, expected: boolean]
	> = [
		// Two leaves with different tracesTo: their union, lineage never pooled.
		["or, different tracesTo: the first leaf's lineage", byLineage, leaf(1, 0, [root1]), true],
		["or, different tracesTo: the second leaf's lineage", byLineage, leaf(1, 0, [root2]), true],
		["or, different tracesTo: neither lineage", byLineage, leaf(1, 0, ["root-3"]), false],
		// Two leaves with different predicates, over different tags.
		["or, different predicates: the first leaf's", byPredicate, leaf(1, 0), true],
		["or, different predicates: the second leaf's", byPredicate, note(2), true],
		["or, different predicates: never another leaf's on this tag", byPredicate, note(1), false],
		[
			"or: each leaf's window goes with its own predicate",
			or(
				leafWith({ payload: n(1), occurredAt: { from: at(0), to: at(100) } }),
				leafWith({ payload: n(2), occurredAt: { from: at(100), to: at(200) } })
			),
			leaf(1, 150),
			false,
		],
		// `and` of two leaves: both hold.
		["and: lineage and predicate both hold", both, leaf(1, 0, [root1]), true],
		["and: the predicate fails", both, leaf(2, 0, [root1]), false],
		["and: the lineage fails", both, leaf(1, 0, [root2]), false],
		[
			"and of leaves on different tags matches nothing",
			and(leafWith({}), makeLineageEventFilter(registry, "Note", {})),
			leaf(1, 0),
			false,
		],
		// Within one leaf, several ids under one key mean all of them.
		[
			"several ids under one key: all present",
			leafWith({ tracesTo: { Root: [root1, root2] } }),
			leaf(1, 0, [root1, root2]),
			true,
		],
		[
			"several ids under one key: one missing",
			leafWith({ tracesTo: { Root: [root1, root2] } }),
			leaf(1, 0, [root1]),
			false,
		],
		// Role paths (DR-06).
		[
			"a role path: the ancestor through that path",
			makeLineageEventFilter(registry, "Shift", {
				tracesTo: { Account: { ids: [alice], via: "courier" } },
			}),
			shift("alice", "bob"),
			true,
		],
		[
			"a role path: the ancestor only through another path",
			makeLineageEventFilter(registry, "Shift", {
				tracesTo: { Account: { ids: [bob], via: "courier" } },
			}),
			shift("alice", "bob"),
			false,
		],
		[
			"a two-step role path",
			makeLineageEventFilter(registry, "Handover", {
				tracesTo: { Account: { ids: [alice], via: "shift.courier" } },
			}),
			{
				id: "handover-1",
				tag: "Handover",
				occurredAt: 0,
				payload: { name: "h" },
				ancestors: ["shift-1", "alice", "bob"],
				backlinkPaths: {
					shift: { _id: "shift-1", courier: { _id: "alice" }, actor: { _id: "bob" } },
				},
			},
			true,
		],
		[
			"a role path where the store keeps no paths: path-free (a superset)",
			makeLineageEventFilter(registry, "Shift", {
				tracesTo: { Account: { ids: [bob], via: "courier" } },
			}),
			{ ...shift("alice", "bob"), backlinkPaths: undefined },
			true,
		],
		// anyRole: path-free, written out.
		[
			"anyRole: the ancestor through any path",
			makeLineageEventFilter(registry, "Shift", {
				tracesTo: { Account: { ids: [bob], anyRole: true } },
			}),
			shift("alice", "bob"),
			true,
		],
		[
			"anyRole: not an ancestor at all",
			makeLineageEventFilter(registry, "Shift", {
				tracesTo: { Account: { ids: ["carol" as EventIdBrand<"Account">], anyRole: true } },
			}),
			shift("alice", "bob"),
			false,
		],
		// ids, per leaf.
		[
			"ids are the leaf's own: another leaf without ids takes any id",
			or(leafWith({ payload: n(1), ids: leafIdA }), leafWith({ payload: n(2) })),
			leaf(2, 0, [root1], "leaf-b"),
			true,
		],
		[
			"ids are the leaf's own: an id it does not name",
			or(leafWith({ payload: n(1), ids: leafIdA }), leafWith({ payload: n(2) })),
			leaf(1, 0, [root1], "leaf-b"),
			false,
		],
		["empty ids match nothing", leafWith({ ids: [] }), leaf(1, 0), false],
		// Several tags in one leaf: any of them, the same narrowing.
		["tag(A, B): the first tag", tag(registry, ["Leaf", "Note"]), leaf(1, 0), true],
		["tag(A, B): the second tag", tag(registry, ["Leaf", "Note"]), note(1), true],
		["or of nothing matches nothing", or(), leaf(1, 0), false],
	]

	it.each(cases)("%s", (_name, expr, event, expected) => {
		expect(filterMatcher(expr)(event)).toBe(expected)
	})

	it("a predicate that throws is a failure, not a non-match", () => {
		// `nonsense` is not an operator: json-logic throws. Built past
		// `makeLineageEventFilter`, which refuses it (below), as a predicate
		// decoded from the wire would be.
		const matches = filterMatcher({ ...leafWith({}), payloadPredicate: { nonsense: [1] } as never })
		expect(() => matches(leaf(1, 0))).toThrow(PredicateEvaluationError)
	})

	it("an operator outside the compilers' set is refused when the filter is built (T25)", () => {
		expect(() => leafWith({ payload: { nonsense: [1] } as never })).toThrow(JsonLogicError)
		expect(() => leafWith({ payload: { "<": [{ var: "n" }, 1, 3] } as never })).toThrow(
			JsonLogicError
		)
		expect(() => leafWith({ payload: { "!!": { var: "n" } } as never })).toThrow(
			/Unsupported JSON Logic operator '!!'/
		)
		expect(leafWith({ payload: n(1) }).payloadPredicate).toEqual({ "==": [{ var: "n" }, 1] })
	})

	it("an operator outside the set is a type error in a typed predicate", () => {
		// @ts-expect-error: `+` is not an operator the SQL compilers accept
		expect(() => leafWith({ payload: { "+": [{ var: "n" }, 1] } })).toThrow(JsonLogicError)
		// @ts-expect-error: the left side of a comparison is a field
		expect(() => leafWith({ payload: { "==": [1, { var: "n" }] } })).toThrow(JsonLogicError)
		expect(leafWith({ payload: { ">=": [{ var: "n" }, 1] } }).eventTag).toBe("Leaf")
	})

	it("admitsWithoutPayload takes every predicate as true", () => {
		const matches = filterMatcher(or(leafWith({ payload: n(9) }), leafWith({ ids: [] })))
		expect(matches(leaf(1, 0))).toBe(false)
		expect(matches.admitsWithoutPayload(leaf(1, 0))).toBe(true)
		expect(matches.admitsWithoutPayload({ ...leaf(1, 0), tag: "Root" })).toBe(false)
	})
})

describe("makeLineageEventFilter: role paths (DR-06)", () => {
	it("refuses path-free lineage to a target reachable by more than one path", () => {
		expect(() =>
			makeLineageEventFilter(registry, "Shift", { tracesTo: { Account: [alice] } })
		).toThrow(/more than one backlink path/)
	})

	it("takes path-free lineage to a target reachable by one path", () => {
		expect(() => leafWith({ tracesTo: { Root: [root1] } })).not.toThrow()
	})

	it("refuses a role path that does not lead to the key's tag", () => {
		expect(() =>
			makeLineageEventFilter(registry, "Handover", {
				tracesTo: { Account: { ids: [alice], via: "shift" } },
			})
		).toThrow(/does not lead to Account/)
	})
})
