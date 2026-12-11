import { Sequenced } from "../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { Cause, DateTime, Effect, Exit, Layer, Result, Scheduler, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { and, or } from "../Filter.js"
import { EventStore } from "../EventStore.js"
import { StoredPayloadUndecodable } from "../StoreErrors.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { memoryCapabilities, runConformance } from "./conformance/index.js"
import { positionRegistry } from "./conformance/positionContract.js"
import { libraryRegistry, seedLibrary } from "./conformance/libraryRegistry.js"

import { stored } from "./registryEvolutionFixtures.js"
import { SyncInbox, SyncQueue } from "../SyncPorts.js"
import { pendingEvents } from "./pendingEvents.js"

import type { Scope } from "effect"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { UndecodableEvent } from "../EventStore.js"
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
const storeTest = (name: string, self: Effect.Effect<void, unknown, EventStore | Sequenced | SyncQueue | SyncInbox>) =>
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
				const stream = yield* store.query(filter)
				const results = yield* stream.pipe(Stream.runCollect)
				expect(results.length).toBe(1)
			})
		)

		// The per-tag index bounds a read by the tags it can select; an empty
		// `and` matches every event, so an `or` holding one is not bounded.
		storeTest(
			"an or holding an empty and reads every event",
			Effect.gen(function* () {
				yield* seedLibrary
				const store = yield* EventStore
				const everything = or(makeLineageEventFilter(libraryRegistry, "BookAdded"), and())
				const tags = yield* store
					.query(everything)
					.pipe(Effect.flatMap(Stream.runCollect))
				expect(Array.from(tags).map((e) => e.tag).sort()).toEqual([
					"BookAdded",
					"BookLoaned",
					"MemberRegistered",
				])
				expect(yield* store.count(everything)).toBe(3)
			})
		)

		storeTest(
			"should track sequence numbers",
			Effect.gen(function* () {
				const store = yield* EventStore
				const sequenced = yield* Sequenced

				const seqBefore = yield* sequenced.head.current

				yield* seedLibrary // appends 3 events

				const seqAfter = yield* sequenced.head.current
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
				const returnCount = yield* store.count(returnFilter)
				expect(returnCount).toBe(0)

				// Return the book
				const returnChain = DraftEventChain.create(libraryRegistry).add("returned", {
					tag: "BookReturned",
					payload: {},
					backlinks: { loan: ids.loan },
				})
				yield* store.append(returnChain)

				const returnCountAfter = yield* store.count(returnFilter)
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
						.add("member", { tag: "MemberRegistered", payload: { name }, backlinks: {} })
						.add("book", { tag: "BookAdded", payload: { title, isbn: title }, backlinks: {} })
						.add("loan", (ctx) => ({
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
				const results = yield* (yield* store.query(filter)).pipe(Stream.runCollect)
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
				const pendingBefore = yield* pendingEvents
				yield* seedLibrary

				const pendingAfter = yield* pendingEvents
				expect(pendingAfter.length - pendingBefore.length).toBe(3)
			})
		)

		storeTest(
			"should mark events as synced",
			Effect.gen(function* () {
				const store = yield* EventStore
				const queue = yield* SyncQueue
				const pendingBefore = yield* pendingEvents
				const ids = yield* seedLibrary

				yield* queue.recordSyncOutcome([ids.member, ids.book], { _tag: "Synced" })

				const pendingAfter = yield* pendingEvents
				// 3 new events minus 2 synced = net +1 pending
				expect(pendingAfter.length - pendingBefore.length).toBe(1)
			})
		)

		storeTest(
			"should insert replicated events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const inbox = yield* SyncInbox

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

				yield* inbox.insertReplicatedEvent(replicatedEvent)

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
				const conflictChain = DraftEventChain.create(libraryRegistry).add("newMember", {
					tag: "MemberRegistered",
					payload: { name: "Concurrent Member" },
					backlinks: {},
				})
				yield* store.append(conflictChain)

				// Now try to append with the stale context
				const staleChain = DraftEventChain.create(libraryRegistry).add("anotherMember", {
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

		// The check runs inside the write's transaction (B3): of many appends
		// validated against one context, each invalidating the others, one wins.
		storeTest(
			"of 50 concurrent appends against one pinned context they all match, exactly one succeeds",
			Effect.gen(function* () {
				const store = yield* EventStore
				const filters = { members: makeLineageEventFilter(libraryRegistry, "MemberRegistered") }
				const context = yield* store.captureContext<typeof libraryRegistry, typeof filters>(
					filters
				)
				const results = yield* Effect.forEach(
					Array.from({ length: 50 }, (_, n) => n),
					(n) =>
						store
							.append(
								DraftEventChain.create(libraryRegistry).add("member", {
									tag: "MemberRegistered",
									payload: { name: `Member ${n}` },
									backlinks: {},
								}),
								{ validatedAgainst: context }
							)
							.pipe(Effect.result),
					{ concurrency: "unbounded" }
				).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
				const outcomes = results.map((r) => (Result.isFailure(r) ? r.failure._tag : "Success"))
				expect({
					succeeded: outcomes.filter((o) => o === "Success").length,
					refused: outcomes.filter((o) => o === "OptimisticLockError").length,
					stored: yield* store.count(filters.members),
				}).toEqual({ succeeded: 1, refused: 49, stored: 1 })
			})
		)
	})
})

// ─── Undecodable stored rows ───────────────────────────────────────

/** A thing whose payload a replica may hold in a shape this build cannot read. */
const thingRegistry = new EventRegistry().add("Thing", {
	domain: "Test",
	payload: S.Struct({ name: S.String }),
	backlinks: {},
})

describe("In-Memory Graph Event Store: undecodable stored rows", () => {
	const bad = stored("Thing", { name: 42 }, {})
	const good = stored("Thing", { name: "fine" }, {})
	const things = makeLineageEventFilter(thingRegistry, "Thing")
	const seedThings = Effect.gen(function* () {
		const store = yield* EventStore
		const inbox = yield* SyncInbox
		yield* inbox.insertReplicatedEvent(bad)
		yield* inbox.insertReplicatedEvent(good)
		return store
	})
	const withThings = <A, E>(self: Effect.Effect<A, E, EventStore | SyncInbox | Scope.Scope>) =>
		self.pipe(Effect.scoped, Effect.provide(InMemoryStoreLayer(thingRegistry)))

	it.effect("subscribe reports a row that does not decode to a caller that asks, and skips it", () =>
		withThings(
			Effect.gen(function* () {
				const store = yield* seedThings
				const reports: Array<UndecodableEvent> = []
				const delivered = yield* store
					.subscribe(things, {
						until: good.id,
						onUndecodable: (e) => Effect.sync(() => void reports.push(e)),
					})
					.pipe(Effect.flatMap(Stream.runCollect))
				expect({
					read: Array.from(delivered).map((d) => d.event.id),
					reports: reports.map((r) => [r.eventId, r.reason]),
				}).toEqual({ read: [good.id], reports: [[bad.id, "PAYLOAD"]] })
			})
		)
	)

	it.effect("a read that does not ask dies with StoredPayloadUndecodable", () =>
		withThings(
			Effect.gen(function* () {
				const store = yield* seedThings
				const read = yield* store
					.query(things)
					.pipe(Effect.flatMap(Stream.runCollect), Effect.exit)
				const byId = yield* store.getById(bad.id).pipe(Effect.exit)
				const defectTag = (exit: Exit.Exit<unknown, unknown>) =>
					Exit.isFailure(exit)
						? Cause.squash(exit.cause) instanceof StoredPayloadUndecodable
							? "StoredPayloadUndecodable"
							: String(Cause.squash(exit.cause))
						: "Success"
				expect([defectTag(read), defectTag(byId)]).toEqual([
					"StoredPayloadUndecodable",
					"StoredPayloadUndecodable",
				])
			})
		)
	)
})

// Two instances, as a store restored from a backup is another instance: a
// context or position one issued is refused by the other (T27a).
describe("In-Memory Graph Event Store: positions across instances", () => {
	const ledger = DraftEventChain.create(positionRegistry).add("ledger", {
		tag: "Ledger",
		payload: { name: "main" },
		backlinks: {},
	})
	const instance = Effect.provide(
		Effect.map(Effect.all([EventStore, Sequenced]), ([store, sequenced]) => ({ ...store, ...sequenced })),
		InMemoryStoreLayer(positionRegistry)
	)

	it.effect("a context one instance captured is refused by another", () =>
		Effect.gen(function* () {
			const first = yield* instance
			const second = yield* instance
			const filters = {
				ledgers: makeLineageEventFilter(positionRegistry, "Ledger", { tracesTo: {} }),
			}
			const context = yield* first.captureContext<typeof positionRegistry, typeof filters>(filters)
			const refused = yield* second.append(ledger, { validatedAgainst: context }).pipe(Effect.flip)
			expect(refused._tag).toBe("PositionFromAnotherInstance")
			expect(yield* second.head.current).toBe(0)
			// The instance that captured it accepts it.
			const accepted = yield* first.append(ledger, { validatedAgainst: context })
			expect(accepted.insertedIds).toHaveLength(1)
		})
	)

	it.effect("a position one instance issued bounds no read on another", () =>
		Effect.gen(function* () {
			const first = yield* instance
			const second = yield* instance
			const { position } = yield* first.append(ledger)
			yield* second.append(ledger)
			const filter = makeLineageEventFilter(positionRegistry, "Ledger", { tracesTo: {} })
			expect((yield* second.count(filter, { upTo: position }).pipe(Effect.flip))._tag).toBe(
				"PositionFromAnotherInstance"
			)
			expect(yield* first.count(filter, { upTo: position })).toBe(1)
		})
	)
})

/** The reader and writer views of the store layer: one instance. */
const memoryViews = (registry: SealedEventRegistry) => InMemoryStoreLayer(registry)

runConformance(
	"in-memory store",
	InMemoryStoreLayer,
	memoryCapabilities,
	[],
	memoryViews
)
