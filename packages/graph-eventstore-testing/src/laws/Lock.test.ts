/** `Lock.compare`, `Lock.updateRefusal` and `Lock.hash` on hand-written locks (V09). */
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"

import * as Lock from "./Lock.js"

const entry: Lock.Entry = {
	name: "R",
	kind: "always",
	over: "Q",
	forEach: "A",
	param: null,
	footprint: ["A", "B"],
	merge: "required",
	underMerge: "holds",
	source: "(x) => x <= 1",
}
const lock = (...rules: ReadonlyArray<Partial<Lock.Entry>>): Lock.LockFile => ({ model: "M", rules: rules.map((r) => ({ ...entry, ...r })) })

describe("Lock.compare", () => {
	it("the same lock has no findings", () => {
		expect(Lock.compare(lock({}), lock({}))).toEqual({ failures: [], stale: [] })
	})

	it("a narrower footprint fails; a wider one is stale", () => {
		expect(Lock.compare(lock({}), lock({ footprint: ["A"] })).failures).toEqual([
			{ rule: "R", problem: "footprint", detail: "footprint narrower: no longer reads B" },
		])
		expect(Lock.compare(lock({}), lock({ footprint: ["A", "B", "C"] }))).toEqual({
			failures: [],
			stale: [{ rule: "R", detail: "footprint wider: now also reads C" }],
		})
		expect(Lock.compare(lock({ footprint: null }), lock({})).failures.map((f) => f.problem)).toEqual(["footprint"])
	})

	it("a changed class fails, declared or under merge", () => {
		expect(Lock.compare(lock({}), lock({ merge: "coordinated" })).failures.map((f) => f.problem)).toEqual(["class"])
		expect(Lock.compare(lock({}), lock({ underMerge: "needs-coordination" })).failures.map((f) => f.detail)).toEqual([
			'class under merge changed from "holds" to "needs-coordination"',
		])
		// A run that did not classify the rule does not compare its class.
		expect(Lock.compare(lock({}), lock({ underMerge: null })).failures).toEqual([])
	})

	it("changed text fails: the source, the query, forEach or param", () => {
		expect(Lock.compare(lock({}), lock({ source: "(x) => x <= 2", over: "P" })).failures.map((f) => f.detail)).toEqual([
			'over changed from "Q" to "P"',
			"source changed: was (x) => x <= 1; now (x) => x <= 2",
		])
	})

	it("a missing rule fails; a new one is stale", () => {
		expect(Lock.compare(lock({}), lock({ name: "S" }))).toEqual({
			failures: [{ rule: "R", problem: "missing", detail: "locked always rule is missing from the model" }],
			stale: [{ rule: "S", detail: "always rule not in the lock" }],
		})
	})
})

describe("Lock.updateRefusal", () => {
	it("refuses under CI or ALCHEMY_PHASE", () => {
		expect(Lock.updateRefusal({})).toBeUndefined()
		expect(Lock.updateRefusal({ CI: "" })).toBeUndefined()
		expect(Lock.updateRefusal({ CI: "1" })).toBe("UPDATE_VERIFY_LOCK is refused when CI is set")
		expect(Lock.updateRefusal({ CI: "true", ALCHEMY_PHASE: "plan" })).toBe("UPDATE_VERIFY_LOCK is refused when CI and ALCHEMY_PHASE are set")
	})
})

describe("Lock.hash and render", () => {
	it("render round-trips through parse; hash is the sha-256 of render", async () => {
		const l = lock({}, { name: "S", footprint: null })
		expect(Lock.parse(Lock.render(l))).toEqual(l)
		const digest = createHash("sha256").update(Lock.render(l)).digest("hex")
		expect(await Effect.runPromise(Lock.hash(l))).toBe(`sha256:${digest}`)
		expect(await Effect.runPromise(Lock.hash(lock({})))).not.toBe(`sha256:${digest}`)
	})
})
