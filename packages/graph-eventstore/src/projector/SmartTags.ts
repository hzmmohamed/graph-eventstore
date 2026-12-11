/**
 * PostGraphile smart-tag comments (projector runtime plan P0.2).
 *
 * Renders the comment text every imperative projector writes by hand today:
 * `@omit create,update,delete\n@foreignKey (a) references s.t (b)|@fieldName x\n<comment>`
 * for a table or view, `@omit\n<comment>` for an omitted column.
 * `@foreignKey` is table-level in PostGraphile, so it is only rendered on
 * tables and views.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Option } from "effect"
import * as Arr from "effect/Array"

import type {
	ColumnSpec,
	ForeignKeyTag,
	OmitTag,
	SmartTagSpec,
	TableModel,
	ViewModel,
} from "./Declaration.js"

const omitLine = (omit: OmitTag): string => (omit === true ? "@omit" : `@omit ${omit.join(",")}`)

/**
 * Key column lists as `a,b`: PostGraphile v5 splits `@primaryKey` / `@unique`
 * on "," without trimming.
 */
const keyList = (columns: ReadonlyArray<string>) => columns.join(",")

export const foreignKeyLine = (fk: ForeignKeyTag): string =>
	[
		`@foreignKey (${fk.columns.join(", ")}) references ${fk.references}`,
		...(fk.fieldName === undefined ? [] : [`@fieldName ${fk.fieldName}`]),
		...(fk.foreignFieldName === undefined ? [] : [`@foreignFieldName ${fk.foreignFieldName}`]),
	].join("|")

const tagLines = (tags: SmartTagSpec): ReadonlyArray<string> => [
	...(tags.omit === undefined ? [] : [omitLine(tags.omit)]),
	...(tags.primaryKey === undefined ? [] : [`@primaryKey ${keyList(tags.primaryKey)}`]),
	...Arr.map(tags.unique ?? [], (u) => `@unique ${keyList(u)}`),
	...Arr.map(tags.foreignKey ?? [], foreignKeyLine),
	...(tags.name === undefined ? [] : [`@name ${tags.name}`]),
]

/** The comment text of a table or view: its tags, then its comment. Empty when it has neither. */
export const render = (model: Pick<TableModel | ViewModel, "tags" | "comment">): string =>
	[...tagLines(model.tags), ...(model.comment === undefined ? [] : [model.comment])].join("\n")

/** The comment text of a column, when it has one. */
export const renderColumn = (column: ColumnSpec): Option.Option<string> => {
	const lines = [
		...(column.omit === undefined ? [] : [omitLine(column.omit)]),
		...(column.rename === undefined ? [] : [`@name ${column.rename}`]),
		...(column.comment === undefined ? [] : [column.comment]),
	]
	return lines.length === 0 ? Option.none() : Option.some(lines.join("\n"))
}

/** A comment text as an `E'…'` literal: backslashes, quotes and newlines escaped. */
export const literal = (text: string): string =>
	`E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''").replaceAll("\n", "\\n")}'`

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * The `COMMENT ON` statements for a table or view in `schema`: the relation's
 * comment (always, so a dropped comment is cleared) and each column that has
 * one.
 */
export const statements = (
	schema: string,
	model:
		| { readonly kind: "table"; readonly table: TableModel }
		| { readonly kind: "view"; readonly view: ViewModel }
): ReadonlyArray<string> => {
	const relation = model.kind === "table" ? model.table : model.view
	const qualified = `${quoteIdent(schema)}.${quoteIdent(relation.name)}`
	const objectKind =
		model.kind === "table" ? "TABLE" : model.view.materialized ? "MATERIALIZED VIEW" : "VIEW"
	const text = render(relation)
	const columns: ReadonlyArray<{ readonly name: string } & ColumnSpec> =
		model.kind === "table" ? model.table.columns : model.view.columns
	return [
		`COMMENT ON ${objectKind} ${qualified} IS ${text === "" ? "NULL" : literal(text)}`,
		...Arr.getSomes(
			Arr.map(columns, (column) =>
				Option.map(
					renderColumn(column),
					(body) => `COMMENT ON COLUMN ${qualified}.${quoteIdent(column.name)} IS ${literal(body)}`
				)
			)
		),
	]
}
