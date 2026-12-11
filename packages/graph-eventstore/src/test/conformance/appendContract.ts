/**
 * `append`, written to the contract rules (`docs/decisions/2026-12-contract-rules.md`):
 * a missing parent stores nothing (rule 1, B1); an append validated against a
 * context fails when, and only when, an event its pinned filters would have
 * read landed after the snapshot, also under concurrency (B3) and for a
 * context that pins nothing (B4) or pins a window (B39); and an append is
 * idempotent, with ids that are the same on every store.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, Scheduler, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { hashEvent } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { BOOK, libraryRegistry, MARY, seedLibrary } from "./libraryRegistry.js"
import { itEffectUnless } from "./store.js"

import type { EventIdBrand } from "../../GraphNode.js"
import type { ConformanceStore } from "./store.js"

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.makeUnsafe(ms)

const tickRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Tick", { group: "Test", payload: S.Struct({ n: S.Number }), backlinks: {} })

const tick = (n: number, occurredAtMs = T0 + n * 1_000) =>
	DraftEventChain.create(tickRegistry).addWithRef("t", {
		tag: "Tick",
		payload: { n },
		backlinks: {},
		occurredAt: at(occurredAtMs),
	})

/** A book, a member and the member's loan of it, all at `T0`: the same content every time. */
const libraryAtT0 = DraftEventChain.create(libraryRegistry)
	.addWithRef("book", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: at(T0) })
	.addWithRef("member", {
		tag: "MemberRegistered",
		payload: MARY,
		backlinks: {},
		occurredAt: at(T0),
	})
	.addWithRef("loan", (ctx) => ({
		tag: "BookLoaned",
		payload: {},
		backlinks: { book: ctx.refs.book, member: ctx.refs.member },
		occurredAt: at(T0),
	}))

/**
 * The id of `BookAdded(BOOK)` at `T0`: a literal, so a store that minted ids
 * its own way would fail here even if it agreed with `hashEvent`.
 */
const BOOK_AT_T0 = "bciqmymna7y6mwgjqyiidlzexlidszuhqq6hnzv5s5tgixajzhc3gllq"

export const describeAppendContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: append`, () => {
		// Rule 1: the store holds no shortened lineage; the refused chain leaves
		// nothing behind, and the error is `MissingCausalParent`. Memory and
		// Postgres store the loan today; SQLite refuses with `ChainExecutionError`.
		itEffectUnless(subject, "B1")(
			"a loan of a book the store does not hold is refused and stores nothing (B1)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const { member } = yield* seedLibrary
					const unknownBook = hashEvent({
						tag: "BookAdded",
						payload: { title: "Never stored", isbn: "0" },
						occurredAt: at(T0),
						backlinks: {},
					}) as EventIdBrand<"BookAdded">
					const result = yield* store
						.append(
							DraftEventChain.create(libraryRegistry).addWithRef("loan", {
								tag: "BookLoaned",
								payload: {},
								backlinks: { book: unknownBook, member },
							})
						)
						.pipe(Effect.result)
					const loans = yield* store.queryCount([
						makeLineageEventFilter(libraryRegistry, "BookLoaned"),
					])
					expect({
						error: Result.isFailure(result) ? result.failure._tag : "Success",
						loans,
					}).toEqual({ error: "MissingCausalParent", loans: 1 })
				}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		// Two appends validated against one context, each invalidating the other:
		// exactly one wins. Memory checks the context outside its write, so both
		// can win.
		itEffectUnless(subject, "B3")(
			"of two concurrent appends against one context, each invalidating the other, exactly one wins (B3)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const filters = { ticks: makeLineageEventFilter(tickRegistry, "Tick") }
					const context = yield* store.captureContext<typeof tickRegistry, typeof filters>(
						filters
					)
					// The scheduler switches fibers after every operation, so the
					// appends interleave wherever a store lets them.
					const results = yield* Effect.all(
						[
							store.append(tick(1), { validatedAgainst: context }).pipe(Effect.result),
							store.append(tick(2), { validatedAgainst: context }).pipe(Effect.result),
						],
						{ concurrency: "unbounded" }
					).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1))
					expect(
						results.map((r) => (Result.isFailure(r) ? r.failure._tag : "Success")).sort()
					).toEqual(["OptimisticLockError", "Success"])
				}).pipe(Effect.provide(subject.layer(tickRegistry)))
		)

		// A context that read nothing has nothing to be stale about. The SQL
		// stores fail it against any later event.
		itEffectUnless(subject, "B4")(
			"a context with no filters conflicts with nothing (B4)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					yield* store.append(tick(0))
					const context = yield* store.captureContext<typeof tickRegistry, {}>({})
					yield* store.append(tick(1))
					const result = yield* store
						.append(tick(2), { validatedAgainst: context })
						.pipe(Effect.result)
					expect(Result.isFailure(result) ? result.failure._tag : "Success").toBe("Success")
				}).pipe(Effect.provide(subject.layer(tickRegistry)))
		)

		// Rule 3: reads and conflict checks evaluate the same filter, window
		// included. SQLite and memory ignore the window in the check (the
		// window half of B4, split out as B39).
		itEffectUnless(subject, "B39")(
			"a context pinned to an occurredAt window ignores a later event outside it (B39)",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					yield* store.append(tick(1))
					const windowed = {
						ticks: makeLineageEventFilter(tickRegistry, "Tick", {
							occurredAt: { from: at(T0), to: at(T0 + 10_000) },
						}),
					}
					const context = yield* store.captureContext<typeof tickRegistry, typeof windowed>(
						windowed
					)
					expect(Array.from(yield* Stream.runCollect(context.streams.ticks)).length).toBe(1)
					yield* store.append(tick(99)) // outside the window
					const outside = yield* store
						.append(tick(3), { validatedAgainst: context })
						.pipe(Effect.result)
					expect(Result.isFailure(outside) ? outside.failure._tag : "Success").toBe("Success")
				}).pipe(Effect.provide(subject.layer(tickRegistry)))
		)

		it.effect("a context pinned to an occurredAt window conflicts with a later event inside it", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const windowed = {
					ticks: makeLineageEventFilter(tickRegistry, "Tick", {
						occurredAt: { from: at(T0), to: at(T0 + 10_000) },
					}),
				}
				const context = yield* store.captureContext<typeof tickRegistry, typeof windowed>(
					windowed
				)
				yield* store.append(tick(5)) // inside the window
				const result = yield* store
					.append(tick(6), { validatedAgainst: context })
					.pipe(Effect.result)
				expect(Result.isFailure(result) ? result.failure._tag : "Success").toBe(
					"OptimisticLockError"
				)
			}).pipe(Effect.provide(subject.layer(tickRegistry)))
		)

		it.effect("appending the same chain twice returns the same ids and stores it once", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const first = (yield* store.append(libraryAtT0)).namedIds
				const second = (yield* store.append(libraryAtT0)).namedIds
				expect(second).toEqual(first)
				const count = (tag: "BookAdded" | "MemberRegistered" | "BookLoaned") =>
					store.queryCount([makeLineageEventFilter(libraryRegistry, tag)])
				expect([
					yield* count("MemberRegistered"),
					yield* count("BookAdded"),
					yield* count("BookLoaned"),
				]).toEqual([1, 1, 1])
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("an event's id is its content's hash, the same literal on every store", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const { namedIds } = yield* store.append(
					libraryAtT0
				)
				expect(namedIds.book).toBe(BOOK_AT_T0)
				expect(namedIds.loan).toBe(
					hashEvent({
						tag: "BookLoaned",
						payload: {},
						occurredAt: at(T0),
						backlinks: { book: namedIds.book, member: namedIds.member },
					})
				)
				const read = yield* store.getById(namedIds.loan)
				expect(read.id).toBe(namedIds.loan)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)
	})
