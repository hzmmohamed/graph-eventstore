// The canary's smoke (L04): loads Alchemy through the one importing file and checks every pinned symbol is a
// value, and that the three entries load. Fails when Alchemy renames, moves or removes a pinned symbol (the
// type-check fails first; this catches a symbol that is still typed but gone at runtime).
import { describe, expect, it } from "vitest"
import * as Alchemy from "../internal/alchemy.js"

describe("internal/alchemy.ts", () => {
	it.each(Alchemy.PINNED)("%s is a value", (name) => {
		expect(Alchemy[name], `alchemy no longer provides ${name}`).toBeDefined()
	})

	it("re-exports the pinned list and nothing else", () => {
		expect(Object.keys(Alchemy).filter((k) => k !== "PINNED").sort()).toEqual([...Alchemy.PINNED].sort())
	})

	it("ProviderLayer.dual, Binding.Service and the namespaces' functions exist", () => {
		expect(typeof Alchemy.ProviderLayer.dual).toBe("function")
		expect(typeof Alchemy.Binding.Service).toBe("function")
		expect(typeof Alchemy.Provider.succeed).toBe("function")
		expect(typeof Alchemy.Plan.make).toBe("function")
		expect(typeof Alchemy.Apply.apply).toBe("function")
		expect(typeof Alchemy.InMemoryState.inMemoryState).toBe("function")
	})
})

describe("entries", () => {
	it.each(["../index.js", "../Cloudflare.js", "../Testing.js"])("%s loads", async (entry) => {
		await expect(import(entry)).resolves.toBeDefined()
	})
})
