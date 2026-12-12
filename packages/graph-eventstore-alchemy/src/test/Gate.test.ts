/**
 * `Graph.gate` (L07) under `alchemy dev`: a deploy with nothing changed plans nothing; a weakened rule, a new
 * cross-domain link and an incompatible registry change each fail the plan, named.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import * as Graph from "../index.js"
import { bare, library, revised, Weakened, withGateFiles, withReviews } from "./fixtures.js"
import { testStack } from "./harness.js"

import { Registry } from "graph-eventstore"
import { libraryDomains, libraryRegistry } from "graph-eventstore-testing"

const findingsOf = (error: unknown): ReadonlyArray<string> => {
	expect(error).toBeInstanceOf(Graph.GateFailed)
	return (error as Graph.GateFailed).findings
}

describe("Graph.gate", () => {
	it.effect("passes the model as reviewed, then plans nothing for an unchanged second deploy", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const stack = testStack()
				const program = Graph.gate(library(), { lock: files.lock, domains: { baseline: files.baseline } })
				const first = yield* stack.deploy(program)
				expect(first.actions).toEqual({ LibraryGate: "create" })
				expect(yield* stack.plan(program)).toEqual({ LibraryGate: "noop" })
				expect((yield* stack.deploy(program)).actions).toEqual({ LibraryGate: "noop" })
			})
		)
	)

	it.effect("fails on a weakened rule, naming it", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const stack = testStack()
				yield* stack.deploy(Graph.gate(library(), { lock: files.lock }))
				const error = yield* Effect.flip(stack.plan(Graph.gate(library(Weakened), { lock: files.lock })))
				expect(findingsOf(error)).toEqual([
					"rule lock: OneOpenLoanPerBook: source changed: was (open) => open <= 1; now (open) => open <= 2",
				])
			})
		)
	)

	it.effect("fails on a new cross-domain link, naming the baseline line to add", () =>
		withGateFiles((files) =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(testStack().deploy(Graph.gate(bare(withReviews), { domains: { baseline: files.baseline } })))
				const [finding, ...rest] = findingsOf(error)
				expect(rest).toEqual([])
				expect(finding).toContain("domain lint: New cross-domain link")
				expect(finding).toContain("Reviews -> Catalog: BookReviewed.book -> BookAdded")
			})
		)
	)

	it.effect("fails on an incompatible registry change against the deployed registry", () =>
		Effect.gen(function* () {
			const stack = testStack()
			yield* stack.deploy(Graph.gate(bare(revised)))
			const error = yield* Effect.flip(stack.plan(Graph.gate(bare(libraryRegistry))))
			expect(findingsOf(error)).toEqual([
				"registry evolution: BookAdded is at payload revision 0, below the deployed 1; events written at revision 1 could no longer be decoded",
			])
			// A compatible change (a tag added) plans an update.
			const archived = Registry.define({
				...libraryDomains,
				Archive: { BookArchived: { payload: {}, backlinks: { book: "BookAdded" }, oneFactPer: ["book"] } },
			}).revisePayload("BookAdded", {
				payload: S.Struct({ title: S.String, isbn: S.String, year: S.Number }),
				upcast: (old) => ({ ...old, year: 0 }),
			})
			expect(yield* stack.plan(Graph.gate(bare(archived)))).toEqual({ LibraryGate: "update" })
		})
	)
})
