/**
 * A tiny, runnable walkthrough of this package: a library-loans domain.
 *
 * Run it with `pnpm exec tsx examples/library-loans.ts` from
 * `packages/graph-eventstore`. It uses the in-memory store, so there is
 * nothing to set up.
 *
 * It imports directly from `../src` (not the published package) so the
 * example always exercises the current source. If you're reading this from
 * an installed copy of the package, replace the `../src/*.js` imports below
 * with `graph-eventstore`, `graph-eventstore/memory`, etc.
 */
import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../src/CmdRegistry.js"
import { DraftEventChain } from "../src/DraftEventChain.js"
import { EventRegistry } from "../src/EventRegistry.js"
import { EventStore } from "../src/GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../src/GraphEventStoreClientMemory.js"
import type { EventIdBrand } from "../src/GraphNode.js"
import { makeLineageEventFilter } from "../src/LineageEventFilter.js"

// ---------------------------------------------------------------------------
// 1. Define events and their backlinks (the DAG's shape)
// ---------------------------------------------------------------------------
// No aggregates, no "Book" or "Loan" table: every fact is its own event, and
// relationships are backlinks to the events that caused them. An event's own
// id *is* the entity's identity — there is no separate "bookId" to invent.

const registry = new EventRegistry()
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

// ---------------------------------------------------------------------------
// 2. Commands: one invariant ("a book can have at most one open loan"),
//    expressed as a payload-based precondition, not as aggregate state.
// ---------------------------------------------------------------------------

const cmdRegistry = new CommandRegistry(registry)

const openLoansForBook = (book: string) =>
	makeLineageEventFilter(registry, "BookLoaned", {
		tracesTo: { BookAdded: [book as EventIdBrand<"BookAdded">] },
	})

const BookIsAvailable = cmdRegistry
	.definePrecondition({
		name: "Book is available",
		description: "The book has no open loan (a BookLoaned with no matching BookReturned).",
		errorTypeName: "BookAlreadyLoaned",
		defaultMessage: "This book is already on loan.",
	})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({ loans: openLoansForBook(book) }))
	// A real version would also check for a BookReturned closing each loan;
	// kept simple here since this is a 5-minute walkthrough, not the full
	// library domain.
	.validate((_input, context) =>
		Effect.gen(function* () {
			const rows = yield* Stream.runCollect(context.loans)
			return rows.length === 0
		})
	)

const loanBookCmd = cmdRegistry
	.defineCommand("LoanBook", { version: "1.0.0" })
	.withInput(S.Struct({ book: S.String, member: S.String }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.addWithRef("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: payload.book as any, member: payload.member as any },
		})
	)
	.build()

cmdRegistry.registerCommand(loanBookCmd)

// ---------------------------------------------------------------------------
// 3. Run it: append a DraftEventChain, run the command, query by lineage.
// ---------------------------------------------------------------------------

const program = Effect.gen(function* () {
	const store = yield* EventStore

	// A DraftEventChain appends several related events atomically, wiring
	// backlinks between them by name instead of juggling ids by hand.
	const seed = DraftEventChain.create(registry)
		.addWithRef("book", {
			tag: "BookAdded",
			payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
			backlinks: {},
		})
		.addWithRef("mary", {
			tag: "MemberRegistered",
			payload: { name: "Mary" },
			backlinks: {},
		})
		.addWithRef("tom", {
			tag: "MemberRegistered",
			payload: { name: "Tom" },
			backlinks: {},
		})

	const { namedIds } = yield* store.append(seed)

	// Mary borrows the book.
	yield* loanBookCmd
		.execute({ book: namedIds.book, member: namedIds.mary }, undefined)
		.pipe(Effect.provideService(EventStore, store))

	// Tom tries to borrow the same (still out) book — a genuinely different
	// fact (a different member), so it is not deduplicated by content address;
	// the "Book is available" precondition rejects it instead.
	const secondAttempt = yield* loanBookCmd
		.execute({ book: namedIds.book, member: namedIds.tom }, undefined)
		.pipe(Effect.provideService(EventStore, store))

	console.log("Mary's loan: succeeded")
	console.log(
		"Tom's loan on the same book:",
		secondAttempt._tag === "Failure"
			? `rejected (${(secondAttempt.failure as { message?: string }).message})`
			: "unexpectedly accepted"
	)

	// Query by lineage: every BookLoaned event that traces back to this book.
	const filter = makeLineageEventFilter(registry, "BookLoaned", {
		tracesTo: { BookAdded: [namedIds.book] },
	})
	const stream = yield* store.queryStream([filter])
	const loans = yield* Stream.runCollect(stream)
	console.log(`Loans traced to "${namedIds.book}":`, loans.length)
})

Effect.runPromise(program.pipe(Effect.provide(InMemoryStoreLayer(registry))))
	.then(() => console.log("done"))
	.catch((error) => {
		console.error(error)
		process.exitCode = 1
	})
