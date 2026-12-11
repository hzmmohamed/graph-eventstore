/**
 * The neutral fixture: the library-loans domain of `examples/library-loans.ts`
 * (which imports its registry from here). Books and members are roots; a loan
 * backlinks a book and a member; a return backlinks its loan.
 */
import { Effect, Schema as S } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"

export const libraryRegistry = new EventRegistry()
	.defineGroups({
		Catalog: { label: "Catalog", description: "Books in the library" },
		Lending: { label: "Lending", description: "Loans and returns" },
	})
	.add("BookAdded", {
		group: "Catalog",
		payload: S.Struct({ title: S.String, isbn: S.String }),
		backlinks: {},
	})
	.add("MemberRegistered", {
		group: "Catalog",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("BookLoaned", {
		group: "Lending",
		payload: S.Struct({}),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
	.add("BookReturned", {
		group: "Lending",
		payload: S.Struct({}),
		backlinks: { loan: "BookLoaned" },
	})

export type LibraryRegistry = typeof libraryRegistry

export const MARY = { name: "Mary" }
export const BOOK = { title: "Seeing Like a State", isbn: "978-0300078152" }

/** A member, a book and the member's loan of it, appended as one chain: three events. */
export const seedLibrary = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.addWithRef("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
			.addWithRef("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.addWithRef("loan", (ctx) => ({
				tag: "BookLoaned",
				payload: {},
				backlinks: { book: ctx.refs.book, member: ctx.refs.member },
			}))
	)
	return namedIds
})
