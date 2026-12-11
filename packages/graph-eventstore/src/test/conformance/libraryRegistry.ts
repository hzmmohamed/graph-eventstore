/**
 * The neutral fixture: the library-loans domain of `examples/library-loans.ts`
 * (which imports its registry from here). Books and members are roots; a loan
 * backlinks a book and a member; a return backlinks its loan. No tag has an
 * actor backlink, so each declares the key that makes two recordings one fact
 * (`docs/spec/event-id.md` §5): a book by its ISBN, a loan by its book and member.
 */
import { Effect, Schema as S } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"

export const libraryRegistry = new EventRegistry()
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

export type LibraryRegistry = typeof libraryRegistry

export const MARY = { name: "Mary" }
export const BOOK = { title: "Seeing Like a State", isbn: "978-0300078152" }

/** A member, a book and the member's loan of it, appended as one chain: three events. */
export const seedLibrary = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(libraryRegistry)
			.add("member", { tag: "MemberRegistered", payload: MARY, backlinks: {} })
			.add("book", { tag: "BookAdded", payload: BOOK, backlinks: {} })
			.add("loan", (ctx) => ({
				tag: "BookLoaned",
				payload: {},
				backlinks: { book: ctx.refs.book, member: ctx.refs.member },
			}))
	)
	return namedIds
})
