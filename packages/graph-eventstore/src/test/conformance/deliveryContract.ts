/**
 * Who hears an event, and how often: a replicated insert of an event already
 * held is not delivered again, nor announced as a new sequence number (B8); a reader view hears what a writer view of
 * the same store appends (B9, fixed by T20: memory and SQLite derive both views from one instance).
 */
import { sequenceOf } from "../../Position.js"
import { Sequenced } from "../../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber, Schedule, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore, EventStoreReader, EventStoreWriter } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { stored } from "../registryEvolutionFixtures.js"
import { itLiveUnless } from "./store.js"
import { SyncInbox } from "../../SyncPorts.js"

import type { ConformanceStore } from "./store.js"

const T0 = 1_700_000_000_000

const pingRegistry = new EventRegistry()
	.add("Ping", { domain: "Test", payload: S.Struct({ n: S.Number }), backlinks: {} })

const pings = makeLineageEventFilter(pingRegistry, "Ping")

const ping = (n: number) =>
	DraftEventChain.create(pingRegistry).add("ping", {
		tag: "Ping",
		payload: { n },
		backlinks: {},
		occurredAt: DateTime.makeUnsafe(T0 + n * 1_000),
	})

/** A live stream never ends: take what the case expects, and fail fast if it doesn't come. */
const takeN = <A, E>(stream: Stream.Stream<A, E>, n: number) =>
	Stream.runCollect(Stream.take(stream, n)).pipe(
		Effect.map((xs) => Array.from(xs)),
		Effect.timeout("3 seconds")
	)

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload shape varies per tag
const ns = (delivered: ReadonlyArray<{ readonly event: any }>) =>
	delivered.map((d) => d.event.payload.n)

export const describeDeliveryContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: delivery`, () => {
		describe.skipIf(!subject.capabilities.syncInbox)("replicated inserts", () => {
			it.live("a replicated insert of an event already held is not delivered again", () =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const stream = yield* store.subscribe(pings, { from: "now" })
					const held = stored("Ping", { n: 1 }, {})
					yield* inbox.insertReplicatedEvent(held)
					yield* inbox.insertReplicatedEvent(held) // already held: ignored
					yield* store.append(ping(2)) // sentinel
					expect(ns(yield* takeN(stream, 2))).toEqual([1, 2])
				}).pipe(Effect.scoped, Effect.provide(subject.layer(pingRegistry)))
			)

			// SQLite announces the ignored insert under the next sequence number,
			// which the following append is then assigned too.
			describe.skipIf(!subject.capabilities.sequenced)("sequence numbers", () => {
				itLiveUnless(subject, "B8")(
					"an ignored replicated insert announces no sequence number (B8)",
					() =>
						Effect.gen(function* () {
							const store = yield* EventStore
							const inbox = yield* SyncInbox
							const sequenced = yield* Sequenced
							const numbers = sequenced.head.changes
							const seen: Array<number> = []
							const collected = yield* Stream.runForEach(numbers, (n) =>
								Effect.sync(() => void seen.push(n))
							).pipe(Effect.forkScoped)
							// The head comes first: the stream hears appends once it is there.
							yield* Effect.sync(() => seen.length > 0).pipe(
								Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
								Effect.timeout("3 seconds")
							)
							const held = stored("Ping", { n: 1 }, {})
							yield* inbox.insertReplicatedEvent(held)
							yield* inbox.insertReplicatedEvent(held) // already held: ignored
							yield* store.append(ping(2)) // sentinel
							// The numbers the two stored events hold.
							const assigned = Array.from(
								yield* store.query(pings, { decode: false }).pipe(Effect.flatMap(Stream.runCollect))
							).map((e) => sequenceOf(e))
							// Wait until the sentinel's number has been announced.
							yield* Effect.sync(() => seen.includes(assigned[1]!)).pipe(
								Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
								Effect.timeout("3 seconds")
							)
							yield* Fiber.interrupt(collected)
							// Strictly rising and ending at the sentinel: a head may skip
							// numbers or name a gap, never announce one number twice.
							const announced = seen.filter((n) => n > 0)
							expect(announced).toEqual([...new Set(announced)].sort((a, b) => a - b))
							expect(announced.at(-1)).toBe(assigned[1])
						}).pipe(Effect.scoped, Effect.provide(subject.layer(pingRegistry)))
				)
			})
		})

		describe.skipIf(subject.views === undefined)("reader and writer views", () => {
			it.live(
				"a reader view reads and hears what a writer view appends (B9)",
				() =>
					Effect.gen(function* () {
						const reader = yield* EventStoreReader
						const writer = yield* EventStoreWriter
						yield* writer.append(ping(1))
						const backlog = yield* reader
							.query(pings)
							.pipe(Effect.flatMap(Stream.runCollect))
						const stream = yield* reader.subscribe(pings, { from: "now" })
						yield* writer.append(ping(2))
						expect({
							backlog: Array.from(backlog).map((e) => (e.payload as { n: number }).n),
							live: ns(yield* takeN(stream, 1)),
						}).toEqual({ backlog: [1], live: [2] })
					}).pipe(Effect.scoped, Effect.provide(subject.views!(pingRegistry)))
			)
		})
	})
