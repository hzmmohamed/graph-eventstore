/**
 * `Verify.model` on the library fixture (V08, first half): the report of
 * `docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §3.5, and its
 * machine-readable summary, as snapshots (review round 1, C-19). Then what
 * fails the run: a broken rule, a declaration contradicted under merge, and a
 * search cut short at its budget unless `allow: { truncated: true }`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry, DraftEventChain, eventIdSchema, EventStore, Model, Rule } from "graph-eventstore"
import { libraryRegistry } from "../libraryRegistry.js"
import * as Verify from "../Verify.js"

const registry = libraryRegistry
const { Command, Requirement, Query, Filter, Id } = Model.kit(registry)

const isEmpty = <A>(stream: Stream.Stream<A>) => Effect.map(Stream.runCollect(stream), (rows) => rows.length === 0)

// ============================================================================
// The fixture: one book, two members; loans and returns
// ============================================================================

const bookIsAvailable = Requirement.make({
	name: "Book is available",
	description: "The book has no loan.",
	errorTypeName: "BookAlreadyLoaned",
	defaultMessage: "This book is already on loan.",
})
	.input(S.Struct({ book: S.String }))
	.filters(({ book }) => ({ loans: Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book as never] } }) }))
	.validate((_input, context) => isEmpty(context.loans))

const loanIsOpen = Requirement.make({
	name: "Loan is open",
	description: "The loan has not been returned.",
	errorTypeName: "LoanAlreadyReturned",
	defaultMessage: "This loan was already returned.",
})
	.input(S.Struct({ loan: S.String }))
	.filters(({ loan }) => ({ returns: Filter.tag("BookReturned", { tracesTo: { BookLoaned: [loan as never] } }) }))
	.validate((_input, context) => isEmpty(context.returns))

/** LoanBook, online only: it reads the book's loans, so two replicas cannot both decide it safely. */
const loanBook = Command.make("LoanBook", { offline: false })
	.withInput(S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", bookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

/** ReturnBook, offline: a return can be recorded on a disconnected device. */
const returnBook = Command.make("ReturnBook", { offline: true })
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", loanIsOpen, (p) => ({ loan: p.loan }))
	.handler(({ payload }, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } }))
	.build()

/** RegisterMember: LoanBook's input names a member, so it stays in the search. */
const registerMember = Command.make("RegisterMember", { offline: true })
	.withInput(S.Struct({ name: S.String }))
	.emits(["MemberRegistered"])
	.handler(({ payload }, chain) => chain.add("member", { tag: "MemberRegistered", payload: { name: payload.name }, backlinks: {} }))
	.build()

const commands = new CommandRegistry(registry).add(loanBook).add(returnBook).add(registerMember)

/** One book and two members, Mary and Bob. */
const setup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("bob", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
	)
})

/** The setup and a loan, so ReturnBook, whose input names a loan, is probed too. */
const probeSetup = Effect.gen(function* () {
	const store = yield* EventStore
	yield* store.append(
		DraftEventChain.create(registry)
			.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
			.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
			.add("loan", (ctx) => ({ tag: "BookLoaned", payload: {}, backlinks: { book: ctx.refs.book, member: ctx.refs.mary } }))
	)
})

/** The open loans of a book: its loans less those returned. */
const OpenLoans = Query.make("OpenLoans", {
	params: S.Struct({ book: Id("BookAdded") }),
	sources: ({ book }) =>
		Filter.or(
			Filter.tag("BookLoaned", { tracesTo: { BookAdded: [book] } }),
			Filter.tag("BookReturned", { tracesTo: { BookAdded: [book] } })
		),
	fold: (f) => f.reduce(0, (open, event) => (event.tag === "BookLoaned" ? open + 1 : open - 1)),
	bound: { events: 1_000 },
})

/** A loan's status. */
const LoanStatus = Query.make("LoanStatus", {
	params: S.Struct({ loan: Id("BookLoaned") }),
	sources: ({ loan }) => Filter.tag("BookReturned", { tracesTo: { BookLoaned: [loan] } }),
	fold: (f) => f.reduce<"Open" | "Returned">("Open", () => "Returned"),
	bound: { events: 10 },
})

/** Every member: no rule reads it. */
const MemberCount = Query.make("MemberCount", {
	params: S.Struct({}),
	sources: () => Filter.tag("MemberRegistered"),
	fold: (f) => f.count(),
	bound: { events: 10_000 },
})

const OneOpenLoanPerBook = Rule.always("OneOpenLoanPerBook", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open <= 1,
	merge: "coordinated",
})

const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
	over: LoanStatus,
	forEach: "BookLoaned",
	holds: ({ before, after }) => before !== "Returned" || after === "Returned",
	merge: "required",
})

const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
	over: OpenLoans,
	forEach: "BookAdded",
	holds: (open) => open === 1,
})

const library = (
	rules: ReadonlyArray<Rule.AnyRule>,
	queries: ReadonlyArray<typeof OpenLoans | typeof LoanStatus | typeof MemberCount> = [OpenLoans, LoanStatus, MemberCount]
) => Model.make("Library", { registry, commands, queries, rules })

const Library = library([OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned])

/** Small bounds: the snapshot is about the report's shape and contents, not the run's size. */
const options = {
	setup,
	probeSetup,
	commands: { depth: 3, staleness: 1 },
	replicas: { count: 3, schedules: 4, steps: 8, seed: 5 },
	walks: { count: 8, length: 5, seed: 1 },
	orders: { histories: 6, maxEvents: 7 },
	storeLaws: { histories: 6, maxEvents: 8 },
} satisfies Verify.ModelOptions

// ============================================================================
// Tests
// ============================================================================

describe("Verify.model", () => {
	it.effect("the library fixture passes, with the report of §3.5", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			expect(result.report.passed).toBe(true)
			expect(result.text).toMatchSnapshot()
		})
	)

	it.effect("the machine-readable summary is a Schema value, round-tripped and snapshot-tested", () =>
		Effect.gen(function* () {
			const result = yield* Verify.model(Library, options)
			const encoded = Verify.encodeSummary(result.summary)
			const json = JSON.parse(JSON.stringify(encoded)) as unknown
			expect(S.decodeUnknownSync(Verify.Report.Summary)(json)).toEqual(result.summary)
			expect(result.summary).toMatchObject({ model: "Library", passed: true, failures: 0, notDone: 0 })
			expect(json).toMatchSnapshot()
		})
	)

	it.effect("a broken rule fails the run, with the counterexample in the report", () =>
		Effect.gen(function* () {
			const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
			const error = yield* Effect.flip(Verify.model(library([NoLoanEver], [OpenLoans]), { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			expect(error._tag).toBe("VerifyFailed")
			expect(error.report.summary.passed).toBe(false)
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toContainEqual(["Checked", "NoLoanEver"])
			expect(error.message).toContain("✗ NoLoanEver")
			expect(error.message).toContain("always: broken by LoanBook {book: #0, member: #0}")
		})
	)

	it.effect("a rule declared merge: required that breaks under merge fails the run; coordinated does not", () =>
		Effect.gen(function* () {
			const required = Rule.always("OneOpenLoanPerBook", {
				over: OpenLoans,
				forEach: "BookAdded",
				holds: (open) => open <= 1,
				merge: "required",
			})
			const error = yield* Effect.flip(Verify.model(library([required], [OpenLoans]), options))
			const failing = error.report.summary.lines.filter((l) => l.fails)
			expect(failing.map((l) => [l.section, l.subject])).toEqual([["Under merge", "OneOpenLoanPerBook"]])
			expect(error.message).toContain('contradiction: declared merge: "required", but broken under merge')

			const passed = yield* Verify.model(library([OneOpenLoanPerBook], [OpenLoans]), options)
			const line = passed.summary.lines.find((l) => l.section === "Under merge")
			expect(line).toMatchObject({ mark: "✗", detail: "always, coordinated: needs coordination", fails: false })
		})
	)

	it.effect("a search cut short at its budget fails, unless allow: { truncated: true }", () =>
		Effect.gen(function* () {
			const tight = { ...options, commands: { ...options.commands, budget: 5 } }
			const error = yield* Effect.flip(Verify.model(Library, tight))
			const notDone = error.report.summary.lines.filter((l) => l.section === "Not done")
			expect(notDone).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "✗", fails: true }),
			])
			expect(error.report.summary.coverage.truncated).toBe(true)

			const allowed = yield* Verify.model(Library, { ...tight, allow: { truncated: true } })
			expect(allowed.summary.passed).toBe(true)
			expect(allowed.summary.lines.filter((l) => l.section === "Not done")).toEqual([
				expect.objectContaining({ subject: "exhaustive search", mark: "⚠", fails: false }),
			])
		})
	)
})
