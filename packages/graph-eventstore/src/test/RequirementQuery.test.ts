/**
 * Requirements are queries (Q04, `docs/architecture/queries.md` §5): a
 * requirement made from a query and a condition on its answer. Its pinned read
 * is the query's sources, a command answers it from the context it captured,
 * and the same query runs on its own with `Queries.run`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema as S } from "effect"
import { TestClock } from "effect/testing"

import { CommandRegistry } from "../CommandRegistry.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { pinnedPart } from "../FilterLeaves.js"
import { EventStore, EventStoreReader } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import * as Requirement from "../Requirement.js"
import { BOOK, libraryRegistry, MARY } from "./conformance/libraryRegistry.js"

import type { EventIdBrand } from "../GraphNode.js"

const { Query, Filter, Id, Command, Requirement: Requirements } = Model.kit(libraryRegistry)

type BookId = EventIdBrand<"BookAdded">
type LoanId = EventIdBrand<"BookLoaned">

/** A book's loans that have not been returned. */
const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) =>
		f.reduce<ReadonlyArray<LoanId>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.immediateBacklinkIds.loan)
		),
})

/** One open loan per book: a predicate over `OpenLoans`. */
const BookNotOnLoan = Requirements.make(
	{
		name: "BookNotOnLoan",
		description: "A book has at most one open loan.",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is already on loan.",
	},
	{
		over: OpenLoans,
		holds: (loans) => loans.length === 0,
		fails: (_params, loans) => new Requirement.Refused({ subjectId: loans[0]! }),
	}
)

const LoanBook = Command.make("LoanBook", {})
	.withInput(S.Struct({ book: Id("BookAdded"), member: Id("MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", BookNotOnLoan, ({ book }) => ({ book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

const ReturnBook = Command.make("ReturnBook", {})
	.withInput(S.Struct({ loan: Id("BookLoaned") }))
	.emits(["BookReturned"])
	.handler(({ payload }, chain) =>
		chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } })
	)
	.build()

const commands = new CommandRegistry(libraryRegistry).add(LoanBook).add(ReturnBook)

/** A book and two members. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
			.add("tom", { tag: "MemberRegistered", payload: { name: "Tom" }, backlinks: {} })
	)
	return namedIds
})

const loan = (book: BookId, member: EventIdBrand<"MemberRegistered">) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* commands.commands.LoanBook.execute({ book, member }).pipe(Effect.provideService(EventStore, store))
	})

describe("Requirements are queries (Q04)", () => {
	it("its input is the query's parameters and its read is the query's sources, pinned", () =>
		Effect.gen(function* () {
			expect(BookNotOnLoan.over).toBe(OpenLoans)
			expect(BookNotOnLoan.inputSchema).toBe(OpenLoans.params)
			const book = "01890000-0000-7000-8000-000000000000" as BookId
			const rule = yield* BookNotOnLoan.definition({ book }, undefined as never)
			expect(Object.keys(rule.filters)).toEqual(["OpenLoans"])
			expect(rule.filters.OpenLoans).toEqual(OpenLoans.sources({ book }))
			expect(Option.isSome(pinnedPart(rule.filters.OpenLoans))).toBe(true)
		}).pipe(Effect.runSync))

	it.effect("refuses a second loan of a book; the same query run alone returns the open loan", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			const first = yield* loan(book, mary)
			expect(first._tag).toBe("Success")
			const marysLoan = first._tag === "Success" ? first.success.namedIds.loan : undefined

			const second = yield* loan(book, tom)
			expect(second._tag).toBe("Failure")
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				errorTypeName: "BookAlreadyLoaned",
				subjectId: marysLoan,
				violations: [{ requirementName: "available", errorTypeName: "BookAlreadyLoaned" }],
			})

			const open = yield* Queries.run(OpenLoans, { book })
			expect(open.value).toEqual([marysLoan])
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("holds again once the loan is returned: the condition is on the fold, not the rows", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			const first = yield* loan(book, mary)
			const marysLoan = first._tag === "Success" ? first.success.namedIds.loan! : ("" as LoanId)
			// `OpenLoans` folds in `(occurredAt, id)` order: the return comes after the loan.
			yield* TestClock.adjust("1 second")
			const store = yield* EventStore
			const returned = yield* commands.commands.ReturnBook.execute({ loan: marysLoan }).pipe(
				Effect.provideService(EventStore, store)
			)
			expect(returned._tag).toBe("Success")
			yield* TestClock.adjust("1 second")
			const again = yield* loan(book, tom)
			expect(again._tag === "Failure" ? again.failure : again._tag).toBe("Success")
			expect((yield* Queries.run(OpenLoans, { book })).value).toHaveLength(1)
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("answers the requirement from the captured context, not the live store", () =>
		Effect.gen(function* () {
			const { book, mary, tom } = yield* seed
			yield* loan(book, mary)
			const store = yield* EventStore
			// A store whose live reads die: the command reads only its context.
			const contextOnly = {
				...store,
				queryStream: () => Effect.die(new Error("a requirement read the live store")),
			} as typeof store
			const second = yield* commands.commands.LoanBook.execute({ book, member: tom }).pipe(
				Effect.provideService(EventStore, contextOnly),
				Effect.provideService(EventStoreReader, contextOnly)
			)
			expect(second._tag === "Failure" ? second.failure : undefined).toMatchObject({
				_tag: "RequirementFailed",
				errorTypeName: "BookAlreadyLoaned",
			})
		}).pipe(Effect.provide(InMemoryStoreLayer(libraryRegistry)))
	)

	it.effect("a payload-only requirement is still the builder form", () =>
		Effect.gen(function* () {
			const NonEmptyTitle = Requirements.make({
				name: "NonEmptyTitle",
				description: "A book has a title.",
				errorTypeName: "TitleMissing",
				defaultMessage: "A book needs a title.",
			})
				.input(S.Struct({ title: S.String }))
				.validate(({ title }) => Effect.succeed(title.length > 0))
			expect(NonEmptyTitle.over).toBeUndefined()
			const rule = yield* NonEmptyTitle.definition({ title: "" }, undefined as never)
			expect(rule.filters).toEqual({})
		})
	)
})
