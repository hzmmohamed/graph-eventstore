/**
 * Shrinking (V08, second half): a seeded walk's counterexample reduced to a
 * stated small size, and each pass (drop a command with its dependents,
 * staleness toward sequential, payloads toward the first base input) on a
 * history built for it.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { Model, Rule } from "graph-eventstore"
import * as Story from "../Story.js"
import { commands, registry, setup } from "../test/libraryModel.js"
import * as Explore from "./Explore.js"
import * as Rules from "./Rules.js"
import * as Shrink from "./Shrink.js"

const { Query, Filter, Id } = Model.kit(registry)

const show = (history: ReadonlyArray<Explore.Step>) => history.map(Explore.formatStep)

/** Every loan of a book, returned or not. */
const LoansEver = Query.make("LoansEver", {
	description: "Every loan of a book, returned or not.",
	params: { book: Id("BookAdded") },
	sources: ({ book }) => Filter.tag("BookLoaned").tracesTo(book, { via: "book" }),
	fold: (f) => f.count(),
	bound: { events: 1_000 },
})

const NeverLoaned = Rule.always("NeverLoaned", { over: LoansEver, forEach: "BookAdded", holds: (n) => n === 0 })

const MemberCount = Query.make("MemberCount", {
	description: "The MemberCount query.",
	params: {},
	sources: () => Filter.tag("MemberRegistered"),
	fold: (f) => f.count(),
	bound: { events: 1_000 },
})

const AtMostThreeMembers = Rule.always("AtMostThreeMembers", { over: MemberCount, holds: (n) => n <= 3 })

describe("Shrink.counterexample", () => {
	it.effect("a seeded walk of 8 commands that breaks a rule shrinks to the one loan that breaks it", () =>
		Effect.gen(function* () {
			const model = Model.make("Library", { registry, commands, queries: [LoansEver], rules: [NeverLoaned] })
			const walked = yield* Explore.walk(commands, { setup, seed: 3, walks: 1, depth: 8, staleness: 1 })
			const longest = walked.sequences.reduce((a, b) => (b.length > a.length ? b : a))
			// The whole walk as the one history checked, so its counterexample is the walk itself.
			const report = yield* Rules.evaluate(model, { setup, exploration: { ...walked, sequences: [longest] } })
			const verdict = report.results[0]!.verdict
			if (verdict._tag !== "Broken") return expect.unreachable("the walk breaks NeverLoaned")
			expect(verdict.counterexample.history).toHaveLength(8)

			const shrunk = yield* Shrink.counterexample(model, "NeverLoaned", verdict.counterexample, { setup })
			expect(shrunk.counterexample.history).toHaveLength(1)
			expect(shrunk.counterexample).toMatchObject({ _tag: "Always", answer: 1 })
			expect({ from: show(verdict.counterexample.history), to: show(shrunk.counterexample.history) }).toMatchSnapshot()
		})
	)

	it.effect("each pass: drop a command with what depends on it, staleness to 0, payloads to the first base input", () =>
		Effect.gen(function* () {
			const model = Model.make("Library", { registry, commands, queries: [MemberCount], rules: [AtMostThreeMembers] })
			const inputs = { RegisterMember: { values: { name: ["Ann", "Zoe", "Yan"] } } }
			// Setup's two members, then three more: the third member breaks the rule, the fourth and fifth are extra.
			const played = yield* Story.play(
				Story.make(model)
					.given(setup)
					.when("RegisterMember", { name: "Zoe" })
					.then(["MemberRegistered"])
					.when("RegisterMember", { name: "Yan" }, { stale: 1 })
					.then(["MemberRegistered"])
					.when("RegisterMember", { name: "Zoe" }, { stale: 1 })
					.then(["MemberRegistered"])
			)
			expect(played.problem).toBeUndefined()
			const [broken] = played.broken
			const example = { ...broken!.failure, history: played.steps } as Rules.Counterexample

			const shrunk = yield* Shrink.counterexample(model, "AtMostThreeMembers", example, { setup, inputs })
			// Four members break it at the end: two commands are needed, sequential, each with the first name.
			expect(show(shrunk.counterexample.history)).toEqual(['RegisterMember {name: "Ann"}', 'RegisterMember {name: "Ann"}'])
			expect(shrunk.counterexample).toMatchObject({ _tag: "Always", params: {}, answer: 4 })
			expect(shrunk.from).toBe(3)
		})
	)
})
