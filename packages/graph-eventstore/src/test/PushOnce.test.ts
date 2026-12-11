/**
 * `pushOnce` when the hub rejects a chain: the cycle reports the rejection and
 * the event stays pending. No store records per-event sync failures in 0.1
 * (T28), so a rejection is logged and the chain is offered again next cycle.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { PushSchedulerLive } from "../PushScheduler.js"
import { Sender, pushOnce } from "../SyncClient.js"
import { ChainValidationError } from "../SyncPorts.js"
import { pendingEvents } from "./pendingEvents.js"

const registry = new EventRegistry().add("Noted", {
	domain: "Notes",
	payload: S.Struct({ text: S.String }),
	backlinks: {},
})

const rejectingSender = Layer.succeed(Sender, {
	submit: (request) =>
		Effect.fail(new ChainValidationError({ chainId: request.chain.chainId, message: "refused" })),
	submitBatch: (chains) =>
		Effect.succeed(
			chains.map((chain) => new ChainValidationError({ chainId: chain.chainId, message: "refused" }))
		),
})

describe("pushOnce", () => {
	it.effect("a rejected chain is reported and stays pending", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).add("note", {
					tag: "Noted",
					payload: { text: "hello" },
					backlinks: {},
				})
			)

			const cycle = yield* pushOnce({ batchSize: 10, maxEventsPerBatch: 100 })

			expect(cycle).toMatchObject({ _tag: "Sent", acked: 0, rejectedChains: 1 })
			expect(yield* pendingEvents).toHaveLength(1)
		}).pipe(
			Effect.provide(
				Layer.mergeAll(PushSchedulerLive("device-1"), rejectingSender).pipe(
					Layer.provideMerge(InMemoryStoreLayer(registry))
				)
			)
		)
	)
})
