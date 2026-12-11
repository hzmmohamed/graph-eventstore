import { Effect, Option, Schema as S } from "effect"
import { describe, expect, it } from "vitest"
import { EventRegistry } from "../EventRegistry.js"
import * as Registry from "../Registry.js"

const noMigrate = () => Effect.succeed(Option.none())

// Two roots and a child of both: "A" and "B" may be registered in either order.
const abFirst = () =>
	new EventRegistry()
		.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
		.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
		.add("C", { payload: S.Struct({}), identity: { key: ["a"] }, backlinks: { a: "A", either: ["A", "B"] } })

const baFirst = () =>
	new EventRegistry()
		.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
		.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
		.add("C", { payload: S.Struct({}), identity: { key: ["a"] }, backlinks: { either: ["B", "A"], a: "A" } })

describe("Registry.fingerprint", () => {
	const base = Registry.fingerprint(abFirst().seal())

	it("is a multibase string, the same for a registry and its sealed form", () => {
		expect(base).toMatch(/^b[a-z2-7]+$/)
		expect(Registry.fingerprint(abFirst())).toBe(base)
	})

	it("does not depend on the order tags and backlink keys were registered in", () => {
		expect(Registry.fingerprint(baFirst().seal())).toBe(base)
	})

	it("ignores the domain, the description and commutativity rules", () => {
		const labelled = new EventRegistry()
			.add("A", { domain: "Left", description: "a", payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
			.add("B", { domain: "Right", payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
			.add("C", { payload: S.Struct({}), identity: { key: ["a"] }, backlinks: { a: "A", either: ["A", "B"] } })
			.addRules("C", [{ pathA: ["a"], pathB: ["either"] }])
		expect(Registry.fingerprint(labelled)).toBe(base)
	})

	it("changes with a payload revision", () => {
		const revised = abFirst().revisePayload("A", {
			payload: S.Struct({ a: S.String, n: S.Number }),
			upcast: (old) => ({ ...old, n: 0 }),
		})
		expect(revised.events.A.revision).toBe(1)
		expect(Registry.fingerprint(revised)).not.toBe(base)
	})

	it("changes with a backlink", () => {
		const added = abFirst().addBacklink("B", { key: "a", target: "A", migrate: noMigrate })
		expect(Registry.fingerprint(added)).not.toBe(base)
		// Required or optional, single or union: each is a different backlink.
		const required = new EventRegistry()
			.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
			.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
			.add("C", { payload: S.Struct({}), identity: { key: ["a"] }, backlinks: { a: ["A"], either: ["A", "B"] } })
		expect(Registry.fingerprint(required)).not.toBe(base)
		const optional = new EventRegistry()
			.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
			.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
			.add("C", { payload: S.Struct({}), identity: { key: ["either"] }, backlinks: (opt) => ({ a: opt("A"), either: ["A", "B"] as const }) })
		expect(Registry.fingerprint(optional)).not.toBe(base)
	})

	it("changes with a deprecation and its successors, not its reason", () => {
		const deprecated = abFirst().deprecate("C", { reason: "gone" })
		expect(Registry.fingerprint(deprecated)).not.toBe(base)
		expect(Registry.fingerprint(abFirst().deprecate("C", { reason: "other words" }))).toBe(
			Registry.fingerprint(deprecated)
		)
		expect(Registry.fingerprint(abFirst().deprecate("B", { reason: "gone", supersededBy: ["A"] }))).not.toBe(
			Registry.fingerprint(abFirst().deprecate("B", { reason: "gone" }))
		)
	})

	it("changes with a tag added", () => {
		const more = abFirst().add("D", { payload: S.Struct({}), backlinks: {} })
		expect(Registry.fingerprint(more)).not.toBe(base)
	})
})

describe("domain", () => {
	it("is an optional label kept on the definition", () => {
		const reg = new EventRegistry()
			.add("A", { domain: "HR", payload: S.Struct({}), backlinks: {}, identity: "occurrence" })
			.add("B", { payload: S.Struct({}), backlinks: {}, identity: "occurrence" })
		expect(reg.events.A.domain).toBe("HR")
		expect(reg.events.B.domain).toBeUndefined()
		expect(reg.seal().events.A.domain).toBe("HR")
	})

	it("starts every tag at revision 0", () => {
		expect(abFirst().events.C.revision).toBe(0)
	})
})

describe("Registry.describe", () => {
	it("is the data the fingerprint hashes, plain JSON", () => {
		const description = Registry.describe(abFirst().seal())
		expect(description.C).toEqual({
			revision: 0,
			backlinks: {
				a: { targets: ["A"], union: false, required: true },
				either: { targets: ["A", "B"], union: true, required: true },
			},
			deprecation: null,
		})
		expect(JSON.parse(JSON.stringify(description))).toEqual(description)
		expect(Registry.describe(baFirst().seal())).toEqual(description)
	})
})

describe("Registry.evolution", () => {
	const base = Registry.describe(abFirst().seal())
	const tags = (next: Registry.RegistryDescription) => Registry.evolution(base, next).map((i) => i._tag)

	it("accepts the same registry, an added tag, a revision, an added backlink and a deprecation", () => {
		expect(Registry.evolution(base, base)).toEqual([])
		expect(tags(Registry.describe(abFirst().add("D", { payload: S.Struct({}), backlinks: {} })))).toEqual([])
		expect(
			tags(
				Registry.describe(
					abFirst().revisePayload("A", { payload: S.Struct({ a: S.String, n: S.Number }), upcast: (old) => ({ ...old, n: 0 }) })
				)
			)
		).toEqual([])
		expect(tags(Registry.describe(abFirst().addBacklink("B", { key: "a", target: "A", migrate: noMigrate })))).toEqual([])
		expect(tags(Registry.describe(abFirst().deprecate("C", { reason: "gone" })))).toEqual([])
	})

	it("refuses a removed tag, a lowered revision, a removed backlink and a removed target", () => {
		const withoutC = new EventRegistry()
			.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
			.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
		expect(Registry.evolution(base, Registry.describe(withoutC))).toMatchObject([{ _tag: "TagRemoved", tag: "C" }])

		const revised = Registry.describe(
			abFirst().revisePayload("A", { payload: S.Struct({ a: S.String, n: S.Number }), upcast: (old) => ({ ...old, n: 0 }) })
		)
		const [lowered] = Registry.evolution(revised, base)
		expect(lowered).toMatchObject({ _tag: "RevisionLowered", tag: "A", from: 1, to: 0 })
		expect(lowered!.message).toContain("revision 0, below the deployed 1")

		const narrower = new EventRegistry()
			.add("A", { payload: S.Struct({ a: S.String }), backlinks: {}, identity: { key: ["a"] } })
			.add("B", { payload: S.Struct({ b: S.String }), backlinks: {}, identity: { key: ["b"] } })
			.add("C", { payload: S.Struct({}), identity: { key: ["either"] }, backlinks: { either: ["A"] } })
		expect(Registry.evolution(base, Registry.describe(narrower))).toMatchObject([
			{ _tag: "BacklinkRemoved", tag: "C", key: "a" },
			{ _tag: "BacklinkTargetRemoved", tag: "C", key: "either", target: "B" },
		])
	})
})
