import { Prunable } from "../../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { hashEvent } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { or } from "../../Filter.js"
import { EventStore } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { SyncQueue } from "../../SyncPorts.js"

import type { Scope } from "effect"
import type { Position } from "../../Position.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

/** A login and the location fixes under it: siblings, the widest shape in the real DAG. */
export const subscribeRegistry = new EventRegistry()
	.add("Login", {
		domain: "Test",
		payload: S.Struct({ device: S.String }),
		backlinks: {},
	})
	.add("Fix", {
		domain: "Test",
		payload: S.Struct({ n: S.Number }),
		backlinks: { login: "Login" },
	})

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(ms)
const logins = makeLineageEventFilter(subscribeRegistry, "Login", {
	tracesTo: {},
})
const fixes = makeLineageEventFilter(subscribeRegistry, "Fix", { tracesTo: {} })

const appendLogin = (occurredAtMs: number, device = "d1") =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(subscribeRegistry).add("login", {
				tag: "Login",
				payload: { device },
				backlinks: {},
				occurredAt: at(occurredAtMs),
			})
		)
	).pipe(Effect.map((r) => r.namedIds.login))

type LoginId = Effect.Success<ReturnType<typeof appendLogin>>

const appendFix = (login: LoginId, n: number, occurredAtMs: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(subscribeRegistry).add("fix", {
				tag: "Fix",
				payload: { n },
				backlinks: { login },
				occurredAt: at(occurredAtMs),
			})
		)
	).pipe(Effect.map((r) => r.namedIds.fix))

/** A live stream never ends: take what the test expects, and fail fast if it doesn't come. */
const takeN = <A, E>(stream: Stream.Stream<A, E>, n: number) =>
	Stream.runCollect(Stream.take(stream, n)).pipe(
		Effect.map((xs) => Array.from(xs)),
		Effect.timeout("3 seconds")
	)

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload shape varies per tag
const ns = (delivered: ReadonlyArray<{ readonly event: any }>) =>
	delivered.map((d) => d.event.payload.n)

export const describeSubscribeContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: subscribe`, () => {
		// Cases also need a Scope, which it.scopedLive provides.
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | Capability | Scope.Scope>) =>
			self.pipe(Effect.provide(subject.layer(subscribeRegistry)))

		it.live("beginning: backlog then arrivals, filtered by tag; attaches before return", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const stream = yield* store.subscribe(fixes)
					yield* appendFix(login, 2, T0 + 2_000) // before the first pull
					expect(ns(yield* takeN(stream, 2))).toEqual([1, 2])
				})
			)
		)

		it.live("the backlog puts parents first even when clocks disagree", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0 + 60_000) // this clock runs a minute ahead
					yield* appendFix(login, 1, T0)
					const got = yield* takeN(yield* store.subscribe(or(logins, fixes)), 2)
					expect(got.map((d) => d.event.tag)).toEqual(["Login", "Fix"])
				})
			)
		)

		it.live("now: arrivals only", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const stream = yield* store.subscribe(fixes, { from: "now" })
					yield* appendFix(login, 2, T0 + 2_000)
					expect(ns(yield* takeN(stream, 1))).toEqual([2])
				})
			)
		)

		it.live.skipIf(!subject.capabilities.syncQueue)("a rewrite of an event already held is not delivered", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const queue = yield* SyncQueue
					const login = yield* appendLogin(T0)
					const stream = yield* store.subscribe(fixes, { from: "now" })
					const first = yield* appendFix(login, 1, T0 + 1_000)
					yield* queue.recordSyncOutcome([first], { _tag: "Synced" })
					yield* appendFix(login, 2, T0 + 2_000) // sentinel
					expect(ns(yield* takeN(stream, 2))).toEqual([1, 2])
				})
			)
		)

		it.live("a filter's window applies to backlog and tail and never ends the stream", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 0, T0)
					yield* appendFix(login, 1, T0 + 1_000) // on `from`: in
					yield* appendFix(login, 3, T0 + 3_000) // on `to`: out
					const windowed = makeLineageEventFilter(subscribeRegistry, "Fix", {
						occurredAt: { from: at(T0 + 1_000), to: at(T0 + 3_000) },
					})
					const stream = yield* store.subscribe(windowed)
					yield* appendFix(login, 2, T0 + 2_000) // live, in
					yield* appendFix(login, 4, T0 + 500) // live, late, out
					yield* appendFix(login, 5, T0 + 2_500) // sentinel, in
					expect(ns(yield* takeN(stream, 3))).toEqual([1, 2, 5])
				})
			)
		)

		it.live("resuming from the last backlog cursor delivers only what came after", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					yield* appendFix(login, 2, T0 + 2_000)
					const first = yield* takeN(yield* store.subscribe(fixes), 2)
					const saved: Position = first[1]!.position
					yield* appendFix(login, 3, T0 + 3_000)
					const resumed = yield* takeN(yield* store.subscribe(fixes, { from: saved }), 1)
					expect(ns(resumed)).toEqual([3])
				})
			)
		)

		// A deleted head's sequence number is not handed out again (B11).
		it.live.skipIf(!subject.capabilities.prunable || !subject.capabilities.syncQueue)(
			"delete the head, append, resume from a saved cursor delivers the new event (B11)",
			() =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const queue = yield* SyncQueue
						const prunable = yield* Prunable
						const login = yield* appendLogin(T0)
						yield* appendFix(login, 1, T0 + 1_000)
						const head = yield* appendFix(login, 2, T0 + 2_000)
						const first = yield* takeN(yield* store.subscribe(fixes), 2)
						const saved: Position = first[1]!.position
						yield* queue.recordSyncOutcome([head], { _tag: "Synced" })
						expect(yield* prunable.deleteEvents([head])).toBe(1)
						yield* appendFix(login, 3, T0 + 3_000)
						const resumed = yield* takeN(yield* store.subscribe(fixes, { from: saved }), 1)
						expect(ns(resumed)).toEqual([3])
					})
				)
		)

		it.live("a cursor saved mid-backlog repeats, never skips", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					yield* appendFix(login, 2, T0 + 2_000)
					const first = yield* takeN(yield* store.subscribe(fixes), 1)
					const resumed = yield* takeN(
						yield* store.subscribe(fixes, { from: first[0]!.position }),
						1
					)
					// A sequenced store's cursor is a position: it resumes right after 1.
					// A store without sequence numbers resumes at the saved event,
					// repeating it.
					expect(ns(resumed)).toEqual(subject.capabilities.sequenced ? [2] : [1])
				})
			)
		)

		it.live("an unreadable cursor replays from the beginning", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const got = yield* takeN(
						yield* store.subscribe(fixes, { from: "garbage" as Position }),
						1
					)
					expect(ns(got)).toEqual([1])
				})
			)
		)

		it.live("until: completes at the end of the backlog when the event is already held", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					const target = yield* appendFix(login, 1, T0 + 1_000)
					const all = yield* Stream.runCollect(
						yield* store.subscribe(fixes, { until: target })
					).pipe(Effect.timeout("3 seconds"))
					expect(ns(Array.from(all))).toEqual([1])
				})
			)
		)

		it.live("until: completes when the named event arrives, even if it matches no filter", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					yield* appendLogin(T0)
					// Ids are content hashes, so an event's id is known before it's written.
					const targetId = hashEvent({
						tag: "Login",
						payload: { device: "d2" },
						occurredAt: at(T0 + 9_000),
						backlinks: {},
					})
					const stream = yield* store.subscribe(fixes, {
						from: "now",
						until: targetId,
					})
					const done = yield* Effect.forkChild(Stream.runCollect(stream))
					yield* appendLogin(T0 + 9_000, "d2")
					const got = yield* Fiber.join(done).pipe(Effect.timeout("3 seconds"))
					expect(got.length).toBe(0)
				})
			)
		)
	})
