/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect, HashMap, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import type { ViewModel } from "./Declaration.js"
import { quoteIdent } from "./Emit.js"
import { normaliseExpression } from "./Parse.js"

export interface CatalogColumn {
	readonly name: string
	/** As `format_type` prints it. */
	readonly pgType: string
	readonly nullable: boolean
	/** Normalised. */
	readonly default: Option.Option<string>
	/** Normalised. */
	readonly generated: Option.Option<string>
	readonly comment: Option.Option<string>
}

export interface CatalogTable {
	readonly name: string
	readonly columns: ReadonlyArray<CatalogColumn>
	readonly primaryKey: ReadonlyArray<string>
	readonly uniques: ReadonlyArray<ReadonlyArray<string>>
	readonly comment: Option.Option<string>
}

export interface CatalogIndex {
	readonly name: string
	readonly table: string
	/** Column names or expressions, normalised. */
	readonly columns: ReadonlyArray<string>
	/** The operator class per column, `null` for the default. */
	readonly opclass: ReadonlyArray<string | null>
	/** Normalised. */
	readonly predicate: Option.Option<string>
	readonly unique: boolean
	readonly method: string
	readonly valid: boolean
	/** Backs a primary key or unique constraint: the table's, not an `.index`. */
	readonly constraint: boolean
}

export interface CatalogView {
	readonly name: string
	readonly materialized: boolean
	/** `pg_get_viewdef(…, true)`. */
	readonly definition: string
	readonly columns: ReadonlyArray<{ readonly name: string; readonly pgType: string }>
	readonly comment: Option.Option<string>
	readonly columnComments: HashMap.HashMap<string, string>
}

export interface CatalogEnum {
	readonly name: string
	readonly values: ReadonlyArray<string>
	readonly comment: Option.Option<string>
}

export interface CatalogModel {
	readonly tables: HashMap.HashMap<string, CatalogTable>
	readonly indexes: HashMap.HashMap<string, CatalogIndex>
	readonly views: HashMap.HashMap<string, CatalogView>
	readonly enums: HashMap.HashMap<string, CatalogEnum>
}

export const empty: CatalogModel = {
	tables: HashMap.empty(),
	indexes: HashMap.empty(),
	views: HashMap.empty(),
	enums: HashMap.empty(),
}

// ============================================================================
// Queries
// ============================================================================

interface RelationRow {
	readonly name: string
	readonly kind: string
	readonly comment: string | null
	readonly definition: string | null
}

interface ColumnRow {
	readonly rel: string
	readonly name: string
	readonly type: string
	readonly notnull: boolean
	readonly generated: string
	readonly expr: string | null
	readonly comment: string | null
}

interface ConstraintRow {
	readonly rel: string
	readonly contype: string
	readonly cols: ReadonlyArray<string>
}

interface IndexRow {
	readonly name: string
	readonly tbl: string
	readonly unique: boolean
	readonly valid: boolean
	readonly method: string
	readonly predicate: string | null
	readonly cols: ReadonlyArray<string>
	readonly opclass: ReadonlyArray<string | null>
	readonly constraint_backed: boolean
}

interface EnumRow {
	readonly name: string
	readonly labels: ReadonlyArray<string>
	readonly comment: string | null
}

const query = <A extends object>(text: string, params: ReadonlyArray<unknown>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<A>(text, params).withoutTransform)

const RELATIONS = `
	SELECT c.relname AS name, c.relkind::text AS kind,
	       obj_description(c.oid, 'pg_class') AS comment,
	       CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid, true) END AS definition
	FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm')`

const COLUMNS = `
	SELECT c.relname AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
	       a.attnotnull AS notnull, a.attgenerated::text AS generated,
	       pg_get_expr(d.adbin, d.adrelid) AS expr, col_description(c.oid, a.attnum) AS comment
	FROM pg_attribute a
	JOIN pg_class c ON c.oid = a.attrelid
	JOIN pg_namespace n ON n.oid = c.relnamespace
	LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
	WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0 AND NOT a.attisdropped
	ORDER BY c.relname, a.attnum`

const CONSTRAINTS = `
	SELECT c.relname AS rel, con.contype::text AS contype,
	       ARRAY(
	         SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(num, ord)
	         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.num
	         ORDER BY k.ord
	       ) AS cols
	FROM pg_constraint con
	JOIN pg_class c ON c.oid = con.conrelid
	JOIN pg_namespace n ON n.oid = c.relnamespace
	WHERE n.nspname = $1 AND con.contype IN ('p', 'u')
	ORDER BY c.relname, con.conname`

const INDEXES = `
	SELECT i.relname AS name, t.relname AS tbl, ix.indisunique AS unique, ix.indisvalid AS valid,
	       am.amname AS method, pg_get_expr(ix.indpred, ix.indrelid) AS predicate,
	       ARRAY(
	         SELECT pg_get_indexdef(ix.indexrelid, k, true)
	         FROM generate_series(1, ix.indnkeyatts) AS k ORDER BY k
	       ) AS cols,
	       ARRAY(
	         SELECT CASE WHEN oc.opcdefault THEN NULL ELSE oc.opcname::text END
	         FROM unnest(ix.indclass::oid[]) WITH ORDINALITY AS u(opc, ord)
	         JOIN pg_opclass oc ON oc.oid = u.opc
	         ORDER BY u.ord
	       ) AS opclass,
	       EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid) AS constraint_backed
	FROM pg_index ix
	JOIN pg_class i ON i.oid = ix.indexrelid
	JOIN pg_class t ON t.oid = ix.indrelid
	JOIN pg_namespace n ON n.oid = t.relnamespace
	JOIN pg_am am ON am.oid = i.relam
	WHERE n.nspname = $1`

const ENUMS = `
	SELECT t.typname AS name,
	       ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS labels,
	       obj_description(t.oid, 'pg_type') AS comment
	FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
	WHERE n.nspname = $1 AND t.typtype = 'e'`

const normaliseOption = (text: string | null) =>
	text === null
		? Effect.succeed(Option.none<string>())
		: Effect.map(normaliseExpression(text), Option.some)

const column = (row: ColumnRow): Effect.Effect<CatalogColumn> =>
	Effect.map(normaliseOption(row.expr), (expr) => ({
		name: row.name,
		pgType: row.type,
		nullable: !row.notnull,
		default: row.generated === "" ? expr : Option.none(),
		generated: row.generated === "" ? Option.none() : expr,
		comment: Option.fromNullishOr(row.comment),
	}))

/** An index column as `pg_get_indexdef` prints it: a name, or an expression. */
const indexColumn = (text: string) =>
	/^[a-z_][a-z0-9_$]*$/.test(text) || /^"([^"]|"")+"$/.test(text)
		? Effect.succeed(text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text)
		: normaliseExpression(text)

/** The catalog of `schema`. */
export const read = (
	schema: string
): Effect.Effect<CatalogModel, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.gen(function* () {
		const relations = yield* query<RelationRow>(RELATIONS, [schema])
		const columns = yield* query<ColumnRow>(COLUMNS, [schema])
		const constraints = yield* query<ConstraintRow>(CONSTRAINTS, [schema])
		const indexes = yield* query<IndexRow>(INDEXES, [schema])
		const enums = yield* query<EnumRow>(ENUMS, [schema])
		const columnsOf = yield* Effect.map(
			Effect.forEach(columns, (row) => Effect.map(column(row), (c) => [row.rel, c] as const)),
			(pairs) => Arr.groupBy(pairs, ([rel]) => rel)
		)
		const cols = (rel: string) => Arr.map(columnsOf[rel] ?? [], ([, c]) => c)
		const keysOf = (rel: string, contype: string) =>
			Arr.map(
				Arr.filter(constraints, (c) => c.rel === rel && c.contype === contype),
				(c) => c.cols
			)
		const tables = Arr.map(
			Arr.filter(relations, (r) => r.kind === "r" || r.kind === "p"),
			(r): CatalogTable => ({
				name: r.name,
				columns: cols(r.name),
				primaryKey: Option.getOrElse(Arr.head(keysOf(r.name, "p")), () => []),
				uniques: keysOf(r.name, "u"),
				comment: Option.fromNullishOr(r.comment),
			})
		)
		const views = Arr.map(
			Arr.filter(relations, (r) => r.kind === "v" || r.kind === "m"),
			(r): CatalogView => ({
				name: r.name,
				materialized: r.kind === "m",
				definition: r.definition ?? "",
				columns: Arr.map(cols(r.name), (c) => ({ name: c.name, pgType: c.pgType })),
				comment: Option.fromNullishOr(r.comment),
				columnComments: HashMap.fromIterable(
					Arr.getSomes(
						Arr.map(cols(r.name), (c) => Option.map(c.comment, (text) => [c.name, text] as const))
					)
				),
			})
		)
		const indexModels = yield* Effect.forEach(indexes, (row) =>
			Effect.gen(function* () {
				const indexColumns = yield* Effect.forEach(row.cols, indexColumn)
				const predicate = yield* normaliseOption(row.predicate)
				return {
					name: row.name,
					table: row.tbl,
					columns: indexColumns,
					opclass: row.opclass,
					predicate,
					unique: row.unique,
					method: row.method,
					valid: row.valid,
					constraint: row.constraint_backed,
				} satisfies CatalogIndex
			})
		)
		return {
			tables: HashMap.fromIterable(Arr.map(tables, (t) => [t.name, t] as const)),
			views: HashMap.fromIterable(Arr.map(views, (v) => [v.name, v] as const)),
			indexes: HashMap.fromIterable(Arr.map(indexModels, (i) => [i.name, i] as const)),
			enums: HashMap.fromIterable(
				Arr.map(
					enums,
					(e) =>
						[
							e.name,
							{ name: e.name, values: e.labels, comment: Option.fromNullishOr(e.comment) },
						] as const
				)
			),
		}
	})

// ============================================================================
// Declared views as the server prints them
// ============================================================================

export interface RenderedView {
	readonly definition: string
	readonly columns: ReadonlyArray<{ readonly name: string; readonly pgType: string }>
}

/**
 * Each declared (non-materialized) view created as a temporary view, read
 * back, and dropped, each in its own savepoint. `None` when it cannot be
 * created against the live schema (it reads something that does not exist
 * yet): the diff then treats it as changed.
 */
export const renderViews = (
	views: ReadonlyArray<ViewModel>
): Effect.Effect<
	HashMap.HashMap<string, Option.Option<RenderedView>>,
	never,
	SqlClient.SqlClient
> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.map(
			Effect.forEach(
				Arr.filter(views, (v) => !v.materialized),
				(view, i) => {
					const temp = `zz_projector_render_${i}`
					return pipe(
						sql.withTransaction(
							Effect.gen(function* () {
								yield* sql.unsafe(`CREATE TEMPORARY VIEW ${quoteIdent(temp)} AS ${view.text}`)
								const [def] = yield* sql.unsafe<{ definition: string }>(
									`SELECT pg_get_viewdef(${`'pg_temp.${temp}'`}::regclass, true) AS definition`
								).withoutTransform
								const columns = yield* sql.unsafe<{ name: string; type: string }>(
									`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
									 FROM pg_attribute a WHERE a.attrelid = 'pg_temp.${temp}'::regclass
									   AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`
								).withoutTransform
								yield* sql.unsafe(`DROP VIEW ${quoteIdent(temp)}`)
								return {
									definition: def?.definition ?? "",
									columns: Arr.map(columns, (c) => ({ name: c.name, pgType: c.type })),
								}
							})
						),
						Effect.option,
						Effect.map((rendered) => [view.name, rendered] as const)
					)
				}
			),
			HashMap.fromIterable
		)
	)
