import { describe, expect, it } from "vitest"

import {
	ALIAS_DEFAULT_LENGTH,
	ALIAS_MAX_LENGTH,
	allocateAlias,
	displayAlias,
	isDisplayAlias,
} from "../DisplayAlias.js"

const VECTORS = [
	{
		id: "bciqmvf4bclfbxpok7lbddm42epoe3j4g574bi7cook4ya54fv7xeroy",
		a7: "pqsryyx",
		a8: "pqsryyxn",
		a15: "pqsryyxnpyoomnp",
	},
	{
		id: "bciqd4i7icyadswkkgoeu6zle4gytjc55piairvbmjlfxh3vo2woabhi",
		a7: "lxwlryt",
		a8: "lxwlrytz",
		a15: "lxwlrytzzwquqvp",
	},
	{
		id: "bciqab7566bjm7q3w4524x642xdtjv2jiz2vbdsiq3i4d5jrjdu5yhma",
		a7: "zkkolkz",
		a8: "zkkolkzu",
		a15: "zkkolkzuxnknwst",
	},
] as const

describe("displayAlias", () => {
	it("matches the reference vectors", () => {
		VECTORS.forEach((v) => {
			expect(displayAlias(v.id, 7)).toBe(v.a7)
			expect(displayAlias(v.id, 8)).toBe(v.a8)
			expect(displayAlias(v.id, 15)).toBe(v.a15)
		})
	})

	it("a shorter alias is always a prefix of a longer one", () => {
		VECTORS.forEach((v) => {
			const full = displayAlias(v.id, ALIAS_MAX_LENGTH)
			Array.from({ length: ALIAS_MAX_LENGTH }, (_, i) => i + 1).forEach((k) =>
				expect(full.startsWith(displayAlias(v.id, k))).toBe(true)
			)
		})
	})

	it("rejects lengths outside 1..15", () => {
		expect(() => displayAlias(VECTORS[0].id, 0)).toThrow()
		expect(() => displayAlias(VECTORS[0].id, 16)).toThrow()
	})

	it("tells an alias from a full id", () => {
		expect(ALIAS_DEFAULT_LENGTH).toBe(7)
		expect(isDisplayAlias("pqsryyx")).toBe(true)
		expect(isDisplayAlias("pqsryyxnpyoomnp")).toBe(true)
		expect(isDisplayAlias(VECTORS[0].id)).toBe(false)
		expect(isDisplayAlias("pqsryy")).toBe(false) // shorter than any assigned alias
		expect(isDisplayAlias("pqsryya")).toBe(false) // `a` isn't in the alphabet
	})
})

describe("allocateAlias", () => {
	// The first 30 source bits (characters 5–10) are shared, so the 7-letter aliases collide.
	const earlier = "bciqa" + "abcdef" + "ghijkl" + "a".repeat(39)
	const later = "bciqa" + "abcdef" + "zzzzzz" + "a".repeat(39)

	it("gives the first holder the default length", () => {
		expect(allocateAlias(earlier, () => false)).toBe(displayAlias(earlier, 7))
	})

	it("grows a later collider by one letter; the first holder keeps its alias", () => {
		expect(displayAlias(later, 7)).toBe(displayAlias(earlier, 7))
		const held = new Set([displayAlias(earlier, 7)])
		expect(allocateAlias(later, (a) => held.has(a))).toBe(displayAlias(later, 8))
	})

	it("fails loudly when every length is taken, instead of reusing an alias", () => {
		expect(() => allocateAlias(earlier, () => true)).toThrow()
	})
})
