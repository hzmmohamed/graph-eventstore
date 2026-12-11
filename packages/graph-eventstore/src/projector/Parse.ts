/**
 * Parsing declarations with `pgsql-parser` (libpg_query compiled to WASM: the
 * server's own grammar). Projector runtime plan P0.1; findings F§4.2.
 *
 * A declaration is exactly one `CREATE TABLE`, `CREATE [UNIQUE] INDEX`,
 * `CREATE [MATERIALIZED] VIEW` or `CREATE TYPE … AS ENUM`, with no
 * `IF NOT EXISTS`, no `OR REPLACE`, no `CONCURRENTLY` (idempotence and locking
 * are the builder's job) and no schema qualification (the projector's schema
 * is bound at run time). Anything else is `NOT_A_CREATE`.
 *
 * The AST is libpg_query's JSON, walked structurally (`AstNode`): only a few
 * node kinds matter here.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Data, Effect, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import { deparseSync, loadModule, parseSync } from "pgsql-parser"

import type { DdlText } from "./Ddl.js"

export type AstNode = Readonly<Record<string, unknown>>

export const isNode = (value: unknown): value is AstNode =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const field = (node: AstNode, key: string): Option.Option<AstNode> =>
	pipe(node[key], Option.liftPredicate(isNode))

export const list = (node: AstNode, key: string): ReadonlyArray<AstNode> => {
	const value: unknown = node[key]
	return Array.isArray(value) ? Arr.filter(value, isNode) : []
}

export const str = (node: AstNode, key: string): Option.Option<string> =>
	Option.liftPredicate(node[key], (v): v is string => typeof v === "string")

/** `{ String: { sval } }` nodes, as found in name lists. */
export const svals = (nodes: ReadonlyArray<AstNode>): ReadonlyArray<string> =>
	Arr.flatMap(nodes, (n) =>
		pipe(
			field(n, "String"),
			Option.flatMap((s) => str(s, "sval")),
			Option.toArray
		)
	)

/** The single key of a `{ Kind: body }` node. */
export const unwrap = (node: AstNode): Option.Option<readonly [string, AstNode]> =>
	pipe(
		Arr.head(Object.entries(node)),
		Option.flatMap(([kind, body]) =>
			isNode(body) ? Option.some([kind, body] as const) : Option.none()
		)
	)

/** SQL text of an AST node (an expression, a query), in libpg_query's canonical form. */
export const deparse = (node: AstNode): string =>
	deparseSync(node as Parameters<typeof deparseSync>[0])

export type StatementKind = "table" | "index" | "view" | "materialized_view" | "enum"

export interface ParsedStatement {
	readonly kind: StatementKind
	/** The relation (or type) the statement creates. */
	readonly name: string
	/** The statement's body: `CreateStmt`, `IndexStmt`, `ViewStmt`, `CreateTableAsStmt` or `CreateEnumStmt`. */
	readonly ast: AstNode
	readonly text: string
}

export class DdlParseError extends Data.TaggedError("DdlParseError")<{
	readonly kind: "NOT_A_CREATE" | "SYNTAX"
	readonly reason: string
	readonly text: string
}> {}

/** WASM init, once per process. Async: harmless at startup and in tests. */
const initialised = Effect.runSync(Effect.cached(Effect.promise(() => loadModule())))

const notACreate = (text: string, reason: string) =>
	Effect.fail(new DdlParseError({ kind: "NOT_A_CREATE", reason, text }))

const refuse = (conditions: ReadonlyArray<readonly [boolean, string]>): Option.Option<string> =>
	pipe(
		Arr.findFirst(conditions, ([refused]) => refused),
		Option.map(([, reason]) => reason)
	)

interface Named {
	readonly name: string
	readonly schema: Option.Option<string>
}

/** How each accepted statement kind names its object, and what refuses it. */
interface Shape {
	readonly kind: (body: AstNode) => Option.Option<StatementKind>
	readonly name: (body: AstNode) => Option.Option<Named>
	readonly refusals: (body: AstNode) => ReadonlyArray<readonly [boolean, string]>
}

const flag = (body: AstNode, key: string) => body[key] === true

const ifNotExists = (body: AstNode): readonly [boolean, string] => [
	flag(body, "if_not_exists"),
	"IF NOT EXISTS: idempotence is the builder's job",
]

const relationName = (rel: Option.Option<AstNode>): Option.Option<Named> =>
	Option.map(rel, (r) => ({
		name: Option.getOrElse(str(r, "relname"), () => ""),
		schema: str(r, "schemaname"),
	}))

const shapes: Readonly<Record<string, Shape>> = {
	CreateStmt: {
		kind: () => Option.some("table"),
		name: (body) => relationName(field(body, "relation")),
		refusals: (body) => [ifNotExists(body)],
	},
	IndexStmt: {
		kind: () => Option.some("index"),
		name: (body) =>
			Option.map(str(body, "idxname"), (name) => ({
				name,
				schema: Option.flatMap(field(body, "relation"), (r) => str(r, "schemaname")),
			})),
		refusals: (body) => [
			ifNotExists(body),
			[flag(body, "concurrent"), "CONCURRENTLY: the builder decides how an index is built"],
			[Option.isNone(str(body, "idxname")), "an unnamed index: the catalog diff needs its name"],
		],
	},
	ViewStmt: {
		kind: () => Option.some("view"),
		name: (body) => relationName(field(body, "view")),
		refusals: (body) => [[flag(body, "replace"), "OR REPLACE: idempotence is the builder's job"]],
	},
	CreateTableAsStmt: {
		kind: (body) =>
			body.objtype === "OBJECT_MATVIEW" ? Option.some("materialized_view") : Option.none(),
		name: (body) =>
			relationName(
				pipe(
					field(body, "into"),
					Option.flatMap((into) => field(into, "rel"))
				)
			),
		refusals: (body) => [ifNotExists(body)],
	},
	CreateEnumStmt: {
		kind: () => Option.some("enum"),
		name: (body) => {
			const names = svals(list(body, "typeName"))
			return Option.map(Arr.last(names), (name) => ({
				name,
				schema: names.length > 1 ? Arr.head(names) : Option.none(),
			}))
		},
		refusals: () => [],
	},
}

const classify = (
	text: string,
	kind: string,
	body: AstNode
): Effect.Effect<ParsedStatement, DdlParseError> =>
	pipe(
		Option.fromNullishOr(shapes[kind]),
		Option.flatMap((shape) =>
			Option.map(shape.kind(body), (statementKind) => ({ shape, statementKind }))
		),
		Option.match({
			onNone: () =>
				notACreate(
					text,
					`${kind} is not a CREATE TABLE, CREATE INDEX, CREATE [MATERIALIZED] VIEW or CREATE TYPE … AS ENUM`
				),
			onSome: ({ shape, statementKind }) => {
				const name = shape.name(body)
				return Option.match(
					refuse([
						...shape.refusals(body),
						[
							Option.isNone(name) || Option.exists(name, (n) => n.name === ""),
							"the statement names nothing",
						],
						[
							Option.exists(name, (n) => Option.isSome(n.schema)),
							"a schema-qualified name: the projector binds its schema at run time",
						],
					]),
					{
						onSome: (reason) => notACreate(text, reason),
						onNone: () =>
							Effect.succeed({
								kind: statementKind,
								name: Option.match(name, { onNone: () => "", onSome: (n) => n.name }),
								ast: body,
								text,
							}),
					}
				)
			},
		})
	)

/** The statements of a SQL text, as `{ Kind: body }` nodes. */
const statements = (text: string): Effect.Effect<ReadonlyArray<AstNode>, DdlParseError> =>
	Effect.andThen(
		initialised,
		Effect.try({
			try: (): unknown => parseSync(text),
			catch: (cause) =>
				new DdlParseError({
					kind: "SYNTAX",
					reason: cause instanceof Error ? cause.message : String(cause),
					text,
				}),
		})
	).pipe(
		Effect.map((result) =>
			isNode(result) ? Arr.getSomes(Arr.map(list(result, "stmts"), (s) => field(s, "stmt"))) : []
		)
	)

/**
 * Parses one declaration statement. Exactly one statement of an accepted kind,
 * or `DdlParseError` with the reason.
 */
export const parseDeclaration = (
	text: DdlText | string
): Effect.Effect<ParsedStatement, DdlParseError> =>
	statements(text).pipe(
		Effect.flatMap((stmts) =>
			stmts.length === 1
				? Option.match(Option.flatMap(Arr.head(stmts), unwrap), {
						onNone: () => notACreate(text, "an empty statement"),
						onSome: ([kind, body]) => classify(text, kind, body),
					})
				: notACreate(text, `exactly one statement expected, found ${stmts.length}`)
		)
	)

// ============================================================================
// Normal forms for the catalog diff (P0.7)
// ============================================================================

/** The target expression of `SELECT (<text>)`, when the text parses as one. */
const selectTarget = (text: string): Effect.Effect<Option.Option<AstNode>> =>
	statements(`SELECT (${text})`).pipe(
		Effect.map((stmts) =>
			pipe(
				Arr.head(stmts),
				Option.flatMap((s) => field(s, "SelectStmt")),
				Option.flatMap((select) => Arr.head(list(select, "targetList"))),
				Option.flatMap((target) => field(target, "ResTarget")),
				Option.flatMap((target) => field(target, "val"))
			)
		),
		Effect.orElseSucceed(() => Option.none())
	)

/**
 * An expression (a default, a generated column, an index predicate or column)
 * in libpg_query's canonical form, so a declared expression and the one
 * `pg_get_expr` prints compare equal when they mean the same thing: grouping
 * parentheses, whitespace and keyword case go. Casts the server adds stay
 * (`'x'::text`). A text that does not parse is returned trimmed.
 */
export const normaliseExpression = (text: string): Effect.Effect<string> =>
	selectTarget(text).pipe(
		Effect.map(
			Option.match({
				onNone: () => text.trim(),
				onSome: (node) => deparse(node),
			})
		)
	)

/**
 * A declared `CREATE INDEX` as the statement the catalog diff runs outside its
 * transaction: `CONCURRENTLY` (unless `concurrently` is false), `IF NOT
 * EXISTS`, the table qualified with the schema (no `search_path` there).
 */
export const qualifiedIndex = (
	text: string,
	schema: string,
	options: { readonly concurrently: boolean }
): Effect.Effect<string, DdlParseError> =>
	parseDeclaration(text).pipe(
		Effect.flatMap((parsed) =>
			parsed.kind === "index"
				? Effect.succeed(
						deparse({
							IndexStmt: {
								...parsed.ast,
								concurrent: options.concurrently,
								if_not_exists: true,
								relation: {
									...Option.getOrElse(field(parsed.ast, "relation"), () => ({})),
									schemaname: schema,
								},
							},
						})
					)
				: notACreate(text, "not a CREATE INDEX")
		)
	)
