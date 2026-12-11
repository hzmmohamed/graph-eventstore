/**
 * Queries (Q02, `docs/architecture/queries.md` §1–3): the `OpenLoans` query of
 * §1, defined from the library registry's kit, answered by the one-shot
 * reference engine with the same value on every store. The engine folds in
 * `(occurredAt, id)` order whatever order the store reads in, and an answer
 * carries the store head (or the `upTo` it was asked for) as its frontier.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import * as Queries from "../../Queries.js"
import { queryKit } from "../../Query.js"
import { Sequenced } from "../../Sequenced.js"
import { BOOK, libraryRegistry, MARY } from "./libraryRegistry.js"

import type { SequenceNumber } from "../../GraphEventStoreClient.js"
import type { EventIdBrand } from "../../GraphNode.js"
import type { ConformanceStore } from "./store.js"

const { Query, Filter, Id } = queryKit(libraryRegistry)

type LoanId = EventIdBrand<"BookLoaned">

/** A book's loans that have not been returned, in the order they were made. */
export const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) =>
		Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.immediateBacklinkIds.loan)
		),
})

const LoanCount = Query.make("LoanCount", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
})

const EverLoaned = Query.make("EverLoaned", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.exists(),
})

const LoanTimes = Query.make("LoanTimes", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.list((event) => DateTime.toEpochMillis(event.occurredAt)),
})

const T0 = 1_700_000_000_000
const upTo = (sequence: number) => Sequenced.of(sequence as SequenceNumber)
const at = (ms: number) => DateTime.makeUnsafe(ms)

/**
 * Two books and a member; book 1 is loaned twice, the later-clocked loan
 * appended first, and the earlier loan returned; book 2 is loaned once.
 */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {}, occurredAt: at(T0) })
			.add("book1", { tag: "BookAdded", payload: BOOK, backlinks: {}, occurredAt: at(T0) })
			.add("book2", {
				tag: "BookAdded",
				payload: { title: "The Death and Life of Great American Cities", isbn: "978-0679741954" },
				backlinks: {},
				occurredAt: at(T0),
			})
	)
	const loan = (book: EventIdBrand<"BookAdded">, ms: number) =>
		Effect.map(
			store.append(
				DraftEventChain.create(libraryRegistry).add("loan", {
					tag: "BookLoaned",
					payload: {},
					backlinks: { book, member: namedIds.member },
					occurredAt: at(ms),
				})
			),
			(r) => r.namedIds.loan
		)
	const later = yield* loan(namedIds.book1, T0 + 2_000)
	const earlier = yield* loan(namedIds.book1, T0 + 1_000)
	const beforeReturn = yield* store.getLatestSequenceNumber
	yield* store.append(
		DraftEventChain.create(libraryRegistry).add({
			tag: "BookReturned",
			payload: {},
			backlinks: { loan: earlier },
			occurredAt: at(T0 + 3_000),
		})
	)
	yield* loan(namedIds.book2, T0 + 4_000)
	return { book1: namedIds.book1, book2: namedIds.book2, earlier, later, beforeReturn }
})

export const describeQueryContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: queries (Q02)`, () => {
		it.effect("OpenLoans answers the same on every store, with the store head as its frontier", () =>
			Effect.gen(function* () {
				const s = yield* seed
				const head = yield* Effect.flatMap(EventStore, (store) => store.getLatestSequenceNumber)

				const one = yield* Queries.run(OpenLoans, { book: s.book1 })
				expect(one.value).toEqual([s.later])
				expect(one.frontier).toEqual(upTo(head))

				const two = yield* Queries.run(OpenLoans, { book: s.book2 })
				expect(two.value).toHaveLength(1)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("a fold sees the sources in (occurredAt, id) order, not the order they were appended", () =>
			Effect.gen(function* () {
				const s = yield* seed
				const times = yield* Queries.run(LoanTimes, { book: s.book1 })
				expect(times.value).toEqual([T0 + 1_000, T0 + 2_000])
				// Both loans were open before the return; the earlier-clocked one first.
				const asOf = yield* Queries.run(
					OpenLoans,
					{ book: s.book1 },
					{ upTo: upTo(s.beforeReturn) }
				)
				expect(asOf.value).toEqual([s.earlier, s.later])
				expect(asOf.frontier).toEqual(upTo(s.beforeReturn))
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)

		it.effect("count and exists answer over the same sources", () =>
			Effect.gen(function* () {
				const s = yield* seed
				expect((yield* Queries.run(LoanCount, { book: s.book1 })).value).toBe(2)
				expect((yield* Queries.run(LoanCount, { book: s.book2 })).value).toBe(1)
				expect((yield* Queries.run(EverLoaned, { book: s.book2 })).value).toBe(true)
				expect(
					(yield* Queries.run(EverLoaned, { book: s.book2 }, { upTo: upTo(s.beforeReturn) }))
						.value
				).toBe(false)
			}).pipe(Effect.provide(subject.layer(libraryRegistry)))
		)
	})
