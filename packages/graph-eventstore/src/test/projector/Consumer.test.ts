/**
 * The consumer's freshness rules (freshness SLA §3.1, §3.4, §1.1; T2) under
 * `TestClock`, over the memory store: the linger starts at the first
 * available item and ends at the cap; linger 0 takes at once; an idle advance
 * never lingers; samples count in the SLI only after the tenure's first
 * catch-up and never while paused; the current-latency gauge is 0 at the
 * position and the age of the oldest pending event otherwise.
 */
import { describe, expect, it } from "@effect/vitest"
import { Clock, DateTime, Effect, Fiber, Metric, Option, Schema as S } from "effect"
import { TestClock } from "effect/testing"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../../GraphEventStoreClientMemory.js"
import * as Consumer from "../../projector/Consumer.js"
import * as Feed from "../../projector/Feed.js"
import { Freshness } from "../../projector/Freshness.js"

const registry = new EventRegistry()
	.defineGroups({ T: { label: "T", description: "" } })
	.add("Mine", { group: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("Other", { group: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })

const append = (tag: "Mine" | "Other", n: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry).add({
				tag,
				payload: { n },
				backlinks: {},
				occurredAt: DateTime.makeUnsafe(n * 1_000),
			})
		)
	)

/** Let the feed's reader (10 ms poll) see what was appended. */
const settle = TestClock.adjust("10 millis").pipe(Effect.andThen(Effect.yieldNow))

const setup = (id: string, freshness: Freshness) =>
	Effect.gen(function* () {
		const feed = yield* Feed.make({ pollInterval: "10 millis" })
		const consumer = yield* Consumer.make(feed, { id, tags: ["Mine"], freshness })
		return { feed, consumer }
	})

const gauge = (metric: Metric.Gauge<number>, id: string) =>
	Effect.map(Metric.value(Metric.withAttributes(metric, { projector: id })), (s) => s.value)

const counter = (metric: Metric.Counter<number>, id: string) =>
	Effect.map(Metric.value(Metric.withAttributes(metric, { projector: id })), (s) => s.count)

describe("consumer freshness", () => {
	it.effect("linger 300 ms: a second item at 100 ms lands in the same take, at 300 ms", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup(
				"linger",
				Freshness.of("5 seconds", { linger: "300 millis", maxBatch: 10 })
			)
			const woke = yield* Effect.forkChild(consumer.wake(0))
			yield* append("Mine", 1)
			yield* settle
			yield* TestClock.adjust("90 millis")
			yield* append("Mine", 2)
			yield* settle
			expect(woke.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust("200 millis")
			yield* Fiber.join(woke)
			const taken = yield* consumer.take(0, yield* consumer.position, consumer.limit(1_000))
			expect(Arr.map(taken.items, (i) => i.sequenceNumber)).toEqual([1, 2])
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("linger 0 takes the first item at once", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup("at_once", Freshness.INTERACTIVE)
			const woke = yield* Effect.forkChild(consumer.wake(0))
			yield* append("Mine", 1)
			yield* settle
			yield* Fiber.join(woke)
			expect(consumer.limit(1_000)).toBe(200)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("the cap ends the linger early", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup(
				"cap",
				Freshness.of("1 minute", { linger: "2 seconds", maxBatch: 2 })
			)
			const woke = yield* Effect.forkChild(consumer.wake(0))
			yield* append("Mine", 1)
			yield* settle
			expect(woke.pollUnsafe()).toBeUndefined()
			yield* append("Mine", 2)
			yield* settle
			yield* Fiber.join(woke)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("an idle advance (nothing of its tags) never lingers", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup("idle", Freshness.ANALYTIC)
			const woke = yield* Effect.forkChild(consumer.wake(0))
			yield* append("Other", 1)
			yield* settle
			yield* Fiber.join(woke)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("samples count in the SLI only after the first catch-up, and never while paused", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup("sli", Freshness.of("1 second"))
			yield* append("Mine", 1)
			yield* settle
			const taken = yield* consumer.take(0, yield* consumer.position, 10)
			const committedAt = (yield* Clock.currentTimeMillis) + 500
			yield* consumer.committed(taken.items, Option.some(committedAt))
			expect(yield* counter(Feed.metrics.applyTotal, "sli")).toBe(0)
			yield* consumer.idle(taken.upTo)
			yield* consumer.committed(taken.items, Option.some(committedAt))
			yield* consumer.committed(taken.items, Option.some(committedAt + 1_000))
			expect(yield* counter(Feed.metrics.applyTotal, "sli")).toBe(2)
			expect(yield* counter(Feed.metrics.applyWithin, "sli")).toBe(1)
			yield* consumer.setPaused(true)
			yield* consumer.committed(taken.items, Option.some(committedAt))
			expect(yield* counter(Feed.metrics.applyTotal, "sli")).toBe(2)
			expect(yield* gauge(Feed.metrics.slaPaused, "sli")).toBe(1)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("the current latency is 0 at the position and the pending event's age otherwise", () =>
		Effect.gen(function* () {
			const { consumer } = yield* setup("gauge", Freshness.NEAR)
			yield* append("Other", 1)
			yield* settle
			yield* consumer.idle(1)
			yield* TestClock.adjust("1 second")
			expect(yield* gauge(Feed.metrics.currentLatency, "gauge")).toBe(0)
			yield* append("Mine", 2)
			yield* settle
			yield* TestClock.adjust("5 seconds")
			expect(yield* gauge(Feed.metrics.currentLatency, "gauge")).toBeGreaterThanOrEqual(4)
			const taken = yield* consumer.take(1, yield* consumer.position, 10)
			yield* consumer.committed(taken.items, Option.none())
			yield* consumer.idle(taken.upTo)
			yield* TestClock.adjust("1 second")
			expect(yield* gauge(Feed.metrics.currentLatency, "gauge")).toBe(0)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})
