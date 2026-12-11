/**
 * The library fixture: books and members, a loan of a book to a member, and
 * the rule that a book on loan cannot be loaned again, a condition on the
 * `OpenLoans` query (Q04). `ReturnBook` is in the model but no `Api` of the
 * tests exposes it. `JoinLibrary` registers the member running it: it reads
 * the `LibraryActor`.
 */
import { Effect, Schema as S } from "effect"
import {
	Actor,
	CommandRegistry,
	EventRegistry,
	Model,
	queryKit,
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

/** Who runs a command of the library: a member, by name. */
export const LibraryActor = Actor.Service<{ readonly name: string }>()

const { Query, Filter, Id } = queryKit(libraryRegistry)

/** A book's loans that have not been returned. */
export const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) =>
		f.reduce<ReadonlyArray<EventIdBrand<"BookLoaned">>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.immediateBacklinkIds.loan)
		),
})

/** One open loan per book: a condition on `OpenLoans` (Q04). */
const BookOnShelf = Requirement.make(
	empty,
	{
		name: "Book on the shelf",
		description: "The book has no open loan.",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is on loan.",
	},
	{ over: OpenLoans, holds: (loans) => loans.length === 0 }
)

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
	.withInput(S.Struct({ book: S.String, member: S.String }).annotate({ description: "Loan a book to a member." }))
	.emits(["BookLoaned"])
	.require("onShelf", BookOnShelf, (p) => ({ book: p.book as EventIdBrand<"BookAdded"> }))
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

const JoinLibrary = empty
	.defineCommand("JoinLibrary", {})
	.withInput(S.Struct({}))
	.emits(["MemberRegistered"])
	.uses(LibraryActor)
	.reply(S.Struct({ name: S.String }))
	.handlerEffect((_input, chain) =>
		Effect.map(Effect.service(LibraryActor), (actor) => ({
			chain: chain.add("member", { tag: "MemberRegistered", payload: { name: actor.name }, backlinks: {} }),
			reply: { name: actor.name },
		}))
	)
	.build()

export const commands = empty.add(AddBook).add(LoanBook).add(ReturnBook).add(JoinLibrary)

const LoansOf = Query.make("LoansOf", {
	params: S.Struct({ book: Id("BookAdded") }).annotate({ description: "How many times a book was loaned." }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
})

const Titles = Query.make("Titles", {
	params: S.Struct({}),
	sources: () => Filter.tag("BookAdded"),
	fold: (f) => f.list((event) => event.payload.title),
})

export const library = Model.make("Library", {
	registry: libraryRegistry,
	commands,
	queries: [LoansOf, Titles],
})
