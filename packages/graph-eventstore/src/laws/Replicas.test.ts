/**
 * In-memory replicas (V07, first half) on the library fixture: after
 * quiescence every replica holds the same events across sampled schedules
 * (R6), a child delivered before its parent parks and applies once the parent
 * arrives (contract rule 1 kept), a partition blocks syncs until it heals, and
 * an unhealed partition leaves the replicas different (the check is not
 * vacuous).
 *
 * Rules under merge (V07, second half): `OneOpenLoanPerBook` needs
 * coordination, with the two-branch counterexample of the evaluation's §3.5,
 * and `AReturnedLoanStaysReturned` holds under merge; a `required` rule
 * broken under merge, or a `coordinated` one that offline commands break,
 * fails the check, and nothing else does.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import * as Model from "../Model.js"
import * as Rule from "../Rule.js"
import { eventIdSchema } from "../StoreSchemas.js"
import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import * as Replicas from "./Replicas.js"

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

const loanBookAs = (metadata: { readonly offline?: boolean }) =>
	Command.make("LoanBook", metadata)
	.withInput(S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", bookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

/** LoanBook, online only: it reads the book's loans, so two replicas cannot both decide it safely. */
const loanBook = loanBookAs({ offline: false })

const returnBookAs = (metadata: { readonly offline?: boolean }) =>
	Command.make("ReturnBook", metadata)
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", loanIsOpen, (p) => ({ loan: p.loan }))
	.handler(({ payload }, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } }))
	.build()

/** ReturnBook, offline: a return can be recorded on a disconnected device. */
const returnBook = returnBookAs({ offline: true })

const commands = new CommandRegistry(registry).add(loanBook).add(returnBook)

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

// ============================================================================
// The fixture's rules
// ============================================================================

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

const oneOpenLoanPerBook = (merge?: Rule.Merge) =>
	Rule.always("OneOpenLoanPerBook", {
		over: OpenLoans,
		forEach: "BookAdded",
		holds: (open) => open <= 1,
		...(merge === undefined ? {} : { merge }),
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

/** The library with `loan` and `ret` as its commands, and `rules`. */
const library = (
	rules: ReadonlyArray<Rule.AnyRule>,
	loan: typeof loanBook = loanBook,
	ret: typeof returnBook = returnBook
) =>
	Model.make("Library", {
		registry,
		commands: new CommandRegistry(registry).add(loan).add(ret),
		queries: [OpenLoans, LoanStatus],
		rules,
	})

/** Few schedules: the two-branch search finds the fixture's counterexample; the schedules re-check the rest. */
const mergeOptions = { setup, schedules: 8, steps: 10, seed: 5 } satisfies Replicas.UnderMergeOptions

/** The setup's ids on a replica: the book, then the members by name. */
const setupIds = (cluster: Replicas.Cluster) =>
	Effect.map(cluster.events(0), (events) => {
		const book = events.find((event) => event.tag === "BookAdded")!.id
		const member = (name: string) => events.find((event) => event.tag === "MemberRegistered" && event.payload.includes(name))!.id
		return { book, mary: member("Mary"), bob: member("Bob") }
	})

const acceptedIds = (step: Replicas.Step): ReadonlyArray<string> =>
	step._tag === "Run" && step.outcome._tag === "Accepted" ? step.outcome.events.map((event) => event.id) : []

// ============================================================================
// Tests
// ============================================================================

describe("Replicas", () => {
	it.effect("replicas start equal: the setup runs on each at logical time 0", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(commands, { replicas: 3, setup })
				const comparison = yield* cluster.compare
				expect(comparison).toEqual({ equal: true, sizes: [3, 3, 3], differences: [] })
			})
		)
	)

	it.effect("a child delivered before its parent parks, then applies when the parent arrives", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(commands, { replicas: 2, setup })
				const { book, mary } = yield* setupIds(cluster)
				const [loan] = acceptedIds(yield* cluster.run(0, "LoanBook", { book, member: mary }))
				const [ret] = acceptedIds(yield* cluster.run(0, "ReturnBook", { loan }))

				// The store itself refuses the child (contract rule 1): the replica parks it outside the store.
				const refused = yield* Effect.exit(cluster.on(1, Effect.flatMap(EventStore, (store) => store.getById(ret!))))
				expect(Exit.isFailure(refused)).toBe(true)

				const child = yield* cluster.sync(0, 1, { ids: [ret!], close: false })
				expect(child).toMatchObject({ delivered: [ret], parked: [ret], applied: [], blocked: false })
				expect(cluster.parked(1)).toEqual([ret])
				expect((yield* cluster.events(1)).map((event) => event.id)).not.toContain(ret)

				const parent = yield* cluster.sync(0, 1, { ids: [loan!] })
				expect(parent).toMatchObject({ delivered: [loan], parked: [], applied: [loan, ret] })
				expect(cluster.parked(1)).toEqual([])
				expect((yield* cluster.compare).equal).toBe(true)
			})
		)
	)

	it.effect("a downward-closed set delivered children first parks all but its roots, then applies whole", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(commands, { replicas: 2, setup })
				const { book, bob } = yield* setupIds(cluster)
				const [loan] = acceptedIds(yield* cluster.run(0, "LoanBook", { book, member: bob }))
				const [ret] = acceptedIds(yield* cluster.run(0, "ReturnBook", { loan }))

				// Asking for the return alone moves its loan too: the set is closed downward.
				const step = yield* cluster.sync(0, 1, { ids: [ret!], delivery: "children-first" })
				expect(step.delivered).toEqual([ret, loan])
				expect(step.parked).toEqual([ret])
				expect(step.applied).toEqual([loan, ret])
				expect(cluster.parked(1)).toEqual([])
				expect((yield* cluster.compare).equal).toBe(true)
			})
		)
	)

	it.effect("a partition blocks syncs across it until it heals", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(commands, { replicas: 3, setup })
				const { book, mary, bob } = yield* setupIds(cluster)
				yield* cluster.partition([[0, 1], [2]])
				// Both sides loan the one book: each is accepted on its own side.
				const left = yield* cluster.run(0, "LoanBook", { book, member: mary })
				const right = yield* cluster.run(2, "LoanBook", { book, member: bob })
				expect([left.outcome._tag, right.outcome._tag]).toEqual(["Accepted", "Accepted"])

				const blocked = yield* cluster.sync(0, 2)
				expect(blocked).toMatchObject({ delivered: [], applied: [], blocked: true })
				yield* cluster.quiesce
				const split = yield* cluster.compare
				expect(split.equal).toBe(false)
				expect(split.sizes).toEqual([4, 4, 4])

				yield* cluster.heal
				const quiescence = yield* cluster.quiesce
				expect(quiescence.applied).toBe(3)
				const merged = yield* cluster.compare
				expect(merged).toEqual({ equal: true, sizes: [5, 5, 5], differences: [] })
			})
		)
	)

	it.effect("the same command on two replicas appends two events: time belongs to the cluster", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cluster = yield* Replicas.make(commands, { replicas: 2, setup })
				const { book, mary } = yield* setupIds(cluster)
				const a = acceptedIds(yield* cluster.run(0, "LoanBook", { book, member: mary }))
				const b = acceptedIds(yield* cluster.run(1, "LoanBook", { book, member: mary }))
				expect(a).toHaveLength(1)
				expect(b).toHaveLength(1)
				expect(a[0]).not.toBe(b[0])
			})
		)
	)

	it.effect("after quiescence all replicas are equal across sampled schedules (R6)", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.converge(commands, { replicas: 3, setup, schedules: 30, steps: 12, seed: 7 })
			expect(report.schedules).toHaveLength(30)
			for (const schedule of report.schedules) {
				expect(schedule.comparison.equal).toBe(true)
				expect(schedule.steps[0]).toEqual({ _tag: "Partition", groups: [[0, 1], [2]] })
				expect(schedule.steps.some((step) => step._tag === "Heal")).toBe(true)
			}
			const all = report.schedules.flatMap((schedule) => schedule.steps)
			// The schedules exercise what convergence is about: loans on both sides of the partition,
			// children delivered before their parents, and events moved only after the heal.
			const loanedOnBothSides = report.schedules.filter((schedule) => {
				const sides = new Set(
					schedule.steps.flatMap((step) =>
						step._tag === "Run" && step.command === "LoanBook" && step.outcome._tag === "Accepted" ? [step.replica === 2] : []
					)
				)
				return sides.size === 2
			})
			expect(loanedOnBothSides.length).toBeGreaterThan(0)
			expect(all.some((step) => step._tag === "Sync" && step.parked.length > 0)).toBe(true)
			expect(report.schedules.some((schedule) => schedule.quiescence.applied > 0)).toBe(true)
			expect(report.text).toMatch(/^30 schedules of 3 replicas \(partitioned \{r0, r1\} \| \{r2\} until healed\) converged after quiescence/)
		})
	)

	it.effect("a schedule is reproducible from its seed", () =>
		Effect.gen(function* () {
			const once = yield* Replicas.converge(commands, { replicas: 3, setup, schedules: 3, seed: 11 })
			const again = yield* Replicas.converge(commands, { replicas: 3, setup, schedules: 3, seed: 11 })
			expect(again.schedules.map((s) => s.steps)).toEqual(once.schedules.map((s) => s.steps))
		})
	)

	it.effect("afterQuiescence runs on each healed, quiesced cluster", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.converge(commands, {
				replicas: 2,
				setup,
				schedules: 4,
				seed: 3,
				afterQuiescence: (cluster) => Effect.map(cluster.events(1), (events) => events.length),
			})
			expect(report.schedules.map((s) => s.result)).toEqual(report.schedules.map((s) => s.comparison.sizes[1]))
		})
	)
})

describe("Rules under merge (V07)", () => {
	it.effect("OneOpenLoanPerBook needs coordination (the two-branch counterexample); AReturnedLoanStaysReturned holds", () =>
		Effect.gen(function* () {
			const model = library([oneOpenLoanPerBook("coordinated"), AReturnedLoanStaysReturned, ABookCanBeLoaned])
			const report = yield* Replicas.checkUnderMerge(model, mergeOptions)
			expect(report.results.map((r) => [r.rule, r.classification, r.contradiction])).toEqual([
				["OneOpenLoanPerBook", "needs-coordination", undefined],
				["AReturnedLoanStaysReturned", "holds", undefined],
			])
			expect(report.offline).toEqual(["ReturnBook"])
			expect(report.schedules).toBe(8)

			const example = report.results[0]!.counterexample!
			if (example._tag !== "TwoBranches") throw new Error(`expected a two-branch counterexample, got ${example._tag}`)
			// The common past is the setup: one book, two members.
			expect(example.past.map((event) => event.tag)).toEqual(["BookAdded", "MemberRegistered", "MemberRegistered"])
			const [book, mary, bob] = example.past.map((event) => event.id)
			// Each replica loans the one book, to a different member; each sees one open loan.
			const [a, b] = example.branches
			expect(a.steps.map((step) => [step.replica, step.command, step.input, step.outcome._tag])).toEqual([
				[0, "LoanBook", { book, member: mary }, "Accepted"],
			])
			expect(b.steps.map((step) => [step.replica, step.command, step.input, step.outcome._tag])).toEqual([
				[1, "LoanBook", { book, member: bob }, "Accepted"],
			])
			expect([a.answer, b.answer]).toEqual([1, 1])
			// Merged, the book has two open loans.
			expect(example.failure).toEqual({ _tag: "Always", params: { book }, answer: 2 })
			// On one store, the second loan is refused by the pinned requirement.
			expect(example.sequential.map((step) => step.outcome._tag)).toEqual(["Accepted", "Refused"])

			expect(report.text).toContain("✗ OneOpenLoanPerBook          always, coordinated: needs coordination")
			expect(report.text).toContain("common past   BookAdded ba1 · MemberRegistered mr1 · MemberRegistered mr2")
			expect(report.text).toMatch(/replica A     LoanBook \{"book":ba1,"member":mr1\}  → BookLoaned bl1    OpenLoans \{"book":ba1\} = 1/)
			expect(report.text).toMatch(/replica B     LoanBook \{"book":ba1,"member":mr2\}  → BookLoaned bl2    OpenLoans \{"book":ba1\} = 1/)
			expect(report.text).toContain(`merged        OpenLoans {"book":ba1} = 2`)
			expect(report.text).toContain(
				`On one store, replica A's commands then replica B's: LoanBook {"book":ba1,"member":mr2} is refused (BookAlreadyLoaned).`
			)
			expect(report.text).toContain("✓ AReturnedLoanStaysReturned  stable, required: holds under merge")
			expect(report.text).not.toContain("ABookCanBeLoaned")
		})
	)

	it.effect("the stable rule is re-checked on converged schedules with returns in them, not vacuously", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.converge(commands, {
				...mergeOptions,
				afterQuiescence: (cluster) =>
					cluster.on(0, Effect.map(cluster.events(0), (events) => events.filter((event) => event.tag === "BookReturned").length)),
			})
			expect(report.schedules.some((schedule) => (schedule.result ?? 0) > 0)).toBe(true)
		})
	)

	it.effect("without the two-branch search, a sampled schedule is the counterexample", () =>
		Effect.gen(function* () {
			const report = yield* Replicas.classify(library([oneOpenLoanPerBook()]), {
				setup,
				branch: 0,
				schedules: 30,
				steps: 12,
				seed: 7,
			})
			expect(report.pairs).toBe(0)
			const example = report.results[0]!.counterexample
			if (example?._tag !== "Schedule") throw new Error(`expected a schedule, got ${example?._tag}`)
			// Every replica of the schedule may loan the book on its own; merged, it has as many open loans.
			const loans = example.steps.filter((step) => step._tag === "Run" && step.command === "LoanBook" && step.outcome._tag === "Accepted")
			expect(loans.length).toBeGreaterThan(1)
			expect(example.failure).toMatchObject({ _tag: "Always", answer: loans.length })
			expect(report.text).toContain(`schedule (seed ${example.seed}):`)
			expect(report.text).toMatch(new RegExp(`converged +OpenLoans \\{"book":"[^"]+"\\} = ${loans.length}`))
		})
	)

	it.effect("a required rule broken under merge fails the check", () =>
		Effect.gen(function* () {
			const model = library([oneOpenLoanPerBook("required"), AReturnedLoanStaysReturned])
			const failure = yield* Effect.flip(Replicas.checkUnderMerge(model, mergeOptions))
			if (failure._tag !== "MergeContradiction") throw new Error(failure.message)
			expect(failure.rule).toBe("OneOpenLoanPerBook")
			expect(failure.report.results[0]!.contradiction).toBe(`declared merge: "required", but broken under merge`)
			expect(failure.message).toContain(`‼ contradiction: declared merge: "required", but broken under merge`)
			expect(failure.message).toContain("replica B     LoanBook")
		})
	)

	it.effect("a coordinated rule that commands all marked offline break fails the check", () =>
		Effect.gen(function* () {
			const model = library([oneOpenLoanPerBook("coordinated"), AReturnedLoanStaysReturned], loanBookAs({ offline: true }))
			const failure = yield* Effect.flip(Replicas.checkUnderMerge(model, mergeOptions))
			if (failure._tag !== "MergeContradiction") throw new Error(failure.message)
			expect(failure.rule).toBe("OneOpenLoanPerBook")
			const result = failure.report.results[0]!
			expect(result.contradiction).toBe(
				`declared merge: "coordinated", but commands all marked offline: true (LoanBook) break it under merge`
			)
			expect(result.offlineCounterexample?._tag).toBe("TwoBranches")
			expect(failure.report.offline).toEqual(["LoanBook", "ReturnBook"])
			expect(failure.message.match(/common past/g)).toHaveLength(1)
		})
	)

	it.effect("no contradiction without a declaration, or when the breaking commands are not all offline", () =>
		Effect.gen(function* () {
			// Undeclared: classified and reported, never failed.
			const undeclared = yield* Replicas.checkUnderMerge(library([oneOpenLoanPerBook()]), mergeOptions)
			expect(undeclared.results.map((r) => [r.classification, r.declared, r.contradiction])).toEqual([
				["needs-coordination", undefined, undefined],
			])
			// Coordinated, with LoanBook's offline unset: it is not counted as offline.
			const unset = yield* Replicas.checkUnderMerge(
				library([oneOpenLoanPerBook("coordinated")], loanBookAs({}), returnBookAs({})),
				mergeOptions
			)
			expect(unset.offline).toEqual([])
			expect(unset.results[0]).toMatchObject({ classification: "needs-coordination", contradiction: undefined })
		})
	)
})
