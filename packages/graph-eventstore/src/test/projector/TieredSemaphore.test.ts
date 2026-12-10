/**
 * Reserved permits per priority (freshness SLA §3.3, T3): an interactive
 * acquire is never blocked by lower priorities holding everything they may
 * hold; an analytic one never takes a reserve above its own; and contended,
 * interrupted acquires leave every permit where it was.
 */
import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Option, Random } from "effect"
import * as Arr from "effect/Array"

import type { Priority } from "../../projector/Freshness.js"
import * as TieredSemaphore from "../../projector/TieredSemaphore.js"

/** Holds a permit of `priority` until `release`; resolves `held` once it has it. */
const hold = (s: TieredSemaphore.TieredSemaphore, priority: Priority) =>
	Effect.gen(function* () {
		const held = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()
		const fiber = yield* Effect.forkChild(
			s.withPermit(
				priority,
				Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release)))
			)
		)
		return { held, release, fiber }
	})

/** Whether `priority` gets a permit at once. */
const immediate = (s: TieredSemaphore.TieredSemaphore, priority: Priority) =>
	Effect.map(Effect.timeoutOption(s.withPermit(priority, Effect.void), "50 millis"), Option.isSome)

describe("TieredSemaphore", () => {
	it.live(
		"NEAR and ANALYTIC holding every permit they may take never block an INTERACTIVE acquire",
		() =>
			Effect.gen(function* () {
				const s = yield* TieredSemaphore.make([2, 2, 1], 3)
				// NEAR may take its 2, the 3 shared and ANALYTIC's 1: six.
				const near = yield* Effect.forEach(Arr.range(1, 6), () => hold(s, 1))
				yield* Effect.forEach(near, (h) => Deferred.await(h.held), { discard: true })
				expect(yield* immediate(s, 1)).toBe(false)
				expect(yield* immediate(s, 2)).toBe(false)
				expect(yield* immediate(s, 0)).toBe(true)
				yield* Effect.forEach(near, (h) => Deferred.succeed(h.release, undefined), {
					discard: true,
				})
				yield* Effect.forEach(near, (h) => Fiber.join(h.fiber), { discard: true })
				expect(yield* s.available).toEqual({ reserved: [2, 2, 1], shared: 3 })
			})
	)

	it.live(
		"ANALYTIC never takes a NEAR or INTERACTIVE reserve; a released permit wakes a waiter",
		() =>
			Effect.gen(function* () {
				const s = yield* TieredSemaphore.make([2, 2, 1], 3)
				const analytic = yield* Effect.forEach(Arr.range(1, 4), () => hold(s, 2))
				yield* Effect.forEach(analytic, (h) => Deferred.await(h.held), { discard: true })
				expect((yield* s.available).reserved).toEqual([2, 2, 0])
				expect(yield* immediate(s, 2)).toBe(false)
				const waiter = yield* Effect.forkChild(s.withPermit(2, Effect.succeed("got it")))
				yield* Effect.sleep("20 millis")
				expect((yield* s.waiting)[2]).toBe(1)
				yield* Deferred.succeed(analytic[0]!.release, undefined)
				expect(yield* Fiber.join(waiter)).toBe("got it")
				yield* Effect.forEach(analytic, (h) => Deferred.succeed(h.release, undefined), {
					discard: true,
				})
				yield* Effect.forEach(analytic, (h) => Fiber.join(h.fiber), { discard: true })
				expect(yield* s.available).toEqual({ reserved: [2, 2, 1], shared: 3 })
				expect(yield* s.waiting).toEqual([0, 0, 0])
			})
	)

	it.live(
		"10,000 contended acquires under random interruption leave every permit where it was",
		() =>
			Effect.gen(function* () {
				const s = yield* TieredSemaphore.make([2, 2, 1], 3)
				yield* Effect.forEach(
					Arr.range(1, 10_000),
					() =>
						Effect.gen(function* () {
							const priority = (yield* Random.nextIntBetween(0, 3, { halfOpen: true })) as Priority
							const yields = yield* Random.nextIntBetween(0, 5, { halfOpen: true })
							const body = Effect.forEach(Arr.range(0, yields), () => Effect.yieldNow, {
								discard: true,
							})
							const fiber = yield* Effect.forkChild(s.withPermit(priority, body))
							if (yield* Random.nextBoolean) {
								yield* Effect.yieldNow
								yield* Fiber.interrupt(fiber)
							} else {
								const exit = yield* Fiber.await(fiber)
								expect(Exit.isSuccess(exit)).toBe(true)
							}
						}),
					{ concurrency: 64, discard: true }
				)
				expect(yield* s.available).toEqual({ reserved: [2, 2, 1], shared: 3 })
				expect(yield* s.waiting).toEqual([0, 0, 0])
				// Functionally too: eight INTERACTIVE holders get all eight permits at once.
				const all = yield* Effect.forEach(Arr.range(1, 8), () => hold(s, 0))
				yield* Effect.forEach(all, (h) => Deferred.await(h.held), { discard: true })
				expect(yield* immediate(s, 0)).toBe(false)
				yield* Effect.forEach(all, (h) => Deferred.succeed(h.release, undefined), { discard: true })
				yield* Effect.forEach(all, (h) => Fiber.join(h.fiber), { discard: true })
			}),
		60_000
	)
})
