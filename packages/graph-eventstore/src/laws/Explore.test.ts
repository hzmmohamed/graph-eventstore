/**
 * The command explorer (V05) on the library fixture: stale snapshots give
 * `Conflict` exactly when the requirement pins its filter, refusals carry
 * every violation, ids come from the store by tag, the reductions and the
 * budget do what they say, the outcomes table finds each event and refusal
 * with its shortest sequence (or none), and a walk is reproducible from its
 * seed.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import * as Requirement from "../Requirement.js"
import { eventIdSchema } from "../StoreSchemas.js"
import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import * as Explore from "./Explore.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = libraryRegistry
const commands = new CommandRegistry(registry)

const isEmpty = <A>(stream: Stream.Stream<A>) => Effect.map(Stream.runCollect(stream), (rows) => rows.length === 0)

/** "The book has no loan". */
const bookIsAvailable =
	Requirement.make(commands, {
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

const MemberHasNoLoan = Requirement.make(commands, {
	name: "Member has no loan",
	description: "A member borrows one book at a time.",
	errorTypeName: "MemberHasALoan",
	defaultMessage: "This member already has a book.",
})
	.input(S.Struct({ member: S.String }))
	.filters(({ member }) => ({
		loans: makeLineageEventFilter(registry, "BookLoaned", {
			tracesTo: { MemberRegistered: [member as EventIdBrand<"MemberRegistered">] },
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

const loanBookCommand = (advisory: boolean) =>
	commands
		.defineCommand("LoanBook", {})
		.withInput(
			S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") })
		)
		.emits(["BookLoaned"])
		.require(
			"available",
			bookIsAvailable,
			(p) => ({ book: p.book }),
			// Pinned unless `advisory`: the read declared advisory removes the pin.
			advisory ? { advisory: { reason: "the pin removed, for the test" } } : {}
		)
		.handler(({ payload }, chain) =>
			chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
		)
		.build()

/** LoanBook with both requirements: one book per member, one loan per book. */
const strictLoanBook = commands
	.defineCommand("LoanBook", {})
	.withInput(
		S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") })
	)
	.emits(["BookLoaned"])
	.require("available", bookIsAvailable, (p) => ({ book: p.book }))
	.require("oneLoan", MemberHasNoLoan, (p) => ({ member: p.member }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

const returnBook = commands
	.defineCommand("ReturnBook", {})
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", LoanIsOpen, (p) => ({ loan: p.loan }))
	.handler(({ payload }, chain) =>
		chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } })
	)
	.build()

const registerMember = commands
	.defineCommand("RegisterMember", {})
	.withInput(S.Struct({ name: S.String }))
	.emits(["MemberRegistered"])
	.handler(({ payload }, chain) => chain.add("member", { tag: "MemberRegistered", payload, backlinks: {} }))
	.build()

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

/** The two-command sequences whose commands loan the same book against the same snapshot. */
const sameSnapshotPairs = (exploration: Explore.Exploration) =>
	exploration.sequences.filter(
		(sequence) =>
			sequence.length === 2 &&
			sequence[0]!.snapshot === sequence[1]!.snapshot &&
			(sequence[0]!.input as { book: string }).book === (sequence[1]!.input as { book: string }).book
	)

const tags = (sequence: ReadonlyArray<Explore.Step>) => sequence.map((step) => step.outcome._tag)

describe("Explore (V05)", () => {
	it.effect("two LoanBook commands for one book against the same snapshot: one Accepted, one Conflict", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)), {
				setup,
				depth: 2,
				staleness: 1,
			})
			const pairs = sameSnapshotPairs(exploration)
			// Mary then Bob, Bob then Mary, and Mary twice and Bob twice (a second,
			// later command with the same input).
			expect(pairs).toHaveLength(4)
			for (const pair of pairs) expect(tags(pair)).toEqual(["Accepted", "Conflict"])
			expect(exploration.truncated).toBe(false)
		})
	)

	it.effect("with the pinned filter removed from the requirement, both are Accepted", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(true)), {
				setup,
				depth: 2,
				staleness: 1,
			})
			const pairs = sameSnapshotPairs(exploration)
			expect(pairs).toHaveLength(4)
			for (const pair of pairs) expect(tags(pair)).toEqual(["Accepted", "Accepted"])
		})
	)

	it.effect("decided against the current store, the second loan is Refused", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)), {
				setup,
				depth: 2,
				staleness: 0,
			})
			const sequential = exploration.sequences.filter((sequence) => sequence.length === 2)
			expect(sequential.length).toBeGreaterThan(0)
			for (const sequence of sequential) {
				expect(sequence[1]!.snapshot).toBeGreaterThan(sequence[0]!.snapshot)
				expect(sequence[1]!.outcome).toMatchObject({
					_tag: "Refused",
					violations: [{ errorTypeName: "BookAlreadyLoaned" }],
				})
			}
			expect(exploration.sequences.some((sequence) => tags(sequence).includes("Conflict"))).toBe(false)
		})
	)

	it.effect("a refusal carries every violation", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(strictLoanBook), {
				depth: 2,
				staleness: 0,
				setup,
			})
			// Mary loans the book; Mary again breaks both requirements.
			const both = exploration.sequences.filter(
				(sequence) =>
					sequence.length === 2 &&
					sequence[1]!.outcome._tag === "Refused" &&
					sequence[1]!.outcome.violations.length === 2
			)
			expect(both.length).toBeGreaterThan(0)
			for (const sequence of both) {
				expect(sequence[0]!.input).toEqual(sequence[1]!.input)
				const outcome = sequence[1]!.outcome
				if (outcome._tag !== "Refused") throw new Error("unreachable")
				expect(outcome.violations.map((v) => v.errorTypeName)).toEqual(["BookAlreadyLoaned", "MemberHasALoan"])
			}
		})
	)

	it.effect("draws event-id inputs from the store by tag: no ReturnBook before a loan", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)).add(returnBook), {
				setup,
				depth: 2,
				staleness: 0,
			})
			const firsts = exploration.sequences.filter((sequence) => sequence.length === 1)
			expect(firsts.map((sequence) => sequence[0]!.plan.command)).toEqual(["LoanBook", "LoanBook"])
			const returns = exploration.sequences.filter(
				(sequence) => sequence.length === 2 && sequence[1]!.plan.command === "ReturnBook"
			)
			expect(returns).toHaveLength(2)
			for (const sequence of returns) {
				expect(sequence[1]!.outcome._tag).toBe("Accepted")
				expect(sequence[1]!.plan.picks).toEqual({ loan: 0 })
				const loaned = sequence[0]!.outcome
				if (loaned._tag !== "Accepted") throw new Error("unreachable")
				expect((sequence[1]!.input as { loan: string }).loan).toBe(loaned.events[0]!.id)
			}
		})
	)

	it.effect("command-fixed time: independent commands run in one order only; a repeat is a new event", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(registerMember), {
				depth: 2,
				staleness: 0,
				inputs: { RegisterMember: { values: { name: ["Ann", "Ben"] } } },
			})
			const names = exploration.sequences.map((sequence) =>
				sequence.map((step) => `${(step.input as { name: string }).name}@${step.time}`).join(" ")
			)
			// Ben then Ann reaches the state Ann then Ben did: it is skipped.
			expect(names).toEqual(["Ann@0", "Ann@0 Ann@1", "Ann@0 Ben@0", "Ben@0", "Ben@0 Ben@1"])
			expect(exploration.independentSkips).toBe(1)
			for (const sequence of exploration.sequences)
				for (const step of sequence) expect(step.outcome._tag).toBe("Accepted")
		})
	)

	it.effect("same events reached by two orders are explored on from once", () =>
		Effect.gen(function* () {
			// LoanBook then RegisterMember, and RegisterMember then LoanBook for an
			// existing member: dependent through the new member's id input, so
			// both orders run, and the second meets the first's state.
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)).add(registerMember), {
				setup,
				depth: 3,
				staleness: 0,
				inputs: { RegisterMember: { values: { name: ["Cleo"] } } },
			})
			expect(exploration.visitedSkips).toBeGreaterThan(0)
			expect(exploration.truncated).toBe(false)
		})
	)

	it.effect("stops at the budget and says so", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)), {
				setup,
				depth: 3,
				staleness: 1,
				budget: 3,
			})
			expect(exploration.sequences).toHaveLength(3)
			expect(exploration.truncated).toBe(true)
		})
	)

	it("snapshotAt reads the position lag commands back", () => {
		expect(Explore.snapshotAt([3, 4, 4, 6], 0)).toBe(6)
		expect(Explore.snapshotAt([3, 4, 4, 6], 1)).toBe(4)
		expect(Explore.snapshotAt([3, 4, 4, 6], 3)).toBe(3)
	})

	it.effect("the outcomes table: each event and refusal with its shortest sequence", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)).add(returnBook), {
				setup,
				depth: 3,
				staleness: 0,
			})
			const lengths = exploration.outcomes.map((row) => ({
				command: row.command,
				events: row.events.map((event) => [event.name, event.shortest?.length]),
				refusals: row.refusals.map((refusal) => [refusal.name, refusal.shortest?.length]),
				conflict: row.conflict,
			}))
			expect(lengths).toEqual([
				{ command: "LoanBook", events: [["BookLoaned", 1]], refusals: [["BookAlreadyLoaned", 2]], conflict: undefined },
				{ command: "ReturnBook", events: [["BookReturned", 2]], refusals: [["LoanAlreadyReturned", 3]], conflict: undefined },
			])
			expect(Explore.report(exploration)).toBe(
				[
					`Explored ${exploration.sequences.length} sequences, ${exploration.states} states`,
					"LoanBook",
					"  emits BookLoaned: LoanBook {book: #0, member: #0}",
					"  refuses BookAlreadyLoaned: LoanBook {book: #0, member: #0} → LoanBook {book: #0, member: #0}",
					"ReturnBook",
					"  emits BookReturned: LoanBook {book: #0, member: #0} → ReturnBook {loan: #0}",
					"  refuses LoanAlreadyReturned: LoanBook {book: #0, member: #0} → ReturnBook {loan: #0} → ReturnBook {loan: #0}",
				].join("\n")
			)
		})
	)

	it.effect("a refusal no sequence reaches shows as unreachable", () =>
		Effect.gen(function* () {
			// The scratch edit: two commands deep, a loan cannot be returned twice.
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)).add(returnBook), {
				setup,
				depth: 2,
				staleness: 0,
			})
			const returns = exploration.outcomes.find((row) => row.command === "ReturnBook")!
			expect(returns.refusals).toEqual([{ name: "LoanAlreadyReturned", shortest: undefined }])
			expect(Explore.report(exploration)).toContain("  refuses LoanAlreadyReturned: unreachable")
		})
	)

	it.effect("a conflict is a row, with its stale step marked", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)), { setup, depth: 2, staleness: 1 })
			expect(exploration.outcomes[0]!.conflict).toHaveLength(2)
			expect(Explore.report(exploration)).toContain(
				"  conflict: LoanBook {book: #0, member: #0} → LoanBook {book: #0, member: #0} (stale 1)"
			)
		})
	)

	it.effect("a truncated search says not reached, not unreachable", () =>
		Effect.gen(function* () {
			const exploration = yield* Explore.run(commands.add(loanBookCommand(false)).add(returnBook), {
				setup,
				depth: 3,
				staleness: 0,
				budget: 2,
			})
			const text = Explore.report(exploration)
			expect(text).toContain("(truncated at the budget)")
			expect(text).toContain("  refuses LoanAlreadyReturned: not reached")
			expect(text).not.toContain("unreachable")
		})
	)

	// Live clock: the walk's ids must not depend on when it runs.
	it.live("a seeded walk is reproducible from its seed", () =>
		Effect.gen(function* () {
			const explored = commands.add(strictLoanBook).add(returnBook).add(registerMember)
			const options = {
				setup,
				depth: 6,
				staleness: 1,
				walks: 8,
				inputs: { RegisterMember: { values: { name: ["Cleo", "Dan"] } } },
			}
			const first = yield* Explore.walk(explored, { ...options, seed: 42 })
			yield* Effect.sleep("5 millis")
			const again = yield* Explore.walk(explored, { ...options, seed: 42 })
			const other = yield* Explore.walk(explored, { ...options, seed: 7 })
			expect(again.sequences).toEqual(first.sequences)
			expect(Explore.report(again)).toBe(Explore.report(first))
			expect(other.sequences).not.toEqual(first.sequences)
			expect(first.seed).toBe(42)
			expect(first.sequences.some((sequence) => sequence.length === 6)).toBe(true)
			expect(Explore.report(first)).toMatch(/^Walked \d+ sequences from seed 42/)
		})
	)

	it.effect("a walk's prefixes are its sequences, each once", () =>
		Effect.gen(function* () {
			const walked = yield* Explore.walk(commands.add(loanBookCommand(false)).add(returnBook), {
				setup,
				depth: 4,
				staleness: 1,
				walks: 5,
				seed: 1,
			})
			const keys = walked.sequences.map((sequence) => JSON.stringify(sequence.map((step) => step.plan)))
			expect(new Set(keys).size).toBe(keys.length)
			for (const sequence of walked.sequences)
				if (sequence.length > 1) expect(keys).toContain(JSON.stringify(sequence.slice(0, -1).map((step) => step.plan)))
			expect(Explore.report(walked)).not.toContain("unreachable")
		})
	)
})
