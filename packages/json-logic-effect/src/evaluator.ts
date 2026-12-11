import * as Effect from "effect/Effect"

import { JsonLogicError } from "./errors.js"

import type { JsonLogicRule, JsonLogicValue } from "./jsonlogic-types.js"

// --- Type Definitions ---
export type { JsonLogicRule } from "./jsonlogic-types.js"
export { JsonLogicError } from "./errors.js"

// The general result type: most operators resolve to a boolean, but a bare
// `{ var: "..." }` rule resolves to the value found at that path, which can
// be anything the external `data` holds.
export type EvaluationEffect = Effect.Effect<unknown, JsonLogicError, never>

// ====================================================================
// The predicate semantics (DR-02), shared by the three engines
// ====================================================================
//
// The in-memory engine below and the two SQL dialects
// (`jsonlogic-to-sql.ts`) evaluate a rule over the *encoded* payload with
// one set of rules, checked by graph-eventstore's conformance table
// (`PredicateConformance.test.ts`):
//
// 1. A missing field equals `null`.
// 2. A comparison with `null` on either side never matches: `==`, `!=`,
//    the orderings and `in` are all false (SQL's unknown, collapsed to "no
//    match" at the comparison, so `!` of it matches).
// 3. No coercion: two values compare only when they are the same scalar
//    type (both strings, both finite numbers, both booleans). Otherwise
//    they are simply not equal: `==`/`===` false, `!=`/`!==` true, every
//    ordering false. `"5"` never equals `5`; an array or object equals
//    nothing.
// 4. Strings (and so dates, which are compared as their encoded ISO
//    strings) order by Unicode code point; numbers numerically; `false`
//    before `true`.
// 5. `==` and `===` are the same operator, as are `!=` and `!==`.

/** A scalar a comparison can order: the same JSON type on both sides. */
type Scalar = string | number | boolean

const scalarKind = (value: unknown): "string" | "number" | "boolean" | undefined => {
	switch (typeof value) {
		case "string":
			return "string"
		case "number":
			return Number.isFinite(value) ? "number" : undefined
		case "boolean":
			return "boolean"
		default:
			return undefined
	}
}

/** Strings by Unicode code point (what SQLite's BINARY and Postgres' `COLLATE "C"` do over UTF-8). */
const compareCodePoints = (a: string, b: string): number => {
	const ai = a[Symbol.iterator]()
	const bi = b[Symbol.iterator]()
	for (;;) {
		const x = ai.next()
		const y = bi.next()
		if (x.done === true) return y.done === true ? 0 : -1
		if (y.done === true) return 1
		const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!
		if (d !== 0) return d
	}
}

const compareScalars = (a: Scalar, b: Scalar): number =>
	typeof a === "string"
		? compareCodePoints(a, b as string)
		: Number(a) === Number(b)
			? 0
			: Number(a) < Number(b)
				? -1
				: 1

/**
 * One comparison under DR-02: `null`/missing on either side is false for
 * every operator; values of different types are unequal and unordered.
 */
export const compareValues = (operator: string, a: unknown, b: unknown): boolean => {
	if (a === null || a === undefined || b === null || b === undefined) return false
	const kind = scalarKind(a)
	const comparable = kind !== undefined && kind === scalarKind(b)
	switch (operator) {
		case "==":
		case "===":
			return comparable && compareScalars(a as Scalar, b as Scalar) === 0
		case "!=":
		case "!==":
			return !comparable || compareScalars(a as Scalar, b as Scalar) !== 0
		case ">":
			return comparable && compareScalars(a as Scalar, b as Scalar) > 0
		case ">=":
			return comparable && compareScalars(a as Scalar, b as Scalar) >= 0
		case "<":
			return comparable && compareScalars(a as Scalar, b as Scalar) < 0
		case "<=":
			return comparable && compareScalars(a as Scalar, b as Scalar) <= 0
		default:
			throw new JsonLogicError(`Unsupported comparison operator: ${operator}`, {})
	}
}

// An operator's argument is either a bare value (`{ "!": true }`) or an
// array of arguments (`{ and: [a, b] }`); normalize to the array form.
function toArgList(value: JsonLogicValue): ReadonlyArray<JsonLogicValue> {
	return Array.isArray(value) ? value : [value]
}

function isIndexable(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null
}

function isOperation(value: unknown): value is Readonly<Record<string, JsonLogicValue>> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The value at a dot path; a missing field is `null` (DR-02). */
function resolveVar(path: string, data: unknown): unknown {
	const value = path
		.split(".")
		.reduce<unknown>(
			(current, part) =>
				isIndexable(current) && Object.hasOwn(current, part) ? current[part] : undefined,
			data
		)
	return value === undefined ? null : value
}

function varPath(rule: Readonly<Record<string, JsonLogicValue>>): string {
	const path = toArgList(rule["var"]!)[0]
	if (typeof path !== "string") {
		throw new JsonLogicError("Var path must be a string.", rule)
	}
	return path
}

/** An operand: a `{ var }` field reference or a literal. */
function operand(value: JsonLogicValue, data: unknown): unknown {
	if (isOperation(value)) {
		if (Object.keys(value)[0] === "var") return resolveVar(varPath(value), data)
		throw new JsonLogicError("An operand is a 'var' field reference or a literal.", value)
	}
	return value
}

/**
 * Does `data` (an encoded payload) satisfy `rule`, under the predicate
 * semantics above? Synchronous; throws {@link JsonLogicError} for an
 * operator or shape outside the supported set.
 */
export function matchesJsonLogic(rule: JsonLogicRule, data: unknown): boolean {
	if (!isOperation(rule)) {
		if (typeof rule === "boolean") return rule
		throw new JsonLogicError("A rule is true, false or an operation object.", rule)
	}
	const operator = Object.keys(rule)[0]
	if (operator === undefined) {
		throw new JsonLogicError("A JSON Logic operation has exactly one operator; got 0.", rule)
	}
	const args = toArgList(rule[operator]!)

	switch (operator) {
		case "and":
			return args.every((arg) => matchesJsonLogic(arg, data))
		case "or":
			return args.some((arg) => matchesJsonLogic(arg, data))
		case "!":
			return !matchesJsonLogic(args[0]!, data)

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
				throw new JsonLogicError(`'${operator}' takes exactly two operands.`, rule)
			}
			return compareValues(operator, operand(args[0]!, data), operand(args[1]!, data))

		// A value in a literal list (`[field, [a, b]]`), or an array field
		// containing a value (`[value, field]`); `null` is never a member.
		case "in": {
			if (args.length !== 2) {
				throw new JsonLogicError("'in' takes exactly two operands.", rule)
			}
			const [first, second] = args as [JsonLogicValue, JsonLogicValue]
			const needle = operand(first, data)
			const haystack = Array.isArray(second) ? second : operand(second, data)
			if (!Array.isArray(haystack)) return false
			return haystack.some((item) => compareValues("==", needle, item))
		}

		case "var":
			throw new JsonLogicError("A 'var' is an operand, not a rule.", rule)

		default:
			throw new JsonLogicError(`Unsupported JSON Logic operator: ${operator}`, rule)
	}
}

// --- The JSON Logic Evaluation Function ---
/**
 * Evaluates `rule` over `data` as an effect: a bare `{ var }` rule resolves
 * to the field's value (`null` when missing); every other rule to whether it
 * matches ({@link matchesJsonLogic}). Fails with {@link JsonLogicError}.
 */
export function evaluateJsonLogic(rule: JsonLogicRule, data: unknown): EvaluationEffect {
	if (isOperation(rule) && Object.keys(rule)[0] === "var") {
		return Effect.try({
			try: () => resolveVar(varPath(rule), data),
			catch: (e) =>
				e instanceof JsonLogicError ? e : new JsonLogicError(String(e), rule as JsonLogicRule),
		})
	}
	if (!isOperation(rule)) return Effect.succeed(Boolean(rule))
	return Effect.try({
		try: () => matchesJsonLogic(rule, data),
		catch: (e) => (e instanceof JsonLogicError ? e : new JsonLogicError(String(e), rule)),
	})
}
