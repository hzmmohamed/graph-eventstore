/**
 * The memory store, the reference every other store is compared with, under the conformance suite and the
 * differential test; and the differential test catching a store that diverges.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Stream } from "effect"
import * as fc from "fast-check"
import { EventStore } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"

import { compare, everyCapability, libraryRegistry, runConformance, runDifferential } from "../index.js"
import * as History from "../laws/History.js"

import type { SealedEventRegistry } from "graph-eventstore"

runConformance("in-memory store", InMemoryStoreLayer, everyCapability, [], (registry) => InMemoryStoreLayer(registry))

describe("in-memory store: differential", () => {
	runDifferential("in-memory store", (registry) => InMemoryStoreLayer(registry))
})

/** The memory store with its reads changed by `change`: a store that diverges, for the test to catch. */
const divergent = (change: <A>(read: ReadonlyArray<A>) => ReadonlyArray<A>) => (registry: SealedEventRegistry) =>
	Layer.effect(
		EventStore,
		Effect.map(EventStore, (store) => ({
			...store,
			query: ((filter: Parameters<typeof store.query>[0], options: Parameters<typeof store.query>[1]) =>
				Effect.map(store.query(filter, options), (stream: Stream.Stream<unknown, unknown>) =>
					Stream.fromIterableEffect(Effect.map(Stream.runCollect(stream), (all) => change(all)))
				)) as unknown as typeof store.query,
		}))
	).pipe(Layer.provide(InMemoryStoreLayer(registry)))

describe("the differential test catches a divergent store", () => {
	// Histories with at least one backlink, so order and parents can differ.
	const histories = History.accepted(libraryRegistry, { maxEvents: 8 }).arbitrary.filter((plan) =>
		plan.events.some((event) => Object.keys(event.parents).length > 0)
	)
	const plan = fc.sample(histories, { numRuns: 1, seed: 7 })[0]

	it.effect("a store that reads children before parents", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(compare(divergent((read) => [...read].reverse()), plan))
			expect(Exit.isFailure(exit)).toBe(true)
			expect(String(Exit.isFailure(exit) && exit.cause)).toContain("before its parent")
		})
	)

	it.effect("a store that loses an event", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(compare(divergent((read) => read.slice(0, -1)), plan))
			expect(Exit.isFailure(exit)).toBe(true)
			expect(String(Exit.isFailure(exit) && exit.cause)).toContain("missing")
		})
	)

	it.effect("the memory store itself", () => compare((registry) => InMemoryStoreLayer(registry), plan))
})
