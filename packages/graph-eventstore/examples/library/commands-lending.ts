/**
 * Lending's commands, and the query and requirement they need. A command file
 * is typed by the whole registry (`./registry.js`), not by its domain's part
 * of the chain: a command's emits and its requirements' sources may name any
 * tag. Every command file's commands go into the one `CommandRegistry` that
 * the entry point builds (`../library-loans.ts`).
 */
import { Schema as S } from "effect"

import type { EventIdBrand } from "../../src/GraphNode.js"
import * as Model from "../../src/Model.js"
import { libraryRegistry } from "./registry.js"

// Definitions come from the registry's kit, so they are typed by it: a tag
// the registry does not hold does not compile.
const { Command, Requirement, Query, Filter, Id } = Model.kit(libraryRegistry)

// A query: sources computed from its parameters, and a fold over them in
// `(occurredAt, id)` order. A loan is open until a return backlinks it.
export const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) =>
		f.reduce<ReadonlyArray<EventIdBrand<"BookLoaned">>>([], (open, event) =>
			event.tag === "BookLoaned"
				? [...open, event.id]
				: open.filter((loan) => loan !== event.immediateBacklinkIds.loan)
		),
	bound: { events: 10_000 },
})

// A requirement is a condition on a query's answer. Its input is the query's
// parameters; the read it pins (what a concurrent command conflicts on) is
// the query's sources; a command answers it from the context it captured.
export const BookIsAvailable = Requirement.make(
	{
		name: "Book is available",
		description: "The book has no open loan (a BookLoaned with no BookReturned of it).",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is already on loan.",
	},
	{ over: OpenLoans, holds: (loans) => loans.length === 0 }
)

export const LoanBook = Command.make("LoanBook", { version: "1.0.0" })
	.withInput(S.Struct({ book: Id("BookAdded"), member: Id("MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, ({ book }) => ({ book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: payload.book, member: payload.member },
		})
	)
	.build()

/** Lending's queries, for `Model.make`. */
export const lendingQueries = [OpenLoans] as const
