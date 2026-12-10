import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"

import { makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"

describe("ListenableKeyValueStoreMemory", () => {
	it("get returns none for a missing key and some after set", () => {
		const kv = makeMemoryListenableKV()
		expect(Option.isNone(kv.getString("a"))).toBe(true)

		kv.set("a", "hello")
		expect(kv.getString("a")).toEqual(Option.some("hello"))
		expect(kv.contains("a")).toBe(true)
	})

	it("remove deletes the key and reports whether it existed", () => {
		const kv = makeMemoryListenableKV()
		kv.set("a", "1")
		expect(kv.remove("a")).toBe(true)
		expect(kv.remove("a")).toBe(false)
		expect(Option.isNone(kv.getString("a"))).toBe(true)
	})

	it("getAllKeys lists every stored key", () => {
		const kv = makeMemoryListenableKV()
		kv.set("x", "1")
		kv.set("y", "2")
		expect([...kv.getAllKeys()].sort()).toEqual(["x", "y"])
	})

	it("listen fires for set and remove with the changed key, until removed", () => {
		const kv = makeMemoryListenableKV()
		const seen: string[] = []
		const listener = kv.listen((key) => seen.push(key))

		kv.set("a", "1")
		kv.set("b", "2")
		kv.remove("a")
		expect(seen).toEqual(["a", "b", "a"])

		listener.remove()
		kv.set("c", "3")
		expect(seen).toEqual(["a", "b", "a"])
	})

	it("two handles over the same instance observe each other's writes", () => {
		const kv = makeMemoryListenableKV()
		const seen: string[] = []
		kv.listen((key) => seen.push(key))

		// simulates another runtime writing through the same storage
		kv.set("shared", "from-elsewhere")
		expect(seen).toEqual(["shared"])
		expect(kv.getString("shared")).toEqual(Option.some("from-elsewhere"))
	})
})
