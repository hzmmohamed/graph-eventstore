/**
 * `Story` (V08, second half): given a chain, when a command, then events or
 * a refusal, strict about what is not asserted; and a counterexample of
 * `Verify.model`, printed as a story and pasted into a test, fails the same
 * way.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { Rule } from "graph-eventstore"
import * as Story from "../Story.js"
import * as Verify from "../Verify.js"
import { library, Library, OpenLoans, options } from "./libraryModel.js"

const book = { title: "Seeing Like a State", isbn: "978-0300078152" }

/** One book and Mary, as a chain whose named nodes are refs. */
const given = Story.make(Library).given((chain) =>
	chain
		.add("book", { tag: "BookAdded", payload: book, backlinks: {} })
		.add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
)

const NoLoanEver = Rule.always("NoLoanEver", { over: OpenLoans, forEach: "BookAdded", holds: (open) => open === 0 })
const Broken = library([NoLoanEver], [OpenLoans])

describe("Story", () => {
	it.effect("given a chain, when commands, then their events or refusals; the model's rules hold at the end", () =>
		Effect.gen(function* () {
			const played = yield* given
				.when("LoanBook", { book: Story.ref("book"), member: Story.ref("mary") })
				.then({ loan: "BookLoaned" })
				.when("LoanBook", { book: Story.ref("book"), member: Story.ref("mary") })
				.refused("BookAlreadyLoaned")
				.when("ReturnBook", { loan: Story.ref("loan") })
				.then(["BookReturned"])
				.run()
			expect(played.steps.map((step) => step.outcome._tag)).toEqual(["Accepted", "Refused", "Accepted"])
			expect(played.events.map((event) => [event.tag, event.step])).toEqual([
				["BookAdded", undefined],
				["MemberRegistered", undefined],
				["BookLoaned", 0],
				["BookReturned", 2],
			])
			expect(played.refs.get("loan")).toBe(played.events[2]!.id)
			expect(played.broken).toEqual([])
		})
	)

	it.effect("a when with nothing asserted fails: the story is strict about unasserted events", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(given.when("LoanBook", { book: Story.ref("book"), member: Story.ref("mary") }).run())
			expect(error.step).toBe(0)
			expect(error.message).toBe(
				"Library: step 1: LoanBook {book: #0, member: #0}: nothing asserted, and it appended BookLoaned"
			)
		})
	)

	it.effect("an outcome that differs from the one asserted fails at its step", () =>
		Effect.gen(function* () {
			const loan = given.when("LoanBook", { book: Story.ref("book"), member: Story.ref("mary") })
			const wrongEvents = yield* Effect.flip(loan.then(["BookReturned"]).run())
			expect(wrongEvents.reason).toBe("LoanBook {book: #0, member: #0}: expected BookReturned, but it appended BookLoaned")
			const notRefused = yield* Effect.flip(loan.refused("BookAlreadyLoaned").run())
			expect(notRefused.reason).toBe("LoanBook {book: #0, member: #0}: expected refused BookAlreadyLoaned, but it appended BookLoaned")
			const tooFew = yield* Effect.flip(loan.then([]).run())
			expect(tooFew.reason).toBe("LoanBook {book: #0, member: #0}: expected no events, but it appended BookLoaned")
			const unknown = yield* Effect.flip(given.when("ReturnBook", { loan: Story.ref("loan") }).then(["BookReturned"]).run())
			expect(unknown.reason).toBe('no event named "loan"')
		})
	)

	it.effect("a rule broken after the last step fails the story, with its instance and answer", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Story.make(Broken)
					.given((chain) => chain.add("book", { tag: "BookAdded", payload: book, backlinks: {} }).add("mary", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} }))
					.when("LoanBook", { book: Story.ref("book"), member: Story.ref("mary") })
					.then({ loan: "BookLoaned" })
					.run()
			)
			expect(error.step).toBeUndefined()
			expect(error.broken).toEqual([
				{ rule: "NoLoanEver", failure: { _tag: "Always", params: { book: error.played.refs.get("book") }, answer: 1 } },
			])
			expect(error.message).toMatch(/^Library: NoLoanEver broken \(always\) at \{"book":"[a-z0-9]+"\}: 1$/)
		})
	)

	it.effect("each counterexample of Verify.model is printed as a story that, pasted into a test, fails the same way", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(Verify.model(Broken, { ...options, replicas: { ...options.replicas, schedules: 0 } }))
			const examples = error.report.counterexamples
			expect(examples.map((example) => [example.section, example.rule])).toEqual([
				["Checked", "NoLoanEver"],
				["Sampled", "NoLoanEver"],
			])
			for (const example of examples) {
				// What a reader pastes: the text, evaluated with `Story` and the model in scope.
				const pasted = new Function("Story", "Library", `return ${example.story}`)(Story, Broken) as Story.Story
				const failed = yield* Effect.flip(Story.run(pasted))
				expect(failed.step).toBeUndefined()
				const { history: _, ...failure } = example.counterexample
				expect(failed.broken).toEqual([{ rule: "NoLoanEver", failure }])
			}
			const [checked] = examples
			expect(checked!.story).toMatchSnapshot()
			expect(checked!.mermaid).toMatchSnapshot()
			expect(error.message).toContain("      story:\n        Story.make(Library)\n")
		})
	)

	it.effect("the printed story, pasted as source, type-checks and fails the same way", () =>
		Effect.gen(function* () {
			const Library = Broken
			// Pasted from the snapshot above.
			const pasted = Story.make(Library)
				.given((chain) => chain
					.add("ba1", { tag: "BookAdded", payload: { title: "Seeing Like a State", isbn: "978-0300078152" }, backlinks: {} })
					.add("mr1", { tag: "MemberRegistered", payload: { name: "Mary" }, backlinks: {} })
					.add("mr2", { tag: "MemberRegistered", payload: { name: "Bob" }, backlinks: {} })
				)
				.when("LoanBook", { book: Story.ref("ba1"), member: Story.ref("mr1") })
				.then({ bl1: "BookLoaned" })
			const failed = yield* Effect.flip(pasted.run())
			expect(failed.broken.map(({ rule, failure }) => [rule, failure._tag, (failure as { answer: unknown }).answer])).toEqual([
				["NoLoanEver", "Always", 1],
			])
		})
	)
})
