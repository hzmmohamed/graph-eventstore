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

import { CommandRegistry } from "../src/CommandRegistry.js"
import { DraftEventChain } from "../src/DraftEventChain.js"
import { EventStore } from "../src/GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../src/GraphEventStoreClientMemory.js"
import type { EventIdBrand } from "../src/GraphNode.js"
import { makeLineageEventFilter } from "../src/LineageEventFilter.js"
import * as Model from "../src/Model.js"
import * as Queries from "../src/Queries.js"
import { libraryRegistry } from "../src/test/conformance/libraryRegistry.js"

// ---------------------------------------------------------------------------
// 1. Define events and their backlinks (the DAG's shape)
// ---------------------------------------------------------------------------
// No aggregates, no "Book" or "Loan" table: every fact is its own event, and
// relationships are backlinks to the events that caused them. An event's own
// id *is* the entity's identity — there is no separate "bookId" to invent.

// The registry lives in the test fixtures (`src/test/conformance/libraryRegistry.ts`),
// so the conformance suite runs on the same domain this walkthrough shows. Four
// tags: BookAdded { title, isbn } and MemberRegistered { name } are roots;
// BookLoaned backlinks a book and a member; BookReturned backlinks its loan.
const registry = libraryRegistry

// ---------------------------------------------------------------------------
// 2. Commands: one invariant ("a book can have at most one open loan"),
//    expressed as a payload-based requirement, not as aggregate state.
// ---------------------------------------------------------------------------

// Definitions come from the registry's kit, so they are typed by it: a tag
// the registry does not hold does not compile.
const { Command, Requirement, Query, Filter, Id } = Model.kit(registry)

const openLoansForBook = (book: string) =>
	makeLineageEventFilter(registry, "BookLoaned", {
		tracesTo: { BookAdded: [book as EventIdBrand<"BookAdded">] },
	})

const BookIsAvailable = Requirement.make({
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

const loanBookCmd = Command.make("LoanBook", { version: "1.0.0" })
	.withInput(S.Struct({ book: S.String, member: S.String }))
	.emits(["BookLoaned"])
	.require("available", BookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", {
			tag: "BookLoaned",
			payload: {},
			backlinks: { book: payload.book as any, member: payload.member as any },
		})
	)
	.build()

// The command registry is a value: `add` returns a new one whose type records
// the command by name (its input, errors, emitted tags and reply).
const commands = new CommandRegistry(registry).add(loanBookCmd)

// A query: sources computed from its parameters, and a fold.
const LoansOfBook = Query.make("LoansOfBook", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) => Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
	fold: (f) => f.count(),
	bound: { events: 10_000 },
})

// The model checks itself when it is made: a command emitting, or a query
// selecting, a tag outside the registry throws; an unbounded query warns.
const Library = Model.make("Library", { registry, commands, queries: [LoansOfBook] })

// ---------------------------------------------------------------------------
// 3. Run it: append a DraftEventChain, run the command, query by lineage.
// ---------------------------------------------------------------------------

const program = Effect.gen(function* () {
	const store = yield* EventStore

	// A DraftEventChain appends several related events atomically, wiring
	// backlinks between them by name instead of juggling ids by hand.
	const seed = DraftEventChain.create(registry)
		.add("book", {
			tag: "BookAdded",
			payload: { title: "Seeing Like a State", isbn: "978-0300078152" },
			backlinks: {},
		})
		.add("mary", {
			tag: "MemberRegistered",
			payload: { name: "Mary" },
			backlinks: {},
		})
		.add("tom", {
			tag: "MemberRegistered",
			payload: { name: "Tom" },
			backlinks: {},
		})

	const { namedIds } = yield* store.append(seed)

	// Mary borrows the book. `execute` returns what the command created: the
	// chain's ids by name, and a commit token (`position`).
	const marysLoan = yield* commands.commands.LoanBook
		.execute({ book: namedIds.book, member: namedIds.mary })
		.pipe(Effect.provideService(EventStore, store))

	// Tom tries to borrow the same (still out) book — a genuinely different
	// fact (a different member), so it is not deduplicated by content address;
	// the "Book is available" requirement rejects it instead.
	const secondAttempt = yield* commands.commands.LoanBook
		.execute({ book: namedIds.book, member: namedIds.tom })
		.pipe(Effect.provideService(EventStore, store))

	console.log(
		"Mary's loan:",
		marysLoan._tag === "Success"
			? `succeeded, loan ${marysLoan.success.namedIds.loan}`
			: "unexpectedly rejected"
	)
	console.log(
		"Tom's loan on the same book:",
		secondAttempt._tag === "Failure"
			? `rejected (${(secondAttempt.failure as { message?: string }).message})`
			: "unexpectedly accepted"
	)

	// Query by lineage: every BookLoaned event that traces back to this book.
	const loans = yield* Queries.run(LoansOfBook, { book: namedIds.book })
	console.log(`Loans traced to "${namedIds.book}":`, loans.value)
	console.log(`Model "${Library.name}" warnings:`, Library.warnings.length)
})

Effect.runPromise(program.pipe(Effect.provide(InMemoryStoreLayer(registry))))
	.then(() => console.log("done"))
	.catch((error) => {
		console.error(error)
		process.exitCode = 1
	})
