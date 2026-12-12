// The registry of `src/Company.ts`, written with `Registry.define`, is the registry the `.add` chain built before
// it (PR101): the same fingerprint, so the same tags, revisions and backlinks, and the same identity modes, so the
// same event ids (`day.test.ts` pins the day's).
import { Schema as S } from "effect"
import { EventRegistry, Registry } from "graph-eventstore"
import { describe, expect, it } from "vitest"

import { CaseReason, company } from "../src/Company.ts"

/** `src/Company.ts`'s registry as it was written before `Registry.define`. */
const chained = new EventRegistry()
	.add("DepotOpened", {
		identity: { key: ["name"] },
		domain: "Org",
		payload: S.Struct({ name: S.String, city: S.String }),
		backlinks: {},
	})
	.add("CourierOnboarded", {
		identity: { key: ["name"] },
		domain: "Org",
		payload: S.Struct({ name: S.String }),
		backlinks: { depot: "DepotOpened" },
	})
	.add("PackageRegistered", {
		identity: { key: ["ref"] },
		domain: "Shipping",
		payload: S.Struct({ ref: S.String }),
		backlinks: {},
	})
	.add("PackageAssigned", {
		identity: { key: ["package", "courier"] },
		domain: "Shipping",
		payload: S.Struct({}),
		backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
	})
	.add("ShiftStarted", {
		identity: { key: ["courier", "day"] },
		domain: "Shipping",
		payload: S.Struct({ day: S.String, everySeconds: S.Int }),
		backlinks: { courier: "CourierOnboarded" },
	})
	.add("PackageScanned", {
		identity: { key: ["assignment", "shift", "at"] },
		domain: "Shipping",
		payload: S.Struct({ at: S.String, by: S.String }),
		backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
	})
	.add("CaseOpened", {
		identity: { key: ["about", "reason"] },
		domain: "Cases",
		payload: S.Struct({ reason: CaseReason }),
		backlinks: { about: "PackageScanned" },
	})
	.add("CaseResolved", {
		identity: { key: ["case"] },
		domain: "Cases",
		payload: S.Struct({ outcome: S.String }),
		backlinks: { case: "CaseOpened" },
	})
	.seal()

describe("the company's registry", () => {
	it("has the fingerprint the .add chain gave it", () => {
		expect(Registry.fingerprint(company)).toBe(Registry.fingerprint(chained))
	})

	it("has the chain's domains and identity modes, tag by tag", () => {
		expect(Object.keys(company.events).sort()).toEqual(Object.keys(chained.events).sort())
		for (const [tag, definition] of Object.entries(chained.events)) {
			const next = (company.events as Record<string, { readonly domain?: string; readonly identity?: unknown }>)[tag]!
			expect(next.domain).toBe(definition.domain)
			expect(next.identity).toEqual(definition.identity)
		}
	})
})
