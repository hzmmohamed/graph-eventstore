/**
 * Golden event ids, computed on Effect 3.21 (2026-10-28).
 *
 * An event's id is the content address of its canonically *encoded* payload
 * (`EventHash.ts`), so any change to how a payload schema encodes changes the
 * ids of events already in production. These literals pin the encoded form of
 * every payload feature the registries use: `DateTimeUtc` (ISO string),
 * optionals (omitted when absent), branded ids, unions, nested structs, a
 * `HashSet` composed from an array (iteration order is part of the id), a
 * union backlink and an optional backlink.
 *
 * They must pass unchanged after the Effect 4 migration (migration plan, Task
 * 2.1 and silent traps 1 and 7). A failure here means an encoding changed —
 * `Schema.DateTimeUtc` meaning the self schema, a `HashSet` iterating in a
 * different order — not that this test is stale. Never update a literal
 * without proving the old events still re-hash to their stored ids.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, HashSet, Schema as S, SchemaTransformation } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"

// --- payload features -------------------------------------------------------

const ThingId = S.String.pipe(S.brand("ThingId"))
const Day = S.Literals(["MON", "TUES", "WED", "THURS", "FRI", "SAT", "SUN"])
/** The shape `@routelab/events` uses for `AvailabilitySet`: an array on the wire, a HashSet in memory. */
const DaySet = S.Array(Day).pipe(
	S.decodeTo(
		S.HashSet(Day),
		SchemaTransformation.transform({
			decode: HashSet.fromIterable,
			encode: (set) => Array.from(set),
		})
	)
)
const Kind = S.Union([
	S.Literal("plain"),
	S.Struct({ type: S.Literal("weighted"), weight: S.Number }),
	S.Struct({ type: S.Literal("named"), name: S.Trimmed.check(S.isNonEmpty()) }),
])

const registry = new EventRegistry()
	.add("Root", { identity: { key: ["name"] }, payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Stamped", {
		identity: { key: ["root", "thing"] },
		payload: S.Struct({
			at: S.DateTimeUtcFromString,
			thing: ThingId,
			note: S.optional(S.String),
			count: S.optional(S.Int),
			kind: Kind,
			nested: S.Struct({
				n: S.Number,
				tags: S.Array(S.String),
				inner: S.Struct({ flag: S.Boolean, maybe: S.optional(S.NullOr(S.Number)) }),
			}),
			days: DaySet,
		}),
		backlinks: { root: "Root" },
	})
	.add("Other", { identity: { key: ["root"] }, payload: S.Struct({}), backlinks: { root: "Root" } })
	.add("Linked", {
		identity: { key: ["parent"] },
		payload: S.Struct({ n: S.Int, kind: Kind }),
		backlinks: (opt) => ({
			parent: ["Stamped", "Other"],
			successor: opt("Other"),
		}),
	})
	.seal()

// Fixed instants; the second one carries a fraction (truncated to the millisecond).
const T0 = DateTime.makeUnsafe("2026-01-02T03:04:05.678Z")
const T1 = DateTime.makeUnsafe(Date.UTC(2026, 0, 2, 3, 4, 6) + 0.5)

// --- the fixed events, in chain order ----------------------------------------

const root = { name: "golden" }
const stampedFull = {
	at: T0,
	thing: "thing-1" as typeof ThingId.Type,
	note: "with every optional present",
	count: 3,
	kind: { type: "weighted" as const, weight: 1.5 },
	nested: { n: 2, tags: ["b", "a"], inner: { flag: true, maybe: null } },
	days: HashSet.make("SUN", "MON", "FRI", "WED"),
}
const stampedSparse = {
	at: T0,
	thing: "thing-2" as typeof ThingId.Type,
	kind: "plain" as const,
	nested: { n: -0.25, tags: [], inner: { flag: false } },
	days: HashSet.make("TUES"),
}
const linkedWithSuccessor = { n: 1, kind: { type: "named" as const, name: "x" } }
const linkedWithoutSuccessor = { n: 2, kind: "plain" as const }

/** Ids computed on Effect 3.21.0. */
const GOLDEN = {
	root: "bciqhmkes3epwhmenn2eydiywuurksr5wzcvo5m6xsei3axzmr7k5nna",
	stampedFull: "bciqkl6xhwxdfiwemqx7zfoqotjaw5berxq2xtilmmof4nwo2rvge54i",
	stampedSparse: "bciqkk7lkn4i2tgieirfniokksgm36nkwndyfchuwcxet45zsrh7ypya",
	other: "bciqgkm22wl7ui3647w42njgvafcdgdms76hc7ouuppkj5s77yi4dewa",
	linkedWithSuccessor: "bciqcjntlynkpnaoqqkamvgonploptnq5mq7uf3idctuvuc4373cv2na",
	linkedWithoutSuccessor: "bciqjs42ridmzzqfak7hsbg3hwfeimygzox4w7gpaiosqctuj7biglay",
} as const

/** The encoded (wire) forms the ids commit to. */
const ENCODED = {
	stampedFull: {
		at: "2026-01-02T03:04:05.678Z",
		thing: "thing-1",
		note: "with every optional present",
		count: 3,
		kind: { type: "weighted", weight: 1.5 },
		nested: { n: 2, tags: ["b", "a"], inner: { flag: true, maybe: null } },
		// HashSet iteration order on Effect 3.21: not insertion order. Part of the id.
		days: ["MON", "SUN", "WED", "FRI"],
	},
	stampedSparse: {
		at: "2026-01-02T03:04:05.678Z",
		thing: "thing-2",
		kind: "plain",
		nested: { n: -0.25, tags: [], inner: { flag: false } },
		days: ["TUES"],
	},
} as const

/** What every store does before hashing: encode through the event's declared payload schema. */
const encode = (tag: keyof typeof registry.events, payload: unknown): unknown =>
	S.encodeUnknownSync(registry.events[tag].payload as S.Codec<unknown, unknown>)(payload)

describe("golden hashes (Effect 3.21 baseline)", () => {
	it("the payloads encode to the pinned wire forms", () => {
		expect(encode("Stamped", stampedFull)).toEqual(ENCODED.stampedFull)
		expect(encode("Stamped", stampedSparse)).toEqual(ENCODED.stampedSparse)
	})

	it("hashEvent over the encoded payloads reproduces the pinned ids", () => {
		const rootId = hashEvent({
			tag: "Root",
			payload: encode("Root", root),
			occurredAt: T0,
			backlinks: {},
		})
		const stampedFullId = hashEvent({
			tag: "Stamped",
			payload: encode("Stamped", stampedFull),
			occurredAt: T0,
			backlinks: { root: rootId },
		})
		const stampedSparseId = hashEvent({
			tag: "Stamped",
			payload: encode("Stamped", stampedSparse),
			occurredAt: T1,
			backlinks: { root: rootId },
		})
		const otherId = hashEvent({
			tag: "Other",
			payload: encode("Other", {}),
			occurredAt: T1,
			backlinks: { root: rootId },
		})
		const actual = {
			root: rootId,
			stampedFull: stampedFullId,
			stampedSparse: stampedSparseId,
			other: otherId,
			linkedWithSuccessor: hashEvent({
				tag: "Linked",
				payload: encode("Linked", linkedWithSuccessor),
				occurredAt: T0,
				backlinks: { parent: stampedFullId, successor: otherId },
			}),
			linkedWithoutSuccessor: hashEvent({
				tag: "Linked",
				payload: encode("Linked", linkedWithoutSuccessor),
				occurredAt: T1,
				backlinks: { parent: otherId },
			}),
		}
		expect(actual).toEqual(GOLDEN)
	})

	// A chain takes payloads in their wire form (`add` decodes through the
	// write schema), so this is also the round trip: wire → Type → wire → id.
	it.effect("the in-memory store mints the same ids for the same chain", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const chain = DraftEventChain.create(registry)
				.add("root", { tag: "Root", payload: root, backlinks: {}, occurredAt: T0 })
				.add("stampedFull", (ctx) => ({
					tag: "Stamped",
					payload: ENCODED.stampedFull,
					backlinks: { root: ctx.refs.root },
					occurredAt: T0,
				}))
				.add("stampedSparse", (ctx) => ({
					tag: "Stamped",
					payload: ENCODED.stampedSparse,
					backlinks: { root: ctx.refs.root },
					occurredAt: T1,
				}))
				.add("other", (ctx) => ({
					tag: "Other",
					payload: {},
					backlinks: { root: ctx.refs.root },
					occurredAt: T1,
				}))
				.add("linkedWithSuccessor", (ctx) => ({
					tag: "Linked",
					payload: linkedWithSuccessor,
					backlinks: { parent: ctx.refs.stampedFull, successor: ctx.refs.other },
					occurredAt: T0,
				}))
				.add("linkedWithoutSuccessor", (ctx) => ({
					tag: "Linked",
					payload: linkedWithoutSuccessor,
					backlinks: { parent: ctx.refs.other },
					occurredAt: T1,
				}))
			const { namedIds } = yield* store.append(chain)
			expect(namedIds).toEqual(GOLDEN)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})
