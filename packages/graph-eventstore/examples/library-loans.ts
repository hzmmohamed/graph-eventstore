/**
 * A tiny, runnable walkthrough of this package: a library-loans domain.
 *
 * Run it with `pnpm example` from `packages/graph-eventstore` (`tsx`, a dev
 * dependency, runs it from source). It uses the in-memory store, so there is
 * nothing to set up. `scripts/pack-smoke.ts` runs the same file against the
 * packed tarballs, with its imports rewritten to the package's entries.
 *
 * It imports directly from `../src` (not the published package) so the
 * example always exercises the current source. If you're reading this from
 * an installed copy of the package, replace the `../src/*.js` imports below
 * with `graph-eventstore`, `graph-eventstore/memory`, etc.
 */
import { Effect } from "effect"

import { CommandRegistry } from "../src/CommandRegistry.js"
import { DraftEventChain } from "../src/DraftEventChain.js"
import * as DomainMap from "../src/DomainMap.js"
import { EventStore } from "../src/EventStore.js"
import { InMemoryStoreLayer } from "../src/EventStoreMemory.js"
import * as Model from "../src/Model.js"
import * as Queries from "../src/Queries.js"
import { LoanBook, lendingQueries, OpenLoans } from "./library/commands-lending.js"
import { libraryRegistry } from "./library/registry.js"

// ---------------------------------------------------------------------------
// 1. Define events and their backlinks (the DAG's shape)
// ---------------------------------------------------------------------------
// No aggregates, no "Book" or "Loan" table: every fact is its own event, and
// relationships are backlinks to the events that caused them. An event's own
// id *is* the entity's identity — there is no separate "bookId" to invent.
//
// The registry is split one file per domain under `./library/`
// (`docs/guides/registry-by-domain.md`): `catalog.ts` starts the chain with
// BookAdded { title, isbn } and MemberRegistered { name } (roots);
// `lending.ts` continues it with BookLoaned (backlinks a book and a member)
// and BookReturned (backlinks its loan); `registry.ts` names the end of the
// chain. The conformance fixture (`src/test/libraryFixture.ts`, which graph-eventstore-testing exports)
// re-exports it, so the conformance suite runs on the domain shown here.
const registry = libraryRegistry

// ---------------------------------------------------------------------------
// 2. A query, and a command whose invariant ("a book can have at most one
//    open loan") is a condition on that query's answer, not aggregate state.
// ---------------------------------------------------------------------------
// They live in `./library/commands-lending.ts`: the query `OpenLoans`, the
// requirement "Book is available" over it, and the command `LoanBook`.

// The command registry is a value: `add` returns a new one whose type records
// the command by name (its input, errors, emitted tags and reply). Every
// command file's commands are added to this one registry; a second domain's
// command file would add its commands to the same expression.
const commands = new CommandRegistry(registry).add(LoanBook)

// The model checks itself when it is made: a command emitting, or a query
// selecting, a tag outside the registry throws; an unbounded query warns.
const Library = Model.make("Library", { registry, commands, queries: [...lendingQueries] })

// The domain map of the split registry: Lending links Catalog twice (the two
// backlinks of BookLoaned), and nothing links back, so the files are in a
// valid order. `docs/guides/registry-by-domain.md` shows this diagram.
const map = DomainMap.domainMap(registry, { commands })

// ---------------------------------------------------------------------------
// 3. Run it: append a DraftEventChain, run the command, query by lineage.
// ---------------------------------------------------------------------------

const program = Effect.gen(function* () {
	// The store typed by its registry: `append` and `getById` infer from it.
	const store = yield* EventStore.for(registry)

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

	// Tom tries to borrow the same (still out) book — a genuinely different
	// fact (a different member), so it is not deduplicated by content address;
	// the "Book is available" requirement rejects it instead.
	const secondAttempt = yield* commands.commands.LoanBook
		.execute({ book: namedIds.book, member: namedIds.tom })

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

	// The requirement's query runs on its own too: the open loan is Mary's.
	const open = yield* Queries.run(OpenLoans, { book: namedIds.book })
	console.log(`Open loans of "${namedIds.book}":`, open.value)
	console.log(`Model "${Library.name}" warnings:`, Library.warnings.length)
	console.log("Domain map:\n" + DomainMap.toMermaid(map))
})

Effect.runPromise(program.pipe(Effect.provide(InMemoryStoreLayer(registry))))
	.then(() => console.log("done"))
	.catch((error) => {
		console.error(error)
		process.exitCode = 1
	})
