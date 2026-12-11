import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventStore } from "../GraphEventStoreClient.js"
import {
	InMemoryReaderLayer,
	InMemoryStoreLayer,
	InMemoryWriterLayer,
} from "../GraphEventStoreClientMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { memoryCapabilities, runConformance } from "./conformance/index.js"
import { libraryRegistry, seedLibrary } from "./conformance/libraryRegistry.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { FetchEventResponse } from "../SyncPorts.js"

// ============================================================================
// Layer Factory
// ============================================================================

const makeMemoryLayer = () => InMemoryStoreLayer(libraryRegistry)

/**
 * Runs a test against a FRESH in-memory store, isolated from every other test.
 *
 * With content-addressed IDs, re-seeding identical data across tests converges
 * to the same event IDs — a shared store would silently dedup the second seed.
 * Provisioning a fresh store per test keeps each one hermetic.
 */
const storeTest = (name: string, self: Effect.Effect<void, unknown, EventStore>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeMemoryLayer())))

// ============================================================================
// Tests — Core Operations
// ============================================================================

describe("In-Memory Graph Event Store", () => {
	describe("core operations", () => {
		storeTest(
			"should append and query events",
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const store = yield* EventStore

				const filter = makeLineageEventFilter(libraryRegistry, "BookLoaned", {
					tracesTo: { BookAdded: [ids.book] },
				})
				const stream = yield* store.queryStream([filter])
				const results = yield* stream.pipe(Stream.runCollect)
				expect(results.length).toBe(1)
			})
		)

		storeTest(
			"should track sequence numbers",
			Effect.gen(function* () {
				const store = yield* EventStore

				const seqBefore = yield* store.getLatestSequenceNumber

				yield* seedLibrary // appends 3 events

				const seqAfter = yield* store.getLatestSequenceNumber
				expect(seqAfter - seqBefore).toBe(3)
			})
		)

		storeTest(
			"should getById",
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const store = yield* EventStore

				const node = yield* store.getById(ids.member)
				expect(node.tag).toBe("MemberRegistered")
				expect(node.payload).toEqual({ name: "Mary" })
			})
		)

		storeTest(
			"should fail getById for missing event",
			Effect.gen(function* () {
				const store = yield* EventStore

				const result = yield* store
					.getById("00000000-0000-0000-0000-000000000000")
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("EventNotFoundError")
				}
			})
		)

		storeTest(
			"should filter by lineage tracesTo",
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const store = yield* EventStore

				// Query returns of the loan — there are none yet
				const returnFilter = makeLineageEventFilter(libraryRegistry, "BookReturned", {
					tracesTo: { BookLoaned: [ids.loan] },
				})
				const returnCount = yield* store.queryCount([returnFilter])
				expect(returnCount).toBe(0)

				// Return the book
				const returnChain = DraftEventChain.create(libraryRegistry).addWithRef("returned", {
					tag: "BookReturned",
					payload: {},
					backlinks: { loan: ids.loan },
				})
				yield* store.append(returnChain)

				const returnCountAfter = yield* store.queryCount([returnFilter])
				expect(returnCountAfter).toBe(1)
			})
		)

		storeTest(
			"should isolate unrelated lineage trees",
			Effect.gen(function* () {
				const store = yield* EventStore

				// Two independent loans: each member borrows their own book
				const loanChain = (name: string, title: string) =>
					DraftEventChain.create(libraryRegistry)
						.addWithRef("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
						.addWithRef("book", { tag: "BookAdded", payload: { title, isbn: title }, backlinks: {} })
						.addWithRef("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: ctx.refs.book, member: ctx.refs.member },
						}))

				const ids1 = yield* store.append(loanChain("Member 1", "Book 1"))
				const _ids2 = yield* store.append(loanChain("Member 2", "Book 2"))

				// Query loans that trace to member 1
				const filter = makeLineageEventFilter(libraryRegistry, "BookLoaned", {
					tracesTo: {
						MemberRegistered: [ids1.namedIds.member],
					},
				})
				const results = yield* (yield* store.queryStream([filter])).pipe(Stream.runCollect)
				expect(results.length).toBe(1)
				expect(results[0].id).toBe(ids1.namedIds.loan)
			})
		)
	})

	// ─── Distributed Sync ──────────────────────────────────────────────

	describe("distributed sync", () => {
		storeTest(
			"should track pending local events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* store.getPendingLocalEvents()
				yield* seedLibrary

				const pendingAfter = yield* store.getPendingLocalEvents()
				expect(pendingAfter.length - pendingBefore.length).toBe(3)
			})
		)

		storeTest(
			"should mark events as synced",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* store.getPendingLocalEvents()
				const ids = yield* seedLibrary

				yield* store.markEventsSynced([ids.member, ids.book])

				const pendingAfter = yield* store.getPendingLocalEvents()
				// 3 new events minus 2 synced = net +1 pending
				expect(pendingAfter.length - pendingBefore.length).toBe(1)
			})
		)

		storeTest(
			"should insert replicated events",
			Effect.gen(function* () {
				const store = yield* EventStore

				// First seed to get valid IDs for backlinks
				const ids = yield* seedLibrary

				// Create a replicated event with references to the existing member and book
				const now = yield* Effect.map(
					Effect.sync(() => Date.now()),
					(ms) => {
						const dt = new Date(ms)
						return dt.toISOString()
					}
				)

				const replicatedPayload = {}
				const replicatedBacklinks = { book: ids.book, member: ids.member }
				// Content-addressed: the id IS the hash of the event's content.
				const replicatedEvent: FetchEventResponse = {
					id: toWireEventId(
						hashEvent({
							tag: "BookLoaned",
							payload: replicatedPayload,
							occurredAt: DateTime.makeUnsafe(now),
							backlinks: replicatedBacklinks,
						})
					),
					tag: "BookLoaned",
					payload: replicatedPayload,
					occurredAt: DateTime.makeUnsafe(now),
					persistedAt: DateTime.makeUnsafe(now),
					backlinks: replicatedBacklinks as any,
				}

				yield* store.insertReplicatedEvent(replicatedEvent)

				// Should be queryable
				const node = yield* store.getById(replicatedEvent.id)
				expect(node.tag).toBe("BookLoaned")
			})
		)
	})

	// ─── Optimistic Lock ───────────────────────────────────────────────

	describe("optimistic concurrency", () => {
		storeTest(
			"should detect optimistic lock conflicts",
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* seedLibrary

				// Capture context
				const memberFilter = makeLineageEventFilter(libraryRegistry, "MemberRegistered")
				const context = yield* store.captureContext({ members: memberFilter })

				// Append a conflicting event (a member registered after context capture)
				const conflictChain = DraftEventChain.create(libraryRegistry).addWithRef("newMember", {
					tag: "MemberRegistered",
					payload: { name: "Concurrent Member" },
					backlinks: {},
				})
				yield* store.append(conflictChain)

				// Now try to append with the stale context
				const staleChain = DraftEventChain.create(libraryRegistry).addWithRef("anotherMember", {
					tag: "MemberRegistered",
					payload: { name: "Stale Member" },
					backlinks: {},
				})

				const result = yield* store
					.append(staleChain, { validatedAgainst: context as any })
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("OptimisticLockError")
				}
			})
		)
	})
})

/** The standalone reader and writer layers. */
const memoryViews = (registry: SealedEventRegistry) =>
	Layer.merge(InMemoryReaderLayer(registry), InMemoryWriterLayer(registry))

runConformance(
	"in-memory store",
	InMemoryStoreLayer,
	memoryCapabilities,
	["B1", "B3", "B9", "B20", "B38", "B39"],
	memoryViews
)
