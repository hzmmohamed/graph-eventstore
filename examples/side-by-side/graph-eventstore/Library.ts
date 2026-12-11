/**
 * The library-loans domain in graph-eventstore, for DOC02: the same domain as `../alchemy/Library.ts`, and the
 * library's own fixture (`graph-eventstore-testing`'s `libraryRegistry`), written as a reader would write it.
 *
 * There are no aggregates. Books and members are root events; a loan is a `BookLoaned` event that backlinks
 * its book and its member, so a loan of a book nobody added, or to someone who never registered, cannot be
 * written at all; a return backlinks its loan. Ids are content addresses: nobody picks a loan id. A rule is a
 * condition on a query's answer, checked by `Verify.model`.
 */
import { Effect, Schema as S } from "effect"
import { CommandRegistry, DraftEventChain, EventRegistry, eventIdSchema, EventStore, Model, Rule } from "graph-eventstore"
import { Api } from "graph-eventstore-api"

// #region events
// ============================================================================
// Events: a tag, its domain, its payload, its backlinks, and what makes two recordings one fact
// ============================================================================

export const registry = new EventRegistry()
	.add("BookAdded", {
		identity: { key: ["isbn"] },
		domain: "Catalog",
		payload: S.Struct({ title: S.String, isbn: S.String }),
		backlinks: {},
	})
	.add("MemberRegistered", {
		identity: { key: ["name"] },
		domain: "Catalog",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("BookLoaned", {
		identity: { key: ["book", "member"] },
		domain: "Lending",
		payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
	.add("BookReturned", {
		identity: { key: ["loan"] },
		domain: "Lending",
		payload: S.Struct({}),
		backlinks: { loan: "BookLoaned" },
	})

// #endregion events

// #region commands
const { Command, Requirement, Query, Filter, Id } = Model.kit(registry)

// ============================================================================
// Queries: sources computed from parameters, and a fold over them
// ============================================================================

/** How many loans of a book are open: its loans less its returns. */
export const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** Whether a loan was returned. */
export const LoanStatus = Query.make("LoanStatus", {
	params: S.Struct({ loan: Id("BookLoaned") }),
	sources: ({ loan }) => Filter.tag("BookReturned", { tracesTo: { BookLoaned: [loan] } }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

// ============================================================================
// Requirements: a condition on a query's answer, checked where a command runs
// ============================================================================

const BookIsAvailable = Requirement.make(
	{
		name: "Book is available",
		description: "The book has no open loan.",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is already on loan.",
	},
	{ over: OpenLoans, holds: (open) => open === 0 }
)

const LoanIsOpen = Requirement.make(
	{
		name: "Loan is open",
		description: "The loan has not been returned.",
		errorTypeName: "LoanAlreadyReturned",
		defaultMessage: "This loan was already returned.",
	},
	{ over: LoanStatus, holds: (status) => status === "Open" }
)

// ============================================================================
// Commands: an input that names an event is decoded only if the store holds it (`eventIdSchema`)
// ============================================================================

export const AddBook = Command.make("AddBook", { offline: true })
	.withInput(S.Struct({ title: S.String, isbn: S.String }))
	.emits(["BookAdded"])
	.handler(({ payload }, chain) => chain.add("book", { tag: "BookAdded", payload, backlinks: {} }))
	.build()

export const RegisterMember = Command.make("RegisterMember", { offline: true })
	.withInput(S.Struct({ name: S.String }))
	.emits(["MemberRegistered"])
	.handler(({ payload }, chain) => chain.add("member", { tag: "MemberRegistered", payload, backlinks: {} }))
	.build()

/** Online only: two devices deciding it offline could both lend the same book. */
export const LoanBook = Command.make("LoanBook", { offline: false })
	.withInput(S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, ({ book }) => ({ book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

/** Offline: a return can be recorded on a disconnected device. */
export const ReturnBook = Command.make("ReturnBook", { offline: true })
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", LoanIsOpen, ({ loan }) => ({ loan }))
	.handler(({ payload }, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } }))
	.build()

export const commands = new CommandRegistry(registry).add(AddBook).add(RegisterMember).add(LoanBook).add(ReturnBook)

// #endregion commands

// #region model
// ============================================================================
// Rules: conditions on queries, over every event of a tag
// ============================================================================

/** A book has at most one open loan, on every store; under merge it needs coordination (LoanBook is online). */
export const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	merge: "coordinated",
})

/** A returned loan stays returned, and still does after replicas merge. */
export const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	merge: "required",
})

/** Some sequence of commands lends a book. */
export const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

// ============================================================================
// The model and its Api
// ============================================================================

export const Library = Model.make("Library", {
	registry,
	commands,
	queries: [OpenLoans, LoanStatus],
	rules: [OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned],
})

export const LibraryApi = Api.make(Library, {
	expose: { commands: ["AddBook", "RegisterMember", "LoanBook", "ReturnBook"], queries: ["OpenLoans", "LoanStatus"] },
})

// #endregion model

// ============================================================================
// What every checked sequence starts from: one book and two members
// ============================================================================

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
