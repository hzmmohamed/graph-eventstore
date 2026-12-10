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
 * validating it against a known operator set.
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
// SECTION 1: Utility and Core Recursive Types
// ====================================================================

type Primitive = string | number | boolean | null | undefined

/**
 * Extracts all possible nested path strings (e.g., 'user.profile.id') from an object type T.
 */
type NestedKeys<T> = T extends Primitive
	? never
	: T extends (infer E)[]
		? never // For simplicity, we treat arrays as end-nodes for var paths
		: T extends object
			? {
					[K in keyof T]-?: K extends string
						? K | (NestedKeys<T[K]> extends never ? never : `${K}.${NestedKeys<T[K]>}`)
						: never
				}[keyof T]
			: never

/**
 * Utility for the 'if' operation (AnyArrayOfOddLengthMin3).
 */
type MAXIMUM_ALLOWED_BOUNDARY = 80
type Mapped<
	Tuple extends unknown[],
	Result extends unknown[] = [],
	Count extends readonly number[] = [],
> = Count["length"] extends MAXIMUM_ALLOWED_BOUNDARY
	? Result
	: Tuple extends []
		? []
		: Result extends []
			? Mapped<Tuple, Tuple, [...Count, 1]>
			: Mapped<Tuple, Result | [...Result, ...Tuple], [...Count, 1]>

type AnyArrayOfOddLengthMin3 = [unknown, ...Mapped<[unknown, unknown]>]

/**
 * Utility to rename 'inArray' and 'inString' to the single operator 'in'.
 */
type RenameToIn<T> = {
	[K in keyof T as K extends `in${Uppercase<string>}${Lowercase<string>}` ? `in` : K]: T[K]
}

// ====================================================================
// SECTION 2: RulesLogic Base Definitions (TData-Agnostic)
// ====================================================================

// Placeholder for custom, user-defined operations
export type AdditionalOperation = { [k: string]: unknown } & Partial<
	Record<ReservedOperations, never>
>

/**
 * The main recursive type that accepts the data type (TData) and custom operations (AddOps).
 */
export type TypedRulesLogic<TData, AddOps extends AdditionalOperation = never> =
	| boolean
	| string
	| number
	| null
	// All specific operators that reference the core logic type:
	| TypedJsonLogicVar<TData> // NOTE: Does not take AddOps, as it must be string/path only
	| TypedJsonLogicMissing<TData, AddOps>
	| TypedJsonLogicMissingSome<TData, AddOps>
	| TypedJsonLogicIf<TData, AddOps>
	| TypedJsonLogicEqual<TData, AddOps>
	| TypedJsonLogicStrictEqual<TData, AddOps>
	| TypedJsonLogicNotEqual<TData, AddOps>
	| TypedJsonLogicStrictNotEqual<TData, AddOps>
	| TypedJsonLogicNegation<TData, AddOps>
	| TypedJsonLogicDoubleNegation<TData, AddOps>
	| TypedJsonLogicOr<TData, AddOps>
	| TypedJsonLogicAnd<TData, AddOps>
	| TypedJsonLogicGreaterThan<TData, AddOps>
	| TypedJsonLogicGreaterThanOrEqual<TData, AddOps>
	| TypedJsonLogicLessThan<TData, AddOps>
	| TypedJsonLogicLessThanOrEqual<TData, AddOps>
	| TypedJsonLogicMax<TData, AddOps>
	| TypedJsonLogicMin<TData, AddOps>
	| TypedJsonLogicSum<TData, AddOps>
	| TypedJsonLogicDifference<TData, AddOps>
	| TypedJsonLogicProduct<TData, AddOps>
	| TypedJsonLogicQuotient<TData, AddOps>
	| TypedJsonLogicRemainder<TData, AddOps>
	| TypedJsonLogicMap<TData, AddOps>
	| TypedJsonLogicFilter<TData, AddOps>
	| TypedJsonLogicReduce<TData, AddOps>
	| TypedJsonLogicAll<TData, AddOps>
	| TypedJsonLogicNone<TData, AddOps>
	| TypedJsonLogicSome<TData, AddOps>
	| TypedJsonLogicMerge<TData, AddOps>
	| TypedJsonLogicIn<TData, AddOps>
	| TypedJsonLogicCat<TData, AddOps>
	| TypedJsonLogicSubstr<TData, AddOps>
	| TypedJsonLogicLog<TData, AddOps>
	// Custom operations
	| AddOps

export type ReservedOperations = keyof AllTypedOperationsInterface<unknown, never>

// ====================================================================
// SECTION 3: The All-in-One Typed Interface and Operator Types
// ====================================================================

/**
 * Defines the argument structure for ALL JSONLogic operations.
 * TData and AddOps are passed down to ensure recursion uses the constrained type.
 */
export interface AllTypedOperationsInterface<TData, AddOps extends AdditionalOperation = never> {
	// ----------------------------------------------------
	// Accessing Data - STRICTLY CONSTRAINED BY TData PATHS
	// ----------------------------------------------------
	var:
		| NestedKeys<TData>
		| [NestedKeys<TData>] // Just the path
		| [NestedKeys<TData>, unknown] // Path with default value
		| [NestedKeys<TData>, unknown] // (Duplicated for argument overload symmetry)

	missing: TypedRulesLogic<TData, AddOps> | Array<TypedRulesLogic<TData, AddOps>>
	missing_some: [
		TypedRulesLogic<TData, AddOps>,
		TypedRulesLogic<TData, AddOps> | Array<TypedRulesLogic<TData, AddOps>>,
	]

	// ----------------------------------------------------
	// Logic and Boolean Operations
	// ----------------------------------------------------
	if: AnyArrayOfOddLengthMin3 // Arguments must be RulesLogic, but the odd-length type handles this
	"==": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	"===": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	"!=": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	"!==": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	"!": TypedRulesLogic<TData, AddOps>
	"!!": TypedRulesLogic<TData, AddOps>
	or: Array<TypedRulesLogic<TData, AddOps>>
	and: Array<TypedRulesLogic<TData, AddOps>>

	// ----------------------------------------------------
	// Remaining Operators (All arguments must be RulesLogic)
	// ----------------------------------------------------
	">": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	">=": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	"<":
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
		| [
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
		  ]
	"<=":
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
		| [
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
		  ]
	max: Array<TypedRulesLogic<TData, AddOps>>
	min: Array<TypedRulesLogic<TData, AddOps>>
	"+": Array<TypedRulesLogic<TData, AddOps>> | TypedRulesLogic<TData, AddOps>
	"-": Array<TypedRulesLogic<TData, AddOps>> | TypedRulesLogic<TData, AddOps>
	"*": Array<TypedRulesLogic<TData, AddOps>> | TypedRulesLogic<TData, AddOps>
	"/": Array<TypedRulesLogic<TData, AddOps>> | TypedRulesLogic<TData, AddOps>
	"%": [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	map: [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	filter: [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	reduce: [
		TypedRulesLogic<TData, AddOps>,
		TypedRulesLogic<TData, AddOps>,
		TypedRulesLogic<TData, AddOps>,
	]
	all:
		| [Array<TypedRulesLogic<TData, AddOps>>, TypedRulesLogic<TData, AddOps>]
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	none:
		| [Array<TypedRulesLogic<TData, AddOps>>, TypedRulesLogic<TData, AddOps>]
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	some:
		| [Array<TypedRulesLogic<TData, AddOps>>, TypedRulesLogic<TData, AddOps>]
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	merge: Array<Array<TypedRulesLogic<TData, AddOps>> | TypedRulesLogic<TData, AddOps>>
	inArray: [TypedRulesLogic<TData, AddOps>, Array<TypedRulesLogic<TData, AddOps>>]
	inString: [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
	cat: Array<TypedRulesLogic<TData, AddOps>>
	substr:
		| [TypedRulesLogic<TData, AddOps>, TypedRulesLogic<TData, AddOps>]
		| [
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
				TypedRulesLogic<TData, AddOps>,
		  ]
	log: TypedRulesLogic<TData, AddOps>
}

// --- Specific Operator Types (Pick from the AllTypedOperationsInterface) ---

// DATA ACCESS (NOTE: 'var' is the only one constrained by TData paths)
export type TypedJsonLogicVar<TData> = Pick<AllTypedOperationsInterface<TData, never>, "var">
export type TypedJsonLogicMissing<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"missing"
>
export type TypedJsonLogicMissingSome<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"missing_some"
>

// LOGIC / COMPARISON
export type TypedJsonLogicIf<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"if"
>
export type TypedJsonLogicEqual<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"=="
>
export type TypedJsonLogicStrictEqual<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"==="
>
export type TypedJsonLogicNotEqual<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"!="
>
export type TypedJsonLogicStrictNotEqual<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"!=="
>
export type TypedJsonLogicNegation<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"!"
>
export type TypedJsonLogicDoubleNegation<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"!!"
>
export type TypedJsonLogicOr<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"or"
>
export type TypedJsonLogicAnd<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"and"
>
export type TypedJsonLogicGreaterThan<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	">"
>
export type TypedJsonLogicGreaterThanOrEqual<
	TData,
	AddOps extends AdditionalOperation = never,
> = Pick<AllTypedOperationsInterface<TData, AddOps>, ">=">
export type TypedJsonLogicLessThan<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"<"
>
export type TypedJsonLogicLessThanOrEqual<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"<="
>

// NUMERIC
export type TypedJsonLogicMax<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"max"
>
export type TypedJsonLogicMin<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"min"
>
export type TypedJsonLogicSum<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"+"
>
export type TypedJsonLogicDifference<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"-"
>
export type TypedJsonLogicProduct<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"*"
>
export type TypedJsonLogicQuotient<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"/"
>
export type TypedJsonLogicRemainder<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"%"
>

// ARRAY / STRING
export type TypedJsonLogicMap<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"map"
>
export type TypedJsonLogicFilter<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"filter"
>
export type TypedJsonLogicReduce<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"reduce"
>
export type TypedJsonLogicAll<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"all"
>
export type TypedJsonLogicNone<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"none"
>
export type TypedJsonLogicSome<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"some"
>
export type TypedJsonLogicMerge<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"merge"
>
export type TypedJsonLogicInArray<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"inArray"
>
export type TypedJsonLogicInString<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"inString"
>

// The combined 'in' operator
export type TypedJsonLogicIn<TData, AddOps extends AdditionalOperation = never> = RenameToIn<
	TypedJsonLogicInArray<TData, AddOps> & TypedJsonLogicInString<TData, AddOps>
>

export type TypedJsonLogicCat<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"cat"
>
export type TypedJsonLogicSubstr<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"substr"
>

// MISC
export type TypedJsonLogicLog<TData, AddOps extends AdditionalOperation = never> = Pick<
	AllTypedOperationsInterface<TData, AddOps>,
	"log"
>

interface UserData {
	id: number
	settings: {
		theme: "dark" | "light"
	}
}

// 1. Valid rule using a strict path string
const validRule: TypedRulesLogic<UserData> = {
	"==": [
		{ var: "settings.theme" }, // OK: 'settings.theme' is a valid path string
		"dark",
	],
}

// 2. Invalid rule using nested logic for the path (should error)

const invalidRule: TypedRulesLogic<UserData> = {
	// ERROR: Object literal is not assignable to type 'NestedKeys<UserData> | [NestedKeys<UserData>] | ...'
	// This correctly rejects the use of nested logic in the 'var' field.
	"==": [
		{
			var: {
				// @ts-expect-error: nested logic is not a valid 'var' path (string-only)
				if: [{ var: "id" }, "settings.theme", "settings.color"],
			},
		},
		"dark",
	],
}

// 3. Invalid rule using an incorrect path string (should error)

const invalidPathRule: TypedRulesLogic<UserData> = {
	// ERROR: 'settings.color' is not a valid path string in UserData
	"==": [
		// @ts-expect-error: 'settings.color' is not a valid path in UserData
		{ var: "settings.color" },
		"blue",
	],
}
