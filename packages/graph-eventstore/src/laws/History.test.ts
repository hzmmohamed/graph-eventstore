/**
 * Plan properties of `History.arbitrary` (V01, first half) and realisation
 * through the memory store (V01, second half), on the library
 * fixture, `unionCommutativityContract.ts`'s registry and a registry with a
 * deprecated tag. The checker below reads the registry on its own, so it does
 * not share the generator's mistakes.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as fc from "fast-check"

import { backlinkTargets, isOptionalBacklink } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import { registry as unionRegistry } from "../test/conformance/unionCommutativityContract.js"
import * as History from "./History.js"

import type { CommutativityRule, PathStep } from "../CommutativityPath.js"
import type { SealedEventRegistry } from "../EventRegistry.js"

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

// ============================================================================
// Realise (V01, second half)
// ============================================================================

/** Runs per realisation property and fixture: each run appends to a fresh memory store. */
const REALISE_RUNS = 200

/** A stored backlink's id: required keys hold the id, optional ones an `Option` of it. */
const idOf = (raw: unknown): string | undefined =>
	Option.isOption(raw) ? Option.getOrUndefined(raw as Option.Option<string>) : (raw as string | undefined)

interface StoredView {
	readonly tag: string
	readonly immediateBacklinkIds: Readonly<Record<string, unknown>>
}

const getStored = (id: string) =>
	Effect.flatMap(EventStore, (store) => store.getById(id)) as Effect.Effect<
		StoredView,
		unknown,
		EventStore
	>

/** The id `path` reaches from the stored event `id`, or `undefined`, reading the store. */
const resolveStored = (id: string, path: ReadonlyArray<PathStep>) =>
	Effect.gen(function* () {
		let at: string = id
		for (const step of path) {
			const node: StoredView = yield* getStored(at)
			const next = idOf(node.immediateBacklinkIds[typeof step === "string" ? step : step.key])
			if (next === undefined) return undefined
			if (typeof step !== "string" && (yield* getStored(next)).tag !== step.narrow) return undefined
			at = next
		}
		return at
	})

/**
 * Appends the realised plan to a fresh memory store and checks path agreement:
 * every stored event has the plan's tag and exactly the plan's backlinks (by
 * id), and every rule path resolves in the store to the event it resolves to
 * in the plan.
 */
const appendAndAgree = (registry: History.HistoryRegistry, plan: History.HistoryPlan) =>
	Effect.runSync(
		Effect.gen(function* () {
			const ids = yield* History.append(History.realise(registry, plan))
			expect(ids).toHaveLength(plan.events.length)
			for (const [i, event] of plan.events.entries()) {
				const node = yield* getStored(ids[i])
				expect(node.tag).toBe(event.tag)
				const stored = Object.fromEntries(
					Object.entries(node.immediateBacklinkIds).flatMap(([key, raw]) => {
						const id = idOf(raw)
						return id === undefined ? [] : [[key, id]]
					})
				)
				const planned = Object.fromEntries(
					Object.entries(event.parents).map(([key, parent]) => [key, ids[parent]])
				)
				expect(stored, `#${i} ${event.tag}`).toEqual(planned)
				for (const rule of registry.events[event.tag].commutes ?? []) {
					if ("convergesTo" in rule) continue
					for (const path of [rule.pathA, rule.pathB]) {
						const inPlan = resolve(plan, event, path)
						expect(yield* resolveStored(ids[i], path), `#${i} ${JSON.stringify(path)}`).toBe(
							inPlan === undefined ? undefined : ids[inPlan]
						)
					}
				}
			}
		}).pipe(Effect.provide(InMemoryStoreLayer(registry as SealedEventRegistry)))
	)

const realiseFixtures = fixtures.slice(0, 2)

describe("History.realise", () => {
	for (const [name, registry] of realiseFixtures) {
		describe(name, () => {
			it(`every realised plan appends and its paths agree with the plan (${REALISE_RUNS} runs)`, () =>
				fc.assert(
					fc.property(History.arbitrary(registry, OPTIONS), (plan) => {
						appendAndAgree(registry, plan)
					}),
					{ numRuns: REALISE_RUNS }
				))

			it("the discard rate through the memory store is under 20%", () => {
				const { arbitrary, stats } = History.accepted(registry, OPTIONS)
				fc.assert(fc.property(arbitrary, () => true), { numRuns: REALISE_RUNS, seed: 43 })
				const { attempts, discards, rate } = stats()
				console.log(`${name}: discarded ${discards} of ${attempts} plans (${(rate * 100).toFixed(1)}%)`)
				expect(attempts).toBeGreaterThanOrEqual(REALISE_RUNS)
				expect(rate).toBeLessThan(0.2)
			})

			it("a shrunk plan is still valid and still appends", () => {
				const seen: Array<History.HistoryPlan> = []
				const { arbitrary } = History.accepted(registry, OPTIONS)
				// Fails on any plan of 4 events or more, so fast-check shrinks every failure.
				const details = fc.check(
					fc.property(arbitrary, (plan) => {
						seen.push(plan)
						return plan.events.length < 4
					}),
					{ numRuns: REALISE_RUNS, seed: 43 }
				)
				expect(details.failed).toBe(true)
				expect(details.numShrinks).toBeGreaterThan(0)
				expect(details.counterexample?.[0].events).toHaveLength(4)
				for (const plan of seen) {
					expect(problems(registry, plan)).toEqual([])
					appendAndAgree(registry, plan)
				}
			})

			it("is deterministic: the same plan realises to the same payloads", () => {
				const [plan] = fc.sample(History.arbitrary(registry, OPTIONS), { numRuns: 1, seed: 7 })
				const payloads = () =>
					History.realise(registry, plan).flatMap(({ chain }) => chain.nodes.map((node) => node.payload))
				expect(payloads()).toEqual(payloads())
			})
		})
	}

	it("refuses through the memory store what construction missed (the fallback)", () => {
		// A Reassigned whose direction is not its scheduling's: well-typed, but the rule breaks.
		const plan: History.HistoryPlan = {
			events: [
				{ tag: "Org", parents: {}, payloadSeed: 0, time: 0 },
				{ tag: "RouteDocumented", parents: { org: 0 }, payloadSeed: 1, time: 0 },
				{ tag: "RouteDocumented", parents: { org: 0 }, payloadSeed: 2, time: 0 },
				{ tag: "Scheduled", parents: { route: 1, direction: 1, previousDirection: 1 }, payloadSeed: 3, time: 1 },
				{ tag: "Reassigned", parents: { scheduling: 3, direction: 2 }, payloadSeed: 4, time: 2 },
			],
		}
		const outcome = History.tryAppend(unionRegistry, plan)
		expect(outcome._tag).toBe("Refused")
		expect(History.tryAppend(unionRegistry, { events: plan.events.slice(0, 4) })._tag).toBe("Accepted")
	})
})
