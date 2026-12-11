/**
 * The neutral fixture: the library-loans domain of `examples/library-loans.ts`.
 * Its registry is the example's, split one file per domain under
 * `examples/library/` (`docs/guides/registry-by-domain.md`); this file
 * re-exports it so the conformance suite runs on the same domain the
 * walkthrough shows. Books and members are roots; a loan backlinks a book and
 * a member; a return backlinks its loan. No tag has an actor backlink, so each
 * declares the key that makes two recordings one fact
 * (`docs/spec/event-id.md` §5): a book by its ISBN, a loan by its book and member.
 */
import { Effect } from "effect"

import { libraryRegistry } from "../../../examples/library/registry.js"
import { DraftEventChain } from "../../DraftEventChain.js"
import { EventStore } from "../../GraphEventStoreClient.js"

export { libraryRegistry, type LibraryRegistry } from "../../../examples/library/registry.js"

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
