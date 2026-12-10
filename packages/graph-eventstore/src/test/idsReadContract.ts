import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { EventIdBrand } from "../GraphNode.js"
import type { LineageEventFilter } from "../LineageEventFilter.js"
import type { StoreLayerFactory } from "./queryWindowContract.js"

/**
 * `ids` filters, the same in every store (chained lineage filters §3e3): a
 * filter with ids reads exactly those events of its tag, with its lineage and
 * predicate; empty ids read nothing; in a multi-filter read each filter's ids
 * restrict only that filter. In a context, an `ids` filter conflicts only
 * when one of its ids is appended after the snapshot.
 */
export const idsRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Network", { group: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Item", {
		group: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: { network: "Network" },
	})
	.add("Note", { group: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })

type Reg = typeof idsRegistry

const T0 = DateTime.makeUnsafe(1_700_000_000_000)

const item = (network: EventIdBrand<"Network">, name: string) =>
	DraftEventChain.create(idsRegistry).addWithRef("item", {
		tag: "Item",
		payload: { name },
		backlinks: { network },
		occurredAt: T0,
	})

const note = (name: string) =>
	DraftEventChain.create(idsRegistry).add({ tag: "Note", payload: { name }, backlinks: {} })

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const network = (yield* store.append(
		DraftEventChain.create(idsRegistry).addWithRef("network", {
			tag: "Network",
			payload: { name: "n" },
			backlinks: {},
		})
	)).namedIds.network
	const items = yield* Effect.forEach(["a", "b", "c"], (name) =>
		Effect.map(store.append(item(network, name)), (r) => r.namedIds.item)
	)
	yield* store.append(note("x"))
	return { network, items }
})

const names = (filters: ReadonlyArray<LineageEventFilter<Reg>>) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const read = yield* store.queryStream(filters).pipe(Effect.flatMap(Stream.runCollect))
		return Array.from(read)
			.map((e) => (e.payload as { name: string }).name)
			.sort()
	})

export const describeIdsReadContract = (
	storeName: string,
	makeLayer: StoreLayerFactory,
	options: { readonly contexts: boolean }
) =>
	describe(`${storeName}: ids filters`, () => {
		it.effect("reads exactly the ids, with the filter's lineage and predicate", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { network, items } = yield* seed
				const [a, b, c] = [items[0]!, items[1]!, items[2]!]
				const byIds = makeLineageEventFilter(idsRegistry, "Item", { ids: [a, c] })
				expect(yield* names([byIds])).toEqual(["a", "c"])
				expect(yield* store.queryCount([byIds])).toBe(2)
				expect(
					yield* names([
						makeLineageEventFilter(idsRegistry, "Item", {
							ids: [a, b],
							tracesTo: { Network: [network] },
							payload: { "==": [{ var: "name" }, "b"] },
						}),
					])
				).toEqual(["b"])
				const none = makeLineageEventFilter(idsRegistry, "Item", { ids: [] })
				expect(yield* names([none])).toEqual([])
				expect(yield* store.queryCount([none])).toBe(0)
				// Per filter: the notes' filter names no ids.
				expect(
					yield* names([
						makeLineageEventFilter(idsRegistry, "Item", { ids: [b] }),
						makeLineageEventFilter(idsRegistry, "Note"),
					])
				).toEqual(["b", "x"])
			}).pipe(Effect.provide(makeLayer(idsRegistry)))
		)

		if (options.contexts)
			it.effect("conflicts only when one of its ids is appended after the snapshot", () =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const { network, items } = yield* seed
					// An item not yet in the store, whose id is known (content-addressed).
					const future = hashEvent({
						tag: "Item",
						payload: { name: "later" },
						occurredAt: T0,
						backlinks: { network },
					})
					const filters = {
						items: makeLineageEventFilter(idsRegistry, "Item", { ids: [items[0]!, future] }),
					}

					// Another item of the tag after the snapshot: not one of the ids.
					const first = yield* store.captureContext<Reg, typeof filters>(filters)
					expect(Array.from(yield* Stream.runCollect(first.streams.items)).length).toBe(1)
					yield* store.append(item(network, "d"))
					expect(
						(yield* store.append(note("first"), { validatedAgainst: first }).pipe(Effect.result))
							._tag
					).toBe("Success")

					// One of the ids, absent from the snapshot, appended after it.
					const second = yield* store.captureContext<Reg, typeof filters>(filters)
					const appended = yield* store.append(item(network, "later"))
					expect(appended.namedIds.item).toBe(future)
					const result = yield* store
						.append(note("stale"), { validatedAgainst: second })
						.pipe(Effect.result)
					expect(result._tag).toBe("Failure")
					if (result._tag === "Failure") expect(result.failure._tag).toBe("OptimisticLockError")
				}).pipe(Effect.provide(makeLayer(idsRegistry)))
			)
	})
