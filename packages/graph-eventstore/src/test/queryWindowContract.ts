import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { Layer } from "effect"
import type { SealedEventRegistry } from "../EventRegistry.js"

export type StoreLayerFactory = (registry: SealedEventRegistry) => Layer.Layer<EventStore, unknown>

export const windowRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Tick", {
		group: "Test",
		payload: S.Struct({ n: S.Number }),
		backlinks: {},
	})

const at = (ms: number) => DateTime.makeUnsafe(ms)
const T0 = 1_700_000_000_000

export const describeQueryWindowContract = (storeName: string, makeLayer: StoreLayerFactory) =>
	describe(`${storeName}: query window`, () => {
		it.effect("queryStream and queryCount honour a half-open occurredAt window", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* Effect.forEach([0, 1, 2, 3], (n) =>
					store.append(
						DraftEventChain.create(windowRegistry).addWithRef("t", {
							tag: "Tick",
							payload: { n },
							backlinks: {},
							occurredAt: at(T0 + n * 1_000),
						})
					)
				)
				const filter = makeLineageEventFilter(windowRegistry, "Tick", {
					occurredAt: { from: at(T0 + 1_000), to: at(T0 + 3_000) },
				})
				const got = yield* store.queryStream([filter]).pipe(
					Effect.flatMap(Stream.runCollect),
					Effect.map((xs) => Array.from(xs))
				)
				expect(got.map((e) => (e.payload as { n: number }).n)).toEqual([1, 2])
				expect(yield* store.queryCount([filter])).toBe(2)
			}).pipe(Effect.provide(makeLayer(windowRegistry)))
		)
	})
