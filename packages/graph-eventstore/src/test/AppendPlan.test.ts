/**
 * T18 (first half): `planAppend` gives the ids, named ids, ancestor closures
 * and backlink paths the stores' own append code gave before it.
 *
 * `oldPlan` below is that code, copied from the memory store's `append` as it
 * stood before T18 (resolution and hashing, then closures and paths) and kept
 * here only. Random chains — payloads from `Arbitrary.schema` of each event's
 * payload schema, backlinks to earlier nodes of the chain, to stored events
 * and to events the store does not hold — go through both and through a real
 * memory store, and every result must agree.
 *
 * T18 (second half, PR38): a chain with a backlink to an event the store does
 * not hold is refused, by the plan and by the store, with `MissingCausalParent`
 * naming the first such backlink, and stores nothing (contract rule 1, B1).
 */
import { describe, expect, it } from "@effect/vitest"
import {
	Arbitrary,
	DateTime,
	Effect,
	HashSet,
	Option,
	Schema as S,
	SchemaTransformation,
} from "effect"

import { backlinkPathEntry } from "../AppendChecks.js"
import { planAppend } from "../AppendPlan.js"
import type { PlannedEvent, StoredParent } from "../AppendPlan.js"
import { decodeFailureOf } from "../ChainDecodeFailure.js"
import { ChainExecutionError, DraftEventChain, isInputSlot, isNodeRef } from "../DraftEventChain.js"
import { hashEvent, isCanonicalValue } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"

import type { SealedEventRegistry } from "../EventRegistry.js"

// --- registry: the payload features of golden-hashes.test.ts ------------------

const Day = S.Literals(["MON", "TUES", "WED", "THURS", "FRI", "SAT", "SUN"])
const DaySet = S.Array(Day).pipe(
	S.decodeTo(
		S.HashSet(Day),
		SchemaTransformation.transform({ decode: HashSet.fromIterable, encode: (set) => Array.from(set) })
	)
)
const Kind = S.Union([
	S.Literal("plain"),
	S.Struct({ type: S.Literal("weighted"), weight: S.Number }),
	S.Struct({ type: S.Literal("named"), name: S.Trimmed.check(S.isNonEmpty()) }),
])

const RootPayload = S.Struct({ name: S.String })
const ChildPayload = S.Struct({
	at: S.DateTimeUtcFromString,
	note: S.optional(S.String),
	kind: Kind,
	days: DaySet,
})
const LinkPayload = S.Struct({ n: S.Int, tags: S.Array(S.String) })

const registry = new EventRegistry()
	.add("Root", { identity: { key: ["name"] }, payload: RootPayload, backlinks: {} })
	.add("Child", { identity: { key: ["root"] }, payload: ChildPayload, backlinks: { root: "Root" } })
	.add("Link", {
		identity: { key: ["parent"] },
		payload: LinkPayload,
		backlinks: (opt) => ({ parent: ["Root", "Child"], other: opt("Child") }),
	})
	.seal()

// --- the old path (memory store's append before T18), test-only --------------

interface OldNode {
	readonly name: string | null
	readonly tag: string
	readonly payload: unknown
	readonly backlinks: object
	readonly occurredAt?: DateTime.Utc
}

const oldPlan = (
	reg: SealedEventRegistry,
	chain: { readonly nodes: ReadonlyArray<OldNode> },
	now: DateTime.Utc,
	stored: ReadonlyMap<string, StoredParent>
) =>
	Effect.gen(function* () {
		const occurredAts = chain.nodes.map((n) => n.occurredAt ?? now)
		const encodedPayloads = yield* Effect.all(
			chain.nodes.map((node) => {
				const decodeFailure = decodeFailureOf(node)
				if (decodeFailure !== undefined) {
					return Effect.fail(
						new ChainExecutionError({
							refName: node.name ?? node.tag,
							message: `Payload decoding failed for node "${node.name ?? node.tag}": ${decodeFailure}`,
						})
					)
				}
				return Schema_encode(reg, node.tag, node.payload)
			})
		)

		const ids: string[] = []
		const namedIds: Record<string, string> = {}
		const nameToId = new Map<string, string>()
		const resolvedNodes: Array<{ tag: string; resolvedBacklinks: Record<string, string> }> = []
		for (let i = 0; i < chain.nodes.length; i++) {
			const node = chain.nodes[i]
			const resolvedBacklinks: Record<string, string> = {}
			for (const [key, value] of Object.entries(node.backlinks)) {
				if (isNodeRef(value)) {
					const resolvedId = nameToId.get(value.name)
					if (!resolvedId) return yield* new ChainExecutionError({ refName: value.name, message: "ref" })
					resolvedBacklinks[key] = resolvedId
				} else if (isInputSlot(value)) {
					return yield* new ChainExecutionError({ refName: value.name, message: "slot" })
				} else if (value == null) {
					return yield* new ChainExecutionError({ refName: key, message: "null" })
				} else {
					resolvedBacklinks[key] = value as string
				}
			}
			const nodeId = hashEvent({
				tag: node.tag,
				payload: encodedPayloads[i],
				occurredAt: occurredAts[i],
				backlinks: resolvedBacklinks,
			})
			ids.push(nodeId)
			if (node.name !== null) {
				nameToId.set(node.name, nodeId)
				namedIds[node.name] = nodeId
			}
			resolvedNodes.push({ tag: node.tag, resolvedBacklinks })
		}

		const inChainIds = new Set(ids)
		const flatIdsPerNode: string[][] = []
		const backlinkPathsPerNode: Array<Record<string, unknown>> = []
		for (let i = 0; i < resolvedNodes.length; i++) {
			const node = resolvedNodes[i]
			const parentIds = Object.values(node.resolvedBacklinks)
			let flatIds: string[] = [...parentIds]
			for (const parentId of parentIds) {
				if (inChainIds.has(parentId)) {
					const parentIndex = ids.indexOf(parentId)
					if (parentIndex >= 0 && parentIndex < i) {
						flatIds = [...flatIds, ...flatIdsPerNode[parentIndex]]
					}
				} else {
					flatIds = [...flatIds, ...(stored.get(parentId)?.flatIds ?? [])]
				}
			}
			flatIdsPerNode.push(Array.from(new Set(flatIds)))

			const backlinkPaths: Record<string, unknown> = {}
			for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
				let parentTag: string
				let parentBP: Record<string, unknown>
				if (inChainIds.has(parentId)) {
					const parentIndex = ids.indexOf(parentId)
					parentTag = resolvedNodes[parentIndex].tag
					parentBP = parentIndex >= 0 && parentIndex < i ? backlinkPathsPerNode[parentIndex] : {}
				} else {
					const meta = stored.get(parentId)
					parentTag = meta?.tag ?? ""
					parentBP = (meta?.backlinkPaths ?? {}) as Record<string, unknown>
				}
				backlinkPaths[key] = backlinkPathEntry(
					reg.events[node.tag]?.backlinks[key],
					parentId,
					parentTag,
					parentBP
				)
			}
			backlinkPathsPerNode.push(backlinkPaths)
		}

		return {
			ids,
			namedIds,
			resolved: resolvedNodes,
			ancestorClosures: flatIdsPerNode,
			backlinkPaths: backlinkPathsPerNode,
			encodedPayloads,
			occurredAts,
		}
	})

const Schema_encode = (reg: SealedEventRegistry, tag: string, payload: unknown) =>
	S.encodeEffect(reg.events[tag].payload)(payload).pipe(
		Effect.mapError((e) => new ChainExecutionError({ refName: tag, message: String(e) }))
	)

// --- random chains -----------------------------------------------------------

const Pick = S.Int.check(S.isBetween({ minimum: 0, maximum: 1000 }))

const step = Arbitrary.all({
	tag: Arbitrary.schema(S.Literals(["Root", "Child", "Link"])),
	// Only payloads an append accepts as drawn: no U+0000, lone surrogate or NFD string (spec §3).
	root: Arbitrary.schema(RootPayload.check(S.makeFilter(isCanonicalValue))),
	child: Arbitrary.schema(ChildPayload.check(S.makeFilter((p) => isCanonicalValue(S.encodeSync(ChildPayload)(p))))),
	link: Arbitrary.schema(LinkPayload.check(S.makeFilter(isCanonicalValue))),
	pickA: Arbitrary.schema(Pick),
	pickB: Arbitrary.schema(Pick),
	withOther: Arbitrary.schema(S.Boolean),
	named: Arbitrary.schema(S.Boolean),
	occurredAt: Arbitrary.schema(S.Option(S.DateTimeUtc)),
})

const script = Arbitrary.all({
	stored: Arbitrary.array(step, { minLength: 1, maxLength: 5 }),
	chain: Arbitrary.array(step, { minLength: 1, maxLength: 12 }),
})

/** An id no store holds: a parent every store refuses as missing (PR38). */
const missingId = hashEvent({
	tag: "Root",
	payload: { name: "never stored" },
	occurredAt: DateTime.makeUnsafe(0),
	backlinks: {},
})

type Target = { readonly ref: string } | { readonly id: string }

/**
 * Builds a chain from `steps`. Backlinks go to earlier named nodes of the
 * chain (`ctx.refs`), to the `stored` ids by tag, and — when `allowMissing` —
 * now and then to an id nothing holds.
 */
const buildChain = (
	steps: ReadonlyArray<StepValue>,
	stored: { readonly Root: ReadonlyArray<string>; readonly Child: ReadonlyArray<string> },
	prefix: string,
	allowMissing: boolean
) => {
	const pools: Record<"Root" | "Child", Array<Target>> = {
		Root: stored.Root.map((id) => ({ id })),
		Child: stored.Child.map((id) => ({ id })),
	}
	const pick = <A,>(xs: ReadonlyArray<A>, n: number): A | undefined =>
		xs.length === 0 ? undefined : xs[n % xs.length]
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tags and backlinks are chosen at run time
	let chain: any = DraftEventChain.create(registry)
	steps.forEach((s, k) => {
		const name = s.named ? `${prefix}${k}` : null
		const occurredAt = Option.getOrUndefined(s.occurredAt)
		const at = (t: Target | undefined, refs: Record<string, unknown>) =>
			t === undefined ? undefined : "ref" in t ? refs[t.ref] : t.id
		const rootTarget = pick(pools.Root, s.pickA)
		const noParent =
			(s.tag === "Child" && rootTarget === undefined) ||
			(s.tag === "Link" && !allowMissing && pools.Root.length + pools.Child.length === 0)
		const tag = noParent ? "Root" : s.tag
		const event =
			tag === "Root"
				? () => ({ tag, payload: S.encodeSync(RootPayload)(s.root), backlinks: {}, occurredAt })
				: tag === "Child"
					? (ctx: { refs: Record<string, unknown> }) => ({
							tag,
							payload: S.encodeSync(ChildPayload)(s.child),
							backlinks: { root: at(rootTarget, ctx.refs) },
							occurredAt,
						})
					: (ctx: { refs: Record<string, unknown> }) => {
							const parents = [...pools.Root, ...pools.Child]
							const parent =
								allowMissing && s.pickA % 7 === 0 ? { id: missingId } : pick(parents, s.pickA)
							const other = s.withOther ? pick(pools.Child, s.pickB) : undefined
							return {
								tag,
								payload: S.encodeSync(LinkPayload)(s.link),
								backlinks: {
									parent: at(parent ?? { id: missingId }, ctx.refs),
									...(other === undefined ? {} : { other: at(other, ctx.refs) }),
								},
								occurredAt,
							}
						}
		chain = name === null ? chain.add(event) : chain.add(name, event)
		if (name !== null && tag !== "Link") pools[tag].push({ ref: name })
	})
	return chain as DraftEventChain<typeof registry>
}

type StepValue = {
	readonly tag: "Root" | "Child" | "Link"
	readonly root: typeof RootPayload.Type
	readonly child: typeof ChildPayload.Type
	readonly link: typeof LinkPayload.Type
	readonly pickA: number
	readonly pickB: number
	readonly withOther: boolean
	readonly named: boolean
	readonly occurredAt: Option.Option<DateTime.Utc>
}

// --- the property ----------------------------------------------------------------

const noMigrations = (pending: ReadonlyArray<{ readonly encodedBacklinks: unknown }>) =>
	Effect.succeed(pending.map((e) => e.encodedBacklinks as Record<string, string>))
const noStoredReads = {
	node: (id: string) => Effect.die(`unexpected read of ${id}`),
	withTag: () => Effect.succeed([]),
}

/** The plan of `chain` over `stored` (what the store holds: id → tag, closure, paths). */
const newPlan = (chain: DraftEventChain<typeof registry>, now: DateTime.Utc, stored: ReadonlyMap<string, StoredParent>) =>
	planAppend(registry, chain, {
		now,
		parents: (ids) =>
			Effect.succeed(new Map(ids.flatMap((id) => (stored.has(id) ? [[id, stored.get(id)!] as const] : [])))),
		backlinkPaths: true,
		derivePending: noMigrations,
		commutativity: noStoredReads,
	})

const remember = (stored: Map<string, StoredParent>, events: ReadonlyArray<PlannedEvent>) => {
	for (const e of events)
		if (!stored.has(e.id))
			stored.set(e.id, { tag: e.tag, flatIds: e.ancestorClosure, backlinkPaths: e.backlinkPaths })
}

/** A chain whose tags and backlinks were chosen at run time: the result type is not narrowed. */
const appendThrough = (
	store: EventStore["Service"],
	chain: DraftEventChain<typeof registry>
): Effect.Effect<{ readonly ids: ReadonlyArray<string>; readonly namedIds: Readonly<Record<string, string>> }, unknown> =>
	(store.append as (chain: unknown) => Effect.Effect<{ ids: ReadonlyArray<string>; namedIds: Record<string, string> }, unknown>)(chain)

const agrees = (input: { readonly stored: ReadonlyArray<StepValue>; readonly chain: ReadonlyArray<StepValue> }) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const now = yield* DateTime.now
		const stored = new Map<string, StoredParent>()

		// Events the store already holds, appended through it.
		const seed = buildChain(input.stored, { Root: [], Child: [] }, "s", false)
		const seedPlan = yield* newPlan(seed, now, stored)
		remember(stored, seedPlan.events)
		const seeded = yield* appendThrough(store, seed)
		const byTag = (tag: string) => seedPlan.events.filter((e) => e.tag === tag).map((e) => e.id)

		const chain = buildChain(input.chain, { Root: byTag("Root"), Child: byTag("Child") }, "c", true)
		const old = yield* oldPlan(registry, chain, now, stored)

		// Rule 1: the first backlink, in chain order, to the id nothing holds.
		const firstMissing = old.resolved.flatMap((node) =>
			Object.entries(node.resolvedBacklinks).flatMap(([backlink, id]) =>
				id === missingId ? [{ _tag: "MissingCausalParent", id, tag: node.tag, backlink }] : []
			)
		)[0]
		if (firstMissing !== undefined) {
			const refusedPlan = yield* newPlan(chain, now, stored).pipe(Effect.flip)
			const refusedAppend = yield* appendThrough(store, chain).pipe(Effect.flip)
			const notSeeded = old.ids.filter((id) => !seeded.ids.includes(id))
			const stored_ = yield* Effect.forEach(notSeeded, (id) =>
				store.getById(id).pipe(
					Effect.as(true),
					Effect.catchTag("EventNotFoundError", () => Effect.succeed(false))
				)
			)
			return (
				equal(seeded.ids, seedPlan.events.map((e) => e.id)) &&
				equal(refusedPlan, expect.objectContaining(firstMissing)) &&
				equal(refusedAppend, expect.objectContaining(firstMissing)) &&
				stored_.every((held) => !held)
			)
		}

		const planned = yield* newPlan(chain, now, stored)
		const appended = yield* appendThrough(store, chain)
		const readBack = yield* Effect.forEach(planned.events, (e) => store.getById(e.id))

		return (
			equal(seeded.ids, seedPlan.events.map((e) => e.id)) &&
			equal(planned.events.map((e) => e.id), old.ids) &&
			equal(planned.namedIds, old.namedIds) &&
			equal(planned.events.map((e) => e.ancestorClosure), old.ancestorClosures) &&
			equal(planned.events.map((e) => e.backlinkPaths), old.backlinkPaths) &&
			equal(planned.events.map((e) => e.encodedPayload), old.encodedPayloads) &&
			equal(appended.ids, old.ids) &&
			equal(appended.namedIds, old.namedIds) &&
			equal(readBack.map((node) => node.ancestorClosure), old.ancestorClosures)
		)
	}).pipe(Effect.provide(InMemoryStoreLayer(registry)))

const equal = (a: unknown, b: unknown): boolean => {
	try {
		expect(a).toEqual(b)
		return true
	} catch {
		return false
	}
}

/** Runs of the property; each builds a fresh memory store. */
const RUNS = 500

describe("planAppend (T18)", () => {
	it.effect(`gives the ids and closures of the old append path, refusing a missing parent (${RUNS} random chains)`, () =>
		Effect.gen(function* () {
			const result = yield* Arbitrary.checkEffect(script, agrees, { runs: RUNS, seed: 18 })
			expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
			expect(result).toMatchObject({ _tag: "Passed", runs: RUNS })
		})
	)
})
