import { SqlError, UnknownError } from "effect/sql/SqlError"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Ref, Schedule } from "effect"

import {
	isTransientCause,
	isTransientError,
	retryTransient,
	transientCode,
} from "../TransientError.js"

const pgError = (code: string, message = "boom") => Object.assign(new Error(message), { code })

describe("isTransientError", () => {
	it("recognises deadlock, serialization failure and lock timeout", () => {
		expect(isTransientError(pgError("40P01", "deadlock detected"))).toBe(true)
		expect(isTransientError(pgError("40001"))).toBe(true)
		expect(isTransientError(pgError("55P03", "canceling statement due to lock timeout"))).toBe(true)
	})

	it("recognises lost connections: class 08, shutdowns, socket errors, pg messages", () => {
		expect(isTransientError(pgError("08006"))).toBe(true)
		expect(isTransientError(pgError("57P01"))).toBe(true)
		expect(isTransientError(pgError("ECONNRESET"))).toBe(true)
		expect(isTransientError(new Error("Connection terminated unexpectedly"))).toBe(true)
		expect(isTransientError(new Error("timeout exceeded when trying to connect"))).toBe(true)
	})

	it("looks through SqlError and other wrappers' cause chains", () => {
		const wrapped = new SqlError({
			reason: new UnknownError({
				cause: pgError("40P01"),
				message: "Failed to execute statement",
			}),
		})
		expect(isTransientError(wrapped)).toBe(true)
		expect(isTransientError({ _tag: "PersistedStorageError", cause: wrapped })).toBe(true)
		expect(isTransientError(new AggregateError([new Error("x"), pgError("ECONNREFUSED")]))).toBe(
			true
		)
	})

	it("does not retry deterministic errors", () => {
		expect(isTransientError(pgError("23505", "duplicate key"))).toBe(false)
		expect(isTransientError(pgError("42P01", "relation does not exist"))).toBe(false)
		expect(
			isTransientError(new SqlError({ reason: new UnknownError({ cause: pgError("42703") }) }))
		).toBe(false)
		expect(isTransientError(new Error("handler bug"))).toBe(false)
		expect(isTransientError(undefined)).toBe(false)
		expect(isTransientError("40P01")).toBe(false)
	})

	it("stops at cyclic cause chains", () => {
		const a: { cause?: unknown } = {}
		const b = { cause: a }
		a.cause = b
		expect(isTransientError(a)).toBe(false)
	})
})

describe("isTransientCause", () => {
	it("is false for interruption and true for a transient defect", () => {
		expect(isTransientCause(Cause.interrupt())).toBe(false)
		expect(isTransientCause(Cause.die(pgError("40P01")))).toBe(true)
		expect(isTransientCause(Cause.fail(pgError("23505")))).toBe(false)
	})

	it("names the code", () => {
		expect(
			transientCode(
				Cause.fail(new SqlError({ reason: new UnknownError({ cause: pgError("40P01") }) }))
			)
		).toEqual(Option.some("40P01"))
		expect(transientCode(Cause.fail(new Error("Connection terminated")))).toEqual(Option.none())
	})
})

describe("retryTransient", () => {
	const fast = { label: "test", schedule: Schedule.recurs(10) }

	it.effect("retries transient failures until the work succeeds", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const work = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
				Effect.flatMap((n) =>
					n < 3
						? Effect.fail(
								new SqlError({
									reason: new UnknownError({ cause: pgError("40P01", "deadlock detected") }),
								})
							)
						: Effect.succeed("done")
				)
			)
			const result = yield* work.pipe(retryTransient(fast))
			expect(result).toBe("done")
			expect(yield* Ref.get(attempts)).toBe(3)
		})
	)

	it.effect("fails at once, unchanged, on a non-transient error", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const error = new SqlError({
				reason: new UnknownError({ cause: pgError("23505", "duplicate key") }),
			})
			const exit = yield* Ref.update(attempts, (n) => n + 1).pipe(
				Effect.andThen(Effect.fail(error)),
				retryTransient(fast),
				Effect.exit
			)
			expect(Exit.isFailure(exit) && Cause.findErrorOption(exit.cause)).toEqual(Option.some(error))
			expect(yield* Ref.get(attempts)).toBe(1)
		})
	)

	it.effect("retries a transient defect too", () =>
		Effect.gen(function* () {
			const attempts = yield* Ref.make(0)
			const result = yield* Ref.updateAndGet(attempts, (n) => n + 1).pipe(
				Effect.flatMap((n) => (n < 2 ? Effect.die(pgError("55P03")) : Effect.succeed(n))),
				retryTransient(fast)
			)
			expect(result).toBe(2)
		})
	)
})
