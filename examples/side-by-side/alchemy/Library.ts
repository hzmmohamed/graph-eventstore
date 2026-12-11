/**
 * The library-loans domain in Alchemy's domain package (`@alchemy.run/domain` 2.0.0-beta.88), for DOC02: the
 * same domain as `../graph-eventstore/Library.ts`, written the way the package's own guide writes a model.
 *
 * Books and members are aggregates, each keyed by an id the caller gives (an ISBN, a member id). A loan is not
 * an aggregate: it is the book's state, `OnLoan`, under a loan id the caller gives. Lending reads the member
 * too, so it is a `Decision` over a book and a member; returning is the book's own command.
 */
import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"

// #region events
// ============================================================================
// Ids
// ============================================================================

export const Isbn = Schema.String.pipe(Schema.brand("Isbn"))
export type Isbn = typeof Isbn.Type
export const MemberId = Schema.String.pipe(Schema.brand("MemberId"))
export type MemberId = typeof MemberId.Type
export const LoanId = Schema.String.pipe(Schema.brand("LoanId"))
export type LoanId = typeof LoanId.Type

// ============================================================================
// Events
// ============================================================================

export class BookAdded extends Domain.Event("BookAdded", { title: Schema.String }) {}
export class MemberRegistered extends Domain.Event("MemberRegistered", { name: Schema.String }) {}
export class BookLoaned extends Domain.Event("BookLoaned", { loanId: LoanId, memberId: MemberId }) {}
export class BookReturned extends Domain.Event("BookReturned", { loanId: LoanId }) {}

// #endregion events

// #region commands
// ============================================================================
// Rejections
// ============================================================================

export class AlreadyAdded extends Domain.Rejection("AlreadyAdded") {}
export class AlreadyRegistered extends Domain.Rejection("AlreadyRegistered") {}
export class NoSuchBook extends Domain.Rejection("NoSuchBook") {}
export class NoSuchMember extends Domain.Rejection("NoSuchMember") {}
export class BookAlreadyLoaned extends Domain.Rejection("BookAlreadyLoaned") {}
export class LoanAlreadyReturned extends Domain.Rejection("LoanAlreadyReturned") {}

// ============================================================================
// Commands
// ============================================================================

export class AddBook extends Domain.Command("AddBook", {
	input: { isbn: Isbn, title: Schema.String },
	events: [BookAdded],
	rejects: [AlreadyAdded],
}) {}

export class RegisterMember extends Domain.Command("RegisterMember", {
	input: { memberId: MemberId, name: Schema.String },
	events: [MemberRegistered],
	rejects: [AlreadyRegistered],
}) {}

export class LoanBook extends Domain.Command("LoanBook", {
	input: { isbn: Isbn, memberId: MemberId, loanId: LoanId },
	events: [BookLoaned],
	rejects: [NoSuchBook, NoSuchMember, BookAlreadyLoaned],
}) {}

export class ReturnBook extends Domain.Command("ReturnBook", {
	input: { isbn: Isbn, loanId: LoanId },
	events: [BookReturned],
	rejects: [NoSuchBook, LoanAlreadyReturned],
}) {}

// ============================================================================
// Aggregates
// ============================================================================

export const BookState = Schema.Union([
	Schema.TaggedStruct("Unknown", {}),
	Schema.TaggedStruct("OnShelf", { title: Schema.String }),
	Schema.TaggedStruct("OnLoan", { title: Schema.String, loanId: LoanId, memberId: MemberId }),
])
export type BookState = typeof BookState.Type

export class Book extends Domain.Aggregate("Book", {
	id: Isbn,
	state: BookState,
	initial: { _tag: "Unknown" },
	commands: [AddBook, ReturnBook],
	// LoanBook is decided by `Lending`, which records BookLoaned here.
	events: [BookLoaned],
	keyOf: (cmd) => cmd.isbn,
	decide: {
		AddBook: (book, cmd) => (book._tag !== "Unknown" ? new AlreadyAdded() : [new BookAdded({ title: cmd.title })]),
		ReturnBook: (book, cmd) =>
			book._tag === "Unknown"
				? new NoSuchBook()
				: book._tag === "OnLoan" && book.loanId === cmd.loanId
					? [new BookReturned({ loanId: cmd.loanId })]
					: new LoanAlreadyReturned(),
	},
	evolve: {
		BookAdded: (_, e) => ({ _tag: "OnShelf" as const, title: e.title }),
		BookLoaned: (book, e) =>
			book._tag === "OnShelf" ? { _tag: "OnLoan" as const, title: book.title, loanId: e.loanId, memberId: e.memberId } : book,
		BookReturned: (book) => (book._tag === "OnLoan" ? { _tag: "OnShelf" as const, title: book.title } : book),
	},
	transitions: {
		/** The aggregate's counterpart of OneOpenLoanPerBook: an open loan is never replaced by another. */
		ALoanIsNeverTakenOver: ({ before, after }) =>
			before._tag !== "OnLoan" || after._tag !== "OnLoan" || after.loanId === before.loanId,
	},
}) {}

export const MemberState = Schema.Union([
	Schema.TaggedStruct("Unknown", {}),
	Schema.TaggedStruct("Registered", { name: Schema.String }),
])

export class Member extends Domain.Aggregate("Member", {
	id: MemberId,
	state: MemberState,
	initial: { _tag: "Unknown" },
	commands: [RegisterMember],
	keyOf: (cmd) => cmd.memberId,
	decide: {
		RegisterMember: (member, cmd) =>
			member._tag !== "Unknown" ? new AlreadyRegistered() : [new MemberRegistered({ name: cmd.name })],
	},
	evolve: {
		MemberRegistered: (_, e) => ({ _tag: "Registered" as const, name: e.name }),
	},
}) {}

// ============================================================================
// The decision: a loan reads the book and the member
// ============================================================================

export class Lending extends Domain.Decision(LoanBook, {
	reads: { book: Book, member: Member },
	keyOf: (cmd) => ({ book: cmd.isbn, member: cmd.memberId }),
	decide: ({ book, member }, cmd) =>
		book.state._tag === "Unknown"
			? new NoSuchBook()
			: member.state._tag !== "Registered"
				? new NoSuchMember()
				: book.state._tag === "OnLoan"
					? new BookAlreadyLoaned()
					: [book.record(new BookLoaned({ loanId: cmd.loanId, memberId: member.id }))],
}) {}

// #endregion commands

// #region model
// ============================================================================
// The model and its Api
// ============================================================================

export class Library extends Domain.Model("Library", {
	aggregates: [Book, Member],
	decisions: [Lending],
	invariants: {
		/** Across aggregates: only searched by `Verify.model`, never proved. */
		EveryLoanIsToAMember: (library) =>
			library.Book.every((book) => {
				const state = book.state
				return (
					state._tag !== "OnLoan" ||
					library.Member.some((member) => member.id === state.memberId && member.state._tag === "Registered")
				)
			}),
	},
	sometimes: {
		ABookCanBeLoaned: (library) => library.Book.some((book) => book.state._tag === "OnLoan"),
	},
}) {}

export class LibraryApi extends Domain.Api("LibraryApi", {
	model: Library,
	commands: ["AddBook", "RegisterMember", "LoanBook", "ReturnBook"],
}) {}
// #endregion model
