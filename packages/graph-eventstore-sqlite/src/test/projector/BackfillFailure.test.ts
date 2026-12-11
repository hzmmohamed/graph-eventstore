/**
 * What a backfill does when something fails (2026-11-24: a deadlock in
 * production's backfill, which then kept the task running): the
 * classification of lost races and their bounded retry, the owner's run
 * that ends at the first unit short of the head, and the bounded teardown
 * of a CLI run.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import {
	DeadlockError,
	LockTimeoutError,
	SerializationError,
	SqlError,
	UniqueViolation,
} from "effect/sql/SqlError"
import { describe, expect, it } from "@effect/vitest"
import {
	Cause,
	Context,
	Duration,
	Effect,
	Exit,
	Fiber,
	HashMap,
	Layer,
	Option,
	Ref,
	Schema as S,
	Schedule,
} from "effect"
import * as Arr from "effect/Array"
import { TestClock } from "effect/testing"

import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { SqliteStoreLayerWith } from "../../Layers.js"
import { ApplyFailed, StepFailed, StepOutcome } from "../../../../graph-eventstore/src/projector/CatchUp.js"
import type { CatchUpUnit } from "../../../../graph-eventstore/src/projector/CatchUp.js"
import * as Drain from "../../../../graph-eventstore/src/projector/Drain.js"
import * as Process from "../../../../graph-eventstore/src/projector/Process.js"
import { isConflictError, isRetriedConflict, retryConflicts } from "../../../../graph-eventstore/src/TransientError.js"

const pgError = (code: string, message: string) => Object.assign(new Error(message), { code })

const deadlock = () =>
	new SqlError({
		reason: new DeadlockError({
			cause: pgError("40P01", "deadlock detected"),
			message: "PgConnection: Query failed",
		}),
	})

describe("isConflictError", () => {
	it.effect("a deadlock or a serialization failure, by reason or SQLSTATE, through wrappers", () =>
		Effect.sync(() => {
			expect(isConflictError(deadlock())).toBe(true)
			expect(
				isConflictError(
					new SqlError({
						reason: new SerializationError({ cause: pgError("40001", "could not serialize") }),
					})
				)
			).toBe(true)
			// How a step's failure arrives: StepFailed > ApplyFailed > SqlError > DeadlockError.
			const applied = new ApplyFailed({
				checkpoint: 10,
				firstSequence: 11,
				lastSequence: 12,
				tags: ["T"],
				events: 2,
				cause: deadlock(),
			})
			expect(isConflictError(new StepFailed({ projectorId: "p", cause: applied }))).toBe(true)
			expect(isConflictError(pgError("40P01", "deadlock detected"))).toBe(true)
		})
	)

	it.effect("not a constraint violation, a lock timeout (unless asked) or a plain error", () =>
		Effect.sync(() => {
			const unique = new SqlError({
				reason: new UniqueViolation({ cause: pgError("23505", "duplicate key"), constraint: "pk" }),
			})
			const lockTimeout = new SqlError({
				reason: new LockTimeoutError({ cause: pgError("55P03", "lock timeout") }),
			})
			expect(isConflictError(unique)).toBe(false)
			expect(isConflictError(lockTimeout)).toBe(false)
			expect(isConflictError(new Error("boom"))).toBe(false)
			expect(isConflictError("deadlock")).toBe(false)
			expect(isRetriedConflict({})(lockTimeout)).toBe(false)
			expect(isRetriedConflict({ lockTimeouts: true })(lockTimeout)).toBe(true)
			expect(isRetriedConflict({ lockTimeouts: true })(unique)).toBe(false)
		})
	)
})

describe("retryConflicts", () => {
	it.effect("reruns a transaction that lost a race until it commits", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const transaction = Effect.flatMap(
				Ref.updateAndGet(attempts, (n) => n + 1),
				(n) => (n < 3 ? Effect.fail(deadlock()) : Effect.succeed("committed"))
			)
			const fiber = yield* Effect.forkChild(
				transaction.pipe(retryConflicts({ label: "test step" }))
			)
			yield* TestClock.adjust(Duration.minutes(1))
			expect(yield* Fiber.join(fiber)).toBe("committed")
			expect(yield* Ref.get(attempts)).toBe(3)
		})
	)

	it.effect("gives up after 5 attempts with the deadlock itself", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const fiber = yield* Effect.forkChild(
				Effect.andThen(
					Ref.update(attempts, (n) => n + 1),
					Effect.fail(deadlock())
				).pipe(retryConflicts({ label: "test step" }), Effect.exit)
			)
			yield* TestClock.adjust(Duration.minutes(1))
			const exit = yield* Fiber.join(fiber)
			expect(Exit.isFailure(exit)).toBe(true)
			expect(yield* Ref.get(attempts)).toBe(5)
		})
	)

	it.effect("never reruns another failure", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const unique = new SqlError({
				reason: new UniqueViolation({ cause: pgError("23505", "duplicate key"), constraint: "pk" }),
			})
			const exit = yield* Effect.andThen(
				Ref.update(attempts, (n) => n + 1),
				Effect.fail(unique)
			).pipe(retryConflicts({ label: "test step", schedule: Schedule.recurs(4) }), Effect.exit)
			expect(Exit.isFailure(exit)).toBe(true)
			expect(yield* Ref.get(attempts)).toBe(1)
		})
	)
})

// ============================================================================
// The owner's run
// ============================================================================

const registry = new EventRegistry()
	.add("Thing", { identity: { key: ["name"] }, domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.seal()

/** A store and a SQL client with no projector tables: every unit's row reads as absent. */
const StoreLayer = SqliteStoreLayerWith(registry).pipe(
	Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))
)

const unit = (id: string, step: CatchUpUnit<string>["step"]): CatchUpUnit<string> => ({
	id,
	name: id,
	schema: id,
	tags: ["Thing"],
	freshness: Option.none(),
	step,
	setup: Effect.succeed({ ran: false, replay: false }),
})

const upToDate = (id: string) =>
	unit(id, (bound) => Effect.succeed(StepOutcome.UpToDate({ checkpoint: bound.to })))

describe("Drain.runAll", () => {
	it.effect("steps every unit to the head", () =>
		Effect.gen(function* () {
			const report = yield* Drain.runAll({
				units: [upToDate("a"), upToDate("b")],
				to: 5,
				budget: Duration.minutes(1),
				concurrency: 2,
			})
			expect(
				Arr.map(HashMap.toEntries(report.byUnit), ([id, o]) => [id, o._tag] as const).sort()
			).toEqual([
				["a", "CaughtUp"],
				["b", "CaughtUp"],
			])
		}).pipe(Effect.provide(StoreLayer))
	)

	it.effect("ends at the first unit that fails: the others are interrupted, the run fails", () =>
		Effect.gen(function* () {
			const interrupted = yield* Ref.make(false)
			const failing = unit("failing", () =>
				Effect.fail(new StepFailed({ projectorId: "failing", cause: deadlock() }))
			)
			// A replay of hours: it would keep the process busy long after the failure.
			const long = unit("long", () =>
				Effect.never.pipe(Effect.onInterrupt(() => Ref.set(interrupted, true)))
			)
			const exit = yield* Effect.exit(
				Drain.runAll({ units: [long, failing], to: 5, budget: Duration.hours(4), concurrency: 2 })
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				const error = Cause.findErrorOption(exit.cause)
				expect(Option.map(error, (e) => e.unit)).toEqual(Option.some("failing"))
				expect(Option.map(error, (e) => e.outcome._tag)).toEqual(Option.some("Failed"))
			}
			expect(yield* Ref.get(interrupted)).toBe(true)
		}).pipe(Effect.provide(StoreLayer))
	)

	it.effect("a unit the budget cut short fails the run (the deploy must not read it as done)", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				Drain.runAll({ units: [upToDate("a")], to: 5, budget: Duration.zero, concurrency: 1 })
			)
			expect(
				Exit.match(exit, {
					onSuccess: () => "succeeded",
					onFailure: (cause) =>
						Option.getOrElse(
							Option.map(Cause.findErrorOption(cause), (e) => e.outcome._tag),
							() => "other"
						),
				})
			).toBe("OutOfTime")
		}).pipe(Effect.provide(StoreLayer))
	)
})

// ============================================================================
// The bounded teardown
// ============================================================================

class Resource extends Context.Service<Resource, { readonly name: string }>()("test/Resource") {}

/** A layer whose finalizer never completes: a pool waiting for a session that never comes back. */
const Stuck = Layer.effect(
	Resource,
	Effect.as(
		Effect.addFinalizer(() => Effect.never),
		{ name: "stuck" }
	)
)

describe("Process.provideBounded", () => {
	it.effect("a failure still ends the run when the teardown hangs", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.exit(
					Effect.flatMap(Resource, () => Effect.fail("boom" as const)).pipe(
						Process.provideBounded(Stuck, Duration.seconds(30))
					)
				)
			)
			yield* TestClock.adjust(Duration.seconds(31))
			const exit = yield* Fiber.join(fiber)
			expect(exit).toEqual(Exit.fail("boom"))
		})
	)

	it.effect("a success too, with its value", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				Effect.map(Resource, (r) => r.name).pipe(
					Process.provideBounded(Stuck, Duration.seconds(30))
				)
			)
			yield* TestClock.adjust(Duration.seconds(31))
			expect(yield* Fiber.join(fiber)).toBe("stuck")
		})
	)

	it.effect("a teardown that completes is waited for", () =>
		Effect.gen(function* () {
			const closed = yield* Ref.make(false)
			const Closes = Layer.effect(
				Resource,
				Effect.as(
					Effect.addFinalizer(() => Ref.set(closed, true)),
					{ name: "closes" }
				)
			)
			const exit = yield* Effect.exit(
				Effect.flatMap(Resource, () => Effect.fail("boom" as const)).pipe(
					Process.provideBounded(Closes)
				)
			)
			expect(exit).toEqual(Exit.fail("boom"))
			expect(yield* Ref.get(closed)).toBe(true)
		})
	)
})
