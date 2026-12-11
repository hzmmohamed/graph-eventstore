// evaluate-json-logic.test.ts (Refactored using @effect/vitest)

// Import the specialized 'it' from @effect/vitest
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { evaluateJsonLogic, JsonLogicError } from "../evaluator.js" // Assuming the function is here

import type { JsonLogicRule } from "../evaluator.js"

// --- MOCK DATA ---
const testData = {
	id: 101,
	isActive: true,
	age: 35,
	isAdmin: false,
	groups: ["admin", "premium", "dev"],
	details: {
		price: 99.99,
		status: "ok",
		nested: {
			score: 8.5,
		},
	},
	null_field: null,
	undefined_field: undefined,
}

// =================================================================
// 1. DATA ACCESS ('var' operator)
// =================================================================
describe("evaluateJsonLogic (Effect-TS)", () => {
	describe("Data Access (var)", () => {
		// Note the use of it.effect and Effect.gen
		it.effect("should resolve a top-level string field", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "age" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(35)
			})
		)

		it.effect("should resolve a nested field", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "details.price" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(99.99)
			})
		)

		it.effect("should resolve a deeply nested field", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "details.nested.score" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(8.5)
			})
		)

		// A missing field equals null (DR-02), so the effect succeeds.
		it.effect("should return null for a non-existent path", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "nonexistent.field" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBeNull()
			})
		)

		it.effect("should return null for an explicitly null field", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "null_field" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBeNull()
			})
		)

		it.effect("should return null for an explicitly undefined field (missing equals null)", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: "undefined_field" }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBeNull()
			})
		)
	})

	// =================================================================
	// 2. COMPARISON OPERATORS
	// =================================================================
	describe("Comparison Operators", () => {
		it.effect("should evaluate strict equality (===) to true", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "===": [{ var: "id" }, 101] }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect("should evaluate strict inequality (!==) to true", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "!==": [{ var: "id" }, "101"] } // Different type
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect("should evaluate equality (==) on primitives to false", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "==": [{ var: "age" }, 30] }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(false)
			})
		)

		it.effect("should evaluate greater than (>) correctly", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { ">": [{ var: "age" }, 30] }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect("should evaluate less than or equal to (<=) correctly", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "<=": [{ var: "age" }, 35] }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect("should handle boolean comparison", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "==": [{ var: "isAdmin" }, false] }
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)
	})

	// =================================================================
	// 3. LOGIC OPERATORS
	// =================================================================
	describe("Logic Operators (and, or, !)", () => {
		it.effect('should evaluate "and" to true when all conditions are true', () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = {
					and: [{ "==": [{ var: "isActive" }, true] }, { ">": [{ var: "age" }, 30] }],
				}
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect('should evaluate "and" to false when one condition is false', () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = {
					and: [
						{ "==": [{ var: "isActive" }, true] },
						{ "<": [{ var: "age" }, 30] }, // False
					],
				}
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(false)
			})
		)

		it.effect('should evaluate "or" to true when one condition is true', () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = {
					or: [
						{ "==": [{ var: "isAdmin" }, true] }, // False
						{ ">": [{ var: "age" }, 30] }, // True
					],
				}
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect('should evaluate "!" (negation) correctly', () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { "!": { ">": [{ var: "age" }, 40] } } // NOT (false)
				const result = yield* evaluateJsonLogic(rule, testData)
				expect(result).toBe(true)
			})
		)

		it.effect("should evaluate nested logic structures", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = {
					and: [
						{ "!": { "==": [{ var: "isAdmin" }, true] } },
						{
							or: [
								{ "<": [{ var: "details.price" }, 100] }, // True
								{ "==": [{ var: "id" }, 0] }, // False
							],
						},
					],
				}
				const result = yield* evaluateJsonLogic(rule, testData)
				// NOT(false) AND (true OR false) => true AND true => true
				expect(result).toBe(true)
			})
		)
	})

	// =================================================================
	// 4. ERROR HANDLING
	// =================================================================
	describe("Error Handling", () => {
		// When testing for errors, we must use Effect.flip or similar structure
		// to convert the failure into a success, allowing the test to assert on the error object.
		it.effect("should fail with JsonLogicError for unsupported operator", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { unsupported_op: [1, 2] }
				const result = yield* Effect.flip(evaluateJsonLogic(rule, testData))

				expect(result).toBeInstanceOf(JsonLogicError)
				expect(result.message).toContain("Unsupported JSON Logic operator")
			})
		)

		it.effect("should fail with JsonLogicError for invalid var path argument", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = { var: [123] } // Path must be a string
				const result = yield* Effect.flip(evaluateJsonLogic(rule, testData))

				expect(result).toBeInstanceOf(JsonLogicError)
				expect(result.message).toContain("Var path must be a string")
			})
		)
		// A simple divide function that returns an Effect, failing when dividing by zero
		function divide(a: number, b: number) {
			if (b === 0) return Effect.fail("Cannot divide by zero")
			return Effect.succeed(a / b)
		}

		// Testing a successful division
		it.effect("test success", () =>
			Effect.gen(function* () {
				const result = yield* divide(4, 2) // Expect 4 divided by 2 to succeed
				console.log("TEST", result)
				expect(result).toBe(2) // Assert that the result is 2
			})
		)

		// This test case (non-existent path) must succeed because resolveVar
		// returns undefined, which is a success state, not an error state.
		it.effect("should succeed with undefined when trying to resolve an invalid path", () =>
			Effect.gen(function* () {
				const rule: JsonLogicRule = {
					"==": [{ var: "nonExistent.field" }, 10],
				}
				const result = yield* evaluateJsonLogic(rule, testData)
				console.log("TEST", result)
				// The comparison becomes: (undefined == 10) which evaluates to false.
				expect(result).toBe(false)
			})
		)
	})
})
