// ====================================================================
// SECTION 0: Dynamic JSON Logic Value (untyped evaluation & SQL conversion)
// ====================================================================

/**
 * A JSON Logic operator object: a single operator name mapped to its
 * argument(s). The argument shape is per-operator (a bare value for `!`, a
 * tuple for `==`, an array for `and`/`or`, ...) — callers that walk an
 * already-parsed rule generically (the evaluator, the SQL converter)
 * normalize the argument to an array themselves rather than have the type
 * encode every operator's arity.
 */
export interface JsonLogicOperation {
	readonly [operator: string]: JsonLogicValue
}

/**
 * Any value a JSON Logic rule or its arguments can hold at runtime: a JSON
 * primitive, an array of such values, or a nested operator object. This is
 * the type `evaluateJsonLogic` and `jsonLogicToPostgresWhere` work over —
 * unlike `TypedRulesLogic` below, it carries no per-operator argument shape
 * or `TData`-path constraint, because both of those walk an already-parsed
 * rule structurally (`typeof`, `Array.isArray`, `Object.keys`) rather than
 * validating it against a known operator set. `validateJsonLogic` is what
 * checks an untyped value against the operator set.
 */
export type JsonLogicValue =
	| string
	| number
	| boolean
	| null
	// A plain (mutable) array, not `ReadonlyArray`: `Array.isArray` narrows a
	// union member only when it's assignable to the mutable `any[]` the guard
	// asserts, so a `ReadonlyArray` member here would survive the negative
	// narrowing in `typeof x !== "object" || x === null || Array.isArray(x)`
	// checks throughout evaluator.ts/jsonlogic-to-sql.ts, leaving the object
	// (`JsonLogicOperation`) branch unprovable without an index-signature cast.
	| JsonLogicValue[]
	| JsonLogicOperation

/** A JSON Logic rule: any JSON Logic value — a primitive, an array, or an operator object. */
export type JsonLogicRule = JsonLogicValue

// ====================================================================
// SECTION 1: Paths
// ====================================================================

type Primitive = string | number | boolean | null | undefined

/**
 * Extracts all possible nested path strings (e.g., 'user.profile.id') from an object type T.
 */
type NestedKeys<T> = T extends Primitive
	? never
	: // Arrays (readonly ones too), dates and functions are end-nodes for var
		// paths: without this, a `readonly string[]` field's methods (and their
		// own properties) recurse until the path type widens to `string`.
		T extends ReadonlyArray<unknown> | Date | ((...args: never) => unknown)
		? never
		: T extends object
			? {
					[K in keyof T]-?: K extends string
						? K | (NestedKeys<T[K]> extends never ? never : `${K}.${NestedKeys<T[K]>}`)
						: never
				}[keyof T]
			: never

// ====================================================================
// SECTION 2: The typed rule — exactly the operators the SQL compiler accepts
// ====================================================================

/** A field reference: `{ var: "a.b" }`, a path `TData` declares. */
export interface TypedJsonLogicVar<TData> {
	readonly var: NestedKeys<TData>
}

/** A literal operand: a JSON primitive (a finite number, when a number). */
export type JsonLogicLiteral = string | number | boolean | null

/** A comparison's operands: a field on the left; a field or a literal on the right. Exactly two. */
type ComparisonArgs<TData> = readonly [
	TypedJsonLogicVar<TData>,
	TypedJsonLogicVar<TData> | JsonLogicLiteral,
]

type Comparison<Op extends string, TData> = { readonly [K in Op]: ComparisonArgs<TData> }

/**
 * A typed JSON Logic rule over a payload of type `TData`. It admits exactly
 * the operators `jsonLogicToPostgresWhere` and `jsonLogicToSqliteWhere`
 * compile ({@link SUPPORTED_OPERATORS}), in the shapes they accept:
 *
 * - `true` / `false`;
 * - `and` / `or` over a list of rules, `!` of one rule;
 * - `==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=` with a field on the left
 *   and a field or a literal on the right (two operands: no three-operand
 *   "between" form);
 * - `in` as `[field, [literal, …]]` (the field's value is one of the list)
 *   or `[literal, field]` (the array field contains the literal).
 *
 * Any other operator is a type error here, and a `JsonLogicError` from
 * `validateJsonLogic` for untyped input.
 */
export type TypedRulesLogic<TData> =
	| boolean
	| { readonly and: ReadonlyArray<TypedRulesLogic<TData>> }
	| { readonly or: ReadonlyArray<TypedRulesLogic<TData>> }
	| { readonly "!": TypedRulesLogic<TData> | readonly [TypedRulesLogic<TData>] }
	| Comparison<"==", TData>
	| Comparison<"===", TData>
	| Comparison<"!=", TData>
	| Comparison<"!==", TData>
	| Comparison<">", TData>
	| Comparison<">=", TData>
	| Comparison<"<", TData>
	| Comparison<"<=", TData>
	| {
			readonly in:
				| readonly [TypedJsonLogicVar<TData>, ReadonlyArray<JsonLogicLiteral>]
				| readonly [JsonLogicLiteral, TypedJsonLogicVar<TData>]
	  }
