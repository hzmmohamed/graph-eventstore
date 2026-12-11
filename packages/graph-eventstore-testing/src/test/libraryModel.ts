/**
 * The library model the tests of `Verify`, `Story` and `Shrink` share: one
 * book and two members; loans and returns; three rules.
 */
import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry, DraftEventChain, eventIdSchema, EventStore, Model, Rule } from "graph-eventstore"
import { libraryRegistry } from "../libraryRegistry.js"

import type * as Verify from "../Verify.js"

export const registry = libraryRegistry
const { Command, Requirement, Query, Filter, Id } = Model.kit(registry)

const isEmpty = <A>(stream: Stream.Stream<A>) => Effect.map(Stream.runCollect(stream), (rows) => rows.length === 0)

// ============================================================================
// The fixture: one book, two members; loans and returns
// ============================================================================

const bookIsAvailable = Requirement.make({
	name: "Book is available",
	description: "The book has no loan.",
	errorTypeName: "BookAlreadyLoaned",
	defaultMessage: "This book is already on loan.",
})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({ loans: Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book as never] } }) }))
	.validate((_input, context) => isEmpty(context.loans))

const loanIsOpen = Requirement.make({
	name: "Loan is open",
	description: "The loan has not been returned.",
	errorTypeName: "LoanAlreadyReturned",
	defaultMessage: "This loan was already returned.",
})
	.input(S.Struct({ loan: S.String }))
	.filters(({ loan }) => ({ returns: Filter.tag("BookReturned", { tracesTo: { BookLoaned: [loan as never] } }) }))
	.validate((_input, context) => isEmpty(context.returns))

/** LoanBook, online only: it reads the book's loans, so two replicas cannot both decide it safely. */
export const loanBook = Command.make("LoanBook", { offline: false })
	.withInput(S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", bookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

/** ReturnBook, offline: a return can be recorded on a disconnected device. */
export const returnBook = Command.make("ReturnBook", { offline: true })
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", loanIsOpen, (p) => ({ loan: p.loan }))
	.handler(({ payload }, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } }))
	.build()

/** RegisterMember: LoanBook's input names a member, so it stays in the search. */
export const registerMember = Command.make("RegisterMember", { offline: true })
	.withInput(S.Struct({ name: S.String }))
	.emits(["MemberRegistered"])
	.handler(({ payload }, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: payload.name }, backlinks: {} }))
	.build()

export const commands = new CommandRegistry(registry).add(loanBook).add(returnBook).add(registerMember)

/** One book and two members, Mary and Bob. */
export const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/** The setup and a loan, so ReturnBook, whose input names a loan, is probed too. */
export const probeSetup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
})

/** The open loans of a book: its loans less those returned. */
export const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
			Filter.tag("BookReturned", { tracesTo: { BookAdded: [book] } })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** A loan's status. */
export const LoanStatus = Query.make("LoanStatus", {
	params: S.Struct({ loan: Id("BookLoaned") }),
	sources: ({ loan }) => Filter.tag("BookReturned", { tracesTo: { BookLoaned: [loan] } }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

/** Every member: no rule reads it. */
export const MemberCount = Query.make("MemberCount", {
	params: S.Struct({}),
	sources: () => Filter.tag("MemberRegistered"),
	fold: (f) => f.count(),
	bound: { events: 10_000 },
})

export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	merge: "coordinated",
})

export const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	merge: "required",
})

export const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

export const library = (
	rules: ReadonlyArray<Rule.AnyRule>,
	queries: ReadonlyArray<typeof OpenLoans | typeof LoanStatus | typeof MemberCount> = [OpenLoans, LoanStatus, MemberCount]
) => Model.make("Library", { registry, commands, queries, rules })

export const Library = library([OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned])

/** Small bounds: the snapshot is about the report's shape and contents, not the run's size. */
export const options = {
	setup,
	probeSetup,
	commands: { depth: 3, staleness: 1 },
	replicas: { count: 3, schedules: 4, steps: 8, seed: 5 },
	walks: { count: 8, length: 5, seed: 1 },
	orders: { histories: 6, maxEvents: 7 },
	storeLaws: { histories: 6, maxEvents: 8 },
} satisfies Verify.ModelOptions
