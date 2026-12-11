/**
 * Plan properties of `History.arbitrary` (V01, first half), on the library
 * fixture, `unionCommutativityContract.ts`'s registry and a registry with a
 * deprecated tag. The checker below reads the registry on its own, so it does
 * not share the generator's mistakes.
 */
import { describe, expect, it } from "@effect/vitest"
import * as fc from "fast-check"

import { backlinkTargets, isOptionalBacklink } from "../EventRegistry.js"
import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import { registry as unionRegistry } from "../test/conformance/unionCommutativityContract.js"
import * as History from "./History.js"

import type { CommutativityRule, PathStep } from "../CommutativityPath.js"

/** Runs per property and fixture. */
const RUNS = 500

const OPTIONS = { maxEvents: 30, maxRootsPerTag: 3, sharing: 0.5 } as const

const deprecatedRegistry = libraryRegistry.deprecate("BookReturned", {
	reason: "returns are inferred from the next loan",
})

const fixtures = [
	["library", libraryRegistry],
	["unionCommutativity", unionRegistry],
	["library with BookReturned deprecated", deprecatedRegistry],
] as const satisfies ReadonlyArray<readonly [string, History.HistoryRegistry]>

/** The event a path reaches from `event`, or `undefined` when it does not resolve (the rule is skipped). */
const resolve = (
	plan: History.HistoryPlan,
	event: History.PlannedEvent,
	path: ReadonlyArray<PathStep>
): number | undefined => {
	let current = event
	let index: number | undefined
	for (const step of path) {
		const key = typeof step === "string" ? step : step.key
		index = current.parents[key]
		if (index === undefined) return undefined
		current = plan.events[index]
		if (typeof step !== "string" && current.tag !== step.narrow) return undefined
	}
	return index
}

/** Indices of `index` and its ancestors. */
const causalPast = (plan: History.HistoryPlan, index: number): Set<number> => {
	const seen = new Set<number>()
	const stack = [index]
	while (stack.length > 0) {
		const at = stack.pop()!
		if (seen.has(at)) continue
		seen.add(at)
		stack.push(...Object.values(plan.events[at].parents))
	}
	return seen
}

const ruleHolds = (
	plan: History.HistoryPlan,
	event: History.PlannedEvent,
	rule: CommutativityRule
): boolean => {
	if ("convergesTo" in rule) {
		const [a, b] = rule.via.map((key) => event.parents[key])
		if (a === undefined || b === undefined) return true
		const tagged = (i: number) =>
			[...causalPast(plan, i)].filter((j) => plan.events[j].tag === rule.convergesTo)
		const left = tagged(a)
		const right = new Set(tagged(b))
		return left.length === 0 || right.size === 0 || left.some((j) => right.has(j))
	}
	const a = resolve(plan, event, rule.pathA)
	const b = resolve(plan, event, rule.pathB)
	return a === undefined || b === undefined || a === b
}

/** Every reason `plan` is not well-formed against `registry`; empty when it is. */
const problems = (registry: History.HistoryRegistry, plan: History.HistoryPlan): Array<string> => {
	const found: Array<string> = []
	const perRoot = new Map<string, number>()
	plan.events.forEach((event, i) => {
		const definition = registry.events[event.tag]
		if (definition === undefined) return found.push(`#${i}: unknown tag ${event.tag}`)
		if (definition.deprecation !== undefined) found.push(`#${i}: deprecated tag ${event.tag}`)
		if (i > 0 && event.time < plan.events[i - 1].time) found.push(`#${i}: time goes back`)
		for (const [key, parent] of Object.entries(event.parents)) {
			const declared = definition.backlinks[key]
			if (declared === undefined) {
				found.push(`#${i}: undeclared backlink ${key}`)
				continue
			}
			if (!Number.isInteger(parent) || parent < 0 || parent >= i)
				found.push(`#${i}.${key}: parent ${parent} is not earlier`)
			else if (!backlinkTargets(declared).includes(plan.events[parent].tag))
				found.push(`#${i}.${key}: parent tag ${plan.events[parent].tag} not allowed`)
		}
		for (const [key, declared] of Object.entries(definition.backlinks)) {
			if (!isOptionalBacklink(declared) && event.parents[key] === undefined)
				found.push(`#${i}.${key}: required backlink missing`)
		}
		for (const rule of definition.commutes ?? []) {
			if (!ruleHolds(plan, event, rule)) found.push(`#${i}: rule ${JSON.stringify(rule)} broken`)
		}
		if (Object.values(definition.backlinks).every(isOptionalBacklink))
			perRoot.set(event.tag, (perRoot.get(event.tag) ?? 0) + 1)
	})
	if (plan.events.length > OPTIONS.maxEvents) found.push(`${plan.events.length} events`)
	for (const [tag, count] of perRoot)
		if (count > OPTIONS.maxRootsPerTag) found.push(`${count} roots of ${tag}`)
	return found
}

describe("History.arbitrary", () => {
	for (const [name, registry] of fixtures) {
		describe(name, () => {
			it(`plans are well-formed (${RUNS} runs)`, () =>
				fc.assert(
					fc.property(History.arbitrary(registry, OPTIONS), (plan) => {
						expect(problems(registry, plan)).toEqual([])
					}),
					{ numRuns: RUNS }
				))

			it("every emittable tag is generated, every optional backlink both ways", () => {
				const plans = fc.sample(History.arbitrary(registry, OPTIONS), { numRuns: RUNS, seed: 37 })
				const tags = new Set(plans.flatMap((plan) => plan.events.map((event) => event.tag)))
				const emittable = Object.entries(registry.events)
					.filter(([, definition]) => definition.deprecation === undefined)
					.map(([tag]) => tag)
				expect([...tags].sort()).toEqual(emittable.sort())

				for (const [tag, definition] of Object.entries(registry.events)) {
					for (const [key, declared] of Object.entries(definition.backlinks)) {
						if (!isOptionalBacklink(declared)) continue
						const events = plans.flatMap((plan) => plan.events.filter((e) => e.tag === tag))
						expect(events.some((e) => e.parents[key] !== undefined), `${tag}.${key} present`).toBe(true)
						// Optional keys `addBacklink` added are filled whenever they can be.
						if (!(definition.backlinkMigrations ?? []).some((spec: { readonly key: string }) => spec.key === key))
							expect(events.some((e) => e.parents[key] === undefined), `${tag}.${key} absent`).toBe(true)
					}
				}
			})
		})
	}

	it("union backlinks reach every member, and rules meet on a shared ancestor", () => {
		const plans = fc.sample(History.arbitrary(unionRegistry, OPTIONS), { numRuns: RUNS, seed: 37 })
		const directionTags = new Set(
			plans.flatMap((plan) =>
				plan.events.flatMap((event) =>
					event.tag === "Scheduled" ? [plan.events[event.parents["direction"]].tag] : []
				)
			)
		)
		expect([...directionTags].sort()).toEqual(["RouteDocumented", "RouteReturnDirectionDocumented"])
		// Not vacuous: some Reassigned has its earlierScheduling and meets through it.
		expect(
			plans.some((plan) =>
				plan.events.some(
					(event) =>
						event.tag === "Reassigned" &&
						resolve(plan, event, ["earlierScheduling", "direction"]) !== undefined
				)
			)
		).toBe(true)
	})

	it("is deterministic for a seed", () => {
		const draw = () => fc.sample(History.arbitrary(unionRegistry, OPTIONS), { numRuns: 20, seed: 1 })
		expect(draw()).toEqual(draw())
	})
})
