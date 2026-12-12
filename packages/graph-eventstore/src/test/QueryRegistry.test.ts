// Q05 at run time: `add` returns a new registry and leaves the one it was
// called on unchanged; a duplicate name is a construction error. The types
// are in QueryRegistry.test.types.ts.
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import { queryKit } from "../Query.js"
import * as QueryRegistry from "../QueryRegistry.js"
import { libraryRegistry } from "./libraryFixture.js"

const { Query, Filter } = queryKit(libraryRegistry)

const Titles = Query.make("Titles", {
	description: "The Titles query.",
	params: {},
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

const Loans = Query.make("Loans", {
	description: "The Loans query.",
	params: {},
	sources: () => Filter.tag("BookLoaned"),
	fold: (f) => f.count(),
})

describe("QueryRegistry (Q05)", () => {
	it("add returns a new registry; the one it was called on is unchanged", () => {
		const empty = QueryRegistry.make(libraryRegistry)
		const one = empty.add(Titles)
		const two = one.add(Loans)
		expect(one).not.toBe(empty)
		expect(Object.keys(empty.queries)).toEqual([])
		expect(Object.keys(one.queries)).toEqual(["Titles"])
		expect(Object.keys(two.queries)).toEqual(["Titles", "Loans"])
		expect(two.queries.Titles).toBe(Titles)
		expect(two.queries.Loans).toBe(Loans)
		expect(two.eventRegistry).toBe(libraryRegistry)
		expect(Object.isFrozen(two.queries)).toBe(true)
	})

	it("a duplicate name is a construction error", () => {
		const one = QueryRegistry.make(libraryRegistry).add(Titles)
		const again = Query.make("Titles", {
			description: "The Titles query.",
			params: {},
			sources: () => Filter.tag("BookAdded"),
			fold: (f) => f.count(),
		})
		// @ts-expect-error -- "Titles" is already registered
		expect(() => one.add(again)).toThrow('Query "Titles" is already in this query registry.')
	})
})
