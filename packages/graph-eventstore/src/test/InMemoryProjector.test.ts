import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S, SubscriptionRef } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { InMemoryProjector } from "../InMemoryProjector.js"
import { SyncQueue } from "../SyncPorts.js"

const registry = new EventRegistry()
	.add("UserAccountCreated", {
		domain: "Identity",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})

const nameProjector = InMemoryProjector.for(registry)
	.events(["UserAccountCreated"])
	.withInitialState((): readonly string[] => [])
	.handle("UserAccountCreated", (state, event) => Effect.succeed([...state, event.payload.name]))
	.build()

const appendUser = (name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry).add("user", {
				tag: "UserAccountCreated",
				payload: { name },
				backlinks: {},
			})
		)
	)

const storeLayer = () => InMemoryStoreLayer(registry)

describe("InMemoryProjector over the memory store", () => {
	it.live("execute folds history without sequence bounds", () =>
		Effect.gen(function* () {
			yield* appendUser("Alice")
			yield* appendUser("Bob")
			const names = yield* nameProjector.execute
			expect([...names].sort()).toEqual(["Alice", "Bob"])
		}).pipe(Effect.provide(storeLayer()))
	)

	it.live("startFrom folds only the events after a store position", () =>
		Effect.gen(function* () {
			const alice = yield* appendUser("Alice")
			yield* appendUser("Bob")
			const afterAlice = InMemoryProjector.for(registry)
				.events(["UserAccountCreated"])
				.startFrom(Effect.succeed(alice.position))
				.withInitialState((): readonly string[] => [])
				.handle("UserAccountCreated", (state, event) => Effect.succeed([...state, event.payload.name]))
				.build()
			expect(yield* afterAlice.execute).toEqual(["Bob"])
		}).pipe(Effect.provide(storeLayer()))
	)

	it.live("executeLive in changes mode re-projects on append", () =>
		Effect.gen(function* () {
			yield* appendUser("Alice")

			const ref = yield* nameProjector.executeLive({
				mode: "changes",
				debounce: "10 millis",
			})
			expect(yield* SubscriptionRef.get(ref)).toEqual(["Alice"])

			yield* appendUser("Bob")
			// Let the debounce window close and the re-projection land.
			yield* Effect.sleep("200 millis")

			const names = yield* SubscriptionRef.get(ref)
			expect([...names].sort()).toEqual(["Alice", "Bob"])
		}).pipe(Effect.provide(storeLayer()))
	)

	it.live("changes mode folds each new event in once, and ignores sync bookkeeping", () =>
		Effect.gen(function* () {
			let handlerCalls = 0
			const counting = InMemoryProjector.for(registry)
				.events(["UserAccountCreated"])
				.withInitialState((): number => 0)
				.handle("UserAccountCreated", (n) =>
					Effect.sync(() => {
						handlerCalls++
						return n + 1
					})
				)
				.build()

			yield* appendUser("Alice")
			const ref = yield* counting.executeLive({
				mode: "changes",
				debounce: "10 millis",
			})
			// History folds once.
			expect(handlerCalls).toBe(1)

			const bob = yield* appendUser("Bob")
			yield* Effect.sleep("200 millis")
			expect(yield* SubscriptionRef.get(ref)).toBe(2)
			// Bob is folded in; history is not folded again.
			expect(handlerCalls).toBe(2)
			const afterArrival = handlerCalls

			// A rewrite of Bob's metadata: must NOT refold.
			yield* Effect.flatMap(SyncQueue, (q) => q.recordSyncOutcome([bob.namedIds.user], { _tag: "Synced" }))
			yield* Effect.sleep("200 millis")
			expect(handlerCalls).toBe(afterArrival)
		}).pipe(Effect.provide(storeLayer()))
	)
})
