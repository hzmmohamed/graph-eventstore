/**
 * `Registry.define` (AE02, DR-65, DR-66): the registry as one literal grouped
 * by domain. It builds the registry the internal `.add` chain builds (the same
 * fingerprint, the same identity modes, so the same ids), refuses a backlink
 * cycle and a payload field that shares a backlink's name when it runs, and
 * carries evolution as methods on its result. The mistakes the type refuses
 * are in `RegistryDefine.test.types.ts`.
 */
import { Effect, Option, Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import { PersonalCommitmentSchema } from "../EventHash.js"
import { EventRegistry, type SealedEventRegistry } from "../EventRegistry.js"
import * as Registry from "../Registry.js"

const noMigrate = () => Effect.succeed(Option.none())
/** A registry's definitions with the bookkeeping fields (`commutes`, `deprecation`) its per-tag type leaves out. */
const read = (registry: SealedEventRegistry) => registry.events

// The shipping company of `examples/company/src/Company.ts`, both ways: the chain as the example wrote it before
// `Registry.define` (the internal builder `define` adds through, exported by no entry point since PR102), and the
// literal it is written as now.
const CaseReason = S.Literals(["LATE", "DAMAGED", "LOST"])
const chained = () =>
	new EventRegistry()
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

const defined = () =>
	Registry.define({
		// Cases first: `define` adds parents first whatever the literal's order.
		Cases: {
			CaseResolved: { payload: { outcome: S.String }, backlinks: { case: "CaseOpened" }, oneFactPer: ["case"] },
			CaseOpened: { payload: { reason: CaseReason }, backlinks: { about: "PackageScanned" }, oneFactPer: ["about", "reason"] },
		},
		Org: {
			DepotOpened: { payload: { name: S.String, city: S.String }, oneFactPer: ["name"] },
			CourierOnboarded: { payload: { name: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["name"] },
		},
		Shipping: {
			PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
			PackageAssigned: {
				payload: {},
				backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
				oneFactPer: ["package", "courier"],
			},
			ShiftStarted: { payload: { day: S.String, everySeconds: S.Int }, backlinks: { courier: "CourierOnboarded" }, oneFactPer: ["courier", "day"] },
			PackageScanned: {
				payload: { at: S.String, by: S.String },
				backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
				oneFactPer: ["assignment", "shift", "at"],
			},
		},
	})

/** The chain's fingerprint, which `examples/company/test/registry.test.ts` pins for the example's own registry. */
const companyFingerprint = "bciqjnpxvcsoiecbk77m3nqghux5o6rpkluqebrxjy2kdos7c6oquhca"

describe("Registry.define", () => {
	it("builds the example company's registry as the chain built it: the same fingerprint, domains and identity modes", () => {
		const today = chained()
		const next = defined()
		expect(Registry.fingerprint(next)).toBe(Registry.fingerprint(today))
		expect(Registry.fingerprint(today)).toBe(companyFingerprint)
		for (const tag of Object.keys(today.events) as Array<keyof typeof today.events>) {
			expect(next.events[tag].identity).toEqual(today.events[tag].identity)
			expect(next.events[tag].domain).toBe(today.events[tag].domain)
			expect(next.events[tag].backlinks).toEqual(today.events[tag].backlinks)
			expect(Object.keys(next.events[tag].currentPayload.fields)).toEqual(Object.keys(today.events[tag].currentPayload.fields))
		}
	})

	it("records each tag's domain, and its description (the tag by default)", () => {
		const registry = Registry.define({
			Org: {
				DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				DepotClosed: {
					description: "a depot closes for good",
					payload: {},
					backlinks: { depot: "DepotOpened" },
					oneFactPer: ["depot"],
				},
			},
		})
		expect(registry.events.DepotOpened.domain).toBe("Org")
		expect(registry.events.DepotOpened.description).toBe("DepotOpened")
		expect(registry.events.DepotClosed.description).toBe("a depot closes for good")
		expect(registry.events.DepotOpened.revision).toBe(0)
	})

	it("maps oneFactPer onto the identity modes", () => {
		const registry = Registry.define({
			Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
			Counts: {
				Counted: { payload: { count: S.Number }, oneFactPer: "occurrence" },
				Noted: { payload: { text: S.String }, backlinks: { by: "AccountOpened" }, actor: ["by"], oneFactPer: "content" },
				Rode: {
					payload: { name: PersonalCommitmentSchema },
					backlinks: { by: "AccountOpened" },
					actor: ["by"],
					oneFactPer: "content-per-run",
				},
			},
		})
		expect(registry.events.AccountOpened.identity).toEqual({ key: ["email"] })
		expect(registry.events.Counted.identity).toBe("occurrence")
		// An occurrence tag's payload declares `$nonce`, as with the chain.
		expect(Object.keys(registry.events.Counted.currentPayload.fields)).toContain("$nonce")
		expect(registry.events.Noted.identity).toBe("content")
		expect(registry.events.Noted.actorBacklinks).toEqual(["by"])
		expect(registry.events.Rode.identity).toBe("content-per-run")
	})

	it("takes optional backlinks and unions", () => {
		const registry = Registry.define({
			Org: {
				DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				HubOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
				CourierOnboarded: {
					payload: { name: S.String },
					backlinks: {
						base: ["DepotOpened", "HubOpened"],
						hub: Registry.optional("HubOpened"),
						transferFrom: Registry.optional(["DepotOpened", "HubOpened"]),
					},
					oneFactPer: ["name"],
				},
			},
		})
		expect(Registry.describe(registry).CourierOnboarded!.backlinks).toEqual({
			base: { targets: ["DepotOpened", "HubOpened"], union: true, required: true },
			hub: { targets: ["HubOpened"], union: false, required: false },
			transferFrom: { targets: ["DepotOpened", "HubOpened"], union: true, required: false },
		})
	})

	it("refuses a backlink cycle, naming it", () => {
		expect(() =>
			Registry.define({
				Org: {
					A: { payload: {}, backlinks: { b: "B" }, oneFactPer: "occurrence" },
					B: { payload: {}, backlinks: { c: "C" }, oneFactPer: "occurrence" },
					C: { payload: {}, backlinks: { a: "A" }, oneFactPer: "occurrence" },
				},
			})
		).toThrow("Registry.define: backlink cycle A → B → C → A")
		expect(() => Registry.define({ Org: { A: { payload: {}, backlinks: { self: "A" }, oneFactPer: "occurrence" } } })).toThrow(
			"Registry.define: backlink cycle A → A"
		)
	})

	it("refuses a tag whose payload field and backlink share a name (DR-67)", () => {
		expect(() =>
			Registry.define({
				Org: {
					DepotOpened: { payload: { name: S.String }, oneFactPer: ["name"] },
					CourierOnboarded: { payload: { depot: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["depot"] },
				},
			})
		).toThrow(`Registry.define: "CourierOnboarded" has a payload field and a backlink both named "depot"`)
	})

	it("refuses a tag defined in two domains, and a backlink to no tag, when the type is bypassed", () => {
		const twice: any = { Org: { A: { payload: {}, oneFactPer: "occurrence" } }, Other: { A: { payload: {}, oneFactPer: "occurrence" } } }
		expect(() => Registry.define(twice)).toThrow(`Registry.define: "A" is defined in "Org" and in "Other"`)
		const dangling: any = { Org: { A: { payload: {}, backlinks: { b: "B" }, oneFactPer: "occurrence" } } }
		expect(() => Registry.define(dangling)).toThrow(`Registry.define: "A" backlinks "B", which no domain defines`)
	})

	it("refuses a personal field under plain content", () => {
		expect(() =>
			Registry.define({
				Identity: { AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] } },
				Rides: {
					RiderRegistered: {
						payload: { name: PersonalCommitmentSchema },
						backlinks: { by: "AccountOpened" },
						actor: ["by"],
						oneFactPer: "content",
					},
				},
			})
		).toThrow(/"RiderRegistered" has a personal field/)
	})

	it("returns a frozen, sealed registry with no seal or add", () => {
		const registry = defined() as unknown as Record<string, unknown>
		expect(Object.isFrozen(registry)).toBe(true)
		expect(Object.isFrozen(registry.events)).toBe(true)
		expect(registry.seal).toBeUndefined()
		expect(registry.add).toBeUndefined()
	})

	describe("evolution on the result", () => {
		it("revises a payload, adds a backlink, deprecates, and leaves the registry it was called on as it was", () => {
			const base = defined()
			const evolved = base
				.revisePayload("PackageRegistered", {
					payload: S.Struct({ ref: S.String, weight: S.Number }),
					upcast: (old) => ({ ...old, weight: 0 }),
				})
				.addBacklink("PackageRegistered", { key: "depot", target: "DepotOpened", migrate: noMigrate })
				.addRules("PackageAssigned", (path, rule) => [rule(path.courier, path.courier)])
				.deprecate("DepotOpened", { reason: "depots became hubs" })
			expect(evolved.events.PackageRegistered.revision).toBe(1)
			expect(Registry.describe(evolved).PackageRegistered!.backlinks.depot).toEqual({
				targets: ["DepotOpened"],
				union: false,
				required: false,
			})
			expect(read(evolved).PackageAssigned!.commutes).toHaveLength(1)
			expect(read(evolved).DepotOpened!.deprecation).toEqual({ reason: "depots became hubs", supersededBy: [] })
			expect(Registry.evolution(Registry.describe(base), Registry.describe(evolved))).toEqual([])
			expect(base.events.PackageRegistered.revision).toBe(0)
			expect(read(base).DepotOpened!.deprecation).toBeUndefined()
		})

		it("adds a backlink to a tag `define` happened to add later, and refuses one that closes a cycle", () => {
			// PackageRegistered and DepotOpened are both roots: either may come first in the built order.
			const base = defined()
			expect(() => base.addBacklink("DepotOpened", { key: "first", target: "PackageRegistered", migrate: noMigrate })).not.toThrow()
			expect(() => base.addBacklink("PackageRegistered", { key: "first", target: "DepotOpened", migrate: noMigrate })).not.toThrow()
			expect(() => base.addBacklink("DepotOpened", { key: "back", target: "CourierOnboarded", migrate: noMigrate })).toThrow(
				`"DepotOpened" cannot backlink to "CourierOnboarded": backlink cycle DepotOpened → CourierOnboarded → DepotOpened`
			)
		})
	})
})
