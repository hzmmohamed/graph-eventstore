/**
 * Alchemy's side, run: stories over the real model in memory (`Story.make`), and the declaration checked by
 * building the model's Layer. Neither needs the solver, so both run here.
 */
import { it } from "@effect/vitest"
import { Story } from "@alchemy.run/domain/Story"
import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

import {
	AddBook,
	Book,
	BookAdded,
	BookAlreadyLoaned,
	BookLoaned,
	BookReturned,
	Isbn,
	Library,
	LoanAlreadyReturned,
	LoanBook,
	LoanId,
	Member,
	MemberId,
	MemberRegistered,
	NoSuchMember,
	ReturnBook,
} from "./Library.ts"

const story = Story.make(Library, {})
const isbn = Isbn.make("978-0300078152")
const mary = MemberId.make("mary")
const bob = MemberId.make("bob")
const book = Book.ref(isbn)
const maryRef = Member.ref(mary)
const bobRef = Member.ref(bob)
const firstLoan = LoanId.make("loan-1")
const secondLoan = LoanId.make("loan-2")

const seeded = [
	Story.given(book, new BookAdded({ title: "Seeing Like a State" })),
	Story.given(maryRef, new MemberRegistered({ name: "Mary" })),
	Story.given(bobRef, new MemberRegistered({ name: "Bob" })),
] as const

it.effect("adds a book", () =>
	story(Story.when(new AddBook({ isbn, title: "Seeing Like a State" })), Story.then(book, new BookAdded({ title: "Seeing Like a State" })))
)

it.effect("lends a book to a member, and refuses a second loan while it is out", () =>
	story(
		...seeded,
		Story.when(new LoanBook({ isbn, memberId: mary, loanId: firstLoan })),
		Story.then(book, new BookLoaned({ loanId: firstLoan, memberId: mary })),
		Story.when(new LoanBook({ isbn, memberId: bob, loanId: secondLoan })),
		Story.rejected(new BookAlreadyLoaned())
	)
)

it.effect("refuses a loan to someone who is not a member", () =>
	story(
		Story.given(book, new BookAdded({ title: "Seeing Like a State" })),
		Story.when(new LoanBook({ isbn, memberId: mary, loanId: firstLoan })),
		Story.rejected(new NoSuchMember())
	)
)

it.effect("returns a loan once, and lends the book again", () =>
	story(
		...seeded,
		Story.given(book, new BookLoaned({ loanId: firstLoan, memberId: mary })),
		Story.when(new ReturnBook({ isbn, loanId: firstLoan })),
		Story.then(book, new BookReturned({ loanId: firstLoan })),
		Story.when(new ReturnBook({ isbn, loanId: firstLoan })),
		Story.rejected(new LoanAlreadyReturned()),
		Story.when(new LoanBook({ isbn, memberId: bob, loanId: secondLoan })),
		Story.then(book, new BookLoaned({ loanId: secondLoan, memberId: bob }))
	)
)

it.effect("the model is well defined", () => Layer.build(Library.layer(Layer.empty)).pipe(Effect.provide(Domain.InMemory), Effect.scoped))
