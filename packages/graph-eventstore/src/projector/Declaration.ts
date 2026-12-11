/**
 * The declaration model (projector runtime plan P0.2; findings F§4.1, §4.6).
 *
 * A projector declares its tables, indexes, views and enums as `ddl`
 * statements plus options (comment, smart tags, column comments, LWW groups).
 * `declare` parses them into `TableModel` / `IndexModel` / `ViewModel` /
 * `EnumModel`, shaped like effect-qb's `TableModel` / `ColumnModel` so the
 * Effect 4 port is a swap. Statements that cannot be read become `problems`
 * (Diagnostics of kind `NOT_A_CREATE`); `Lint.lint` checks the rest.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Effect, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"

import type { DdlText } from "./Ddl.js"
import type { Diagnostic } from "./Lint.js"
import { deparse, field, isNode, list, parseDeclaration, str, svals, unwrap } from "./Parse.js"
import type { AstNode, ParsedStatement, StatementKind } from "./Parse.js"

// ============================================================================
// Options (what the author writes beside the DDL)
// ============================================================================

/** A PostGraphile `@foreignKey` smart tag: `references` is `schema.table (cols)`. */
export interface ForeignKeyTag {
	readonly columns: ReadonlyArray<string>
	readonly references: string
	readonly fieldName?: string
	readonly foreignFieldName?: string
}

/** `true` renders `@omit`; a list renders `@omit create,update,delete`. */
export type OmitTag = true | ReadonlyArray<string>

export interface SmartTagSpec {
	readonly omit?: OmitTag
	readonly primaryKey?: ReadonlyArray<string>
	readonly unique?: ReadonlyArray<ReadonlyArray<string>>
	readonly foreignKey?: ReadonlyArray<ForeignKeyTag>
	readonly name?: string
}

export interface ColumnSpec {
	readonly comment?: string
	readonly omit?: OmitTag
	/** PostGraphile `@name`. */
	readonly rename?: string
}

/**
 * An LWW stamp group: its name (stamped by `<g>_at` and `<g>_event`), or its
 * name with the stamp columns the DDL already has under other names.
 */
export type LwwGroup =
	| string
	| { readonly group: string; readonly at: string; readonly event: string }

export interface TableOptions {
	readonly comment?: string
	readonly tags?: SmartTagSpec
	/** Column comments: the text, or the text with column smart tags. */
	readonly columns?: Readonly<Record<string, string | ColumnSpec>>
	/**
	 * LWW stamp groups. A named group adds `<g>_at TIMESTAMPTZ NOT NULL` and
	 * `<g>_event TEXT NOT NULL` (`@omit`) unless the DDL declares them; a group
	 * with its own stamp columns uses those, which the DDL must declare.
	 */
	readonly lww?: ReadonlyArray<LwwGroup>
	/**
	 * Groups whose columns only restates write (a recompute's output): written
	 * unconditionally, with no stamp. A restate runs once per key per batch, so
	 * there is one writer.
	 */
	readonly restated?: ReadonlyArray<string>
	/**
	 * A `TIMESTAMPTZ` column kept at the greatest stamp time of the writes the
	 * row has seen (an `updated_at`): set on insert, `GREATEST` on update. It
	 * equals what an `updated_at = GREATEST(updated_at, occurred_at)` beside
	 * each guarded write gives, in any arrival order.
	 */
	readonly touch?: string
	/** Delta columns; `undo` gives the table a contribution log (P1.4). */
	readonly deltas?: { readonly undo: boolean }
	/** Parsed for the name only: no lint, no diff (escape hatch 3, F§4.5). */
	readonly unchecked?: boolean
}

export interface ViewOptions {
	readonly comment?: string
	readonly tags?: SmartTagSpec
	readonly columns?: Readonly<Record<string, string | ColumnSpec>>
}

// ============================================================================
// Models
// ============================================================================

export interface ColumnModel {
	readonly name: string
	/** The type as `format_type` prints it: `integer`, `timestamp with time zone`, `day_of_week[]`. */
	readonly pgType: string
	readonly nullable: boolean
	/** Default expression, deparsed. */
	readonly default?: string
	/** `GENERATED ALWAYS AS (…) STORED` expression, deparsed. */
	readonly generated?: string
	readonly comment?: string
	readonly omit?: OmitTag
	/** PostGraphile `@name`. */
	readonly rename?: string
}

export interface TableModel {
	readonly name: string
	/** The name the statement creates (equal to `name` unless the declaration is wrong). */
	readonly statementName: string
	readonly columns: ReadonlyArray<ColumnModel>
	readonly primaryKey: ReadonlyArray<string>
	readonly uniques: ReadonlyArray<ReadonlyArray<string>>
	/** CHECK expressions, deparsed. */
	readonly checks: ReadonlyArray<string>
	readonly partitioned: boolean
	readonly comment?: string
	readonly tags: SmartTagSpec
	/** The LWW group names. */
	readonly lww: ReadonlyArray<string>
	/** Each LWW group's stamp columns. */
	readonly stamps: Readonly<Record<string, { readonly at: string; readonly event: string }>>
	readonly restated: ReadonlyArray<string>
	readonly touch?: string
	readonly deltas?: { readonly undo: boolean }
	readonly unchecked: boolean
	readonly text: string
	/** Columns the model adds to what the DDL creates (LWW stamps it leaves out). */
	readonly addedColumns: ReadonlyArray<string>
}

export interface IndexModel {
	readonly name: string
	readonly table: string
	/** Column names, or deparsed expressions. */
	readonly columns: ReadonlyArray<string>
	/** The operator class per column, `null` for the default. */
	readonly opclass: ReadonlyArray<string | null>
	readonly predicate?: string
	readonly unique: boolean
	readonly method: string
	readonly text: string
}

export interface ViewModel {
	readonly name: string
	readonly statementName: string
	/** The query, deparsed (libpg_query's canonical form). */
	readonly text: string
	/** Relations the query reads (its range tables, CTEs excluded); `schema.name` when qualified. */
	readonly dependsOn: ReadonlyArray<string>
	readonly materialized: boolean
	readonly comment?: string
	readonly tags: SmartTagSpec
	readonly columns: ReadonlyArray<{ readonly name: string } & ColumnSpec>
}

export interface EnumModel {
	readonly name: string
	readonly values: ReadonlyArray<string>
	readonly comment?: string
}

export interface ProjectorDeclaration {
	readonly tables: ReadonlyArray<TableModel>
	readonly indexes: ReadonlyArray<IndexModel>
	readonly views: ReadonlyArray<ViewModel>
	readonly enums: ReadonlyArray<EnumModel>
	/** Statements that could not be read as the declaration asked (`NOT_A_CREATE`). */
	readonly problems: ReadonlyArray<Diagnostic>
}

/**
 * Column base types the emitter carries (P0.4's carrier map), as
 * `format_type` names. A column of another type is `UNTYPED_COLUMN` unless the
 * declaration names it (`.enum`, `knownTypes`) or the table is `unchecked`.
 */
export const KNOWN_COLUMN_TYPES: HashSet.HashSet<string> = HashSet.make(
	"text",
	"character varying",
	"integer",
	"bigint",
	"smallint",
	"numeric",
	"double precision",
	"real",
	"boolean",
	"date",
	"time without time zone",
	"timestamp with time zone",
	"jsonb",
	"uuid",
	"geometry",
	"geography"
)

// ============================================================================
// Declaration items (what the builder collects)
// ============================================================================

export type DeclarationItem =
	| {
			readonly _tag: "Table"
			readonly name: string
			readonly ddl: DdlText
			readonly options: TableOptions
	  }
	| { readonly _tag: "Index"; readonly ddl: DdlText }
	| {
			readonly _tag: "View"
			readonly name: string
			readonly ddl: DdlText
			readonly options: ViewOptions
	  }
	| {
			readonly _tag: "Enum"
			readonly name: string
			readonly values: ReadonlyArray<string>
			readonly comment?: string
	  }

export const table = (name: string, ddl: DdlText, options: TableOptions = {}): DeclarationItem => ({
	_tag: "Table",
	name,
	ddl,
	options,
})

export const index = (ddl: DdlText): DeclarationItem => ({ _tag: "Index", ddl })

export const view = (name: string, ddl: DdlText, options: ViewOptions = {}): DeclarationItem => ({
	_tag: "View",
	name,
	ddl,
	options,
})

export const enumType = (
	name: string,
	values: ReadonlyArray<string>,
	options: { readonly comment?: string } = {}
): DeclarationItem => ({ _tag: "Enum", name, values, ...options })

// ============================================================================
// Types
// ============================================================================

/** `pg_catalog` internal names → `format_type` names. */
const TYPE_NAMES: Readonly<Record<string, string>> = {
	int: "integer",
	int4: "integer",
	integer: "integer",
	int8: "bigint",
	int2: "smallint",
	bool: "boolean",
	float8: "double precision",
	float4: "real",
	varchar: "character varying",
	bpchar: "character",
	decimal: "numeric",
	timestamptz: "timestamp with time zone",
	timestamp: "timestamp without time zone",
	time: "time without time zone",
	timetz: "time with time zone",
}

/** PostGIS spatial subtypes as `format_type` spells them (the parser lowercases them). */
const SPATIAL_SUBTYPES: Readonly<Record<string, string>> = Object.fromEntries(
	Arr.flatMap(
		[
			"Geometry",
			"Point",
			"LineString",
			"Polygon",
			"MultiPoint",
			"MultiLineString",
			"MultiPolygon",
			"GeometryCollection",
		],
		(t) =>
			Arr.map(
				["", "Z", "M", "ZM"],
				(suffix) => [`${t}${suffix}`.toLowerCase(), `${t}${suffix}`] as const
			)
	)
)

const isSpatial = (base: string) => base === "geometry" || base === "geography"

const typmodText = (base: string, node: AstNode): string =>
	pipe(
		unwrap(node),
		Option.filter(([kind]) => kind === "ColumnRef" && isSpatial(base)),
		Option.flatMap(([, body]) => Arr.last(svals(list(body, "fields")))),
		Option.map((name) => SPATIAL_SUBTYPES[name] ?? name),
		Option.getOrElse(() => deparse(node))
	)

/** A `TypeName` node as `format_type` would print it. */
export const normaliseType = (typeName: AstNode): string => {
	const names = svals(list(typeName, "names"))
	const raw = Option.getOrElse(Arr.last(names), () => "")
	const base = TYPE_NAMES[raw] ?? raw
	const mods = list(typeName, "typmods")
	const withMods =
		mods.length === 0 ? base : `${base}(${Arr.map(mods, (m) => typmodText(base, m)).join(",")})`
	return `${withMods}${"[]".repeat(list(typeName, "arrayBounds").length)}`
}

/** The base of a type: no typmods, no array brackets (`numeric(10,2)[]` → `numeric`). */
export const baseType = (pgType: string): string =>
	pgType.replace(/\[\]/g, "").replace(/\(.*\)$/, "")

// ============================================================================
// Statement → model
// ============================================================================

const constraintsOf = (nodes: ReadonlyArray<AstNode>): ReadonlyArray<AstNode> =>
	Arr.getSomes(Arr.map(nodes, (n) => field(n, "Constraint")))

const exprText = (c: AstNode, key: string): Option.Option<string> =>
	Option.map(field(c, key), deparse)

const keysOf = (c: AstNode): ReadonlyArray<string> => svals(list(c, "keys"))

const columnSpec = (spec: string | ColumnSpec | undefined): ColumnSpec =>
	spec === undefined ? {} : typeof spec === "string" ? { comment: spec } : spec

const withSpec = (column: ColumnModel, spec: ColumnSpec): ColumnModel => ({
	...column,
	...(spec.comment === undefined ? {} : { comment: spec.comment }),
	...(spec.omit === undefined ? {} : { omit: spec.omit }),
	...(spec.rename === undefined ? {} : { rename: spec.rename }),
})

const tableModel = (name: string, parsed: ParsedStatement, options: TableOptions): TableModel => {
	const elements = list(parsed.ast, "tableElts")
	const tableConstraints = constraintsOf(elements)
	const columnDefs = Arr.getSomes(Arr.map(elements, (n) => field(n, "ColumnDef")))
	const columnPk = Arr.getSomes(
		Arr.map(columnDefs, (def) =>
			Arr.some(constraintsOf(list(def, "constraints")), (c) => c.contype === "CONSTR_PRIMARY")
				? str(def, "colname")
				: Option.none()
		)
	)
	const primaryKey = Arr.appendAll(
		columnPk,
		Arr.flatMap(
			Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_PRIMARY"),
			keysOf
		)
	)
	const declared = Arr.map(columnDefs, (def): ColumnModel => {
		const name = Option.getOrElse(str(def, "colname"), () => "")
		const constraints = constraintsOf(list(def, "constraints"))
		const has = (contype: string) => Arr.some(constraints, (c) => c.contype === contype)
		const expr = (contype: string, key: string) =>
			Option.flatMap(
				Arr.findFirst(constraints, (c) => c.contype === contype),
				(c) => exprText(c, key)
			)
		return {
			name,
			pgType: Option.match(field(def, "typeName"), { onNone: () => "", onSome: normaliseType }),
			nullable: !(has("CONSTR_NOTNULL") || has("CONSTR_PRIMARY") || Arr.contains(primaryKey, name)),
			...Option.match(expr("CONSTR_DEFAULT", "raw_expr"), {
				onNone: () => ({}),
				onSome: (d) => ({ default: d }),
			}),
			...Option.match(expr("CONSTR_GENERATED", "raw_expr"), {
				onNone: () => ({}),
				onSome: (g) => ({ generated: g }),
			}),
		}
	})
	const groups = options.lww ?? []
	const lww = Arr.map(groups, (g) => (typeof g === "string" ? g : g.group))
	const stamps = Object.fromEntries(
		Arr.map(groups, (g) =>
			typeof g === "string"
				? ([g, { at: `${g}_at`, event: `${g}_event` }] as const)
				: ([g.group, { at: g.at, event: g.event }] as const)
		)
	)
	const named = Arr.filter(groups, (g): g is string => typeof g === "string")
	const declaredNames = HashSet.fromIterable(Arr.map(declared, (c) => c.name))
	const stampColumns = Arr.flatMap(
		named,
		(group): ReadonlyArray<ColumnModel> =>
			Arr.filter(
				[
					{ name: `${group}_at`, pgType: "timestamp with time zone", nullable: false },
					{ name: `${group}_event`, pgType: "text", nullable: false },
				],
				(c) => !HashSet.has(declaredNames, c.name)
			)
	)
	const stampNames = HashSet.fromIterable(Arr.flatMap(named, (g) => [`${g}_at`, `${g}_event`]))
	const columns = Arr.map(Arr.appendAll(declared, stampColumns), (column) => {
		const spec = columnSpec(options.columns?.[column.name])
		return HashSet.has(stampNames, column.name)
			? withSpec(column, {
					omit: true,
					comment:
						spec.comment ?? `Stamp of the act that set ${column.name.replace(/_(at|event)$/, "")}.`,
					...(spec.rename === undefined ? {} : { rename: spec.rename }),
				})
			: withSpec(column, spec)
	})
	const columnUniques = Arr.getSomes(
		Arr.map(columnDefs, (def) =>
			Arr.some(constraintsOf(list(def, "constraints")), (c) => c.contype === "CONSTR_UNIQUE")
				? Option.map(str(def, "colname"), (c) => [c])
				: Option.none()
		)
	)
	return {
		name,
		statementName: parsed.name,
		columns,
		primaryKey,
		uniques: Arr.appendAll(
			columnUniques,
			Arr.map(
				Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_UNIQUE"),
				keysOf
			)
		),
		checks: Arr.appendAll(
			Arr.flatMap(columnDefs, (def) =>
				Arr.getSomes(
					Arr.map(
						Arr.filter(
							constraintsOf(list(def, "constraints")),
							(c) => c.contype === "CONSTR_CHECK"
						),
						(c) => exprText(c, "raw_expr")
					)
				)
			),
			Arr.getSomes(
				Arr.map(
					Arr.filter(tableConstraints, (c) => c.contype === "CONSTR_CHECK"),
					(c) => exprText(c, "raw_expr")
				)
			)
		),
		partitioned: Option.isSome(field(parsed.ast, "partspec")),
		...(options.comment === undefined ? {} : { comment: options.comment }),
		tags: options.tags ?? {},
		lww,
		stamps,
		restated: options.restated ?? [],
		...(options.touch === undefined ? {} : { touch: options.touch }),
		...(options.deltas === undefined ? {} : { deltas: options.deltas }),
		unchecked: options.unchecked === true,
		text: parsed.text,
		addedColumns: Arr.map(stampColumns, (c) => c.name),
	}
}

const indexModel = (parsed: ParsedStatement): IndexModel => {
	const elems = Arr.getSomes(Arr.map(list(parsed.ast, "indexParams"), (p) => field(p, "IndexElem")))
	return {
		name: parsed.name,
		table: pipe(
			field(parsed.ast, "relation"),
			Option.flatMap((r) => str(r, "relname")),
			Option.getOrElse(() => "")
		),
		columns: Arr.map(elems, (e) =>
			Option.getOrElse(str(e, "name"), () =>
				Option.match(field(e, "expr"), { onNone: () => "", onSome: (x) => `(${deparse(x)})` })
			)
		),
		opclass: Arr.map(elems, (e) => Option.getOrNull(Arr.last(svals(list(e, "opclass"))))),
		...Option.match(exprText(parsed.ast, "whereClause"), {
			onNone: () => ({}),
			onSome: (predicate) => ({ predicate }),
		}),
		unique: parsed.ast.unique === true,
		method: Option.getOrElse(str(parsed.ast, "accessMethod"), () => "btree"),
		text: parsed.text,
	}
}

/** Every node of a kind anywhere under `node`. */
const collect = (node: unknown, kind: string): ReadonlyArray<AstNode> =>
	Array.isArray(node)
		? Arr.flatMap(node, (n) => collect(n, kind))
		: isNode(node)
			? Arr.flatMap(Object.entries(node), ([key, value]) =>
					key === kind && isNode(value) ? [value, ...collect(value, kind)] : collect(value, kind)
				)
			: []

/** The relations a query reads: its range tables, minus the names its CTEs define. */
export const rangeTables = (query: AstNode): ReadonlyArray<string> => {
	const ctes = HashSet.fromIterable(
		Arr.getSomes(Arr.map(collect(query, "CommonTableExpr"), (cte) => str(cte, "ctename")))
	)
	const relations = Arr.getSomes(
		Arr.map(collect(query, "RangeVar"), (rv) =>
			Option.map(str(rv, "relname"), (rel) =>
				Option.match(str(rv, "schemaname"), {
					onNone: () => rel,
					onSome: (schema) => `${schema}.${rel}`,
				})
			)
		)
	)
	return Arr.dedupe(Arr.filter(relations, (rel) => !HashSet.has(ctes, rel)))
}

const viewModel = (name: string, parsed: ParsedStatement, options: ViewOptions): ViewModel => {
	const query = Option.getOrElse(field(parsed.ast, "query"), () => ({}))
	return {
		name,
		statementName: parsed.name,
		text: deparse(query),
		dependsOn: rangeTables(query),
		materialized: parsed.kind === "materialized_view",
		...(options.comment === undefined ? {} : { comment: options.comment }),
		tags: options.tags ?? {},
		columns: Arr.map(Object.entries(options.columns ?? {}), ([column, spec]) => ({
			name: column,
			...columnSpec(spec),
		})),
	}
}

// ============================================================================
// declare
// ============================================================================

interface Parsed {
	readonly tables: ReadonlyArray<TableModel>
	readonly indexes: ReadonlyArray<IndexModel>
	readonly views: ReadonlyArray<ViewModel>
	readonly enums: ReadonlyArray<EnumModel>
	readonly problems: ReadonlyArray<Diagnostic>
}

const none: Parsed = { tables: [], indexes: [], views: [], enums: [], problems: [] }

const notACreate = (declaration: string, detail: string): Parsed => ({
	...none,
	problems: [{ kind: "NOT_A_CREATE", detail, declaration }],
})

const expecting = (
	item: { readonly ddl: DdlText },
	declaration: string,
	slot: string,
	kinds: ReadonlyArray<StatementKind>,
	model: (parsed: ParsedStatement) => Parsed
): Effect.Effect<Parsed> =>
	parseDeclaration(item.ddl).pipe(
		Effect.map((parsed) =>
			Arr.contains(kinds, parsed.kind)
				? model(parsed)
				: notACreate(
						declaration,
						`${slot} takes ${kinds.join(" or ")}, got a ${parsed.kind} statement`
					)
		),
		Effect.catchTag("DdlParseError", (e) =>
			Effect.succeed(
				notACreate(declaration, `${e.kind === "SYNTAX" ? "syntax error: " : ""}${e.reason}`)
			)
		)
	)

const declareItem = (item: DeclarationItem): Effect.Effect<Parsed> =>
	pipe(
		Match.value(item),
		Match.tagsExhaustive({
			Table: (t) =>
				expecting(t, t.name, ".table", ["table"], (parsed) => ({
					...none,
					tables: [tableModel(t.name, parsed, t.options)],
				})),
			Index: (i) =>
				expecting(i, "index", ".index", ["index"], (parsed) => ({
					...none,
					indexes: [indexModel(parsed)],
				})),
			View: (v) =>
				expecting(v, v.name, ".view", ["view", "materialized_view"], (parsed) => ({
					...none,
					views: [viewModel(v.name, parsed, v.options)],
				})),
			Enum: (e) =>
				Effect.succeed({
					...none,
					enums: [
						{
							name: e.name,
							values: e.values,
							...(e.comment === undefined ? {} : { comment: e.comment }),
						},
					],
				}),
		})
	)

/** Parses every item; statements that cannot be read land in `problems`. */
export const declare = (
	items: ReadonlyArray<DeclarationItem>
): Effect.Effect<ProjectorDeclaration> =>
	Effect.forEach(items, declareItem).pipe(
		Effect.map((parts) =>
			Arr.reduce(parts, none, (acc, p) => ({
				tables: [...acc.tables, ...p.tables],
				indexes: [...acc.indexes, ...p.indexes],
				views: [...acc.views, ...p.views],
				enums: [...acc.enums, ...p.enums],
				problems: [...acc.problems, ...p.problems],
			}))
		)
	)
