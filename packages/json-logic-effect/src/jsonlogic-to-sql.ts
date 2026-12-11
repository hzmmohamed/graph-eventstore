import { SchemaAST as AST } from "effect"
import * as Stmt from "effect/sql/Statement"

import { JsonLogicError } from "./errors.js"
import { isOperation, isSafePath, validateJsonLogic } from "./operators.js"

import type { JsonLogicOperation, JsonLogicValue, TypedRulesLogic } from "./jsonlogic-types.js"
import type { Schema as S } from "effect"

// ====================================================================
// SECTION 1: Type Definitions and Schema Utilities
// ====================================================================

/**
 * Maps the Effect Schema AST kind to a simple SQL-relevant type.
 */
export type FieldType = "string" | "number" | "boolean" | "date" | "array"

/**
 * Maps a field path (e.g., 'details.price') to its derived simple type.
 */
export type FieldTypeMap = Map<string, FieldType>

/**
 * A SQL fragment made of low-level segments (`effect/sql/Statement`): raw
 * SQL text and bound parameters, interleaved. It carries no fixed
 * placeholder numbering — that's assigned once, by whichever dialect
 * compiler finally renders it (either a live `SqlClient`'s own `sql`
 * template, by direct interpolation, or `compileFragment` below), so
 * composing fragments together (via `sql.and`, `sql`-template
 * interpolation, or `compileFragment`'s own joining) never requires manual
 * renumbering.
 */
export type SqlFragment = Stmt.Fragment

const DATE_IDENTIFIER = "Date"
const ARRAY_IDENTIFIER = "Array"

/**
 * The encoded side of a node that carries an encoding, or `undefined`.
 *
 * In v3 a transformation was its own outermost AST node (`Transformation`) and
 * the walker read its `from` (encoded) side. In v4 the node is the decoded
 * type and its encoding links hang off `ast.encoding`; reading the encoded
 * side first keeps the v3 answers (an ISO-string date field is "string").
 */
function encodedSide(ast: AST.AST): AST.AST | undefined {
	if (ast.encoding === undefined) return undefined
	const encoded = AST.toEncoded(ast)
	return encoded === ast ? undefined : encoded
}

/**
 * * @param ast The AST node to check.
 * @returns The simple FieldType, or null if it's a complex structure (like an object) or an unsupported type.
 */
function getBaseType(ast: AST.AST): FieldType | null {
	// 0. The identifier annotation is the authoritative signal for Date/Array:
	// it survives regardless of how the node is wrapped (checks and encodings
	// hang off the node itself in v4, e.g. S.DateFromString is the Date
	// declaration with an encoding link to a plain string).
	const ownIdentifier = AST.resolveIdentifier(ast) ?? ""
	if (ownIdentifier === DATE_IDENTIFIER) return "date"
	if (ownIdentifier === ARRAY_IDENTIFIER) return "array"

	// 1. Transformations (I -> A): the encoded side decides the structure.
	const encoded = encodedSide(ast)
	if (encoded !== undefined) return getBaseType(encoded)

	// 2. Check for basic keywords
	if (AST.isString(ast)) return "string"
	if (AST.isNumber(ast)) return "number"
	if (AST.isBoolean(ast)) return "boolean"

	// 3. Check for specialized types (like Date or Array) often represented as Declarations
	// (v3 unwrapped a Refinement to its base; v4 checks hang off the node itself.)

	// Handle Declarations (often used for Date, Array, custom types)
	if (AST.isDeclaration(ast)) {
		// (Date and Array identifiers were answered at step 0.)
		// Check if it's a Declaration wrapping a known type: check the first type parameter if available.
		if (ast.typeParameters.length > 0) {
			const baseType = getBaseType(ast.typeParameters[0])
			if (baseType === "number") {
				// Example: A declaration wrapping a number might be treated as a number
				return "number"
			}
		}
	}

	// Arrays and tuples (`S.Array(T)` is no elements and one rest type): a
	// JSON array either way, which `in` can search.
	if (AST.isArrays(ast)) {
		return "array"
	}

	// Handle Literals (e.g., S.literal('a'))
	if (AST.isLiteral(ast)) {
		const literalValue = ast.literal
		if (typeof literalValue === "string") return "string"
		if (typeof literalValue === "number") return "number"
		if (typeof literalValue === "boolean") return "boolean"
		// Ignore null, bigint, symbol for path mapping
		return null
	}

	// Handle Unions (e.g., S.union(S.string, S.number)) - too complex to be a single type, usually handled by caller
	if (AST.isUnion(ast)) {
		// We only care if the union is of a single primitive type and undefined/null (optional)
		const nonNullables = ast.types.filter(
			(type) =>
				!AST.isLiteral(type) ||
				(AST.isLiteral(type) && type.literal !== null && !AST.isUndefined(type))
		)

		if (nonNullables.length === 1) {
			return getBaseType(nonNullables[0])
		}

		// If it's a union of primitives (e.g., string | number), we usually treat it as string in SQL context or ignore.
		return null
	}

	return null // Must be an object, array, or unsupported type
}

/**
 * Recursively traverses the Effect Schema AST to find all field paths and their corresponding simple types.
 * @param ast The root AST of the Effect Schema.
 * @param currentPath The path built up so far (dot-separated).
 * @param map The map to store the results.
 */
function traverseAST(ast: AST.AST, currentPath: string, map: FieldTypeMap): void {
	const baseType = getBaseType(ast)

	// 1. Check if the current AST node resolves to a primitive type
	if (baseType !== null) {
		if (currentPath) {
			map.set(currentPath, baseType)
		}
		return
	}

	// 2. Handle Object/Literal Structures (where recursion happens)

	// Handle Transformations (e.g., S.typeLiteral.pipe(S.attach)): recurse on the encoded side
	const encoded = encodedSide(ast)
	if (encoded !== undefined) {
		traverseAST(encoded, currentPath, map)
		return
	}

	// Handle TypeLiteral (S.struct, S.typeLiteral)
	if (AST.isObjects(ast)) {
		// Recurse through property signatures
		for (const ps of ast.propertySignatures) {
			// Property name can be a string or symbol. We only care about string keys for JSONB paths.
			if (typeof ps.name === "string") {
				const newPath = currentPath ? `${currentPath}.${ps.name}` : ps.name
				traverseAST(ps.type, newPath, map)
			}
		}

		// Handle index signatures (if necessary, though they rarely appear in typical TData structures)
		// (Skipping index signatures for simplicity, as they don't produce clear dot paths)

		return
	}

	// Handle Suspended types (e.g., recursive schemas)
	if (AST.isSuspend(ast)) {
		// Recurse into the suspended function's result
		traverseAST(ast.thunk(), currentPath, map)
		return
	}

	// Handle Unions (e.g., S.struct({a: S.string | S.number})) - only if they contain other structure types
	if (AST.isUnion(ast)) {
		// If a union contains a TypeLiteral, we traverse into it.
		// This is complex, but necessary for structures like S.extend(StructA, StructB)
		for (const type of ast.types) {
			traverseAST(type, currentPath, map)
		}
		return
	}
}

/**
 * Implements the required introspection logic.
 * Takes the Effect Schema and generates the field path-to-type map.
 *
 * Accepts `S.Top` — the structural "any schema" view — rather than a
 * concrete `S.Struct<S.Struct.Fields>`: the function only ever reads
 * `schema.ast`, so a `S.Struct`-typed parameter was narrower than what the
 * implementation actually supports (every schema carries an `.ast`,
 * including classes, `StructWithRest`, and transformed/encoded structs).
 * @param schema The Effect Schema object.
 * @returns A Map containing all dot-separated paths and their simple FieldType.
 */
export function introspectSchema(schema: S.Top): FieldTypeMap {
	const ast = schema.ast
	const map: FieldTypeMap = new Map()
	traverseAST(ast, "", map)
	return map
}

// ====================================================================
// SECTION 2: Core SQL Generation Utilities
// ====================================================================

// Comparison operator mapping
const SQL_OP_MAP: Record<string, string> = {
	"==": "=",
	"!=": "!=",
	">": ">",
	">=": ">=",
	"<": "<",
	"<=": "<=",
	"===": "=", // Treated as '=' in SQL for JSONB text extraction comparison
	"!==": "!=", // Treated as '!=' in SQL
}

// A path segment feeds a JSON key access (Postgres `->`/`->>`, SQLite
// `json_extract`'s `$.path`). Every segment is bound as a SQL parameter
// (except Postgres keys under the `literalKeys` option, below), but the
// allowlist (`isSafePath`, operators.ts: `[A-Za-z_][A-Za-z0-9_]*` or digits)
// stays as an independent second layer, and the schema-membership check
// rejects an unknown path regardless of how safely it would render.

/**
 * Validates a `{ var: "..." }` field path *before* it is ever used to build
 * SQL, in two independent layers:
 *   1. Every dot-separated segment must pass `isSafePath` (operators.ts).
 *   2. The path as a whole must be one the payload schema declares
 *      (`introspectSchema`'s map) — checked for every path a rule mentions,
 *      not just the left-hand operand of a comparison (a field-to-field
 *      comparison's right-hand path, and the scalar field in
 *      `in: [{var}, [...]]` form, must be checked too).
 * Returns the field's simple type so callers that need it (casting,
 * array-ness) don't have to look it up twice.
 */
function requireKnownFieldPath(
	path: string,
	typeMap: FieldTypeMap,
	rule: JsonLogicOperation
): FieldType {
	if (!isSafePath(path)) {
		throw new JsonLogicError(`Invalid field path "${path}".`, rule)
	}
	const fieldType = typeMap.get(path)
	if (fieldType === undefined) {
		throw new JsonLogicError(`Type information not found for path: ${path}`, rule)
	}
	return fieldType
}

/**
 * A literal value is only ever a JSON primitive here — an object or a
 * nested array is never a valid comparison/containment operand, so callers
 * reject them with a typed error rather than silently stringifying them.
 */
function isPrimitiveLiteral(value: JsonLogicValue): value is string | number | boolean | null {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true
	return typeof value === "number" && Number.isFinite(value)
}

function requireNoNulByte(value: string, rule: JsonLogicOperation): void {
	if (value.includes("\u0000")) {
		throw new JsonLogicError("String values must not contain a NUL byte.", rule)
	}
}

function requireFiniteNumber(value: number, rule: JsonLogicOperation): void {
	if (!Number.isFinite(value)) {
		throw new JsonLogicError(`Value ${value} is not a finite number.`, rule)
	}
}

// --- Fragment-building primitives --------------------------------------
//
// Every *value* below — every literal and every `in` list element — becomes
// a bound `Stmt.parameter`, never text spliced into the SQL string, and so
// does every JSON path key by default. The one exception is an option the
// Postgres store passes (`literalKeys`, since 2026-11-09, chained lineage
// filters §2): it inlines each key as literal SQL text so a partial
// expression index on one payload field (`(payload->>'authSystemId')`) can
// match the query — a bound parameter is a `Param` node, which Postgres
// never matches against a `Const` in an index's definition. This is safe
// only because `pgFieldAccess` is reached solely through
// `requireKnownFieldPath`, which checks every segment against the safe-path
// allowlist (`[A-Za-z_][A-Za-z0-9_]*` or digits only — no quote or operator
// character) *and* schema membership before any SQL is built; the
// quote-doubling in `pgFieldAccess` is defence in depth, not reliance on it.
// SQLite's `json_extract` keeps the whole path as one bound parameter
// (`sqliteFieldAccess`): nothing there depends on expression-index matching.
// Every other text this module ever emits as `Stmt.literal` is its own
// fixed SQL syntax (operators, parens, `json_extract(`, `::NUMERIC`, ...),
// never anything derived from the rule's payload.

function lit(text: string): Stmt.Fragment {
	return Stmt.fragment([Stmt.literal(text)])
}

function param(value: string | number | boolean | null): Stmt.Fragment {
	return Stmt.fragment([Stmt.parameter(value)])
}

function concatFragments(fragments: ReadonlyArray<Stmt.Fragment>): Stmt.Fragment {
	return Stmt.fragment(fragments.flatMap((f) => f.segments))
}

function joinFragments(fragments: ReadonlyArray<Stmt.Fragment>, separator: string): Stmt.Fragment {
	return (
		fragments.reduce<Stmt.Fragment | undefined>(
			(acc, f) => (acc === undefined ? f : concatFragments([acc, lit(separator), f])),
			undefined
		) ?? lit("")
	)
}

const TRUE_FRAGMENT = lit("TRUE")
const FALSE_FRAGMENT = lit("FALSE")

/**
 * Recognizes the TRUE/FALSE constant fragments produced by `lit`, so the
 * `and`/`or` absorbing-element logic below can short-circuit without ever
 * stringifying a fragment.
 */
function constFragmentName(f: Stmt.Fragment): "TRUE" | "FALSE" | undefined {
	const [only] = f.segments
	if (f.segments.length === 1 && only._tag === "Literal" && only.params === undefined) {
		if (only.value === "TRUE") return "TRUE"
		if (only.value === "FALSE") return "FALSE"
	}
	return undefined
}

// ====================================================================
// SECTION 3: Dialect-specific leaf rendering
// ====================================================================
//
// The operator walk (Section 4) is shared between Postgres and SQLite; only
// how a field access, a cast-free field reference, an `in`-list field/value,
// and array containment render to SQL differs per dialect.

interface DialectOps {
	/** Casted field access for the left side of a comparison. */
	readonly comparisonField: (
		path: ReadonlyArray<string>,
		columnName: string,
		fieldType: FieldType
	) => Stmt.Fragment
	/** Cast-free field access, for a field-to-field comparison's right side and the `in`-list field. */
	readonly fieldRefValue: (path: ReadonlyArray<string>, columnName: string) => Stmt.Fragment
	/** A literal comparison/`in`-list value, rendered per the field's dialect-native representation. */
	readonly literalValue: (
		value: string | number | boolean | null,
		rule: JsonLogicOperation
	) => Stmt.Fragment
	/**
	 * Text after a string field in an ordering comparison, so strings order
	 * by code point in every engine (DR-02): Postgres' `COLLATE "C"`;
	 * nothing in SQLite, whose default BINARY collation already does.
	 */
	readonly stringOrdering: string
	/** `needle IN array field` containment check (a non-null needle). */
	readonly containment: (
		path: ReadonlyArray<string>,
		columnName: string,
		needle: string | number | boolean,
		rule: JsonLogicOperation
	) => Stmt.Fragment
}

// --- Postgres ------------------------------------------------------------

function pgFieldAccess(
	path: ReadonlyArray<string>,
	columnName: string,
	finalAsText: boolean,
	literalKeys: boolean
): Stmt.Fragment {
	const pieces: Array<Stmt.Fragment> = [lit(columnName)]
	path.forEach((segment, i) => {
		const arrow = i === path.length - 1 && finalAsText ? "->>" : "->"
		if (!literalKeys) {
			pieces.push(lit(arrow), param(segment))
			return
		}
		// `literalKeys`: the key is inlined as literal SQL text, not bound as
		// a parameter (chained lineage filters §2 step "a small index",
		// 2026-11-09): a bound parameter is a Postgres `Param` node, which
		// never matches a `Const` in an expression index's definition
		// (`(payload->>'…')`), so a partial index on one payload field is
		// never used while the key is parameterized. This is safe only because
		// the segment reached here already passed `requireKnownFieldPath`
		// (`[A-Za-z_][A-Za-z0-9_]*` or digits only — no quote, no operator
		// character is possible), checked independently of schema membership.
		// The quote-doubling below is defence in depth, not a reliance on it.
		pieces.push(lit(`${arrow}'${segment.replace(/'/g, "''")}'`))
	})
	return concatFragments(pieces)
}

function pgLiteralValue(
	value: string | number | boolean | null,
	rule: JsonLogicOperation
): Stmt.Fragment {
	if (value === null) return lit("NULL")
	if (typeof value === "string") {
		requireNoNulByte(value, rule)
		return param(value)
	}
	if (typeof value === "boolean") return param(value ? "true" : "false")
	requireFiniteNumber(value, rule)
	return param(value)
}

const postgresOps = (literalKeys: boolean): DialectOps => ({
	comparisonField(path, columnName, fieldType) {
		const raw = pgFieldAccess(path, columnName, true, literalKeys)
		switch (fieldType) {
			case "number":
				return concatFragments([lit("("), raw, lit(")::NUMERIC")])
			// A date compares as its encoded ISO string (DR-02), like any string.
			case "boolean":
				return concatFragments([lit("("), raw, lit(")::TEXT")])
			default:
				return raw
		}
	},
	fieldRefValue(path, columnName) {
		return pgFieldAccess(path, columnName, true, literalKeys)
	},
	literalValue: pgLiteralValue,
	stringOrdering: ' COLLATE "C"',
	containment(path, columnName, needle, rule) {
		if (typeof needle === "string") requireNoNulByte(needle, rule)
		const arrayAccess = pgFieldAccess(path, columnName, false, literalKeys)
		const needleJson = JSON.stringify([needle])
		return concatFragments([lit("("), arrayAccess, lit(") @> "), param(needleJson), lit("::jsonb")])
	},
})

// --- SQLite ---------------------------------------------------------------
//
// SQLite's JSON functions are dynamically typed (json_extract already
// returns an integer/real/text value of the right native type), so unlike
// Postgres there is no per-type cast — only the literal representation of a
// JSON boolean (SQLite has none; it's stored as the integer 1/0) differs
// from Postgres' text 'true'/'false'.

function sqliteFieldAccess(path: ReadonlyArray<string>, columnName: string): Stmt.Fragment {
	const jsonPath = `$.${path.join(".")}`
	return concatFragments([lit(`json_extract(${columnName}, `), param(jsonPath), lit(")")])
}

function sqliteLiteralValue(
	value: string | number | boolean | null,
	rule: JsonLogicOperation
): Stmt.Fragment {
	if (value === null) return lit("NULL")
	if (typeof value === "string") {
		requireNoNulByte(value, rule)
		return param(value)
	}
	if (typeof value === "boolean") return param(value ? 1 : 0)
	requireFiniteNumber(value, rule)
	return param(value)
}

const sqliteOps: DialectOps = {
	comparisonField(path, columnName, _fieldType) {
		return sqliteFieldAccess(path, columnName)
	},
	fieldRefValue(path, columnName) {
		return sqliteFieldAccess(path, columnName)
	},
	literalValue: sqliteLiteralValue,
	stringOrdering: "",
	containment(path, columnName, needle, rule) {
		const pathFragment = sqliteFieldAccess(path, columnName)
		// `json_each` reports a JSON boolean as the integer 1/0: the element's
		// `type` keeps `true` from matching the number 1 (no coercion, DR-02).
		const condition =
			typeof needle === "boolean"
				? lit(needle ? "type = 'true'" : "type = 'false'")
				: concatFragments([
						lit(typeof needle === "string" ? "type = 'text'" : "type IN ('integer', 'real')"),
						lit(" AND value = "),
						sqliteLiteralValue(needle, rule),
					])
		return concatFragments([
			lit("EXISTS (SELECT 1 FROM json_each("),
			pathFragment,
			lit(") WHERE "),
			condition,
			lit(")"),
		])
	},
}

// ====================================================================
// SECTION 4: The Main Converter Function (shared operator walk)
// ====================================================================

// --- The predicate semantics (DR-02) -------------------------------------
//
// The rules are stated once, in `evaluator.ts` (the in-memory engine); here
// is how each is rendered:
//
// - missing equals null: `->>`/`json_extract` give SQL NULL for both;
// - a comparison with null never matches: a `null` literal renders FALSE,
//   and a NULL field makes the comparison unknown, which is "no match" in a
//   WHERE clause and is collapsed to FALSE under `!`
//   (`NOT COALESCE(…, FALSE)`), so negation agrees with the in-memory
//   engine;
// - no coercion: the schema gives each field's type, so a comparison of
//   different types is decided here (`==` FALSE, `!=` "both sides are
//   present", orderings FALSE), never left to the database's own rules;
// - dates are strings; strings order by code point (`stringOrdering`).

/** What a comparison compares: a scalar type, or something no scalar equals. */
type ValueKind = "string" | "number" | "boolean" | "other"

function fieldKind(fieldType: FieldType): ValueKind {
	switch (fieldType) {
		case "string":
		case "date":
			return "string"
		case "number":
			return "number"
		case "boolean":
			return "boolean"
		default:
			return "other"
	}
}

function literalKind(value: string | number | boolean): ValueKind {
	return typeof value === "string" ? "string" : typeof value === "number" ? "number" : "boolean"
}

const ORDERING_OPERATORS: ReadonlySet<string> = new Set([">", ">=", "<", "<="])

// Returns the path of a `{ var: "a.b" }` rule, or `undefined` if `value`
// isn't that shape. Centralizes the "is this a var reference" narrowing
// that every branch below needs (comparisons, 'in', field-to-field checks)
// without an `as`/`any` escape — `value["var"]` is a plain index into the
// `JsonLogicOperation` branch of `JsonLogicValue`.
function asVarPath(value: JsonLogicValue): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
	const path = value["var"]
	return typeof path === "string" ? path : undefined
}

/**
 * Recursively converts a JSONLogic object into a SQL WHERE-clause `Fragment`:
 * raw SQL text and bound parameters, interleaved, with no fixed placeholder
 * numbering. The operator walk (and/or/!, comparisons, 'in') is identical
 * for every dialect; only `ops` differs.
 */
function convert(
	logic: unknown,
	typeMap: FieldTypeMap,
	columnName: string,
	ops: DialectOps
): Stmt.Fragment {
	// Base case: If the logic is a primitive (e.g., true, false, 0), return TRUE/FALSE
	if (!isOperation(logic)) {
		return String(logic).toUpperCase() === "TRUE" ? TRUE_FRAGMENT : FALSE_FRAGMENT
	}

	const operator = Object.keys(logic)[0]
	// An operator's argument is either a bare value (`{ "!": {...} }`) or an
	// array of arguments (`{ and: [a, b] }`); normalize to the array form so
	// every branch below can index/map uniformly.
	const rawArgs = logic[operator]
	const args = Array.isArray(rawArgs) ? rawArgs : [rawArgs]

	// ----------------------------------------------------
	// 1. LOGIC OPERATORS ('and', 'or', '!')
	// ----------------------------------------------------
	if (operator === "and" || operator === "or") {
		const clauses = args.map((rule) => convert(rule, typeMap, columnName, ops))

		// A constant operand is absorbing in one direction and neutral in the
		// other: FALSE decides an AND, TRUE decides an OR, and the opposite one
		// drops out. Dropping BOTH would quietly turn `and: [FALSE, x]` into
		// `x`, which is a wrong answer rather than a loud one. Constants reach
		// here for ordinary reasons: an `in` over an empty candidate list
		// renders FALSE.
		const absorbingName = operator === "and" ? "FALSE" : "TRUE"
		const neutralName = operator === "and" ? "TRUE" : "FALSE"

		if (clauses.some((c) => constFragmentName(c) === absorbingName)) {
			return absorbingName === "TRUE" ? TRUE_FRAGMENT : FALSE_FRAGMENT
		}

		const subClauses = clauses.filter((c) => constFragmentName(c) !== neutralName)

		// Nothing left to say: a conjunction of no conditions holds, a
		// disjunction of no alternatives does not.
		if (subClauses.length === 0) {
			return neutralName === "TRUE" ? TRUE_FRAGMENT : FALSE_FRAGMENT
		}

		return concatFragments([
			lit("("),
			joinFragments(subClauses, ` ${operator.toUpperCase()} `),
			lit(")"),
		])
	}

	if (operator === "!") {
		// Unknown (a NULL compared) is "no match" before it is negated.
		return concatFragments([
			lit("NOT COALESCE(("),
			convert(args[0], typeMap, columnName, ops),
			lit("), FALSE)"),
		])
	}

	// ----------------------------------------------------
	// 2. COMPARISON OPERATORS ('>', '==', etc.)
	// ----------------------------------------------------
	if (operator in SQL_OP_MAP) {
		if (args.length !== 2) {
			throw new JsonLogicError(`'${operator}' takes exactly two operands.`, logic)
		}
		const leftArg = args[0]
		const rightArg = args[1]

		// Ensure the left side is a 'var' operator to identify the field being queried
		const fieldPath = asVarPath(leftArg)
		if (fieldPath === undefined) {
			throw new JsonLogicError("Left side of comparison must be a 'var' operator.", logic)
		}

		// Validates path segments and schema membership, and gives us the cast type.
		const fieldType = requireKnownFieldPath(fieldPath, typeMap, logic)
		const fieldFragment = ops.comparisonField(fieldPath.split("."), columnName, fieldType)
		const leftKind = fieldKind(fieldType)
		// The sides that must be present for an inequality across types to hold.
		const present: Array<Stmt.Fragment> = [
			concatFragments([ops.fieldRefValue(fieldPath.split("."), columnName), lit(" IS NOT NULL")]),
		]

		let valueFragment: Stmt.Fragment
		let rightKind: ValueKind

		// Check if the right side is also a 'var' operator (field-to-field comparison)
		const rightFieldPath = asVarPath(rightArg)
		if (rightFieldPath !== undefined) {
			// Same validation as the left side — checked against the schema, not
			// rendered unchecked — and the same cast.
			const rightType = requireKnownFieldPath(rightFieldPath, typeMap, logic)
			valueFragment = ops.comparisonField(rightFieldPath.split("."), columnName, rightType)
			rightKind = fieldKind(rightType)
			present.push(
				concatFragments([
					ops.fieldRefValue(rightFieldPath.split("."), columnName),
					lit(" IS NOT NULL"),
				])
			)
		} else if (isPrimitiveLiteral(rightArg)) {
			// A comparison with null never matches (DR-02).
			if (rightArg === null) return FALSE_FRAGMENT
			valueFragment = ops.literalValue(rightArg, logic)
			rightKind = literalKind(rightArg)
		} else {
			throw new JsonLogicError(
				"Right side of comparison must be a 'var' operator or a primitive literal.",
				logic
			)
		}

		// Different types (or an array): never equal, never ordered, unequal
		// whenever both sides are present (DR-02, no coercion).
		if (leftKind === "other" || leftKind !== rightKind) {
			if (operator === "!=" || operator === "!==") {
				return concatFragments([lit("("), joinFragments(present, " AND "), lit(")")])
			}
			return FALSE_FRAGMENT
		}

		const collation =
			leftKind === "string" && ORDERING_OPERATORS.has(operator) ? ops.stringOrdering : ""
		return concatFragments([
			fieldFragment,
			lit(`${collation} ${SQL_OP_MAP[operator]} `),
			valueFragment,
		])
	}

	// ----------------------------------------------------
	// 3. ARRAY CONTAINMENT ('in' for arrays)
	// ----------------------------------------------------
	if (operator === "in") {
		const firstArg = args[0]
		const secondArg = args[1]

		// Form 1: { in: [{ var: "field" }, ["a", "b", "c"]] }
		// Checks if a field's value is in a literal array → SQL: field IN (?, ?, ?)
		const firstFieldPath = asVarPath(firstArg)
		if (firstFieldPath !== undefined && Array.isArray(secondArg)) {
			// Nothing is a member of the empty set. Rendered literally this would
			// be `IN ()`, which both dialects reject as a syntax error, so an
			// empty candidate list (a dispatch plan committed with no assignees, a
			// lookup over a set that filtered down to nothing) is handled as
			// ordinary input, not a malformed rule.
			if (secondArg.length === 0) return FALSE_FRAGMENT

			const fieldType = requireKnownFieldPath(firstFieldPath, typeMap, logic)
			const kind = fieldKind(fieldType)
			const fieldFragment = ops.comparisonField(firstFieldPath.split("."), columnName, fieldType)
			const valueFragments: Array<Stmt.Fragment> = []
			for (const candidate of secondArg) {
				if (!isPrimitiveLiteral(candidate)) {
					throw new JsonLogicError(
						"'in' candidate list may only contain string, number, boolean, or null values.",
						logic
					)
				}
				// `null` is never a member, nor a value of another type (DR-02).
				if (candidate === null || kind === "other" || literalKind(candidate) !== kind) continue
				valueFragments.push(ops.literalValue(candidate, logic))
			}
			if (valueFragments.length === 0) return FALSE_FRAGMENT
			return concatFragments([
				fieldFragment,
				lit(" IN ("),
				joinFragments(valueFragments, ", "),
				lit(")"),
			])
		}

		// Form 2: { in: [value, { var: "arrayField" }] }
		// Checks if a value is contained in a JSON array field.
		if (!isPrimitiveLiteral(firstArg)) {
			throw new JsonLogicError(
				"'in' operator's needle must be a string, number, boolean, or null.",
				logic
			)
		}

		const fieldPath = asVarPath(secondArg)
		if (fieldPath === undefined) {
			throw new JsonLogicError("'in' operator must target a 'var' field.", logic)
		}

		const fieldType = requireKnownFieldPath(fieldPath, typeMap, logic)
		if (fieldType !== "array") {
			throw new JsonLogicError(
				`Field '${fieldPath}' is not an array type for 'in' operator.`,
				logic
			)
		}

		// `null` is never a member (DR-02).
		if (firstArg === null) return FALSE_FRAGMENT
		return ops.containment(fieldPath.split("."), columnName, firstArg, logic)
	}

	// Fallback for unsupported operators — the allowlist above (and/or/!,
	// SQL_OP_MAP's comparisons, in) is exhaustive; anything else is rejected
	// rather than silently ignored or passed through.
	throw new JsonLogicError(
		`JSONLogic operator '${operator}' is not supported in SQL WHERE clause conversion.`,
		logic
	)
}

// ====================================================================
// SECTION 5: Public API
// ====================================================================

/** Options of {@link jsonLogicToPostgresWhere}. */
export interface PostgresWhereOptions {
	/**
	 * Inline each JSON key as literal SQL text (`payload->>'name'`) instead of
	 * binding it (`payload->>$1`), so an expression index on a payload field
	 * can match the query. Keys are checked against a safe-identifier
	 * allowlist and the schema either way. Default `false`.
	 */
	readonly literalKeys?: boolean
}

// Two overloads, one implementation, for each dialect. A `TypedRulesLogic<TData>`
// value (e.g. `{ "==": [...] }`, typed via `Pick<AllTypedOperationsInterface<TData>, "==">`)
// is NOT structurally assignable to `JsonLogicValue`'s object branch
// (`JsonLogicOperation`, which has a `[operator: string]` index signature):
// TS requires a type to declare its own index signature to satisfy one,
// even when every one of its known properties would satisfy it (confirmed
// by removing this overload: TS2345, "Index signature for type 'string' is
// missing in type '[...]'"). The exported surface keeps the precise,
// per-call-site `TypedRulesLogic<TData>` callers already rely on (test
// suite, `LineageEventFilter` in graph-eventstore); the implementation
// below — which walks an already-parsed rule by `typeof`/`Array.isArray`/
// `Object.keys`, not by a known operator set — only needs the general,
// indexable `JsonLogicValue` shape.

/**
 * Converts a JSONLogic rule into a Postgres JSONB WHERE-clause `Fragment`
 * (`payload -> $1 ->> $2`, with `::NUMERIC`/`::TIMESTAMP`/`::TEXT` casts
 * from the introspected schema). Every field path and literal value is a
 * bound parameter, unless `options.literalKeys` inlines the keys
 * (`payload -> 'a' ->> 'b'`) so an expression index on a payload field
 * matches; interpolate the result directly into an `effect/sql`
 * template (`${fragment}`) or `sql.and([...fragments])`, or compile it with
 * `compileFragment(fragment, "pg")`.
 */
export function jsonLogicToPostgresWhere<TData>(
	logic: TypedRulesLogic<TData>,
	typeMap: FieldTypeMap,
	columnName?: string,
	options?: PostgresWhereOptions
): Stmt.Fragment
export function jsonLogicToPostgresWhere(
	logic: JsonLogicValue,
	typeMap: FieldTypeMap,
	columnName?: string,
	options?: PostgresWhereOptions
): Stmt.Fragment
export function jsonLogicToPostgresWhere(
	logic: unknown,
	typeMap: FieldTypeMap,
	columnName: string = "data",
	options: PostgresWhereOptions = {}
): Stmt.Fragment {
	validateJsonLogic(logic)
	return convert(logic, typeMap, columnName, postgresOps(options.literalKeys === true))
}

/**
 * Converts a JSONLogic rule into a SQLite WHERE-clause `Fragment`
 * (`json_extract(payload, '$.a.b')`, array containment via
 * `EXISTS (... json_each ...)`). Every field path and literal value is a
 * bound parameter (SQLite's `?` placeholder has no fixed numbering, so
 * fragments compiled with `compileFragment(fragment, "sqlite")` can simply
 * be concatenated in text order).
 */
export function jsonLogicToSqliteWhere<TData>(
	logic: TypedRulesLogic<TData>,
	typeMap: FieldTypeMap,
	columnName?: string
): Stmt.Fragment
export function jsonLogicToSqliteWhere(
	logic: JsonLogicValue,
	typeMap: FieldTypeMap,
	columnName?: string
): Stmt.Fragment
export function jsonLogicToSqliteWhere(
	logic: unknown,
	typeMap: FieldTypeMap,
	columnName: string = "payload"
): Stmt.Fragment {
	validateJsonLogic(logic)
	return convert(logic, typeMap, columnName, sqliteOps)
}

// --- Standalone compilation ----------------------------------------------
//
// Neither compiler below needs a live database connection — both are pure
// renderers from `Stmt.Fragment` segments to `(sql, params)`, used by
// callers that build their SQL as plain strings rather than through a live
// `SqlClient`'s own `sql` template (GraphEventStoreClientSqlite.ts), and by
// this package's own tests. A caller that already holds a live `SqlClient`
// should prefer interpolating the fragment directly into its `sql` template
// instead: that lets the client's own compiler assign placeholder numbers
// once, globally, for the whole composed query.

const sqliteCompiler = Stmt.makeCompilerSqlite()

const postgresCompiler = Stmt.makeCompiler({
	dialect: "pg",
	placeholder: (index: number) => `$${index}`,
	onIdentifier: (value: string) => `"${value.replace(/"/g, '""')}"`,
	onRecordUpdate: () => ["", []] as const,
	onCustom: () => ["", []] as const,
})

// Every `Stmt.Parameter` segment this module ever constructs holds exactly
// one of these (see `param` above), so a compiled fragment's binds are
// always drawn from this union — checked, not cast, since a `Fragment` is
// `effect/sql/Statement`'s general type and nothing in its own types
// guarantees that narrower shape.
function requirePrimitiveBind(value: unknown): string | number | boolean | null {
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value
	}
	throw new JsonLogicError(
		`compileFragment produced a non-primitive bind parameter of type "${typeof value}".`,
		{}
	)
}

/**
 * Compiles a `Stmt.Fragment` to `(sql, params)` for a given dialect, with no
 * live database connection required. `"pg"` numbers placeholders `$1, $2,
 * ...`; `"sqlite"` renders every parameter as `?`.
 */
export function compileFragment(
	fragment: Stmt.Fragment,
	dialect: "pg" | "sqlite"
): { readonly sql: string; readonly params: ReadonlyArray<string | number | boolean | null> } {
	const compiler = dialect === "sqlite" ? sqliteCompiler : postgresCompiler
	const [sql, params] = compiler.compile(fragment, true)
	return { sql, params: params.map(requirePrimitiveBind) }
}
