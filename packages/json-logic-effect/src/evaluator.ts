import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"

import { JsonLogicError } from "./errors.js"

import type { JsonLogicRule, JsonLogicValue } from "./jsonlogic-types.js"

// --- Type Definitions ---
export type { JsonLogicRule } from "./jsonlogic-types.js"
export { JsonLogicError } from "./errors.js"

// The general result type: most operators resolve to a boolean, but a bare
// `{ var: "..." }` rule (and anything nested under one) resolves to the
// value found at that path, which can be anything the external `data` holds.
export type EvaluationEffect = Effect.Effect<unknown, JsonLogicError, never>

// An operator's argument is either a bare value (`{ "!": true }`) or an
// array of arguments (`{ and: [a, b] }`); normalize to the array form so
// every operator handler below can index/map uniformly.
function toArgList(value: JsonLogicValue): ReadonlyArray<JsonLogicValue> {
	return Array.isArray(value) ? value : [value]
}

function isIndexable(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null
}

// --- Core Utility: Value Retrieval ('var' operator) ---
function resolveVar(path: string, data: unknown): Effect.Effect<unknown, JsonLogicError, never> {
	const parts = path.split(".")

	return Effect.try({
		try: () =>
			parts.reduce<unknown>(
				(current, part) => (isIndexable(current) ? current[part] : undefined),
				data
			),
		catch: () => new JsonLogicError(`Failed to resolve variable path "${path}".`, { var: path }),
	})
}

// Two values are compared the way JS's relational operators compare them:
// lexicographically when both are strings, numerically otherwise (matching
// the ECMAScript abstract relational comparison, which only special-cases
// the both-strings case).
function toOrdinalPair(a: unknown, b: unknown): { a: string | number; b: string | number } {
	if (typeof a === "string" && typeof b === "string") {
		return { a, b }
	}
	return { a: Number(a), b: Number(b) }
}

// --- The JSON Logic Evaluation Function ---
export function evaluateJsonLogic(rule: JsonLogicRule, data: unknown): EvaluationEffect {
	// 1. Handle primitive values (base case for recursion)
	if (typeof rule !== "object" || rule === null || Array.isArray(rule)) {
		return Effect.succeed(Boolean(rule))
	}

	const operator = Object.keys(rule)[0]
	const args = toArgList(rule[operator])

	// 'var' can appear at the top level too (e.g. a rule that is just `{
	// var: "age" }`, used to project a value rather than a boolean), not only
	// nested under an operator's arguments.
	if (operator === "var") {
		const path = args[0]
		if (typeof path !== "string") {
			return Effect.fail(new JsonLogicError("Var path must be a string.", rule))
		}
		return resolveVar(path, data)
	}

	// --- Helper to evaluate arguments recursively ---
	const evaluateArgs = (n: number = args.length) =>
		Effect.all(args.slice(0, n).map((arg) => evaluate(arg, data)))

	// --- Recursive Evaluation Function ---
	const evaluate = (
		subRule: JsonLogicValue,
		subData: unknown
	): Effect.Effect<unknown, JsonLogicError, never> => {
		if (typeof subRule !== "object" || subRule === null || Array.isArray(subRule)) {
			return Effect.succeed(subRule)
		}

		const subOp = Object.keys(subRule)[0]
		const subArgs = toArgList(subRule[subOp])

		// Handle 'var' for value resolution
		if (subOp === "var") {
			const path = subArgs[0]
			if (typeof path !== "string") {
				return Effect.fail(new JsonLogicError("Var path must be a string.", subRule))
			}
			return resolveVar(path, subData)
		}

		// A nested logic operation: delegate to the main function, which
		// already resolves to a boolean for every operator except 'var'
		// (handled just above).
		return evaluateJsonLogic(subRule, subData)
	}
	// -------------------------------------------------------------------

	// --- Operator Switch (Remains the same) ---
	switch (operator) {
		// ------------------------------------------------
		// LOGIC OPERATORS
		// ------------------------------------------------
		case "and":
			return Effect.all(args.map((arg) => evaluateJsonLogic(arg, data))).pipe(
				Effect.map((results) => results.every(Boolean))
			)

		case "or":
			return Effect.reduce(
				args,
				() => false,
				(acc, arg) =>
					acc ? Effect.succeed(true) : evaluateJsonLogic(arg, data).pipe(Effect.map(Boolean))
			)

		case "!":
			return evaluateJsonLogic(args[0], data).pipe(Effect.map((result) => !result))

		// ------------------------------------------------
		// COMPARISON OPERATORS
		// ------------------------------------------------
		case "==":
		case "===":
		case "!=":
		case "!==":
		case ">":
		case ">=":
		case "<":
		case "<=":
			// Exactly two operands, as the SQL compilers take: the three-operand
			// "between" form of `<`/`<=` is refused, not half-evaluated.
			if (args.length !== 2) {
				return Effect.fail(
					new JsonLogicError(`'${operator}' takes exactly two operands.`, rule)
				)
			}
			return evaluateArgs(2).pipe(
				Effect.map(([a, b]) => {
					// Use Equal.equals for structural/value equality
					const isEqual = Equal.equals(a, b)
					switch (operator) {
						case "==":
						case "===":
							return isEqual
						case "!=":
						case "!==":
							return !isEqual
						default: {
							const { a: av, b: bv } = toOrdinalPair(a, b)
							switch (operator) {
								case ">":
									return av > bv
								case ">=":
									return av >= bv
								case "<":
									return av < bv
								case "<=":
									return av <= bv
								default:
									return false
							}
						}
					}
				})
			)

		// ------------------------------------------------
		// MEMBERSHIP ('in'): a value in a list, or a list field containing a value
		// ------------------------------------------------
		case "in":
			if (args.length !== 2) {
				return Effect.fail(new JsonLogicError("'in' takes exactly two operands.", rule))
			}
			return evaluateArgs(2).pipe(
				Effect.map(([needle, haystack]) =>
					Array.isArray(haystack) ? haystack.some((item) => Equal.equals(item, needle)) : false
				)
			)

		default:
			return Effect.fail(new JsonLogicError(`Unsupported JSON Logic operator: ${operator}`, rule))
	}
}
