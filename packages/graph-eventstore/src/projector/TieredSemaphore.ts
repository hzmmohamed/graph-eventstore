/**
 * Permits with reserved capacity per priority (freshness SLA §3.3, D5): the
 * two resources projectors contend for, the transaction connection
 * (`BATCH_CONCURRENCY`, `[2, 2, 1]` + 3 shared) and database catch-up reads
 * (`FEED_CATCHUP_CONCURRENCY`, `[1, 1, 0]` + 2 shared), are taken through one.
 *
 * `reserved[p]` permits are usable by priorities ≤ p only; the `shared`
 * permits by anyone. So an INTERACTIVE (0) batch can use every permit, a
 * NEAR (1) one cannot take the INTERACTIVE pair, and an ANALYTIC (2) one has
 * its own and the shared ones: a burst of bulk pings never starves an
 * interactive lane, and nothing starves (each tier has its own permits).
 *
 * Acquisition never waits on one particular semaphore: it tries every
 * eligible one without waiting (`withPermitsIfAvailable`, own tier first),
 * and when none is free it waits for the next release anywhere and tries
 * again. A permit is held only inside `withPermitsIfAvailable`, so an
 * interruption at any point leaves the counts as they were.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Effect, Exit, Option, Ref, Semaphore, Stream, SubscriptionRef } from "effect"
import * as Arr from "effect/Array"

import type { Priority } from "./Freshness.js"

type Triple = readonly [number, number, number]

const adjust = (t: Triple, i: number, by: number): Triple => [
	t[0] + (i === 0 ? by : 0),
	t[1] + (i === 1 ? by : 0),
	t[2] + (i === 2 ? by : 0),
]

export interface TieredSemaphore {
	readonly withPermit: <A, E, R>(
		priority: Priority,
		body: Effect.Effect<A, E, R>
	) => Effect.Effect<A, E, R>
	/** Waiting acquirers per priority (the gauge). */
	readonly waiting: Effect.Effect<Triple>
	/** Free permits: reserved per priority, then shared (tests, the console). */
	readonly available: Effect.Effect<{ readonly reserved: Triple; readonly shared: number }>
}

export const make = (
	reserved: readonly [number, number, number],
	shared: number
): Effect.Effect<TieredSemaphore> =>
	Effect.gen(function* () {
		const tiers = yield* Effect.forEach(reserved, (n) => Semaphore.make(Math.max(0, n)))
		const pool = yield* Semaphore.make(Math.max(0, shared))
		const free = yield* Ref.make<{ readonly reserved: Triple; readonly shared: number }>({
			reserved: [Math.max(0, reserved[0]), Math.max(0, reserved[1]), Math.max(0, reserved[2])],
			shared: Math.max(0, shared),
		})
		const releases = yield* SubscriptionRef.make(0)
		const waiting = yield* Ref.make<Triple>([0, 0, 0])

		// The semaphores a priority may use (-1 is the shared pool): its own
		// reserve, then the shared pool, then the reserves of lower priorities
		// (open to it), so those stay free for their own tier as long as possible.
		const eligible = (priority: Priority): ReadonlyArray<number> => [
			priority,
			-1,
			...Arr.range(priority + 1, 2).filter((i) => i > priority && i <= 2),
		]

		const semaphoreOf = (i: number): Semaphore.Semaphore => {
			if (i < 0) return pool
			const tier = tiers[i]
			if (tier === undefined)
				throw new Error(`TieredSemaphore: no reserve for priority ${i} (reserved has 3 tiers)`)
			return tier
		}
		const count = (i: number, by: number) =>
			Ref.update(free, (f) =>
				i < 0 ? { ...f, shared: f.shared + by } : { ...f, reserved: adjust(f.reserved, i, by) }
			)

		/** One pass: the body under the first free eligible permit, or None. */
		const tryOnce = <A, E, R>(priority: Priority, body: Effect.Effect<A, E, R>) => {
			const attempt = (rest: ReadonlyArray<number>): Effect.Effect<Option.Option<A>, E, R> =>
				Option.match(Arr.head(rest), {
					onNone: () => Effect.succeed(Option.none<A>()),
					onSome: (i) =>
						semaphoreOf(i)
							.withPermitsIfAvailable(1)(
								Effect.acquireUseRelease(
									count(i, -1),
									() => body,
									() => count(i, 1)
								)
							)
							.pipe(
								// A permit was held unless the attempt found none free:
								// tell the waiters it is back.
								Effect.onExit((exit) =>
									Exit.isSuccess(exit) && Option.isNone(exit.value)
										? Effect.void
										: SubscriptionRef.update(releases, (n) => n + 1)
								),
								Effect.flatMap((result) =>
									Option.isSome(result) ? Effect.succeed(result) : attempt(Arr.drop(rest, 1))
								)
							),
				})
			return attempt(eligible(priority))
		}

		const bump = (priority: Priority, by: number) =>
			Ref.update(waiting, (w) => adjust(w, priority, by))

		const withPermit = <A, E, R>(
			priority: Priority,
			body: Effect.Effect<A, E, R>
		): Effect.Effect<A, E, R> =>
			Effect.gen(function* () {
				const seen = yield* SubscriptionRef.get(releases)
				const first = yield* tryOnce(priority, body)
				if (Option.isSome(first)) return first.value
				yield* bump(priority, 1)
				yield* SubscriptionRef.changes(releases).pipe(
					Stream.filter((n) => n > seen),
					Stream.runHead,
					Effect.ensuring(bump(priority, -1))
				)
				return yield* withPermit(priority, body)
			})

		return {
			withPermit,
			waiting: Ref.get(waiting),
			available: Ref.get(free),
		}
	})
