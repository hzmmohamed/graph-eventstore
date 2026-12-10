import { AuthorizationError, SqlError, UnknownError } from "effect/sql/SqlError"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect } from "effect"

import { failureFields, failureMessage } from "../PostgresUtils.js"
import { ApplyFailed, StepFailed } from "../projector/CatchUp.js"

/** What `@effect/sql-pg` 4.1 puts under a `SqlError`'s reason: an Error with the server's fields. */
const serverError = (fields: Record<string, string>) =>
	Object.assign(new Error(fields["message"] ?? "Unknown PostgreSQL error"), fields)

const denied = new SqlError({
	reason: new AuthorizationError({
		cause: serverError({
			severity: "ERROR",
			code: "42501",
			message: "permission denied for function account_integrity",
			routine: "aclcheck_error",
		}),
		message: "PgConnection: Query failed",
		operation: "query",
	}),
})

describe("failureFields", () => {
	it.effect("names the server's message and SQLSTATE under a bare SqlError", () =>
		Effect.sync(() => {
			expect(String(denied)).not.toContain("permission denied")
			expect(failureFields(denied)).toEqual({
				error: "SqlError",
				error_chain: "SqlError > AuthorizationError > Error",
				error_message: "permission denied for function account_integrity",
				sql_reason: "AuthorizationError",
				sql_operation: "query",
				pg_code: "42501",
				pg_severity: "ERROR",
				pg_message: "permission denied for function account_integrity",
				pg_routine: "aclcheck_error",
			})
			expect(failureMessage(denied)).toBe(
				"PgConnection: Query failed: permission denied for function account_integrity (42501)"
			)
		})
	)

	it.effect("looks through a step's failure and a Cause, and cuts a long statement", () =>
		Effect.sync(() => {
			const statement = `INSERT INTO pings ${"x".repeat(400)}`
			const failed = new StepFailed({
				projectorId: "located_pings",
				cause: new ApplyFailed({
					checkpoint: 41,
					firstSequence: 42,
					lastSequence: 42,
					tags: ["UserLocationCaptured"],
					events: 1,
					cause: new SqlError({
						reason: new UnknownError({
							cause: serverError({
								code: "23502",
								message: 'null value in column "survey_id"',
								where: "PL/pgSQL function bind_pings() line 3",
								internalQuery: statement,
							}),
							message: "PgConnection: Query failed",
						}),
					}),
				}),
			})
			const fields = failureFields(Cause.fail(failed))
			expect(fields["error_chain"]).toBe(
				"StepFailed > ApplyFailed > SqlError > UnknownError > Error"
			)
			expect(fields["error_message"]).toBe('null value in column "survey_id"')
			expect(fields["pg_code"]).toBe("23502")
			expect(fields["pg_internal_query"]).toHaveLength(201)
			expect(failureMessage(failed.cause)).toBe(
				'applying 1 event(s) 42..42 (UserLocationCaptured) after checkpoint 41: null value in column "survey_id" (23502)'
			)
		})
	)

	it.effect("a defect, an interruption, and a value that is not an error", () =>
		Effect.sync(() => {
			expect(failureFields(Cause.die(new Error("ROLLBACK failed")))).toEqual({
				error: "Error",
				error_chain: "Error",
				error_message: "ROLLBACK failed",
			})
			expect(failureFields(Cause.interrupt())).toEqual({ error: "Interrupted" })
			expect(failureFields("boom")).toEqual({ error: "boom" })
		})
	)
})
