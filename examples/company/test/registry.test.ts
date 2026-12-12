// The registry of `src/Company.ts`, written with `Registry.define`, is the registry the `.add` chain built before
// it (PR101): the same fingerprint, so the same tags, revisions and backlinks; and the same identity modes, so the
// same event ids (`day.test.ts` pins the day's). The chain itself is built beside `define` in the core's
// `src/test/RegistryDefine.test.ts`.
import { Registry } from "graph-eventstore"
import { describe, expect, it } from "vitest"

import { company } from "../src/Company.ts"

/** `Registry.fingerprint` of the company's registry as the `.add` chain built it, before `Registry.define`. */
const chainedFingerprint = "bciqjnpxvcsoiecbk77m3nqghux5o6rpkluqebrxjy2kdos7c6oquhca"

/** Each tag's domain and identity mode as the chain declared them. */
const chained: Record<string, { readonly domain: string; readonly identity: { readonly key: ReadonlyArray<string> } }> = {
	DepotOpened: { domain: "Org", identity: { key: ["name"] } },
	CourierOnboarded: { domain: "Org", identity: { key: ["name"] } },
	PackageRegistered: { domain: "Shipping", identity: { key: ["ref"] } },
	PackageAssigned: { domain: "Shipping", identity: { key: ["package", "courier"] } },
	ShiftStarted: { domain: "Shipping", identity: { key: ["courier", "day"] } },
	PackageScanned: { domain: "Shipping", identity: { key: ["assignment", "shift", "at"] } },
	CaseOpened: { domain: "Cases", identity: { key: ["about", "reason"] } },
	CaseResolved: { domain: "Cases", identity: { key: ["case"] } },
}

describe("the company's registry", () => {
	it("has the fingerprint the .add chain gave it", () => {
		expect(Registry.fingerprint(company)).toBe(chainedFingerprint)
	})

	it("has the chain's domains and identity modes, tag by tag", () => {
		expect(Object.keys(company.events).sort()).toEqual(Object.keys(chained).sort())
		for (const [tag, definition] of Object.entries(chained)) {
			const next = (company.events as Record<string, { readonly domain?: string; readonly identity?: unknown }>)[tag]!
			expect(next.domain).toBe(definition.domain)
			expect(next.identity).toEqual(definition.identity)
		}
	})
})
