/**
 * The neutral fixture: the library-loans domain of the core's walkthrough (`examples/library-loans.ts`,
 * its registry one block per domain file, defined together; this package owns a copy under `src/library/`). Books and members
 * are roots; a loan backlinks a book and a member; a return backlinks its loan. No tag has an actor
 * backlink, so each declares the key that makes two recordings one fact (`docs/spec/event-id.md` §5): a book
 * by its ISBN, a loan by its book and member.
 *
 * The conformance suite, the laws and the differential test run on it; `seedLibrary` appends a member, a
 * book and the member's loan of it as one chain.
 */
import { Effect } from "effect"
import { DraftEventChain, EventStore } from "graph-eventstore"

import { libraryRegistry } from "./library/registry.js"

export { libraryDomains, libraryRegistry, type LibraryRegistry } from "./library/registry.js"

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
