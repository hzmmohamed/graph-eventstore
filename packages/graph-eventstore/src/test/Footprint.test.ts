// P03: footprints from the command registry, on the library fixture. The
// shapes are listed (snapshot) and stable across runs; a command that pins a
// tag removes it from the free list; the recorder sees what a real run pins.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Footprint from "../Footprint.js"
import * as Requirement from "../Requirement.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { libraryRegistry, seedLibrary } from "./conformance/libraryRegistry.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = libraryRegistry
const commands = new CommandRegistry(registry)

const isEmpty = <A>(stream: Stream.Stream<A>) =>
	Effect.map(Stream.runCollect(stream), (rows) => rows.length === 0)

const IsbnIsNew = Requirement.make(commands, {
	name: "ISBN is new",
	description: "No book with this ISBN was added.",
	errorTypeName: "IsbnTaken",
	defaultMessage: "A book with this ISBN is already in the catalogue.",
})
	.input(S.Struct({ isbn: S.String }))
	.filters(({ isbn }) => ({
		books: makeLineageEventFilter(registry, "BookAdded", { payload: { "==": [{ var: "isbn" }, isbn] } }),
	}))
	.validate((_input, context) => isEmpty(context.books))

const BookIsAvailable = Requirement.make(commands, {
	name: "Book is available",
	description: "The book has no loan.",
	errorTypeName: "BookAlreadyLoaned",
	defaultMessage: "This book is already on loan.",
})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({
		loans: makeLineageEventFilter(registry, "BookLoaned", {
			tracesTo: { BookAdded: [book as EventIdBrand<"BookAdded">] },
		}),
	}))
	.validate((_input, context) => isEmpty(context.loans))

const LoanIsOpen = Requirement.make(commands, {
	name: "Loan is open",
	description: "The loan has not been returned.",
	errorTypeName: "LoanAlreadyReturned",
	defaultMessage: "This loan was already returned.",
})
	.input(S.Struct({ loan: S.String }))
	.filters(({ loan }) => ({
		returns: makeLineageEventFilter(registry, "BookReturned", {
			tracesTo: { BookLoaned: [loan as EventIdBrand<"BookLoaned">] },
		}),
	}))
	.validate((_input, context) => isEmpty(context.returns))

const addBook = commands
	.defineCommand("AddBook", {})
	.withInput(S.Struct({ title: S.String, isbn: S.String }))
	.emits(["BookAdded"])
	.require("isbnIsNew", IsbnIsNew, (p) => ({ isbn: p.isbn }))
	.handler(({ payload }, chain) => chain.add("book", { tag: "BookAdded", payload, backlinks: {} }))
	.build()

const registerMember = commands
	.defineCommand("RegisterMember", {})
	.withInput(S.Struct({ name: S.String }))
	.emits(["MemberRegistered"])
	.handler(({ payload }, chain) => chain.add("member", { tag: "MemberRegistered", payload, backlinks: {} }))
	.build()

const loanBook = commands
	.defineCommand("LoanBook", {})
	.withInput(S.Struct({ book: S.String, member: S.String }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, (p) => ({ book: p.book }))
	// Read, not pinned: the member's other loans do not decide this one.
	.query((p) => ({
		memberLoans: makeLineageEventFilter(registry, "BookLoaned", {
			tracesTo: { MemberRegistered: [p.member as EventIdBrand<"MemberRegistered">] },
			advisory: { reason: "shown to the librarian only" },
		}),
	}))
	.handler(({ payload }, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: payload.book as never, member: payload.member as never },
		})
	)
	.build()

const returnBook = commands
	.defineCommand("ReturnBook", {})
	.withInput(S.Struct({ loan: S.String }))
	.emits(["BookReturned"])
	.require("open", LoanIsOpen, (p) => ({ loan: p.loan }))
	// The loan by its own id. (`.queryById` would read the same, but its builder
	// drops the command's name literal, so `add` would not take the command.)
	.query((p) => ({
		loan: makeLineageEventFilter(registry, "BookLoaned", { ids: [p.loan as EventIdBrand<"BookLoaned">] }),
	}))
	.handler(({ payload }, chain) =>
		chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan as never } })
	)
	.build()

const library = commands.add(addBook).add(registerMember).add(loanBook).add(returnBook)

describe("Footprint (P03)", () => {
	it.effect("lists the library fixture's footprints and watch shapes", () =>
		Effect.gen(function* () {
			expect(yield* Footprint.report(library)).toMatchInlineSnapshot(`
				"AddBook
				  pins     (BookAdded, ⊤)
				  reads    BookAdded
				  emits    BookAdded → registers under (BookAdded, ⊤)
				  probes   32/32 reached captureContext
				RegisterMember
				  pins     —
				  reads    —
				  emits    MemberRegistered (free)
				  probes   0/32 reached captureContext
				    missed: ran to completion without a context read — probing can miss a branch; the recorder is the backstop
				LoanBook
				  pins     (BookLoaned, BookAdded)
				  reads    BookLoaned
				  emits    BookLoaned → registers under (BookLoaned, BookAdded) (BookLoaned, self)
				  probes   32/32 reached captureContext
				ReturnBook
				  pins     (BookLoaned, self) (BookReturned, BookLoaned)
				  reads    BookLoaned BookReturned
				  emits    BookReturned → registers under (BookReturned, BookLoaned)
				  probes   32/32 reached captureContext

				watch shapes  (BookAdded, ⊤) (BookLoaned, BookAdded) (BookLoaned, self) (BookReturned, BookLoaned)
				free tags     MemberRegistered"
			`)
		})
	)

	it.effect("is stable across runs", () =>
		Effect.gen(function* () {
			const first = yield* Footprint.all(library)
			const second = yield* Footprint.all(library)
			expect(second).toEqual(first)
		})
	)

	it.effect("leaves an advisory read out of the pins but not out of the reads", () =>
		Effect.gen(function* () {
			const footprint = yield* Footprint.of(loanBook, registry)
			expect(footprint.pins.map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])
			expect(footprint.reads).toEqual(["BookLoaned"])
		})
	)

	it.effect("a command pinning a tag removes it from the free list", () =>
		Effect.gen(function* () {
			expect(yield* Footprint.freeTags(library)).toEqual(["MemberRegistered"])

			const NameIsNew = Requirement.make(commands, {
				name: "Name is new",
				description: "No member with this name is registered.",
				errorTypeName: "NameTaken",
				defaultMessage: "A member with this name is already registered.",
			})
				.input(S.Struct({ name: S.String }))
				.filters(({ name }) => ({
					members: makeLineageEventFilter(registry, "MemberRegistered", {
						payload: { "==": [{ var: "name" }, name] },
					}),
				}))
				.validate((_input, context) => isEmpty(context.members))
			const registerUniqueMember = commands
				.defineCommand("RegisterUniqueMember", {})
				.withInput(S.Struct({ name: S.String }))
				.emits(["MemberRegistered"])
				.require("nameIsNew", NameIsNew, (p) => ({ name: p.name }))
				.handler(({ payload }, chain) =>
					chain.add("member", { tag: "MemberRegistered", payload, backlinks: {} })
				)
				.build()

			const withIt = library.add(registerUniqueMember)
			expect(yield* Footprint.freeTags(withIt)).toEqual([])
			expect((yield* Footprint.shapes(withIt)).map(Footprint.formatShape)).toContain(
				"(MemberRegistered, ⊤)"
			)
		})
	)

	it.effect("the recorder logs the shapes a real run pins, and the run goes on", () => {
		const recorder = Footprint.recorder()
		return Effect.gen(function* () {
			const { book, member } = yield* seedLibrary
			const store = yield* EventStore
			// The seeded book is on loan already, so the requirement refuses it:
			// the context was still captured, through the recorder.
			const outcome = yield* loanBook.execute({ book, member }).pipe(Effect.provideService(EventStore, store))
			expect(outcome._tag).toBe("Failure")
			expect(recorder.shapes().map(Footprint.formatShape)).toEqual(["(BookLoaned, BookAdded)"])
			expect(recorder.reads()).toEqual(["BookLoaned"])
		}).pipe(Effect.provide(recorder.layer.pipe(Layer.provide(InMemoryStoreLayer(registry)))))
	})
})
