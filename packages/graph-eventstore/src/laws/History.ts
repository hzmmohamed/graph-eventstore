/**
 * Random, well-formed history *plans* from any registry — the input to every
 * law (V01).
 *
 * A plan is a list of events, each naming its tag, its parents as indices of
 * earlier events in the plan, a payload seed and a logical time. It holds no
 * payloads and no ids: `History.realise` (PR43) turns a plan into
 * `DraftEventChain`s, drawing payloads from `Arbitrary.schema` by the seeds.
 *
 * Every plan this module produces is well-formed against the registry:
 *
 * - each parent index points at an earlier event whose tag the backlink allows
 *   (any member of a union backlink);
 * - every required backlink is filled; an optional one may be absent;
 * - deprecated tags never appear;
 * - every structural commutativity rule (`{ pathA, pathB }` and
 *   `{ convergesTo, via }`) holds, or is skipped exactly as the store skips it
 *   (an optional backlink absent on the way, a `narrow` step meeting another
 *   variant, an empty `convergesTo` set).
 *
 * Rules are satisfied by construction, not by rejection: for each rule the
 * generator first chooses the meeting ancestor (or the way the rule is
 * skipped), then restricts the candidates of the two backlinks the rule's paths
 * start from to those that lead to it. Restrictions only narrow candidate
 * sets, so a later rule never undoes an earlier one.
 *
 * The arbitrary interprets raw random choices (plain numbers) into a plan, so
 * whatever fast-check shrinks them to still interprets to a well-formed plan.
 *
 * The registry is a plain value read at run time: its full type is not
 * threaded through the plan (the type cost of a registry-generic signature).
 */
import { Option } from "effect"
import * as fc from "fast-check"

import { backlinkTargets, deprecationOf, isOptionalBacklink } from "../EventRegistry.js"

import type { CommutativityRule, PathStep } from "../CommutativityPath.js"
import type { SealedEventRegistry } from "../EventRegistry.js"

// ============================================================================
// Plan
// ============================================================================

/** One planned event. */
export interface PlannedEvent {
	readonly tag: string
	/**
	 * Present backlinks: key → index of an earlier event of this plan. An absent
	 * optional backlink has no entry.
	 */
	readonly parents: Readonly<Record<string, number>>
	/** The seed `realise` draws this event's payload from (`Arbitrary.schema`). */
	readonly payloadSeed: number
	/** Logical time: non-decreasing along the plan, so never before a parent's. */
	readonly time: number
}

/** A history plan: events in a topological order (every parent comes first). */
export interface HistoryPlan {
	readonly events: ReadonlyArray<PlannedEvent>
}

/** Bounds of the generated plans. */
export interface ArbitraryOptions {
	/** The most events a plan holds (default 20). */
	readonly maxEvents?: number
	/**
	 * The most events of each root tag — a tag with no required backlink —
	 * a plan holds (default 3). Keeps plans from being all roots.
	 */
	readonly maxRootsPerTag?: number
	/**
	 * In `[0, 1]` (default 0.5): the chance that a backlink picks among earlier
	 * events that are already some event's parent, when there are such
	 * candidates. Higher values give more fan-in (shared ancestors, siblings).
	 */
	readonly sharing?: number
}

/** The part of a registry the generator reads. */
export type HistoryRegistry = Pick<SealedEventRegistry, "events">

// ============================================================================
// Registry model
// ============================================================================

interface KeyModel {
	readonly key: string
	readonly targets: ReadonlyArray<string>
	readonly optional: boolean
	/**
	 * May the plan leave it absent while it has candidates? Not an optional key
	 * `addBacklink` added: those are filled whenever they can be.
	 */
	readonly mayBeAbsent: boolean
}

interface TagModel {
	readonly tag: string
	readonly keys: ReadonlyArray<KeyModel>
	readonly rules: ReadonlyArray<CommutativityRule>
	readonly isRoot: boolean
}

const modelOf = (registry: HistoryRegistry): ReadonlyArray<TagModel> =>
	Object.entries(registry.events)
		.filter(([tag]) => Option.isNone(deprecationOf(registry as SealedEventRegistry, tag)))
		.map(([tag, definition]) => {
			// A writer may omit an optional key `addBacklink` added, but readers
			// (and the commutativity check) then derive it with `migrate`, which
			// the plan cannot run. Filling it keeps the plan's view the store's.
			const added = new Set((definition.backlinkMigrations ?? []).map((spec) => spec.key))
			const keys = Object.entries(definition.backlinks).map(
				([key, raw]): KeyModel => ({
					key,
					targets: backlinkTargets(raw),
					optional: isOptionalBacklink(raw),
					mayBeAbsent: isOptionalBacklink(raw) && !added.has(key),
				})
			)
			return {
				tag,
				keys,
				rules: definition.commutes ?? [],
				isRoot: Object.values(definition.backlinks).every(isOptionalBacklink),
			}
		})

// ============================================================================
// Interpretation of random choices
// ============================================================================

/** One step of raw randomness; it becomes at most one planned event. */
interface Step {
	readonly tag: number
	readonly choices: ReadonlyArray<number>
	readonly payloadSeed: number
	readonly tick: number
}

/** An optional backlink left absent. */
const ABSENT = -1
/** A rule side that does not resolve, so the rule is skipped. */
const SKIP = -1

interface Built extends PlannedEvent {
	/** This event and every ancestor, by index. */
	readonly closure: ReadonlySet<number>
}

const stepKey = (step: PathStep): string => (typeof step === "string" ? step : step.key)

/** Draws from the step's choices in order; 0 once they run out (what shrinking aims at). */
const chooser = (choices: ReadonlyArray<number>) => {
	let at = 0
	return (bound: number): number => {
		const raw = at < choices.length ? choices[at] : 0
		at++
		return bound <= 0 ? 0 : raw % bound
	}
}

type Choose = ReturnType<typeof chooser>

/**
 * The event a path reaches when its first step lands on `first`, or `SKIP`.
 * Later steps follow parents already in the plan.
 */
const walk = (events: ReadonlyArray<Built>, first: number, path: ReadonlyArray<PathStep>): number => {
	let at = SKIP
	for (const [i, step] of path.entries()) {
		const next = i === 0 ? first : events[at].parents[stepKey(step)]
		if (next === undefined || next === ABSENT) return SKIP
		if (typeof step !== "string" && events[next].tag !== step.narrow) return SKIP
		at = next
	}
	return at
}

/** The tokens one side of a rule yields for a candidate of its first key: meeting points, or `[SKIP]`. */
const sideTokens = (
	events: ReadonlyArray<Built>,
	rule: CommutativityRule,
	side: 0 | 1
): ((candidate: number) => ReadonlyArray<number>) => {
	if ("convergesTo" in rule) {
		return (candidate) => {
			if (candidate === ABSENT) return [SKIP]
			const meets = [...events[candidate].closure].filter((i) => events[i].tag === rule.convergesTo)
			return meets.length === 0 ? [SKIP] : meets
		}
	}
	const path = side === 0 ? rule.pathA : rule.pathB
	return (candidate) => [candidate === ABSENT ? SKIP : walk(events, candidate, path)]
}

const ruleKeys = (rule: CommutativityRule): readonly [string, string] =>
	"convergesTo" in rule ? rule.via : [stepKey(rule.pathA[0]), stepKey(rule.pathB[0])]

const satisfied = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): boolean =>
	a.includes(SKIP) || b.includes(SKIP) || a.some((token) => b.includes(token))

/**
 * Narrows the key domains so that every rule holds for any pick from them, or
 * returns `false` when a rule cannot hold.
 */
const applyRules = (
	events: ReadonlyArray<Built>,
	model: TagModel,
	domains: Map<string, ReadonlyArray<number>>,
	choose: Choose
): boolean => {
	for (const rule of model.rules) {
		const [keyA, keyB] = ruleKeys(rule)
		const domainA = domains.get(keyA)
		const domainB = domains.get(keyB)
		// A path from an undeclared key never resolves: the rule is skipped.
		if (domainA === undefined || domainB === undefined) continue
		const tokensA = sideTokens(events, rule, 0)
		const tokensB = sideTokens(events, rule, 1)

		if (keyA === keyB) {
			const kept = domainA.filter((c) => satisfied(tokensA(c), tokensB(c)))
			if (kept.length === 0) return false
			domains.set(keyA, kept)
			continue
		}

		// The meeting ancestor first: every point both sides can reach, then the
		// ways to skip the rule.
		const reachA = new Set(domainA.flatMap(tokensA))
		const reachB = new Set(domainB.flatMap(tokensB))
		type Choice = { readonly meet: number } | { readonly skip: "A" | "B" }
		const options: Array<Choice> = [...reachA]
			.filter((token) => token !== SKIP && reachB.has(token))
			.sort((x, y) => x - y)
			.map((meet) => ({ meet }))
		if (reachA.has(SKIP)) options.push({ skip: "A" })
		if (reachB.has(SKIP)) options.push({ skip: "B" })
		if (options.length === 0) return false

		const picked = options[choose(options.length)]
		if ("meet" in picked) {
			domains.set(keyA, domainA.filter((c) => tokensA(c).includes(picked.meet)))
			domains.set(keyB, domainB.filter((c) => tokensB(c).includes(picked.meet)))
		} else if (picked.skip === "A") {
			domains.set(keyA, domainA.filter((c) => tokensA(c).includes(SKIP)))
		} else {
			domains.set(keyB, domainB.filter((c) => tokensB(c).includes(SKIP)))
		}
	}
	return true
}

/** One candidate: among already-shared parents with probability `sharing`, else among all. */
const pick = (
	domain: ReadonlyArray<number>,
	shared: ReadonlySet<number>,
	sharing: number,
	choose: Choose
): number => {
	const sharedHere = domain.filter((c) => c !== ABSENT && shared.has(c))
	const useShared = sharedHere.length > 0 && choose(100) < Math.round(sharing * 100)
	const from = useShared ? sharedHere : domain
	return from[choose(from.length)]
}

/** The parents of an event of `model`'s tag, or `undefined` when the tag cannot be placed now. */
const planParents = (
	events: ReadonlyArray<Built>,
	model: TagModel,
	shared: ReadonlySet<number>,
	sharing: number,
	choose: Choose
): Record<string, number> | undefined => {
	const domains = new Map<string, ReadonlyArray<number>>()
	for (const key of model.keys) {
		const candidates = events.flatMap((event, i) => (key.targets.includes(event.tag) ? [i] : []))
		if (candidates.length === 0 && !key.optional) return undefined
		domains.set(key.key, candidates.length === 0 || key.mayBeAbsent ? [...candidates, ABSENT] : candidates)
	}
	if (!applyRules(events, model, domains, choose)) return undefined

	const parents: Record<string, number> = {}
	for (const key of model.keys) {
		const chosen = pick(domains.get(key.key) ?? [], shared, sharing, choose)
		if (chosen !== ABSENT) parents[key.key] = chosen
	}
	return parents
}

const interpret = (
	models: ReadonlyArray<TagModel>,
	steps: ReadonlyArray<Step>,
	maxRootsPerTag: number,
	sharing: number
): HistoryPlan => {
	const events: Array<Built> = []
	const roots = new Map<string, number>()
	const shared = new Set<number>()
	let time = 0
	for (const step of steps) {
		time += step.tick
		const eligible = models.filter((m) => !m.isRoot || (roots.get(m.tag) ?? 0) < maxRootsPerTag)
		const choose = chooser(step.choices)
		// From the drawn tag on, the first one that can be placed now.
		for (let k = 0; k < eligible.length; k++) {
			const model = eligible[(step.tag + k) % eligible.length]
			const parents = planParents(events, model, shared, sharing, choose)
			if (parents === undefined) continue
			const closure = new Set([events.length])
			for (const parent of Object.values(parents)) {
				shared.add(parent)
				for (const ancestor of events[parent].closure) closure.add(ancestor)
			}
			events.push({ tag: model.tag, parents, payloadSeed: step.payloadSeed, time, closure })
			if (model.isRoot) roots.set(model.tag, (roots.get(model.tag) ?? 0) + 1)
			break
		}
	}
	return { events: events.map(({ closure: _, ...event }) => event) }
}

// ============================================================================
// Arbitrary
// ============================================================================

/**
 * Random, well-formed history plans of `registry` (see the module comment for
 * what well-formed means). Shrinks to shorter plans and earlier parents.
 */
export const arbitrary = (
	registry: HistoryRegistry,
	options: ArbitraryOptions = {}
): fc.Arbitrary<HistoryPlan> => {
	const maxEvents = options.maxEvents ?? 20
	const maxRootsPerTag = options.maxRootsPerTag ?? 3
	const sharing = Math.min(1, Math.max(0, options.sharing ?? 0.5))
	const models = modelOf(registry)
	const step: fc.Arbitrary<Step> = fc.record({
		tag: fc.nat(),
		choices: fc.array(fc.nat(), { maxLength: 32 }),
		payloadSeed: fc.integer(),
		tick: fc.nat({ max: 3 }),
	})
	return fc
		.array(step, { maxLength: maxEvents, size: "max" })
		.map((steps) => interpret(models, steps, maxRootsPerTag, sharing))
}
