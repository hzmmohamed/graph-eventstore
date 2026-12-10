import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryProjector } from "../InMemoryProjector.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { EventStoreReader } from "../GraphEventStoreClient.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { LocalOnlyOptions } from "../LocalOnly.js"
import type { Layer } from "effect"

/**
 * Local-only tags, the same in every store: an event of such a tag is
 * appended, read back, queried and folded like any other, and is never
 * pending, never in a chain, never marked synced and never counted as waiting.
 */

export type LocalOnlyStoreLayerFactory = (
	registry: SealedEventRegistry,
	options: LocalOnlyOptions
) => Layer.Layer<EventStore | EventStoreReader, unknown>

export const localOnlyRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Network", { group: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Item", {
		group: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: { network: "Network" },
	})
	.add("Draft", {
		group: "Test",
		payload: S.Struct({ answer: S.String }),
		backlinks: { item: "Item" },
	})

/** A registry where a normal event backlinks the local-only one: refused. */
const backlinkedRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Network", { group: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Draft", {
		group: "Test",
		payload: S.Struct({ answer: S.String }),
		backlinks: { network: "Network" },
	})
	.add("Submitted", {
		group: "Test",
		payload: S.Struct({ answer: S.String }),
		backlinks: { draft: "Draft" },
	})

const LOCAL_ONLY = { localOnlyTags: ["Draft"] } as const

const draftProjector = InMemoryProjector.for(localOnlyRegistry)
	.events(["Draft"])
	.withInitialState((): ReadonlyArray<string> => [])
	.handle("Draft", (answers, event) => Effect.succeed([...answers, event.payload.answer]))
	.build()

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(localOnlyRegistry)
			.addWithRef("network", { tag: "Network", payload: { name: "n" }, backlinks: {} })
			.addWithRef("item", (ctx) => ({
				tag: "Item",
				payload: { name: "i" },
				backlinks: { network: ctx.refs.network },
			}))
	)
	return namedIds
})

const appendDraft = (item: EventIdBrand<"Item">, answer: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(localOnlyRegistry)
				.addWithRef("draft", (ctx) => ({
					tag: "Draft",
					payload: { answer },
					backlinks: { item: ctx.input("item", "Item") },
				}))
				.provide({ item })
		)
	).pipe(Effect.map((r) => r.namedIds.draft))

const pendingIds = Effect.flatMap(EventStore, (store) =>
	Effect.map(store.getPendingLocalEvents(), (events) => events.map((e) => e.id))
)

const chainedIds = Effect.flatMap(EventStore, (store) =>
	Effect.map(store.getPendingChains("device-1"), (chains) =>
		chains.flatMap((chain) => chain.events.map((e) => String(e.id)))
	)
)

const defectMessage = (exit: Exit.Exit<unknown, unknown>): string =>
	Exit.isFailure(exit)
		? Cause.prettyErrors(exit.cause)
				.map((e) => e.message)
				.join("\n")
		: ""

export const describeLocalOnlyContract = (
	storeName: string,
	makeLayer: LocalOnlyStoreLayerFactory,
	options: { readonly parking: boolean }
) =>
	describe(`${storeName}: local-only tags`, () => {
		it.effect("a local-only event is read, queried and folded, and never pending", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { network, item } = yield* seed
				const draft = yield* appendDraft(item, "first")

				const read = yield* store.getById(draft)
				expect(read.tag).toBe("Draft")
				const queried = Array.from(
					yield* store
						.queryStream([
							makeLineageEventFilter(localOnlyRegistry, "Draft", { tracesTo: { Item: [item] } }),
						])
						.pipe(Effect.flatMap(Stream.runCollect))
				)
				expect(queried.map((e) => e.id)).toEqual([draft])
				expect(yield* draftProjector.execute).toEqual(["first"])

				// The normal parent and child beside it still pend and chain.
				expect([...(yield* pendingIds)].sort()).toEqual([network, item].sort())
				expect([...(yield* chainedIds)].sort()).toEqual([network, item].sort())

				const stats = yield* store.localStats()
				expect(stats.find((s) => s.tag === "Draft")).toMatchObject({
					pending: 0,
					uploaded: 0,
					blocked: 0,
					received: 0,
					localOnly: 1,
				})
				expect(stats.find((s) => s.tag === "Item")).toMatchObject({ pending: 1, localOnly: 0 })
			}).pipe(Effect.provide(makeLayer(localOnlyRegistry, LOCAL_ONLY)))
		)

		it.effect("marking synced ignores a local-only event", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { network, item } = yield* seed
				const draft = yield* appendDraft(item, "first")

				yield* store.markEventsSynced([draft, network])
				expect(yield* pendingIds).toEqual([item])
				const stats = yield* store.localStats()
				expect(stats.find((s) => s.tag === "Draft")).toMatchObject({ uploaded: 0, localOnly: 1 })
				// Still there to fold.
				expect(yield* draftProjector.execute).toEqual(["first"])
			}).pipe(Effect.provide(makeLayer(localOnlyRegistry, LOCAL_ONLY)))
		)

		it.effect("without the option the same event pends like any other", () =>
			Effect.gen(function* () {
				const { item } = yield* seed
				const draft = yield* appendDraft(item, "first")
				expect(yield* pendingIds).toContain(draft)
			}).pipe(Effect.provide(makeLayer(localOnlyRegistry, {})))
		)

		if (options.parking)
			it.effect("is never parked and never counted in a scope's progress", () =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const { network, item } = yield* seed
					const draft = yield* appendDraft(item, "first")

					yield* store.recordSyncFailure([draft], "refused", 1)
					expect(yield* store.getParkedEvents()).toEqual([])
					expect([...(yield* pendingIds)].sort()).toEqual([network, item].sort())

					const progress = yield* store.scopeProgress([])
					expect(progress.unmatched).toMatchObject({ total: 2, pending: 2, blocked: 0 })
				}).pipe(Effect.provide(makeLayer(localOnlyRegistry, LOCAL_ONLY)))
			)

		it.effect("layer construction dies when an event backlinks a local-only tag", () =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					Effect.asVoid(EventStore).pipe(Effect.provide(makeLayer(backlinkedRegistry, LOCAL_ONLY)))
				)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(defectMessage(exit)).toContain("Submitted.draft -> Draft")
			})
		)

		it.effect("layer construction dies on a tag the registry does not define", () =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(
					Effect.asVoid(EventStore).pipe(
						Effect.provide(makeLayer(localOnlyRegistry, { localOnlyTags: ["Drafts"] }))
					)
				)
				expect(defectMessage(exit)).toContain("Drafts")
			})
		)
	})
