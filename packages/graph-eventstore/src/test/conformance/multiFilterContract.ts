/**
 * Several filters in one read (B2). Contract rule 3 removes the list as a
 * carrier of meaning; its intent is the union, each filter evaluated on its
 * own: neither payload predicates (B2) nor `tracesTo` lineage (B38) are
 * pooled across filters. These cases use today's list API; PR33 (T22) rewrites them as
 * `Filter.or(...)`.
 */
import { describe, expect } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { itEffectUnless } from "./store.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { LineageEventFilter } from "../../LineageEventFilter.js"
import type { ConformanceStore } from "./store.js"

const Named = S.Struct({ name: S.String })

const multiRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Network", { group: "Test", payload: Named, backlinks: {} })
	.add("Item", { group: "Test", payload: Named, backlinks: { network: "Network" } })
	.add("Note", { group: "Test", payload: Named, backlinks: {} })

type Reg = typeof multiRegistry

/** Two networks with an item each, and two notes. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const network = (name: string) =>
		Effect.map(
			store.append(
				DraftEventChain.create(multiRegistry).addWithRef("network", {
					tag: "Network",
					payload: { name },
					backlinks: {},
				})
			),
			(r) => r.namedIds.network
		)
	const item = (network: EventIdBrand<"Network">, name: string) =>
		store.append(
			DraftEventChain.create(multiRegistry).add({
				tag: "Item",
				payload: { name },
				backlinks: { network },
			})
		)
	const note = (name: string) =>
		store.append(
			DraftEventChain.create(multiRegistry).add({ tag: "Note", payload: { name }, backlinks: {} })
		)
	const n1 = yield* network("n1")
	const n2 = yield* network("n2")
	yield* item(n1, "a")
	yield* item(n2, "b")
	yield* note("x")
	yield* note("y")
	return { n1, n2 }
})

const read = (filters: ReadonlyArray<LineageEventFilter<Reg>>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const events = yield* store.queryStream(filters).pipe(Effect.flatMap(Stream.runCollect))
		return {
			names: Array.from(events)
				.map((e) => (e.payload as { name: string }).name)
				.sort(),
			count: yield* store.queryCount(filters),
		}
	})

export const describeMultiFilterContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: several filters in one read`, () => {
		itEffectUnless(subject, "B2")(
			"filters with different payload predicates each select their own events (B2)",
			() =>
				Effect.gen(function* () {
					yield* seed
					expect(
						yield* read([
							makeLineageEventFilter(multiRegistry, "Item", {
								payload: { "==": [{ var: "name" }, "a"] },
							}),
							makeLineageEventFilter(multiRegistry, "Note", {
								payload: { "==": [{ var: "name" }, "x"] },
							}),
						])
					).toEqual({ names: ["a", "x"], count: 2 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)

		// The lineage half of B2, split out as B38: every store pools it.
		itEffectUnless(subject, "B38")(
			"filters with different tracesTo each select their own lineage (B38)",
			() =>
				Effect.gen(function* () {
					const { n1, n2 } = yield* seed
					expect(
						yield* read([
							makeLineageEventFilter(multiRegistry, "Item", { tracesTo: { Network: [n1] } }),
							makeLineageEventFilter(multiRegistry, "Item", { tracesTo: { Network: [n2] } }),
						])
					).toEqual({ names: ["a", "b"], count: 2 })
				}).pipe(Effect.provide(subject.layer(multiRegistry)))
		)
	})
