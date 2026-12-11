import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { buildPendingChains, isPending } from "../PendingChains.js"

import type { PersistedEvent } from "../EventChain.js"

const event = (id: string, backlinks: Record<string, string> = {}, day = 1): PersistedEvent =>
	({
		id,
		tag: "T",
		payload: {},
		backlinks,
		occurredAt: DateTime.makeUnsafe(`2026-01-0${day}T00:00:00Z`),
	}) as unknown as PersistedEvent

const ids = (chains: ReadonlyArray<{ readonly events: ReadonlyArray<PersistedEvent> }>) =>
	chains.map((c) => c.events.map((e) => String(e.id)))

describe("isPending", () => {
	const localOnly = new Set(["Draft"])
	it("is pending only when authored here, unacknowledged and not local-only", () => {
		expect(isPending({ isReplicated: false, isSynced: false, tag: "T" }, localOnly)).toBe(true)
		expect(isPending({ isReplicated: true, isSynced: false, tag: "T" }, localOnly)).toBe(false)
		expect(isPending({ isReplicated: false, isSynced: true, tag: "T" }, localOnly)).toBe(false)
		expect(isPending({ isReplicated: false, isSynced: false, tag: "Draft" }, localOnly)).toBe(false)
	})
})

describe("buildPendingChains", () => {
	// a → b; c; d → e, with e also under f (a second root of the same component)
	const rows = [
		event("a", {}, 1),
		event("b", { p: "a" }, 1),
		event("c", {}, 2),
		event("f", {}, 3),
		event("d", {}, 3),
		event("e", { d: "d", f: "f" }, 3),
	]

	it.effect("chains from each root, in row order, children not yet taken", () =>
		Effect.gen(function* () {
			const chains = yield* buildPendingChains(rows, { deviceId: "dev" })
			expect(ids(chains)).toEqual([["a", "b"], ["c"], ["f", "e"], ["d"]])
			expect(chains.every((c) => c.deviceId === "dev")).toBe(true)
			expect(new Set(chains.map((c) => c.chainId)).size).toBe(chains.length)
		})
	)

	it.effect("budgetBy chain: the budget counts built chains", () =>
		Effect.gen(function* () {
			const chains = yield* buildPendingChains(rows, { deviceId: "dev", maxChains: 3 })
			expect(ids(chains)).toEqual([["a", "b"], ["c"], ["f", "e"]])
		})
	)

	it.effect("budgetBy component: the budget counts causal components, before chains are built", () =>
		Effect.gen(function* () {
			// Components: {a, b}, {c}, {f, d, e}.
			const two = yield* buildPendingChains(rows, {
				deviceId: "dev",
				budgetBy: "component",
				maxChains: 2,
			})
			expect(ids(two)).toEqual([["a", "b"], ["c"]])
			const three = yield* buildPendingChains(rows, {
				deviceId: "dev",
				budgetBy: "component",
				maxChains: 3,
			})
			// The whole third component is taken, as the chains it builds.
			expect(ids(three)).toEqual([["a", "b"], ["c"], ["f", "e"], ["d"]])
		})
	)

	it.effect("budgetBy component: the window spans the whole component", () =>
		Effect.gen(function* () {
			const day3 = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-03T00:00:00Z"))
			const chains = yield* buildPendingChains(rows, {
				deviceId: "dev",
				budgetBy: "component",
				admit: ({ first }) => first >= day3,
			})
			expect(ids(chains)).toEqual([["f", "e"], ["d"]])
		})
	)
})
