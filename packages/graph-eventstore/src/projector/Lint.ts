/**
 * The declaration lint (projector runtime plan P0.2; findings F§4.2).
 *
 * Kinds checked here: `NOT_A_CREATE` (from `declare`), `NAME_MISMATCH`,
 * `UNKNOWN_FK_TARGET`, `UNTYPED_COLUMN`, `VIEW_ORDER`, `LWW_COLUMNS`.
 * `COMMENT_DRIFT` comes from the catalog diff (P0.7); `MISSING_SHARD_COLUMN`
 * and `PARTITION_KEY` from the shard declaration (P1.1). Tables declared
 * `unchecked` are skipped by every rule but the name rules.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Result, HashMap, HashSet, Option, pipe } from "effect"
import * as Arr from "effect/Array"

import { baseType, KNOWN_COLUMN_TYPES } from "./Declaration.js"
import type { ProjectorDeclaration, SmartTagSpec, TableModel, ViewModel } from "./Declaration.js"

export type DiagnosticKind =
	| "NOT_A_CREATE"
	| "NAME_MISMATCH"
	| "UNKNOWN_FK_TARGET"
	| "UNTYPED_COLUMN"
	| "VIEW_ORDER"
	| "LWW_COLUMNS"
	| "COMMENT_DRIFT"
	| "MISSING_SHARD_COLUMN"
	| "PARTITION_KEY"

export interface Diagnostic {
	readonly kind: DiagnosticKind
	readonly detail: string
	/** The declared name of the table, view or index the finding is about. */
	readonly declaration: string
}

export interface LintOptions {
	/** The projector's schema: a smart-tag FK into it must target a declared relation. */
	readonly schema?: string
	/** Tables outside the projector a smart-tag FK may reference (`auth.user`, `network_model.projects`). */
	readonly knownExternalTables?: ReadonlyArray<string>
	/** Column types declared outside the projector (`day_of_week`, created by `.escape` in `public`). */
	readonly knownTypes?: ReadonlyArray<string>
}

const checkedTables = (declaration: ProjectorDeclaration): ReadonlyArray<TableModel> =>
	Arr.filter(declaration.tables, (t) => !t.unchecked)

const diagnostic = (kind: DiagnosticKind, declaration: string, detail: string): Diagnostic => ({
	kind,
	detail,
	declaration,
})

// ============================================================================
// Views in dependency order
// ============================================================================

interface Visit {
	readonly done: HashSet.HashSet<string>
	readonly order: ReadonlyArray<ViewModel>
	readonly cycle: Option.Option<ReadonlyArray<string>>
}

/**
 * The views ordered so each comes after the views it reads; `Left` with the
 * cycle when there is one. Tables are not ordered: they never read views.
 */
export const orderViews = (
	views: ReadonlyArray<ViewModel>
): Result.Result<ReadonlyArray<ViewModel>, ReadonlyArray<string>> => {
	const byName = HashMap.fromIterable(Arr.map(views, (v) => [v.name, v] as const))
	const visit = (state: Visit, name: string, path: ReadonlyArray<string>): Visit =>
		Option.isSome(state.cycle) || HashSet.has(state.done, name)
			? state
			: Arr.contains(path, name)
				? { ...state, cycle: Option.some([...Arr.dropWhile(path, (p) => p !== name), name]) }
				: Option.match(HashMap.get(byName, name), {
						onNone: () => state,
						onSome: (view) => {
							const after = Arr.reduce(view.dependsOn, state, (s, dep) =>
								visit(s, dep, [...path, name])
							)
							return Option.isSome(after.cycle)
								? after
								: { ...after, done: HashSet.add(after.done, name), order: [...after.order, view] }
						},
					})
	const start: Visit = { done: HashSet.empty(), order: [], cycle: Option.none() }
	const result = Arr.reduce(views, start, (s, v) => visit(s, v.name, []))
	return Option.match(result.cycle, {
		onNone: () => Result.succeed(result.order),
		onSome: Result.fail,
	})
}

// ============================================================================
// Rules
// ============================================================================

const nameRules = (declaration: ProjectorDeclaration): ReadonlyArray<Diagnostic> => {
	const tableNames = HashSet.fromIterable([
		...Arr.map(declaration.tables, (t) => t.name),
		...Arr.map(
			Arr.filter(declaration.views, (v) => v.materialized),
			(v) => v.name
		),
	])
	const relations = HashSet.union(
		tableNames,
		HashSet.fromIterable(Arr.map(declaration.views, (v) => v.name))
	)
	return [
		...Arr.getSomes(
			Arr.map([...declaration.tables, ...declaration.views], (r) =>
				r.statementName === r.name
					? Option.none()
					: Option.some(
							diagnostic(
								"NAME_MISMATCH",
								r.name,
								`declared as ${r.name}, but the statement creates ${r.statementName}`
							)
						)
			)
		),
		...Arr.getSomes(
			Arr.map(declaration.indexes, (i) =>
				HashSet.has(tableNames, i.table)
					? Option.none()
					: Option.some(
							diagnostic(
								"NAME_MISMATCH",
								i.name,
								`indexes ${i.table}, which this projector does not declare`
							)
						)
			)
		),
		...Arr.flatMap(declaration.views, (v) =>
			Arr.getSomes(
				Arr.map(v.dependsOn, (rel) =>
					HashSet.has(relations, rel)
						? Option.none()
						: Option.some(
								diagnostic(
									"NAME_MISMATCH",
									v.name,
									`reads ${rel}, which this projector does not declare (a projector reads only its own schema)`
								)
							)
				)
			)
		),
	]
}

const FK_REFERENCE = /^\s*(?:([A-Za-z_][\w$]*)\.)?([A-Za-z_][\w$]*)\s*\(([^)]*)\)\s*$/

const foreignKeyRules = (
	declaration: ProjectorDeclaration,
	options: LintOptions
): ReadonlyArray<Diagnostic> => {
	const own = HashSet.fromIterable([
		...Arr.map(declaration.tables, (t) => t.name),
		...Arr.map(declaration.views, (v) => v.name),
	])
	const external = HashSet.fromIterable(options.knownExternalTables ?? [])
	const check = (relation: string, tags: SmartTagSpec): ReadonlyArray<Diagnostic> =>
		Arr.getSomes(
			Arr.map(tags.foreignKey ?? [], (fk) =>
				pipe(
					Option.fromNullishOr(FK_REFERENCE.exec(fk.references)),
					Option.match({
						onNone: () =>
							Option.some(
								diagnostic(
									"UNKNOWN_FK_TARGET",
									relation,
									`cannot read "${fk.references}" (expected "schema.table (columns)")`
								)
							),
						onSome: ([, schema, target]) => {
							const inOwnSchema = schema === undefined || schema === options.schema
							const known = inOwnSchema
								? HashSet.has(own, target ?? "")
								: HashSet.has(external, `${schema}.${target}`)
							return known
								? Option.none()
								: Option.some(
										diagnostic(
											"UNKNOWN_FK_TARGET",
											relation,
											inOwnSchema
												? `@foreignKey references ${target}, which this projector does not declare`
												: `@foreignKey references ${schema}.${target}, which is neither declared nor a known external table`
										)
									)
						},
					})
				)
			)
		)
	return [
		...Arr.flatMap(checkedTables(declaration), (t) => check(t.name, t.tags)),
		...Arr.flatMap(declaration.views, (v) => check(v.name, v.tags)),
	]
}

const typeRules = (
	declaration: ProjectorDeclaration,
	options: LintOptions
): ReadonlyArray<Diagnostic> => {
	const known = HashSet.union(
		KNOWN_COLUMN_TYPES,
		HashSet.fromIterable([
			...Arr.map(declaration.enums, (e) => e.name),
			...(options.knownTypes ?? []),
		])
	)
	return Arr.flatMap(checkedTables(declaration), (t) =>
		Arr.getSomes(
			Arr.map(t.columns, (c) =>
				HashSet.has(known, baseType(c.pgType))
					? Option.none()
					: Option.some(
							diagnostic(
								"UNTYPED_COLUMN",
								t.name,
								`${t.name}.${c.name} is ${c.pgType}, which the emitter has no carrier for (declare it with .enum or knownTypes, or mark the table unchecked)`
							)
						)
			)
		)
	)
}

const lwwRules = (table: TableModel): ReadonlyArray<Diagnostic> =>
	Arr.flatMap(table.lww, (group) => {
		const stamp = table.stamps[group] ?? { at: `${group}_at`, event: `${group}_event` }
		return Arr.getSomes(
			Arr.map(
				[
					[stamp.at, "timestamp with time zone"],
					[stamp.event, "text"],
				] as const,
				([name, pgType]) =>
					Option.match(
						Arr.findFirst(table.columns, (c) => c.name === name),
						{
							onNone: () =>
								Option.some(
									diagnostic(
										"LWW_COLUMNS",
										table.name,
										`${table.name}.${name} stamps the ${group} group and is not declared`
									)
								),
							onSome: (c) =>
								c.pgType !== pgType || c.nullable
									? Option.some(
											diagnostic(
												"LWW_COLUMNS",
												table.name,
												`${table.name}.${c.name} stamps the ${group} group and must be ${pgType.toUpperCase()} NOT NULL, not ${c.pgType}${c.nullable ? " (nullable)" : ""}`
											)
										)
									: Option.none(),
						}
					)
			)
		)
	})

const viewOrderRules = (declaration: ProjectorDeclaration): ReadonlyArray<Diagnostic> =>
	Result.match(orderViews(declaration.views), {
		onSuccess: () => [],
		onFailure: (cycle) => [
			diagnostic(
				"VIEW_ORDER",
				Option.getOrElse(Arr.head(cycle), () => ""),
				`views read each other in a cycle: ${cycle.join(" → ")}`
			),
		],
	})

/** Every finding about a declaration; an empty list means it is clean. */
export const lint = (
	declaration: ProjectorDeclaration,
	options: LintOptions = {}
): ReadonlyArray<Diagnostic> => [
	...declaration.problems,
	...nameRules(declaration),
	...foreignKeyRules(declaration, options),
	...typeRules(declaration, options),
	...Arr.flatMap(checkedTables(declaration), lwwRules),
	...viewOrderRules(declaration),
]
