import { Prunable } from "../../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { SyncQueue, SyncStatus } from "../../SyncPorts.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { ConformanceStore } from "./store.js"

/**
 * `deleteEvents`, the same in every store (rules in EventDeletion.ts): a
 * synced or local-only event with no stored descendant outside the call goes;
 * a pending one or one with such a descendant refuses the whole call.
 */

const deleteRegistry = new EventRegistry()
	.add("Network", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Item", {
		domain: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: { network: "Network" },
	})
	.add("Fix", {
		domain: "Test",
		payload: S.Struct({ at: S.Number }),
		backlinks: { network: "Network" },
	})
	.add("Draft", {
		domain: "Test",
		payload: S.Struct({ answer: S.String }),
		backlinks: { item: "Item" },
	})

const LOCAL_ONLY = { localOnlyTags: ["Draft"] } as const

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(deleteRegistry)
			.add("network", { tag: "Network", payload: { name: "n" }, backlinks: {} })
			.add("item", (ctx) => ({
				tag: "Item",
				payload: { name: "i" },
				backlinks: { network: ctx.refs.network },
			}))
			.add("fix1", (ctx) => ({
				tag: "Fix",
				payload: { at: 1 },
				backlinks: { network: ctx.refs.network },
			}))
			.add("fix2", (ctx) => ({
				tag: "Fix",
				payload: { at: 2 },
				backlinks: { network: ctx.refs.network },
			}))
			.add("draft", (ctx) => ({
				tag: "Draft",
				payload: { answer: "a" },
				backlinks: { item: ctx.refs.item },
			}))
	)
	return namedIds
})

const idsOf = (tag: "Fix" | "Draft" | "Item", network: EventIdBrand<"Network">) =>
	Effect.flatMap(EventStore, (store) =>
		store
			.query(makeLineageEventFilter(deleteRegistry, tag, { tracesTo: { Network: [network] } }))
			.pipe(
				Effect.flatMap(Stream.runCollect),
				Effect.map((events) => Array.from(events, (e) => String(e.id)).sort())
			)
	)

const refusalOf = (ids: ReadonlyArray<string>) =>
	Effect.flatMap(Prunable, (prunable) =>
		prunable.deleteEvents(ids).pipe(
			Effect.flip,
			Effect.map((error) =>
				error._tag === "EventDeletionRefused"
					? error.refused.map((r) => `${r.id}:${r.reason}`).sort()
					: [`unexpected ${error._tag}`]
			)
		)
	)

export const describeDeleteContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: deleteEvents`, () => {
		// Deletion's rules read sync state: a pending event refuses.
		const unable = !subject.capabilities.prunable || !subject.capabilities.syncQueue

		it.effect.skipIf(unable)("deletes synced and local-only leaves; the rest reads as before", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const queue = yield* SyncQueue
				const status = yield* SyncStatus
				const prunable = yield* Prunable
				const { network, item, fix1, fix2, draft } = yield* seed
				yield* queue.recordSyncOutcome([network, item, fix1, fix2], { _tag: "Synced" })
				const itemBefore = yield* store.getById(item)

				expect(yield* prunable.deleteEvents([fix1, draft])).toBe(2)

				expect(yield* idsOf("Fix", network)).toEqual([fix2])
				expect(yield* idsOf("Draft", network)).toEqual([])
				expect(
					yield* store.getById(fix1).pipe(
						Effect.flip,
						Effect.map((e) => e._tag)
					)
				).toBe("EventNotFoundError")
				const itemAfter = yield* store.getById(item)
				expect(itemAfter.id).toBe(itemBefore.id)
				expect(itemAfter.ancestorClosure).toEqual(itemBefore.ancestorClosure)
				const stats = yield* status.syncProgress()
				expect(stats.find((s) => s.tag === "Draft")?.localOnly ?? 0).toBe(0)
				expect(
					(stats.find((s) => s.tag === "Fix")?.uploaded ?? 0) +
						(stats.find((s) => s.tag === "Fix")?.received ?? 0)
				).toBe(1)

				// A retry is a no-op; unknown ids are ignored.
				expect(yield* prunable.deleteEvents([fix1, draft, "bunknown"])).toBe(0)
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		// A cache in front of the store must not serve what was deleted (B11).
		it.effect.skipIf(unable)("getById after delete fails with EventNotFoundError (B11)", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const queue = yield* SyncQueue
				const prunable = yield* Prunable
				const { network, item, fix1, fix2 } = yield* seed
				yield* queue.recordSyncOutcome([network, item, fix1, fix2], { _tag: "Synced" })
				expect(String((yield* store.getById(fix1)).id)).toBe(String(fix1)) // now cached
				expect(yield* prunable.deleteEvents([fix1])).toBe(1)
				expect(
					yield* store.getById(fix1).pipe(
						Effect.flip,
						Effect.map((e) => e._tag)
					)
				).toBe("EventNotFoundError")
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("refuses a pending event and deletes nothing", () =>
			Effect.gen(function* () {
				const { network, fix1, draft } = yield* seed

				expect(yield* refusalOf([fix1, draft])).toEqual([`${fix1}:PENDING`])
				expect(yield* idsOf("Fix", network)).toContain(fix1)
				expect(yield* idsOf("Draft", network)).toEqual([draft])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("refuses an event with a stored descendant, unless the descendant goes too", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const queue = yield* SyncQueue
				const prunable = yield* Prunable
				const { network, item, fix1, fix2, draft } = yield* seed
				yield* queue.recordSyncOutcome([network, item, fix1, fix2], { _tag: "Synced" })

				expect(yield* refusalOf([item])).toEqual([`${item}:HAS_DESCENDANTS`])
				// Transitive: the network's item and fixes (and the item's draft) stay.
				expect(yield* refusalOf([network, fix1])).toEqual([`${network}:HAS_DESCENDANTS`])
				expect(yield* idsOf("Fix", network)).toEqual([fix1, fix2].sort())

				expect(yield* prunable.deleteEvents([item, draft])).toBe(2)
				expect(yield* idsOf("Item", network)).toEqual([])
				expect(yield* idsOf("Draft", network)).toEqual([])
				expect(yield* idsOf("Fix", network)).toEqual([fix1, fix2].sort())
			}).pipe(Effect.provide(subject.layer(deleteRegistry, LOCAL_ONLY)))
		)

		it.effect.skipIf(unable)("without the local-only option, an unsynced draft is pending", () =>
			Effect.gen(function* () {
				const { draft } = yield* seed
				expect(yield* refusalOf([draft])).toEqual([`${draft}:PENDING`])
			}).pipe(Effect.provide(subject.layer(deleteRegistry, {})))
		)
	})
