// sql-converter.test.ts
import { execFileSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

import { Schema as S } from "effect"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { JsonLogicError } from "../evaluator.js"
import {
	compileFragment,
	introspectSchema,
	jsonLogicToPostgresWhere,
	jsonLogicToSqliteWhere,
} from "../jsonlogic-to-sql.js"

import type { FieldTypeMap, SqlFragment } from "../jsonlogic-to-sql.js"
import type { JsonLogicValue, TypedRulesLogic } from "../jsonlogic-types.js"

// --- MOCK DATA AND SCHEMAS ---

const DATE_IDENTIFIER = "Date"
const ARRAY_IDENTIFIER = "Array"

const TestSchema = S.Struct({
	id: S.Number,
	name: S.String,
	// Optional field, should resolve to boolean
	is_active: S.optional(S.Boolean),
	// Date field (requires ::TIMESTAMP casting)
	created_at: S.DateFromString.pipe(S.annotate({ identifier: DATE_IDENTIFIER })),
	// Array field (requires 'in' operator logic)
	tags: S.Array(S.String).pipe(S.annotate({ identifier: ARRAY_IDENTIFIER })),
	// Nested Object
	details: S.Struct({
		price: S.Number,
		specs: S.Struct({
			weight_kg: S.Number,
		}),
	}),
	// Union with a literal (should resolve to string)
	status: S.Literals(["new", "old"]),
})

type TestData = typeof TestSchema.Type

// Compiles a fragment for assertions below; `"pg"` numbers placeholders
// `$1, $2, ...`, matching what the real Postgres-backed call sites embed.
function toPg(fragment: SqlFragment): {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | boolean | null>
} {
	return compileFragment(fragment, "pg")
}

function toSqlite(fragment: SqlFragment): {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | boolean | null>
} {
	return compileFragment(fragment, "sqlite")
}

// The Postgres store's option: JSON keys inlined as literal SQL (see `PostgresWhereOptions`).
const LITERAL_KEYS = { literalKeys: true } as const

// --- TEST SUITE ---

describe("Schema Introspection and JSONLogic to SQL Conversion", () => {
	let typeMap: FieldTypeMap
	const COLUMN_NAME = "product_data"

	// 1. Test Schema Introspection
	test("should correctly introspect and map all field types", () => {
		typeMap = introspectSchema(TestSchema)

		expect(typeMap.get("id")).toBe("number")
		expect(typeMap.get("name")).toBe("string")
		expect(typeMap.get("is_active")).toBe("boolean")
		expect(typeMap.get("created_at")).toBe("date")
		expect(typeMap.get("tags")).toBe("array")
		expect(typeMap.get("details.price")).toBe("number")
		expect(typeMap.get("details.specs.weight_kg")).toBe("number")
		expect(typeMap.get("status")).toBe("string")
		expect(typeMap.size).toBe(8)
	})

	test("introspects an unannotated S.Array as an array (so 'in' compiles in SQL as it evaluates in memory)", () => {
		const map = introspectSchema(
			S.Struct({ xs: S.Array(S.String), mixed: S.optionalKey(S.Array(S.Union([S.String, S.Number]))) })
		)
		expect(map.get("xs")).toBe("array")
		expect(map.get("mixed")).toBe("array")
	})

	// 2. Test SQL Generation - Basic Comparison & Casting
	describe("SQL Generation: Basic Comparisons", () => {
		beforeAll(() => {
			// Ensure typeMap is set for comparison tests
			typeMap = introspectSchema(TestSchema)
		})

		test("should generate correct SQL for numeric comparison (==) with casting", () => {
			const logic: TypedRulesLogic<TestData> = {
				"==": [{ var: "details.price" }, 12.99],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`(${COLUMN_NAME}->'details'->>'price')::NUMERIC = $1`)
			expect(params).toEqual([12.99])
		})

		test("should generate correct SQL for string comparison (!=) without casting", () => {
			const logic: TypedRulesLogic<TestData> = {
				"!=": [{ var: "name" }, "Laptop"],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`${COLUMN_NAME}->>'name' != $1`)
			expect(params).toEqual(["Laptop"])
		})

		test("should generate correct SQL for boolean comparison (===) with TEXT casting", () => {
			const logic: TypedRulesLogic<TestData> = {
				"===": [{ var: "is_active" }, true],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`(${COLUMN_NAME}->>'is_active')::TEXT = $1`)
			expect(params).toEqual(["true"])
		})

		test("should compare a date as its encoded ISO string, by code point (DR-02)", () => {
			const dateStr = "2024-01-01T00:00:00Z"
			const logic: TypedRulesLogic<TestData> = {
				">=": [{ var: "created_at" }, dateStr],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`${COLUMN_NAME}->>'created_at' COLLATE "C" >= $1`)
			expect(params).toEqual([dateStr])
		})

		test("should handle deep nested paths correctly", () => {
			const logic: TypedRulesLogic<TestData> = {
				"<": [{ var: "details.specs.weight_kg" }, 100],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`(${COLUMN_NAME}->'details'->'specs'->>'weight_kg')::NUMERIC < $1`)
			expect(params).toEqual([100])
		})
	})

	describe("Postgres JSON keys: bound by default, literal under `literalKeys`", () => {
		test("by default every key is a bound parameter", () => {
			const logic: TypedRulesLogic<TestData> = { "<": [{ var: "details.price" }, 50] }
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME))
			expect(sql).toBe(`(${COLUMN_NAME}->$1->>$2)::NUMERIC < $3`)
			expect(params).toEqual(["details", "price", 50])
		})

		test("`literalKeys` inlines the keys, so an expression index can match", () => {
			const logic: TypedRulesLogic<TestData> = { "<": [{ var: "details.price" }, 50] }
			const { sql, params } = toPg(
				jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, { literalKeys: true })
			)
			expect(sql).toBe(`(${COLUMN_NAME}->'details'->>'price')::NUMERIC < $1`)
			expect(params).toEqual([50])
		})

		test("'in' containment binds the array field's key by default", () => {
			const logic: TypedRulesLogic<TestData> = { in: ["Sale", { var: "tags" }] }
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME))
			expect(sql).toBe(`(${COLUMN_NAME}->$1) @> $2::jsonb`)
			expect(params).toEqual(["tags", JSON.stringify(["Sale"])])
		})
	})

	// 3. Test SQL Generation - Logic and Array Operators
	describe("SQL Generation: Logic and Array Operators", () => {
		test('should generate correct SQL for the "in" array containment operator', () => {
			const logic: TypedRulesLogic<TestData> = {
				in: ["Sale", { var: "tags" }],
			}
			// Note: 'tags' is an array, so the path uses -> and the @> operator
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`(${COLUMN_NAME}->'tags') @> $1::jsonb`)
			expect(params).toEqual([JSON.stringify(["Sale"])])
		})

		test('should generate correct SQL for complex "and" and "or" logic', () => {
			const logic: TypedRulesLogic<TestData> = {
				and: [
					{ ">": [{ var: "id" }, 100] },
					{
						or: [{ "==": [{ var: "status" }, "new"] }, { "==": [{ var: "is_active" }, true] }],
					},
				],
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(
				`((${COLUMN_NAME}->>'id')::NUMERIC > $1 AND (${COLUMN_NAME}->>'status' = $2 OR (${COLUMN_NAME}->>'is_active')::TEXT = $3))`
			)
			expect(params).toEqual([100, "new", "true"])
		})

		test("should generate correct SQL for negation (!)", () => {
			const logic: TypedRulesLogic<TestData> = {
				"!": { "<": [{ var: "details.price" }, 50] },
			}
			const { sql, params } = toPg(jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME, LITERAL_KEYS))
			expect(sql).toBe(`NOT COALESCE(((${COLUMN_NAME}->'details'->>'price')::NUMERIC < $1), FALSE)`)
			expect(params).toEqual([50])
		})
	})

	// 4. Test Error Handling
	describe("Error Handling", () => {
		test("should throw error if field type is missing for comparison", () => {
			// Untyped: as a typed rule, the path is already a type error.
			const logic = { "==": [{ var: "nonexistent.field" }, 1] } as JsonLogicValue
			expect(() => jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME)).toThrow(
				/Type information not found for path: nonexistent.field/
			)
		})

		test('should throw error if "in" operator targets a non-array field', () => {
			const logic: TypedRulesLogic<TestData> = {
				in: ["Value", { var: "name" }],
			}
			expect(() => jsonLogicToPostgresWhere(logic, typeMap, COLUMN_NAME)).toThrow(
				/Field 'name' is not an array type for 'in' operator/
			)
		})
	})
})

// ====================================================================
// SQLite: the same operator walk, a different dialect
// ====================================================================
//
// `jsonLogicToSqliteWhere` shares its operator walk with the Postgres
// converter above (see jsonlogic-to-sql.ts); only the leaf field-access and
// literal rendering differ. These tests only cover the dialect-specific
// shape (json_extract/json_each, 1/0 booleans, no casts) — the shared
// and/or/!/error-handling behavior is already covered above.

describe("SQLite JSONLogic to SQL Conversion", () => {
	const typeMap = introspectSchema(TestSchema)
	const COLUMN_NAME = "payload"

	test("numeric comparison: json_extract, no cast", () => {
		const logic: TypedRulesLogic<TestData> = { "==": [{ var: "details.price" }, 12.99] }
		const { sql, params } = toSqlite(jsonLogicToSqliteWhere(logic, typeMap, COLUMN_NAME))
		expect(sql).toBe(`json_extract(${COLUMN_NAME}, ?) = ?`)
		expect(params).toEqual(["$.details.price", 12.99])
	})

	test("boolean comparison renders SQLite's 1/0, not text", () => {
		const logic: TypedRulesLogic<TestData> = { "===": [{ var: "is_active" }, true] }
		const { sql, params } = toSqlite(jsonLogicToSqliteWhere(logic, typeMap, COLUMN_NAME))
		expect(sql).toBe(`json_extract(${COLUMN_NAME}, ?) = ?`)
		expect(params).toEqual(["$.is_active", 1])
	})

	test('"in" array containment via EXISTS/json_each', () => {
		const logic: TypedRulesLogic<TestData> = { in: ["Sale", { var: "tags" }] }
		const { sql, params } = toSqlite(jsonLogicToSqliteWhere(logic, typeMap, COLUMN_NAME))
		expect(sql).toBe(
			`EXISTS (SELECT 1 FROM json_each(json_extract(${COLUMN_NAME}, ?)) WHERE type = 'text' AND value = ?)`
		)
		expect(params).toEqual(["$.tags", "Sale"])
	})

	test('"in" list-of-literals form (not supported by the old hand-rolled SQLite translator)', () => {
		const logic: TypedRulesLogic<TestData> = { in: [{ var: "status" }, ["new", "old"]] }
		const { sql, params } = toSqlite(jsonLogicToSqliteWhere(logic, typeMap, COLUMN_NAME))
		expect(sql).toBe(`json_extract(${COLUMN_NAME}, ?) IN (?, ?)`)
		expect(params).toEqual(["$.status", "new", "old"])
	})

	test("and/or/! share the same walk as Postgres", () => {
		const logic: TypedRulesLogic<TestData> = {
			and: [{ ">": [{ var: "id" }, 100] }, { "!": { "==": [{ var: "status" }, "old"] } }],
		}
		const { sql, params } = toSqlite(jsonLogicToSqliteWhere(logic, typeMap, COLUMN_NAME))
		expect(sql).toBe(
			`(json_extract(${COLUMN_NAME}, ?) > ? AND NOT COALESCE((json_extract(${COLUMN_NAME}, ?) = ?), FALSE))`
		)
		expect(params).toEqual(["$.id", 100, "$.status", "old"])
	})
})

// ====================================================================
// SQL INJECTION HARDENING
// ====================================================================
//
// `jsonLogicToPostgresWhere`/`jsonLogicToSqliteWhere` return a `Fragment` of
// SQL text and bound parameters, never raw text with attacker-controlled
// content spliced in. The check below is therefore structural, not a
// re-parse of the output: a malicious field path is rejected outright, and
// a malicious literal value's text appears in the compiled `params` array
// and nowhere in the compiled `sql` text.

describe.each([
	{ name: "Postgres" as const, dialect: "pg" as const, convert: jsonLogicToPostgresWhere },
	{ name: "SQLite" as const, dialect: "sqlite" as const, convert: jsonLogicToSqliteWhere },
])("SQL Injection Hardening ($name)", ({ dialect, convert }) => {
	let typeMap: FieldTypeMap

	beforeAll(() => {
		typeMap = introspectSchema(TestSchema)
	})

	const COLUMN_NAME = "payload"

	function compile(logic: unknown): {
		readonly sql: string
		readonly params: ReadonlyArray<string | number | boolean | null>
	} {
		return compileFragment(convert(logic as JsonLogicValue, typeMap, COLUMN_NAME), dialect)
	}

	// --- Malicious field paths (var references) ----------------------
	//
	// None of these are declared on TestSchema, and several would corrupt
	// the SQL outright if ever interpolated unescaped — both reasons they
	// must be rejected before rendering.
	const maliciousPaths = [
		"payload'||(select 1)||'",
		`a"b`,
		"'; DROP TABLE events; --",
		"name'; DROP TABLE events; --",
		"a.b'",
		"a; DROP TABLE x",
		"tags.0'); DROP TABLE events; --",
	]

	describe.each(maliciousPaths)("malicious field path %j", (path) => {
		test("rejected as the left side of a comparison", () => {
			const logic = { "==": [{ var: path }, "x"] } as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})

		test("rejected as the right side of a field-to-field comparison", () => {
			const logic = { "==": [{ var: "name" }, { var: path }] } as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})

		test("rejected inside 'and'", () => {
			const logic = {
				and: [{ "==": [{ var: "id" }, 1] }, { "==": [{ var: path }, "x"] }],
			} as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})

		test("rejected inside 'or'", () => {
			const logic = {
				or: [{ "==": [{ var: "id" }, 1] }, { "==": [{ var: path }, "x"] }],
			} as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})

		test("rejected as the scalar field in 'in' form ({var}, [...])", () => {
			const logic = { in: [{ var: path }, ["a", "b"]] } as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})

		test("rejected as the array field in 'in' form (value, {var})", () => {
			const logic = { in: ["a", { var: path }] } as JsonLogicValue
			expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
		})
	})

	// --- Malicious literal values --------------------------------------
	const maliciousValues = [
		"x' OR '1'='1",
		"'; DROP TABLE events; --",
		"\\' OR 1=1 --", // backslash immediately before a quote
		"＇ OR ’1’=’1", // fullwidth/typographic quote look-alikes, not ASCII '
		'a"b', // double quote
	]

	describe.each(maliciousValues)("malicious literal value %j", (payload) => {
		test("'==' comparison: bound as a parameter, never in the SQL text", () => {
			const logic: TypedRulesLogic<TestData> = { "==": [{ var: "name" }, payload] }
			const { sql, params } = compile(logic)
			expect(sql.includes(payload)).toBe(false)
			expect(params).toContain(payload)
		})

		test("nested inside 'and'/'or': bound as a parameter, never in the SQL text", () => {
			const logic: TypedRulesLogic<TestData> = {
				and: [
					{ "==": [{ var: "id" }, 1] },
					{ or: [{ "==": [{ var: "name" }, payload] }, { "==": [{ var: "status" }, "new"] }] },
				],
			}
			const { sql, params } = compile(logic)
			expect(sql.includes(payload)).toBe(false)
			expect(params).toContain(payload)
		})

		test("'in' form ({var}, [...]): bound as a parameter, never in the SQL text", () => {
			const logic: TypedRulesLogic<TestData> = { in: [{ var: "name" }, [payload, "other"]] }
			const { sql, params } = compile(logic)
			expect(sql.includes(payload)).toBe(false)
			expect(params).toContain(payload)
		})

		test("'in' form (value, {var}) containment: bound as a parameter, never in the SQL text", () => {
			const logic: TypedRulesLogic<TestData> = { in: [payload, { var: "tags" }] }
			const { sql, params } = compile(logic)
			expect(sql.includes(payload)).toBe(false)
			// Postgres binds the needle as a JSON-encoded array text cast to
			// jsonb; SQLite binds it as the bare scalar compared by json_each.
			expect(
				params.some((p) => typeof p === "string" && p === payload) ||
					params.some((p) => typeof p === "string" && p === JSON.stringify([payload]))
			).toBe(true)
		})
	})

	test("NUL byte in a string value is rejected, not interpolated", () => {
		const logic = { "==": [{ var: "name" }, "a\u0000b"] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("NUL byte in an 'in' containment needle is rejected", () => {
		const logic = { in: ["a\u0000b", { var: "tags" }] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("non-finite numbers (Infinity) are rejected, not stringified", () => {
		// Infinity can't come from JSON.parse, but the wire payload is decoded
		// with Schema.Unknown before it ever reaches this function, so a
		// same-process caller handing it a non-finite number is exactly the
		// boundary this guards.
		const logic = { "==": [{ var: "id" }, Number.POSITIVE_INFINITY] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("non-finite numbers (NaN) are rejected, not stringified", () => {
		const logic = { "==": [{ var: "id" }, Number.NaN] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("a nested object as a comparison value is rejected, not stringified", () => {
		const logic = { "==": [{ var: "name" }, { malicious: "payload" }] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("an array as an 'in' candidate-list element is rejected, not stringified", () => {
		const logic = { in: [{ var: "name" }, [["nested", "array"], "other"]] } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})

	test("an unsupported operator is still rejected", () => {
		const logic = { $where: "1=1" } as JsonLogicValue
		expect(() => convert(logic, typeMap, COLUMN_NAME)).toThrow(JsonLogicError)
	})
})

// ====================================================================
// SQLITE ROUND-TRIP: run the generated WHERE against a real SQLite db
// ====================================================================
//
// `node:sqlite` is a Node builtin (stable since Node 22.5) — no new
// dependency. Binds params with the driver's own `?` positional binding,
// proving the compiled (sql, params) pair both parses and executes
// correctly, and that an injection needle matches only the row literally
// equal to it.

describe("SQLite round-trip: injection payloads", () => {
	let db: DatabaseSync
	let typeMap: FieldTypeMap

	beforeAll(() => {
		typeMap = introspectSchema(TestSchema)
		db = new DatabaseSync(":memory:")
		db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`)
	})

	afterAll(() => {
		db.close()
	})

	function insertRow(value: unknown): void {
		db.prepare(`INSERT INTO events (payload) VALUES (?)`).run(JSON.stringify(value))
	}

	function isRecord(value: unknown): value is Record<string, unknown> {
		return typeof value === "object" && value !== null
	}

	function rowId(row: unknown): number {
		if (!isRecord(row) || typeof row["id"] !== "number") {
			throw new Error("Expected a row with a numeric id")
		}
		return row["id"]
	}

	// `node:sqlite` binds `string | number | bigint | null | Uint8Array`;
	// this translator's params are always `string | number | boolean | null`
	// (see `requirePrimitiveBind`), and SQLite JSON booleans are already
	// rendered as 0/1 by `sqliteLiteralValue`, so a bare boolean parameter
	// never actually occurs — this mapping exists only to satisfy that
	// narrower binding type without a cast.
	function toSqliteBinding(value: string | number | boolean | null): string | number | null {
		return typeof value === "boolean" ? (value ? 1 : 0) : value
	}

	function matchingIds(fragment: SqlFragment): ReadonlyArray<number> {
		const { sql, params } = toSqlite(fragment)
		return db
			.prepare(`SELECT id FROM events WHERE ${sql} ORDER BY id`)
			.all(...params.map(toSqliteBinding))
			.map(rowId)
	}

	const injectionPayloads = [
		"x' OR '1'='1",
		"'; DROP TABLE events; --",
		"\\' OR 1=1 --",
		"＇ OR ’1’=’1",
		"payload'||(select 1)||'",
	]

	describe.each(injectionPayloads)("needle %j", (payload) => {
		test("'==' comparison matches only the row literally equal to it", () => {
			db.exec("DELETE FROM events")
			insertRow({ name: payload }) // id 1: should match
			insertRow({ name: "unrelated value" }) // id 2: must not match
			insertRow({ name: `${payload} ` }) // id 3: near-miss, must not match

			const logic: TypedRulesLogic<TestData> = { "==": [{ var: "name" }, payload] }
			expect(matchingIds(jsonLogicToSqliteWhere(logic, typeMap, "payload"))).toEqual([1])
		})

		test("'in' containment matches only the row whose array literally contains it", () => {
			db.exec("DELETE FROM events")
			insertRow({ tags: [payload] }) // id 1: should match
			insertRow({ tags: ["unrelated"] }) // id 2: must not match
			insertRow({ tags: [`${payload}x`] }) // id 3: near-miss, must not match

			const logic: TypedRulesLogic<TestData> = { in: [payload, { var: "tags" }] }
			expect(matchingIds(jsonLogicToSqliteWhere(logic, typeMap, "payload"))).toEqual([1])
		})
	})

	test("a DROP-TABLE payload never executes: the table survives the query", () => {
		db.exec("DELETE FROM events")
		const payload = "'; DROP TABLE events; --"
		insertRow({ name: payload })

		const logic: TypedRulesLogic<TestData> = { "==": [{ var: "name" }, payload] }
		expect(matchingIds(jsonLogicToSqliteWhere(logic, typeMap, "payload"))).toEqual([1])

		const allRows = db.prepare("SELECT id FROM events").all()
		expect(allRows).toHaveLength(1)
	})
})

// ====================================================================
// POSTGRES ROUND-TRIP: run the generated WHERE against a real database
// ====================================================================
//
// Proves the compiled (sql, params) pair both parses and executes the way
// we expect against real Postgres — an injection payload matches only the
// row whose JSON value is literally equal to it, nothing more and nothing
// less. Uses only the local dev Postgres started by this repo's
// docker-compose (db-primary, localhost:5432) — never a remote or
// production database. Skips itself if that container isn't reachable, so
// it doesn't fail CI environments without docker.
//
// psql's own CLI doesn't speak the extended (bind-parameter) protocol in a
// single `-c` invocation, so this uses its `-v name=value` / `:'name'`
// variable substitution instead: psql itself does the quoting for `:'name'`
// (doubling embedded `'`, honoring standard_conforming_strings), exactly the
// job a real driver's parameter binding would do. The values passed via
// `-v` are literal argv entries (no shell involved), so this never
// concatenates attacker-controlled text into a SQL string itself — unlike
// the `dollarQuotedJson`/`insertRow` helpers below, which build *test
// fixture* INSERTs and are deliberately not part of what's under test.

const PG_CONTAINER = "routelab-monorepo-db-primary-1"
const PG_DATABASE = "routelab"
const PG_TEST_TABLE = "_json_logic_effect_injection_rt_test"

// `:'name'` variable interpolation only happens when psql reads SQL from
// its normal query buffer (stdin or a script) — a bare `-c "...:'name'..."`
// does not interpolate at all (it errors on the literal `:`), confirmed
// against this repo's local Postgres. So the SQL text is always fed over
// stdin here, never via `-c`.
function runPsql(sql: string, extraArgs: ReadonlyArray<string> = []): string {
	return execFileSync(
		"docker",
		[
			"exec",
			"-i",
			PG_CONTAINER,
			"psql",
			"-U",
			"postgres",
			"-d",
			PG_DATABASE,
			"-v",
			"ON_ERROR_STOP=1",
			"-t",
			"-A",
			...extraArgs,
		],
		{ encoding: "utf8", input: sql, stdio: ["pipe", "pipe", "pipe"] }
	)
}

function isPgAvailable(): boolean {
	try {
		runPsql("SELECT 1")
		return true
	} catch {
		return false
	}
}

// Dollar-quoting lets the *test setup* embed arbitrary JSON text as a
// Postgres string literal without hand-escaping it — this is test
// plumbing for inserting fixture rows, not a stand-in for the production
// escaping under test (that's the compiled fragment's own parameter
// binding, exercised below only through its normal, public call shape).
function dollarQuotedJson(value: unknown): string {
	const tag = "$pgtest$"
	const json = JSON.stringify(value)
	if (json.includes(tag)) {
		throw new Error("Test fixture value collides with the dollar-quote tag; pick another tag.")
	}
	return `${tag}${json}${tag}`
}

function insertRow(value: unknown): void {
	runPsql(`INSERT INTO ${PG_TEST_TABLE} (payload) VALUES (${dollarQuotedJson(value)}::jsonb)`)
}

// Rewrites `$1, $2, ...` to psql's own `:'p1', :'p2', ...` variable syntax
// and supplies each value via `-v pN=value` (a plain argv entry).
function matchingIds(fragment: SqlFragment): ReadonlyArray<string> {
	const { sql, params } = compileFragment(fragment, "pg")
	const substituted = sql.replace(/\$(\d+)/g, (_match, n: string) => `:'p${n}'`)
	const varArgs = params.flatMap((value, i) => ["-v", `p${i + 1}=${String(value)}`])
	const output = runPsql(
		`SELECT id FROM ${PG_TEST_TABLE} WHERE ${substituted} ORDER BY id`,
		varArgs
	)
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
}

const pgAvailable = isPgAvailable()

describe.skipIf(!pgAvailable)("Postgres round-trip: injection payloads", () => {
	let typeMap: FieldTypeMap

	beforeAll(() => {
		typeMap = introspectSchema(TestSchema)
		runPsql(`DROP TABLE IF EXISTS ${PG_TEST_TABLE}`)
		runPsql(`CREATE TABLE ${PG_TEST_TABLE} (id SERIAL PRIMARY KEY, payload JSONB NOT NULL)`)
	})

	afterAll(() => {
		runPsql(`DROP TABLE IF EXISTS ${PG_TEST_TABLE}`)
	})

	const injectionPayloads = [
		"x' OR '1'='1",
		"'; DROP TABLE events; --",
		"\\' OR 1=1 --",
		"＇ OR ’1’=’1",
		"payload'||(select 1)||'",
	]

	describe.each(injectionPayloads)("needle %j", (payload) => {
		test("'==' comparison matches only the row literally equal to it", () => {
			runPsql(`TRUNCATE ${PG_TEST_TABLE} RESTART IDENTITY`)
			insertRow({ name: payload }) // id 1: should match
			insertRow({ name: "unrelated value" }) // id 2: must not match
			insertRow({ name: `${payload} ` }) // id 3: near-miss, must not match

			const logic: TypedRulesLogic<TestData> = { "==": [{ var: "name" }, payload] }
			const fragment = jsonLogicToPostgresWhere(logic, typeMap, "payload")
			expect(matchingIds(fragment)).toEqual(["1"])
		})

		test("'in' jsonb containment matches only the row whose array literally contains it", () => {
			runPsql(`TRUNCATE ${PG_TEST_TABLE} RESTART IDENTITY`)
			insertRow({ tags: [payload] }) // id 1: should match
			insertRow({ tags: ["unrelated"] }) // id 2: must not match
			insertRow({ tags: [`${payload}x`] }) // id 3: near-miss, must not match

			const logic: TypedRulesLogic<TestData> = { in: [payload, { var: "tags" }] }
			const fragment = jsonLogicToPostgresWhere(logic, typeMap, "payload")
			expect(matchingIds(fragment)).toEqual(["1"])
		})
	})

	test("a DROP-TABLE payload never executes: the scratch table survives the query", () => {
		runPsql(`TRUNCATE ${PG_TEST_TABLE} RESTART IDENTITY`)
		const payload = "'; DROP TABLE events; --"
		insertRow({ name: payload })

		const logic: TypedRulesLogic<TestData> = { "==": [{ var: "name" }, payload] }
		const fragment = jsonLogicToPostgresWhere(logic, typeMap, "payload")
		expect(matchingIds(fragment)).toEqual(["1"])

		// The table this hotfix protects is still there and still has exactly
		// the one row we inserted — nothing was dropped or multiplied.
		const allIds = runPsql(`SELECT id FROM ${PG_TEST_TABLE}`)
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
		expect(allIds).toEqual(["1"])
	})
})
