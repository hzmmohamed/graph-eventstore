/**
 * In-memory replicas (V07, first half) on the library fixture: after
 * quiescence every replica holds the same events across sampled schedules
 * (R6), a child delivered before its parent parks and applies once the parent
 * arrives (contract rule 1 kept), a partition blocks syncs until it heals, and
 * an unhealed partition leaves the replicas different (the check is not
 * vacuous).
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import * as Model from "../Model.js"
import { eventIdSchema } from "../StoreSchemas.js"
import { libraryRegistry } from "../test/conformance/libraryRegistry.js"
import * as Replicas from "./Replicas.js"

const registry = libraryRegistry
const { Command, Requirement, Filter } = Model.kit(registry)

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

const loanBook = Command.make("LoanBook", {})
	.withInput(S.Struct({ book: eventIdSchema(registry, "BookAdded"), member: eventIdSchema(registry, "MemberRegistered") }))
	.emits(["BookLoaned"])
	.require("available", bookIsAvailable, (p) => ({ book: p.book }))
	.handler(({ payload }, chain) =>
		chain.add("loan", { tag: "BookLoaned", payload: {}, backlinks: { book: payload.book, member: payload.member } })
	)
	.build()

const returnBook = Command.make("ReturnBook", {})
	.withInput(S.Struct({ loan: eventIdSchema(registry, "BookLoaned") }))
	.emits(["BookReturned"])
	.require("open", loanIsOpen, (p) => ({ loan: p.loan }))
	.handler(({ payload }, chain) => chain.add("return", { tag: "BookReturned", payload: {}, backlinks: { loan: payload.loan } }))
	.build()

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
