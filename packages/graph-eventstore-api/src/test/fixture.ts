/**
 * The library fixture: books and members, a loan of a book to a member, and
 * the rule that a book on loan cannot be loaned again. `ReturnBook` is in the
 * model but no `Api` of the tests exposes it.
 */
import { Effect, Schema as S, Stream } from "effect"
import {
	CommandRegistry,
	EventRegistry,
	makeLineageEventFilter,
	queryKit,
	QueryRegistry,
	Requirement,
} from "graph-eventstore"

import type { EventIdBrand } from "graph-eventstore"

export const libraryRegistry = new EventRegistry()
	.add("BookAdded", { payload: S.Struct({ title: S.String }), backlinks: {} })
	.add("MemberRegistered", { payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("BookLoaned", {
		payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
	.add("BookReturned", { payload: S.Struct({}), backlinks: { loan: "BookLoaned" } })

const empty = new CommandRegistry(libraryRegistry)

const BookOnShelf = Requirement.make(empty, {
	name: "Book on the shelf",
	description: "The book has no loan.",
	errorTypeName: "BookAlreadyLoaned",
	defaultMessage: "This book is on loan.",
})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({
		loans: makeLineageEventFilter(libraryRegistry, "BookLoaned", {
			tracesTo: { BookAdded: [book as EventIdBrand<"BookAdded">] },
		}),
	}))
	.validate((_input, context) => Effect.map(Stream.runCollect(context.loans), (rows) => rows.length === 0))

const AddBook = empty
	.defineCommand("AddBook", {})
	.withInput(S.Struct({ title: S.String, member: S.String }))
	.emits(["BookAdded", "MemberRegistered"])
	.handler(({ payload }, chain) =>
		chain
			.add("book", { tag: "BookAdded", payload: { title: payload.title }, backlinks: {} })
			.add("member", { tag: "MemberRegistered", payload: { name: payload.member }, backlinks: {} })
	)
	.build()

const LoanBook = empty
	.defineCommand("LoanBook", {})
	.withInput(S.Struct({ book: S.String, member: S.String }))
	.emits(["BookLoaned"])
	.require("onShelf", BookOnShelf, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: {
				book: payload.book as EventIdBrand<"BookAdded">,
				member: payload.member as EventIdBrand<"MemberRegistered">,
			},
		})
	)
	.build()

const ReturnBook = empty
	.defineCommand("ReturnBook", {})
	.withInput(S.Struct({ loan: S.String }))
	.emits(["BookReturned"])
	.handler(({ payload }, chain) =>
		chain.add("return", {
			tag: "BookReturned",
			payload: {},
			backlinks: { loan: payload.loan as EventIdBrand<"BookLoaned"> },
		})
	)
	.build()

export const commands = empty.add(AddBook).add(LoanBook).add(ReturnBook)

const { Query, Filter, Id } = queryKit(libraryRegistry)

const LoansOf = Query.make("LoansOf", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
})

const Titles = Query.make("Titles", {
	params: S.Struct({}),
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

export const queries = QueryRegistry.make(libraryRegistry).add(LoansOf).add(Titles)

export const library = { registry: libraryRegistry, commands, queries }
