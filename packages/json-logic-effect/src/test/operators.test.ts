// The operator set (T25): typed rules, untyped validation, the compilers and
// the evaluator all admit exactly the operators the SQL compilers accept.
import { Effect, Schema as S } from "effect"
import { describe, expect, test } from "vitest"

import { evaluateJsonLogic } from "../evaluator.js"
import { JsonLogicError } from "../errors.js"
import * as Package from "../index.js"
import {
	introspectSchema,
	jsonLogicToPostgresWhere,
	jsonLogicToSqliteWhere,
} from "../jsonlogic-to-sql.js"
import { SUPPORTED_OPERATORS, validateJsonLogic } from "../operators.js"

import type { JsonLogicValue, TypedRulesLogic } from "../jsonlogic-types.js"

const Payload = S.Struct({
	id: S.Number,
	settings: S.Struct({ theme: S.Literals(["dark", "light"]) }),
	tags: S.Array(S.String).pipe(S.annotate({ identifier: "Array" })),
})
type Payload = typeof Payload.Type
const typeMap = introspectSchema(Payload)

// --------------------------------------------------------------------
// Typed rules: an operator outside the set does not compile
// --------------------------------------------------------------------

/** Every rule shape the compilers accept, typed. */
const accepted: ReadonlyArray<TypedRulesLogic<Payload>> = [
	true,
	false,
	{ and: [{ "==": [{ var: "settings.theme" }, "dark"] }, true] },
	{ or: [] },
	{ "!": { ">": [{ var: "id" }, 3] } },
	{ "!": [{ ">=": [{ var: "id" }, 3] }] },
	{ "===": [{ var: "id" }, { var: "id" }] },
	{ "!=": [{ var: "id" }, null] },
	{ "!==": [{ var: "id" }, 1] },
	{ "<": [{ var: "id" }, 10] },
	{ "<=": [{ var: "id" }, 10] },
	{ in: [{ var: "settings.theme" }, ["dark", "light"]] },
	{ in: ["urgent", { var: "tags" }] },
]

const rejectedAtTheTypeLevel: ReadonlyArray<TypedRulesLogic<Payload>> = [
	// @ts-expect-error: `+` is not an operator the SQL compilers accept
	{ "+": [{ var: "id" }, 1] },
	// @ts-expect-error: `!!` is not in the set
	{ "!!": { var: "id" } },
	// @ts-expect-error: `missing` is not in the set
	{ missing: ["id"] },
	// @ts-expect-error: `if` is not in the set
	{ if: [true, true, false] },
	// @ts-expect-error: no three-operand `<` ("between")
	{ "<": [{ var: "id" }, 1, 10] },
	// @ts-expect-error: no three-operand `<=`
	{ "<=": [1, { var: "id" }, 10] },
	// @ts-expect-error: the left side of a comparison is a field
	{ "==": ["dark", { var: "settings.theme" }] },
	// @ts-expect-error: a var path is a string, not nested logic
	{ "==": [{ var: { if: [{ var: "id" }, "settings.theme", "id"] } }, "dark"] },
	// @ts-expect-error: a bare var is an operand, not a rule
	{ var: "id" },
]

describe("the operator set", () => {
	test("is the compilers' set, exported", () => {
		expect([...Package.SUPPORTED_OPERATORS].sort()).toEqual(
			["!", "!=", "!==", "<", "<=", "==", "===", ">", ">=", "and", "in", "or", "var"].sort()
		)
		expect(Package.JsonLogicError).toBe(JsonLogicError)
		expect(Package.validateJsonLogic).toBe(validateJsonLogic)
	})

	test("every typed shape validates and compiles in both dialects", () => {
		for (const rule of accepted) {
			expect(validateJsonLogic(rule)).toBe(rule)
			expect(() => jsonLogicToPostgresWhere(rule, typeMap, "payload")).not.toThrow()
			expect(() => jsonLogicToSqliteWhere(rule, typeMap, "payload")).not.toThrow()
		}
	})

	test("every shape refused by the type is refused untyped, by validation and by both compilers", () => {
		expect(rejectedAtTheTypeLevel).toHaveLength(9)
		for (const rule of rejectedAtTheTypeLevel) {
			expect(() => validateJsonLogic(rule)).toThrow(JsonLogicError)
			const untyped = rule as JsonLogicValue
			expect(() => jsonLogicToPostgresWhere(untyped, typeMap, "payload")).toThrow(JsonLogicError)
			expect(() => jsonLogicToSqliteWhere(untyped, typeMap, "payload")).toThrow(JsonLogicError)
		}
	})

	test("a path the payload does not declare is a type error, and a compile error (validation is schema-free)", () => {
		// @ts-expect-error: 'settings.color' is not a path of the payload
		const unknownPath: TypedRulesLogic<Payload> = { "==": [{ var: "settings.color" }, "blue"] }
		// @ts-expect-error: an array field's members are not paths
		const arrayMember: TypedRulesLogic<Payload> = { "==": [{ var: "tags.length" }, 1] }
		for (const rule of [unknownPath, arrayMember]) {
			expect(validateJsonLogic(rule)).toBe(rule)
			expect(() => jsonLogicToPostgresWhere(rule, typeMap, "payload")).toThrow(JsonLogicError)
			expect(() => jsonLogicToSqliteWhere(rule, typeMap, "payload")).toThrow(JsonLogicError)
		}
	})
})

// --------------------------------------------------------------------
// Untyped input: a typed error at validation
// --------------------------------------------------------------------

describe("validateJsonLogic (untyped input)", () => {
	const refused: ReadonlyArray<readonly [string, unknown]> = [
		["an operator outside the set", { log: { var: "id" } }],
		["a custom operator", { $where: "1=1" }],
		["an unsupported operator nested in 'and'", { and: [true, { cat: ["a", "b"] }] }],
		["an unsupported operator nested in '!'", { "!": { "%": [{ var: "id" }, 2] } }],
		["an object with two operators", { "==": [{ var: "id" }, 1], ">": [{ var: "id" }, 0] }],
		["an empty object", {}],
		["a number as a rule", 1],
		["a string as a rule", "true"],
		["'and' over a non-list", { and: true }],
		["a one-operand comparison", { "==": [{ var: "id" }] }],
		["a var path with a quote", { "==": [{ var: "a'b" }, 1] }],
		["a var path that is not a string", { "==": [{ var: ["id"] }, 1] }],
		["an object as a comparison value", { "==": [{ var: "id" }, { a: 1 }] }],
		["a non-finite number", { "==": [{ var: "id" }, Number.NaN] }],
		["'in' with a nested list candidate", { in: [{ var: "id" }, [[1]]] }],
		["'in' with an object needle", { in: [{ a: 1 }, { var: "tags" }] }],
		["'in' targeting a literal", { in: ["a", "abc"] }],
	]

	test.each(refused)("refuses %s with a JsonLogicError", (_name, rule) => {
		expect(() => validateJsonLogic(rule)).toThrow(JsonLogicError)
	})

	test("names the operator it refuses", () => {
		expect(() => validateJsonLogic({ substr: ["abc", 1] })).toThrow(
			/Unsupported JSON Logic operator 'substr'/
		)
	})
})

describe("JsonLogicError", () => {
	test("extends Error, keeps its tag and the refused rule", () => {
		const rule = { "!!": true }
		let caught: unknown
		try {
			validateJsonLogic(rule)
		} catch (e) {
			caught = e
		}
		expect(caught).toBeInstanceOf(Error)
		expect(caught).toBeInstanceOf(JsonLogicError)
		const error = caught as JsonLogicError
		expect(error._tag).toBe("JsonLogicError")
		expect(error.name).toBe("JsonLogicError")
		expect(error.rule).toBe(rule)
		expect(typeof error.stack).toBe("string")
	})
})

// --------------------------------------------------------------------
// The third operand of `<` / `<=`: refused everywhere
// --------------------------------------------------------------------

describe("three-operand '<' and '<='", () => {
	const between = [
		{ "<": [{ var: "id" }, 1, 10] },
		{ "<=": [{ var: "id" }, 1, 10] },
	] as ReadonlyArray<JsonLogicValue>

	test.each(between)("%j is refused by both compilers, not half-compiled", (rule) => {
		expect(() => jsonLogicToPostgresWhere(rule, typeMap, "payload")).toThrow(/exactly two/)
		expect(() => jsonLogicToSqliteWhere(rule, typeMap, "payload")).toThrow(/exactly two/)
	})

	test.each(between)("%j fails in the evaluator, not half-evaluated", (rule) => {
		const error = Effect.runSync(Effect.flip(evaluateJsonLogic(rule, { id: 5 })))
		expect(error).toBeInstanceOf(JsonLogicError)
		expect(error.message).toMatch(/exactly two/)
	})
})

// --------------------------------------------------------------------
// The evaluator evaluates the whole set, 'in' included
// --------------------------------------------------------------------

describe("evaluateJsonLogic and 'in'", () => {
	const data = { id: 5, settings: { theme: "dark" }, tags: ["urgent", "late"] }
	const run = (rule: JsonLogicValue) => Effect.runSync(evaluateJsonLogic(rule, data))

	test("a field's value in a literal list", () => {
		expect(run({ in: [{ var: "settings.theme" }, ["dark", "light"]] })).toBe(true)
		expect(run({ in: [{ var: "settings.theme" }, ["light"]] })).toBe(false)
		expect(run({ in: [{ var: "id" }, []] })).toBe(false)
	})

	test("a literal in an array field", () => {
		expect(run({ in: ["urgent", { var: "tags" }] })).toBe(true)
		expect(run({ in: ["calm", { var: "tags" }] })).toBe(false)
	})
})
