import { Sequenced } from "../StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, Layer, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventChainSchema } from "../EventChain.js"
import { hashCanonical, hashEvent, toWireEventId } from "../EventHash.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"
import { SyncProtocol } from "../SyncProtocol.js"
import { BOOK, libraryRegistry, MARY, seedLibrary } from "./conformance/libraryRegistry.js"
import { SyncInbox, SyncQueue } from "../SyncPorts.js"
import { pendingEvents } from "./pendingEvents.js"

import type { FetchEventResponse } from "../SyncPorts.js"

// ============================================================================
// Layer Factories — each call creates a fresh in-memory SQLite store
// ============================================================================

/**
 * Creates a layer providing both EventStore and SyncServer backed by a fresh
 * in-memory store. Each call yields an isolated store — cross-store tests call
 * this once per node to get independent "devices". The tableName argument is
 * retained only to label a node; the memory store needs no table.
 *
 * SyncServerLive is provided the same eventStoreLayer instance so the test and
 * the SyncServer share the exact same store.
 */
const makeNodeLayer = (_node: string = "events") => {
	const eventStoreLayer = InMemoryStoreLayer(libraryRegistry)
	// `fresh`: v4 memoizes a layer already built by an enclosing provide, and
	// `SyncServerLive` is one module-level value; each node must get its own
	// server over its own store.
	return Layer.fresh(SyncServerLive).pipe(Layer.provideMerge(eventStoreLayer))
}

/**
 * Runs a test against a FRESH node (EventStore + SyncServer), isolated from
 * every other test. Content-addressed IDs converge across identical seeds, so a
 * shared store would silently dedup — each test gets its own store instead.
 */
const nodeTest = (name: string, self: Effect.Effect<void, unknown, EventStore | SyncServer | SyncQueue | SyncInbox>) =>
	it.effect(name, () => self.pipe(Effect.provide(makeNodeLayer())))

// ============================================================================
// Helpers
// ============================================================================

//============================================================================
// Tests
// ============================================================================

describe("Distributed Sync — In-Memory Stores", () => {
	// ─── Basic Store Operations ───────────────────────────────────────

	describe("single store basics", () => {
		nodeTest(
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

		nodeTest(
			"should track pending local events",
			Effect.gen(function* () {
				const store = yield* EventStore
				const pendingBefore = yield* pendingEvents
				yield* seedLibrary

				const pendingAfter = yield* pendingEvents
				// seedLibrary adds 3 events, all should be pending
				expect(pendingAfter.length - pendingBefore.length).toBe(3)
			})
		)

		nodeTest(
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
	})

	// ─── SyncServer — FetchEvent ──────────────────────────────────────

	describe("SyncServer fetchEvent", () => {
		nodeTest(
			"should fetch an existing event",
			Effect.gen(function* () {
				const ids = yield* seedLibrary
				const syncServer = yield* SyncServer

				const response = yield* syncServer.fetchEvent({
					eventId: toWireEventId(ids.book),
				})

				expect(response.id).toBe(ids.book)
				expect(response.tag).toBe("BookAdded")
				expect(response.payload).toEqual(BOOK)
				expect(response.backlinks).toEqual({})

				const loan = yield* syncServer.fetchEvent({ eventId: toWireEventId(ids.loan) })
				expect(loan.backlinks).toHaveProperty("book")
				expect(loan.backlinks).toHaveProperty("member")
			})
		)

		nodeTest(
			"should fail with EventNotFoundInRemoteError for missing event",
			Effect.gen(function* () {
				const syncServer = yield* SyncServer

				// A validly-shaped content address that was never appended.
				const missingId = toWireEventId(
					hashEvent({
						tag: "MemberRegistered",
						payload: { name: "Nonexistent" },
						occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
						backlinks: {},
					})
				)
				const result = yield* syncServer.fetchEvent({ eventId: missingId }).pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("EventNotFoundInRemoteError")
				}
			})
		)
	})

	// ─── Replication: Store A → Store B ───────────────────────────────

	describe("cross-store replication", () => {
		// We need two isolated stores. Since it.layer scopes one layer,
		// we manually provide layers within each test.

		nodeTest(
			"should replicate events from store A to store B via SyncServer",
			Effect.gen(function* () {
				// ── Store A: create events ──
				const storeALayer = makeNodeLayer("store_a")

				const idsAndResponses = yield* Effect.gen(function* () {
					const ids = yield* seedLibrary
					const syncServer = yield* SyncServer

					// Fetch all events as wire-format responses
					const memberResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.member),
					})
					const bookResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.book),
					})
					const loanResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.loan),
					})

					return { ids, responses: [memberResp, bookResp, loanResp] }
				}).pipe(Effect.provide(storeALayer))

				// ── Store B: replicate events ──
				const storeBLayer = makeNodeLayer("store_b")

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox

					// Insert replicated events in dependency order
					for (const resp of idsAndResponses.responses) {
						yield* inbox.insertReplicatedEvent(resp)
					}

					// Verify: store B can now retrieve these events
					const loanNode = yield* store.getById(idsAndResponses.ids.loan)
					expect(loanNode.tag).toBe("BookLoaned")
					const bookNode = yield* store.getById(idsAndResponses.ids.book)
					expect(bookNode.payload).toEqual(BOOK)

					// Verify: replicated events are NOT in pending
					const pending = yield* pendingEvents
					expect(pending.length).toBe(0)
				}).pipe(Effect.provide(storeBLayer))
			})
		)

		nodeTest(
			"should allow store B to create local events referencing replicated events from store A",
			Effect.gen(function* () {
				// ── Store A: seed hierarchy ──
				const storeALayer = makeNodeLayer("store_a")

				const remoteResponses = yield* Effect.gen(function* () {
					const ids = yield* seedLibrary
					const syncServer = yield* SyncServer

					// Fetch the events store B will need as parents
					const memberResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.member),
					})
					const bookResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.book),
					})
					const loanResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(ids.loan),
					})

					return {
						ids,
						responses: [memberResp, bookResp, loanResp],
					}
				}).pipe(Effect.provide(storeALayer))

				// ── Store B: replicate parents, then return the book locally ──
				const storeBLayer = makeNodeLayer("store_b")

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox

					// Replicate parent events from store A
					for (const resp of remoteResponses.responses) {
						yield* inbox.insertReplicatedEvent(resp)
					}

					// Return the book locally, referencing the replicated loan
					const returnChain = DraftEventChain.create(libraryRegistry)
						.add("returned", (ctx) => ({
							tag: "BookReturned",
							payload: {},
							backlinks: { loan: ctx.input("loan", "BookLoaned") },
						}))
						.provide({ loan: remoteResponses.ids.loan as any })

					const result = yield* store.append(returnChain)
					expect(result.namedIds.returned).toBeDefined()

					// The return should be in pending (local, unsynced)
					const pending = yield* pendingEvents
					expect(pending.length).toBe(1)
					expect(pending[0].tag).toBe("BookReturned")

					// Verify lineage: the return traces to the loan and, through it, the member
					const filter = makeLineageEventFilter(libraryRegistry, "BookReturned", {
						tracesTo: {
							MemberRegistered: [remoteResponses.ids.member],
						},
					})
					const stream = yield* store.query(filter)
					const results = yield* stream.pipe(Stream.runCollect)
					expect(results.length).toBe(1)
				}).pipe(Effect.provide(storeBLayer))
			})
		)

		nodeTest(
			"should support bidirectional sync between two stores",
			Effect.gen(function* () {
				// Build the layers once so the same in-memory DB persists across provide calls
				const storeALayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("store_a")))
				const storeBLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("store_b")))

				// ── Step 1: Store A registers a member and adds a book ──
				const storeAIds = yield* Effect.gen(function* () {
					const store = yield* EventStore

					const chain = DraftEventChain.create(libraryRegistry)
						.add("member", {
							tag: "MemberRegistered",
							payload: MARY,
							backlinks: {},
						})
						.add("book", {
							tag: "BookAdded",
							payload: BOOK,
							backlinks: {},
						})

					const result = yield* store.append(chain)
					return result.namedIds
				}).pipe(Effect.provide(storeALayer))

				// ── Step 2: Replicate store A → store B ──
				const storeAResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const memberResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeAIds.member),
					})
					const bookResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeAIds.book),
					})
					return [memberResp, bookResp]
				}).pipe(Effect.provide(storeALayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					for (const resp of storeAResponses) {
						yield* inbox.insertReplicatedEvent(resp)
					}
				}).pipe(Effect.provide(storeBLayer))

				// ── Step 3: Store B lends the replicated book to the replicated member ──
				const storeBLoanId = yield* Effect.gen(function* () {
					const store = yield* EventStore

					const chain = DraftEventChain.create(libraryRegistry)
						.add("loan", (ctx) => ({
							tag: "BookLoaned",
							payload: {},
							backlinks: {
								book: ctx.input("book", "BookAdded"),
								member: ctx.input("member", "MemberRegistered"),
							},
						}))
						.provide({
							book: storeAIds.book as any,
							member: storeAIds.member as any,
						})

					const result = yield* store.append(chain)
					return result.namedIds.loan
				}).pipe(Effect.provide(storeBLayer))

				// ── Step 4: Replicate store B loan → store A ──
				const storeBLoanResp = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					return yield* syncServer.fetchEvent({
						eventId: toWireEventId(storeBLoanId),
					})
				}).pipe(Effect.provide(storeBLayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					yield* inbox.insertReplicatedEvent(storeBLoanResp)

					// Store A should now see the loan from store B
					const loanNode = yield* store.getById(storeBLoanId)
					expect(loanNode.tag).toBe("BookLoaned")

					// Verify lineage works across stores:
					// the loan traces to the book (local in store A)
					const filter = makeLineageEventFilter(libraryRegistry, "BookLoaned", {
						tracesTo: {
							BookAdded: [storeAIds.book],
						},
					})
					const stream = yield* store.query(filter)
					const results = yield* stream.pipe(Stream.runCollect)
					expect(results.length).toBe(1)
				}).pipe(Effect.provide(storeALayer))
			}).pipe(Effect.scoped)
		)
	})

	// ─── SyncServer — Batch Processing via EventChain ─────────────────

	describe("SyncServer batch processing", () => {
		nodeTest(
			"should process a batch of chains via SyncServer.processBatch",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				// First register a member and add a book so chains can reference them
				const userChain = DraftEventChain.create(libraryRegistry)
					.add("user", {
						tag: "MemberRegistered",
						payload: { name: "Bob" },
						backlinks: {},
					})
					.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
				const userResult = yield* store.append(userChain)
				const userId = userResult.namedIds.user
				const bookId = userResult.namedIds.book

				// Submit a batch: a loan chain that references the member and the book
				const now = yield* DateTime.now

				const orgEventId = toWireEventId(
					hashEvent({
						tag: "BookLoaned",
						payload: {},
						occurredAt: now,
						backlinks: { book: bookId, member: userId },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const orgChain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: orgEventId,
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: bookId, member: userId },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const results = yield* syncServer.processBatch({
					chains: [orgChain],
					deviceId: "test-device",
				})

				expect(results.length).toBe(1)
				const result = results[0]
				expect(Result.isSuccess(result)).toBe(true)
				if (Result.isSuccess(result)) {
					expect(result.success.eventCount).toBe(1)
				}
			})
		)

		nodeTest(
			"should reject an event whose id is not the hash of what was sent",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				const userResult = yield* store.append(
					DraftEventChain.create(libraryRegistry)
						.add("user", {
							tag: "MemberRegistered",
							payload: { name: "Dana" },
							backlinks: {},
						})
						.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
				)
				const userId = userResult.namedIds.user
				const bookId = userResult.namedIds.book

				// The production shape: hashed over an x.5 ms instant, sent as the
				// whole ms the wire carries. Built the old way (fraction included) so
				// the id is what a pre-fix device minted.
				const base = Date.UTC(2026, 9, 5, 9, 24, 42, 824)
				const legacyId = hashCanonical({
					tag: "BookLoaned",
					payload: {},
					occurredAt: base + 0.5,
					backlinks: { book: bookId, member: userId },
				})

				const chain = S.decodeSync(EventChainSchema)({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: new Date(base).toISOString(),
					events: [
						{
							id: legacyId,
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: bookId, member: userId },
							occurredAt: new Date(base).toISOString(),
						},
					],
				})

				const [result] = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})

				expect(Result.isFailure(result!)).toBe(true)
				if (Result.isFailure(result!)) {
					expect(result.failure._tag).toBe("ChainValidationError")
				}
				// …and nothing was stored.
				const stored = yield* store.getById(legacyId as never).pipe(Effect.option)
				expect(stored._tag).toBe("None")
			})
		)

		nodeTest(
			"should reject duplicate chain submissions",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer

				const userChain = DraftEventChain.create(libraryRegistry)
					.add("user", {
						tag: "MemberRegistered",
						payload: { name: "Carol" },
						backlinks: {},
					})
					.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
				const userResult = yield* store.append(userChain)
				const userId = userResult.namedIds.user
				const bookId = userResult.namedIds.book

				const now = yield* DateTime.now

				const chainId = crypto.randomUUID()
				const dupEventId = toWireEventId(
					hashEvent({
						tag: "BookLoaned",
						payload: {},
						occurredAt: now,
						backlinks: { book: bookId, member: userId },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId,
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: dupEventId,
							tag: "BookLoaned",
							payload: {},
							backlinks: { book: bookId, member: userId },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				// First submission succeeds
				const first = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})
				expect(Result.isSuccess(first[0])).toBe(true)

				// Second submission with same chainId should be rejected
				const result = yield* syncServer
					.processChain({
						chain,
						clientSequence: 0,
					})
					.pipe(Effect.result)

				expect(result._tag).toBe("Failure")
				if (result._tag === "Failure") {
					expect(result.failure._tag).toBe("DuplicateChainError")
				}
			})
		)

		nodeTest(
			"rejects a backlink naming a real event of the wrong tag — final, not retryable (2026-11-08 incident)",
			Effect.gen(function* () {
				const store = yield* EventStore
				const syncServer = yield* SyncServer
				const ids = yield* seedLibrary

				const now = yield* DateTime.now
				// `loan` declares target `BookLoaned`; this wire event points it at
				// `ids.book` instead — a real id (`BookAdded`), the wrong tag.
				// Content-addressed, so it is a valid id for SOME event; the registry
				// says not for this backlink.
				const returnEventId = toWireEventId(
					hashEvent({
						tag: "BookReturned",
						payload: {},
						occurredAt: now,
						backlinks: { loan: ids.book },
					})
				)
				const decodeChain = S.decodeSync(EventChainSchema)
				const chain = decodeChain({
					chainId: crypto.randomUUID(),
					deviceId: "test-device",
					createdAt: DateTime.formatIso(now),
					events: [
						{
							id: returnEventId,
							tag: "BookReturned",
							payload: {},
							backlinks: { loan: ids.book },
							occurredAt: DateTime.formatIso(now),
						},
					],
				})

				const [result] = yield* syncServer.processBatch({
					chains: [chain],
					deviceId: "test-device",
				})

				expect(Result.isFailure(result!)).toBe(true)
				if (Result.isFailure(result!)) {
					expect(result.failure._tag).toBe("BacklinkTagMismatchError")
					if (result.failure._tag === "BacklinkTagMismatchError") {
						expect(result.failure.backlinkKey).toBe("loan")
						expect(result.failure.actualTag).toBe("BookAdded")
						expect(result.failure.expectedTags).toEqual(["BookLoaned"])
					}
					// Final like ChainValidationError/MissingParentError — retrying
					// this chain forever would be the exact bug class 2026-11-08 was.
					expect(SyncProtocol.isRetryable(result.failure)).toBe(false)
				}
				// …and nothing was stored.
				const stored = yield* store.getById(returnEventId as never).pipe(Effect.option)
				expect(stored._tag).toBe("None")
			})
		)
	})

	// ─── QueryCount ───────────────────────────────────────────────────

	describe("count", () => {
		nodeTest(
			"should count events matching filters",
			Effect.gen(function* () {
				const store = yield* EventStore
				const ids = yield* seedLibrary

				const filter = makeLineageEventFilter(libraryRegistry, "BookLoaned", {
					tracesTo: { BookAdded: [ids.book] },
				})
				const count = yield* store.count(filter)
				expect(count).toBe(1)
			})
		)

		nodeTest(
			"should return 0 for no matches",
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* seedLibrary

				const filter = makeLineageEventFilter(libraryRegistry, "BookReturned", {
					tracesTo: {},
				})
				const count = yield* store.count(filter)
				expect(count).toBe(0)
			})
		)
	})

	// ─── Multi-Store Full Sync Scenario ───────────────────────────────

	describe("full sync scenario: edge → central → edge", () => {
		nodeTest(
			"edge store creates events, syncs to central, second edge replicates from central",
			Effect.gen(function* () {
				// Build the layers once so the same in-memory DB persists across provide calls
				const edgeALayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("edge_a")))
				const centralLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("central")))
				const edgeBLayer = Layer.succeedContext(yield* Layer.build(makeNodeLayer("edge_b")))

				// ── Edge A: field researcher creates survey data ──
				const edgeAIds = yield* Effect.gen(function* () {
					return yield* seedLibrary
				}).pipe(Effect.provide(edgeALayer))

				// ── Edge A → Central: replicate all events ──
				const edgeAResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const responses: FetchEventResponse[] = []
					for (const id of [edgeAIds.member, edgeAIds.book, edgeAIds.loan]) {
						responses.push(yield* syncServer.fetchEvent({ eventId: toWireEventId(id) }))
					}
					return responses
				}).pipe(Effect.provide(edgeALayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const sequenced = yield* Sequenced
					for (const resp of edgeAResponses) {
						yield* inbox.insertReplicatedEvent(resp)
					}

					// Central now has all 3 events
					const seqNum = yield* sequenced.head.current
					expect(seqNum).toBe(3)
				}).pipe(Effect.provide(centralLayer))

				// ── Central → Edge B: replicate subset (member + book only) ──
				const centralResponses = yield* Effect.gen(function* () {
					const syncServer = yield* SyncServer
					const memberResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(edgeAIds.member),
					})
					const bookResp = yield* syncServer.fetchEvent({
						eventId: toWireEventId(edgeAIds.book),
					})
					return [memberResp, bookResp]
				}).pipe(Effect.provide(centralLayer))

				yield* Effect.gen(function* () {
					const store = yield* EventStore
					const inbox = yield* SyncInbox
					const sequenced = yield* Sequenced

					for (const resp of centralResponses) {
						yield* inbox.insertReplicatedEvent(resp)
					}

					// Edge B has 2 replicated events
					const seqNum = yield* sequenced.head.current
					expect(seqNum).toBe(2)

					// Edge B can query the book
					const bookNode = yield* store.getById(edgeAIds.book)
					expect(bookNode.tag).toBe("BookAdded")
					expect(bookNode.payload).toEqual(BOOK)

					// Edge B has no pending local events
					const pending = yield* pendingEvents
					expect(pending.length).toBe(0)
				}).pipe(Effect.provide(edgeBLayer))
			}).pipe(Effect.scoped)
		)
	})

	// ─── Idempotent Replication ───────────────────────────────────────

	describe("idempotent replication", () => {
		nodeTest(
			"should not duplicate events when replicated twice",
			Effect.gen(function* () {
				const store = yield* EventStore
				const inbox = yield* SyncInbox
				const syncServer = yield* SyncServer

				const ids = yield* seedLibrary
				const response = yield* syncServer.fetchEvent({
					eventId: toWireEventId(ids.member),
				})

				// Simulate replicating to self (INSERT OR IGNORE)
				yield* inbox.insertReplicatedEvent(response)
				yield* inbox.insertReplicatedEvent(response)

				// The replicated member has the seeded one's id, so INSERT OR IGNORE
				// leaves one member.
				const filter = makeLineageEventFilter(libraryRegistry, "MemberRegistered", { tracesTo: {} })
				const count = yield* store.count(filter)
				// Original member + replicated attempt (same ID → still 1)
				expect(count).toBe(1)
			})
		)
	})
})
