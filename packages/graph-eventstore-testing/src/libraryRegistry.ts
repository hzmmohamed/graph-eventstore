/**
 * The neutral fixture: the library-loans domain of the core's walkthrough (`examples/library-loans.ts`,
 * its registry split one file per domain under `examples/library/`). Books and members are roots; a loan
 * backlinks a book and a member; a return backlinks its loan. No tag has an actor backlink, so each
 * declares the key that makes two recordings one fact (`docs/spec/event-id.md` §5): a book by its ISBN, a
 * loan by its book and member.
 *
 * The conformance suite, the laws and the differential test run on it; `seedLibrary` appends a member, a
 * book and the member's loan of it as one chain.
 */
export { BOOK, libraryRegistry, MARY, seedLibrary } from "./internal/coreSource.js"
export type { LibraryRegistry } from "./internal/coreSource.js"
