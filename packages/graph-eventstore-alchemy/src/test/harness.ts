/**
 * A stack run in-process, as `alchemy dev` runs it (the local providers), with its state in memory: what the
 * tests of L07 deploy and plan with. `GraphTest.stack` (L14) will grow from it.
 */
import { Effect, Layer, Logger } from "effect"
import { describe } from "vitest"

import { AlchemyContext, Apply, InMemoryState, Plan, Stack, Stage } from "../internal/alchemy.js"
import { providers } from "../index.js"

/** `GES_PG_URL`, as the Postgres store's tests read it; the suites that need a database skip without it. */
export const pgUrl: string | undefined = process.env["GES_PG_URL"] || undefined

/** `describe`, skipped with a one-line reason when `GES_PG_URL` is unset. */
export const describePg = (name: string, fn: () => void): void => {
	describe.skipIf(pgUrl === undefined)(pgUrl === undefined ? `${name} (skipped: GES_PG_URL is not set)` : name, fn)
}

/** What a stack's program needs: the package's providers and the stack services. */
type Program<A> = Effect.Effect<A, never, any>

/** One stack's persisted state across deploys, as a developer's machine keeps it. */
export interface TestStack {
	/** The plan a deploy of `program` would apply: each resource's action by logical id. */
	readonly plan: <A>(program: Program<A>) => Effect.Effect<Record<string, string>, unknown>
	/** Plans and applies `program`; returns the plan's actions and the stack's output. */
	readonly deploy: <A>(program: Program<A>) => Effect.Effect<{ readonly actions: Record<string, string>; readonly output: unknown }, unknown>
}

const run = (state: object, outputs: object) =>
	<A, B>(program: Program<A>, then: (plan: Plan.Plan) => Effect.Effect<B, unknown, any>) =>
		Effect.gen(function* () {
			const compiled = yield* Stack("Test", { providers: providers(), state: InMemoryState.inMemoryState(state as never, outputs as never) }, program)
			const plan = yield* Plan.make(compiled).pipe(Effect.provideContext(compiled.services))
			return yield* then(plan).pipe(Effect.provideContext(compiled.services))
		}).pipe(
			Effect.scoped,
			Effect.provide(
				Layer.mergeAll(
					Layer.succeed(Stage, "test"),
					// `alchemy dev`: every dual provider runs its local variant.
					Layer.succeed(AlchemyContext, { dotAlchemy: ".alchemy", dev: true, adopt: false })
				)
			),
			// Alchemy reports progress through the logger; the tests read the plans instead.
			Effect.provide(Logger.layer([])),
		)

const actionsOf = (plan: Plan.Plan): Record<string, string> =>
	Object.fromEntries(Object.entries(plan.resources).map(([fqn, node]) => [fqn, node.action]))

/** A stack with empty state; each `deploy` and `plan` reads and writes the same state. */
export const testStack = (): TestStack => {
	const runIn = run({}, {})
	return {
		plan: (program) => runIn(program, (plan) => Effect.succeed(actionsOf(plan))),
		deploy: (program) =>
			runIn(program, (plan) =>
				Effect.map(Apply.apply(plan) as Effect.Effect<unknown, unknown, any>, (output) => ({ actions: actionsOf(plan), output }))
			),
	}
}
