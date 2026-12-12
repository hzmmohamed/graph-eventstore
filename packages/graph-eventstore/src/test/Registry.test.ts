import { Effect, Option, Schema as S } from "effect"
import { describe, expect, it } from "vitest"

import * as Registry from "../Registry.js"

const noMigrate = () => Effect.succeed(Option.none())

// Two roots and a child of both: "A" and "B" may be registered in either order.
const ab = {
	A: { payload: { a: S.String }, oneFactPer: ["a"] },
	B: { payload: { b: S.String }, oneFactPer: ["b"] },
	C: { payload: {}, backlinks: { a: "A", either: ["A", "B"] }, oneFactPer: ["a"] },
} as const
const abFirst = () => Registry.define({ Test: ab })
/** `abFirst` with one more tag. */
const withD = () => Registry.define({ Test: { ...ab, D: { payload: {}, oneFactPer: "occurrence" } } })

const baFirst = () =>
	Registry.define({
		Test: {
			B: { payload: { b: S.String }, oneFactPer: ["b"] },
			A: { payload: { a: S.String }, oneFactPer: ["a"] },
			C: { payload: {}, backlinks: { either: ["B", "A"], a: "A" }, oneFactPer: ["a"] },
		},
	})

describe("Registry.fingerprint", () => {
	const base = Registry.fingerprint(abFirst())

	it("is a multibase string, the same for a registry and a plain `{ events }` view of it", () => {
		expect(base).toMatch(/^b[a-z2-7]+$/)
		expect(Registry.fingerprint({ events: abFirst().events })).toBe(base)
	})

	it("does not depend on the order tags and backlink keys were registered in", () => {
		expect(Registry.fingerprint(baFirst())).toBe(base)
	})

	it("ignores the domain, the description and commutativity rules", () => {
		const labelled = Registry.define({
			Left: {
				A: { payload: { a: S.String }, oneFactPer: ["a"], description: "a" },
			},
			Right: {
				B: { payload: { b: S.String }, oneFactPer: ["b"] },
			},
			Test: {
				C: { payload: {}, backlinks: { a: "A", either: ["A", "B"] }, oneFactPer: ["a"] },
			},
		})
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
		const required = Registry.define({
			Test: {
				A: { payload: { a: S.String }, oneFactPer: ["a"] },
				B: { payload: { b: S.String }, oneFactPer: ["b"] },
				C: { payload: {}, backlinks: { a: ["A"], either: ["A", "B"] }, oneFactPer: ["a"] },
			},
		})
		expect(Registry.fingerprint(required)).not.toBe(base)
		const optional = Registry.define({
			Test: {
				A: { payload: { a: S.String }, oneFactPer: ["a"] },
				B: { payload: { b: S.String }, oneFactPer: ["b"] },
				C: { payload: {}, backlinks: { a: Registry.optional("A"), either: ["A", "B"] as const }, oneFactPer: ["either"] },
			},
		})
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
		expect(Registry.fingerprint(withD())).not.toBe(base)
	})
})

describe("domain", () => {
	it("is the domain the tag is defined in, kept on the definition", () => {
		const reg = Registry.define({
			HR: {
				A: { payload: {}, oneFactPer: "occurrence" },
			},
			Test: {
				B: { payload: {}, oneFactPer: "occurrence" },
			},
		})
		expect(reg.events.A.domain).toBe("HR")
		expect(reg.events.B.domain).toBe("Test")
	})

	it("starts every tag at revision 0", () => {
		expect(abFirst().events.C.revision).toBe(0)
	})
})

describe("Registry.describe", () => {
	it("is the data the fingerprint hashes, plain JSON", () => {
		const description = Registry.describe(abFirst())
		expect(description.C).toEqual({
			revision: 0,
			backlinks: {
				a: { targets: ["A"], union: false, required: true },
				either: { targets: ["A", "B"], union: true, required: true },
			},
			deprecation: null,
		})
		expect(JSON.parse(JSON.stringify(description))).toEqual(description)
		expect(Registry.describe(baFirst())).toEqual(description)
	})
})

describe("Registry.evolution", () => {
	const base = Registry.describe(abFirst())
	const tags = (next: Registry.RegistryDescription) => Registry.evolution(base, next).map((i) => i._tag)

	it("accepts the same registry, an added tag, a revision, an added backlink and a deprecation", () => {
		expect(Registry.evolution(base, base)).toEqual([])
		expect(tags(Registry.describe(withD()))).toEqual([])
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
		const withoutC = Registry.define({
			Test: {
				A: { payload: { a: S.String }, oneFactPer: ["a"] },
				B: { payload: { b: S.String }, oneFactPer: ["b"] },
			},
		})
		expect(Registry.evolution(base, Registry.describe(withoutC))).toMatchObject([{ _tag: "TagRemoved", tag: "C" }])

		const revised = Registry.describe(
			abFirst().revisePayload("A", { payload: S.Struct({ a: S.String, n: S.Number }), upcast: (old) => ({ ...old, n: 0 }) })
		)
		const [lowered] = Registry.evolution(revised, base)
		expect(lowered).toMatchObject({ _tag: "RevisionLowered", tag: "A", from: 1, to: 0 })
		expect(lowered!.message).toContain("revision 0, below the deployed 1")

		const narrower = Registry.define({
			Test: {
				A: { payload: { a: S.String }, oneFactPer: ["a"] },
				B: { payload: { b: S.String }, oneFactPer: ["b"] },
				C: { payload: {}, backlinks: { either: ["A"] }, oneFactPer: ["either"] },
			},
		})
		expect(Registry.evolution(base, Registry.describe(narrower))).toMatchObject([
			{ _tag: "BacklinkRemoved", tag: "C", key: "a" },
			{ _tag: "BacklinkTargetRemoved", tag: "C", key: "either", target: "B" },
		])
	})
})
