/**
 * The catalog diff (projector runtime plan P0.7; findings F§4.4): what DDL
 * brings a schema to its declaration, or why it cannot.
 *
 * | Change | Plan |
 * |---|---|
 * | new enum, table, view, index | `CREATE` (an index on an existing table: `CONCURRENTLY`, after the transaction) |
 * | enum value appended | `ALTER TYPE … ADD VALUE` |
 * | column added, nullable or with a default | `ALTER TABLE … ADD COLUMN` |
 * | column dropped | `ALTER TABLE … DROP COLUMN` (views reading the table are rebuilt) |
 * | `NOT NULL` dropped, default changed | `ALTER COLUMN … DROP NOT NULL` / `SET DEFAULT` / `DROP DEFAULT` |
 * | index changed, invalid, or no longer declared | `DROP INDEX CONCURRENTLY` (+ `CREATE … CONCURRENTLY`) |
 * | view changed, columns only appended | `CREATE OR REPLACE VIEW` |
 * | view changed otherwise | drop it and its dependents (dependents first), recreate in dependency order |
 * | comment or smart tag differs | `COMMENT ON` |
 * | anything else: a type change, `NOT NULL` tightened, a `NOT NULL` column added without a default, a generated expression changed, a key changed, an enum value removed or reordered | **drift**: no plan; the projector stops with {@link DeclarationDriftError} until the author bumps `.version(n)` and, for a type change, supplies `.migration(from, sql)` |
 *
 * Tables, views and indexes the declaration does not name are left alone
 * (the checkpoint, setup and undecodable-event tables, the contribution
 * logs), except an index on a declared table, which the declaration owns.
 *
 * The plan is computed without touching the database: the catalog is read
 * first (`Catalog.read`), and declared views are rendered by the server
 * (`Catalog.renderViews`) so a view compares by what it means, not by how it
 * is spelt.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Data, Effect, Result, HashMap, HashSet, Option, pipe } from "effect"
import * as Arr from "effect/Array"

import type { CatalogColumn, CatalogModel, RenderedView } from "./Catalog.js"
import type {
	ColumnModel,
	IndexModel,
	ProjectorDeclaration,
	TableModel,
	ViewModel,
} from "./Declaration.js"
import { appliedLogDdl, appliedLogName, quoteIdent } from "./Emit.js"
import { orderViews } from "./Lint.js"
import { normaliseExpression, qualifiedIndex } from "./Parse.js"
import type { DdlParseError } from "./Parse.js"
import * as SmartTags from "./SmartTags.js"

// ============================================================================
// Plan
// ============================================================================

export type StepKind = "create" | "add" | "alter" | "drop" | "replace" | "comment"

export interface Step {
	/** `transaction`: inside the setup's transaction; `concurrent`: after it commits, one by one. */
	readonly phase: "transaction" | "concurrent"
	readonly kind: StepKind
	/** What the step is about: `table x`, `column x.c`, `index i`, `view v`, `enum e`. */
	readonly object: string
	readonly sql: string
	/** For a concurrent index build: the index, its table, and the plain build for an empty table. */
	readonly index?: {
		readonly name: string
		readonly table: string
		readonly plain: string
	}
}

export interface DdlPlan {
	readonly steps: ReadonlyArray<Step>
	/** Relations in the schema the declaration does not name (left alone). */
	readonly undeclared: ReadonlyArray<string>
}

export class DeclarationDriftError extends Data.TaggedError("DeclarationDriftError")<{
	readonly projectorId: string
	readonly schema: string
	readonly drift: ReadonlyArray<string>
}> {
	override get message() {
		return `${this.schema}.${this.projectorId}: the schema has drifted from the declaration in ways the diff does not apply (bump .version(n), with .migration(from, sql) for a type change):\n- ${this.drift.join("\n- ")}`
	}
}

/** Whether a plan only (re)writes comments. */
export const isCommentsOnly = (plan: DdlPlan): boolean =>
	Arr.every(plan.steps, (s) => s.kind === "comment")

/** One line per step, for logs and `projection_setup.details`. */
export const describe = (plan: DdlPlan): ReadonlyArray<string> =>
	Arr.map(
		plan.steps,
		(s) => `${s.phase === "concurrent" ? "[concurrent] " : ""}${s.kind} ${s.object}`
	)

// ============================================================================
// Helpers
// ============================================================================

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`

const step = (
	kind: StepKind,
	object: string,
	sql: string,
	phase: Step["phase"] = "transaction"
): Step => ({ phase, kind, object, sql })

const commentStep = (object: string, target: string, text: Option.Option<string>): Step =>
	step(
		"comment",
		object,
		`COMMENT ON ${target} IS ${Option.match(text, { onNone: () => "NULL", onSome: SmartTags.literal })}`
	)

const optionText = (text: string): Option.Option<string> =>
	text === "" ? Option.none() : Option.some(text)

const sameOption = (a: Option.Option<string>, b: Option.Option<string>) =>
	Option.getOrNull(a) === Option.getOrNull(b)

const normaliseModelExpression = (text: string | undefined) =>
	text === undefined
		? Effect.succeed(Option.none<string>())
		: Effect.map(normaliseExpression(text), Option.some)

/** An index column of the model: a name, or `(expr)`, normalised as the catalog's are. */
const normaliseIndexColumn = (column: string) =>
	column.startsWith("(") && column.endsWith(")")
		? normaliseExpression(column.slice(1, -1))
		: Effect.succeed(column)

// ============================================================================
// Enums
// ============================================================================

interface PlanPart {
	readonly steps: ReadonlyArray<Step>
	readonly drift: ReadonlyArray<string>
}

const nothing: PlanPart = { steps: [], drift: [] }

const enumPlan = (
	schema: string,
	declaration: ProjectorDeclaration,
	catalog: CatalogModel
): PlanPart =>
	Arr.reduce(declaration.enums, nothing, (acc, e): PlanPart => {
		const target = `TYPE ${qualified(schema, e.name)}`
		const comment = commentStep(`enum ${e.name}`, target, Option.fromNullishOr(e.comment))
		return Option.match(HashMap.get(catalog.enums, e.name), {
			onNone: () => ({
				...acc,
				steps: [
					...acc.steps,
					step(
						"create",
						`enum ${e.name}`,
						`CREATE TYPE ${qualified(schema, e.name)} AS ENUM (${Arr.map(e.values, literal).join(", ")})`
					),
					comment,
				],
			}),
			onSome: (existing) => {
				const prefix = Arr.take(e.values, existing.values.length)
				if (!Arr.makeEquivalence((a: string, b: string) => a === b)(prefix, existing.values)) {
					return {
						...acc,
						drift: [
							...acc.drift,
							`enum ${e.name}: values (${existing.values.join(", ")}) are not a prefix of the declared (${e.values.join(", ")}): a value was removed or reordered`,
						],
					}
				}
				return {
					...acc,
					steps: [
						...acc.steps,
						...Arr.map(Arr.drop(e.values, existing.values.length), (value) =>
							step(
								"add",
								`enum ${e.name} value ${value}`,
								`ALTER ${target} ADD VALUE IF NOT EXISTS ${literal(value)}`
							)
						),
						...(sameOption(existing.comment, Option.fromNullishOr(e.comment)) ? [] : [comment]),
					],
				}
			},
		})
	})

// ============================================================================
// Tables
// ============================================================================

interface TablePlan extends PlanPart {
	/** Tables whose columns are dropped: the views reading them are rebuilt. */
	readonly reshaped: ReadonlyArray<string>
	/** Tables created by this plan: their indexes are built in the transaction. */
	readonly created: ReadonlyArray<string>
}

const columnDefinition = (c: ColumnModel) =>
	[
		quoteIdent(c.name),
		c.pgType,
		...(c.generated === undefined ? [] : [`GENERATED ALWAYS AS (${c.generated}) STORED`]),
		...(c.default === undefined ? [] : [`DEFAULT ${c.default}`]),
		...(c.nullable ? [] : ["NOT NULL"]),
	].join(" ")

const tableComments = (
	schema: string,
	table: TableModel,
	existing: Option.Option<{
		readonly comment: Option.Option<string>
		readonly columns: ReadonlyArray<CatalogColumn>
	}>
): ReadonlyArray<Step> => {
	const target = `TABLE ${qualified(schema, table.name)}`
	const wanted = optionText(SmartTags.render(table))
	const tableStep = Option.match(existing, {
		onNone: () => [commentStep(`table ${table.name}`, target, wanted)],
		onSome: (e) =>
			sameOption(e.comment, wanted) ? [] : [commentStep(`table ${table.name}`, target, wanted)],
	})
	const columnSteps = Arr.getSomes(
		Arr.map(table.columns, (c) => {
			const declared = SmartTags.renderColumn(c)
			const present = Option.flatMap(existing, (e) =>
				Option.flatMap(
					Arr.findFirst(e.columns, (x) => x.name === c.name),
					(x) => x.comment
				)
			)
			const columnTarget = `COLUMN ${qualified(schema, table.name)}.${quoteIdent(c.name)}`
			return Option.isNone(existing)
				? Option.map(declared, (text) =>
						commentStep(`column ${table.name}.${c.name}`, columnTarget, Option.some(text))
					)
				: sameOption(present, declared)
					? Option.none()
					: Option.some(commentStep(`column ${table.name}.${c.name}`, columnTarget, declared))
		})
	)
	return [...tableStep, ...columnSteps]
}

const columnPlan = (
	table: TableModel,
	declared: ColumnModel,
	present: CatalogColumn
): Effect.Effect<PlanPart> =>
	Effect.gen(function* () {
		const target = `ALTER TABLE ${quoteIdent(table.name)} ALTER COLUMN ${quoteIdent(declared.name)}`
		const object = `column ${table.name}.${declared.name}`
		const declaredDefault = yield* normaliseModelExpression(declared.default)
		const declaredGenerated = yield* normaliseModelExpression(declared.generated)
		const drift = [
			...(declared.pgType === present.pgType
				? []
				: [`${object}: type ${present.pgType} → ${declared.pgType}`]),
			...(declared.nullable || !present.nullable
				? []
				: [`${object}: NOT NULL added to an existing column`]),
			...(sameOption(declaredGenerated, present.generated)
				? []
				: [
						`${object}: generated expression ${Option.getOrElse(present.generated, () => "(none)")} → ${Option.getOrElse(declaredGenerated, () => "(none)")}`,
					]),
		]
		const steps = [
			...(declared.nullable && !present.nullable
				? [step("alter", object, `${target} DROP NOT NULL`)]
				: []),
			...(Option.isSome(declaredGenerated) || sameOption(declaredDefault, present.default)
				? []
				: [
						Option.match(declaredDefault, {
							onNone: () => step("alter", object, `${target} DROP DEFAULT`),
							onSome: (d) => step("alter", object, `${target} SET DEFAULT ${d}`),
						}),
					]),
		]
		return { steps, drift }
	})

const keyText = (keys: ReadonlyArray<string>) => keys.join(",")

const tablePlan = (
	schema: string,
	declaration: ProjectorDeclaration,
	catalog: CatalogModel
): Effect.Effect<TablePlan> =>
	Effect.map(
		Effect.forEach(
			Arr.filter(declaration.tables, (t) => !t.unchecked),
			(table): Effect.Effect<TablePlan> =>
				Option.match(HashMap.get(catalog.tables, table.name), {
					onNone: () =>
						Effect.succeed({
							steps: [
								step("create", `table ${table.name}`, table.text),
								...Arr.getSomes(
									Arr.map(table.addedColumns, (name) =>
										Option.map(
											Arr.findFirst(table.columns, (c) => c.name === name),
											(c) =>
												step(
													"create",
													`column ${table.name}.${c.name}`,
													`ALTER TABLE ${quoteIdent(table.name)} ADD COLUMN ${columnDefinition(c)}`
												)
										)
									)
								),
								...tableComments(schema, table, Option.none()),
							],
							drift: [],
							reshaped: [],
							created: [table.name],
						}),
					onSome: (existing) =>
						Effect.gen(function* () {
							const byName = HashMap.fromIterable(
								Arr.map(existing.columns, (c) => [c.name, c] as const)
							)
							const declaredNames = HashSet.fromIterable(Arr.map(table.columns, (c) => c.name))
							const added = Arr.filter(table.columns, (c) => !HashMap.has(byName, c.name))
							const dropped = Arr.filter(
								existing.columns,
								(c) => !HashSet.has(declaredNames, c.name)
							)
							const altered = yield* Effect.forEach(
								Arr.getSomes(
									Arr.map(table.columns, (c) =>
										Option.map(HashMap.get(byName, c.name), (present) => [c, present] as const)
									)
								),
								([c, present]) => columnPlan(table, c, present)
							)
							const addDrift = Arr.getSomes(
								Arr.map(added, (c) =>
									!c.nullable && c.default === undefined && c.generated === undefined
										? Option.some(
												`column ${table.name}.${c.name}: a NOT NULL column without a default cannot be added to existing rows`
											)
										: Option.none()
								)
							)
							const keyDrift = [
								...(keyText(table.primaryKey) === keyText(existing.primaryKey)
									? []
									: [
											`table ${table.name}: primary key (${keyText(existing.primaryKey)}) → (${keyText(table.primaryKey)})`,
										]),
								...(Arr.makeEquivalence((a: string, b: string) => a === b)(
									Arr.sort(Arr.map(table.uniques, keyText), (a: string, b: string) =>
										a < b ? -1 : a > b ? 1 : 0
									),
									Arr.sort(Arr.map(existing.uniques, keyText), (a: string, b: string) =>
										a < b ? -1 : a > b ? 1 : 0
									)
								)
									? []
									: [`table ${table.name}: unique constraints changed`]),
							]
							return {
								steps: [
									...Arr.map(added, (c) =>
										step(
											"add",
											`column ${table.name}.${c.name}`,
											`ALTER TABLE ${quoteIdent(table.name)} ADD COLUMN ${columnDefinition(c)}`
										)
									),
									...Arr.map(dropped, (c) =>
										step(
											"drop",
											`column ${table.name}.${c.name}`,
											`ALTER TABLE ${quoteIdent(table.name)} DROP COLUMN ${quoteIdent(c.name)}`
										)
									),
									...Arr.flatMap(altered, (a) => a.steps),
									...tableComments(schema, table, Option.some(existing)),
								],
								drift: [...addDrift, ...keyDrift, ...Arr.flatMap(altered, (a) => a.drift)],
								reshaped: dropped.length > 0 ? [table.name] : [],
								created: [],
							}
						}),
				})
		),
		(plans) => ({
			steps: Arr.flatMap(plans, (p) => p.steps),
			drift: Arr.flatMap(plans, (p) => p.drift),
			reshaped: Arr.flatMap(plans, (p) => p.reshaped),
			created: Arr.flatMap(plans, (p) => p.created),
		})
	)

/** Contribution logs of undoable delta tables that do not exist yet. */
const logPlan = (declaration: ProjectorDeclaration, catalog: CatalogModel): ReadonlyArray<Step> =>
	Arr.flatMap(
		Arr.filter(
			declaration.tables,
			(t) => t.deltas?.undo === true && !HashMap.has(catalog.tables, appliedLogName(t.name))
		),
		(t: TableModel) =>
			Arr.map(appliedLogDdl(t.name), (sql, i) =>
				step(i === 0 ? "create" : "comment", `table ${appliedLogName(t.name)}`, sql)
			)
	)

// ============================================================================
// Indexes
// ============================================================================

const sameIndex = (
	declared: IndexModel,
	columns: ReadonlyArray<string>,
	predicate: Option.Option<string>,
	present: CatalogModel["indexes"] extends HashMap.HashMap<string, infer I> ? I : never
) =>
	present.valid &&
	present.table === declared.table &&
	present.unique === declared.unique &&
	present.method === declared.method &&
	keyText(present.columns) === keyText(columns) &&
	JSON.stringify(present.opclass) === JSON.stringify(declared.opclass) &&
	sameOption(present.predicate, predicate)

const indexPlan = (
	schema: string,
	declaration: ProjectorDeclaration,
	catalog: CatalogModel,
	created: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<Step>, DdlParseError> =>
	Effect.gen(function* () {
		const declaredTables = HashSet.fromIterable(Arr.map(declaration.tables, (t) => t.name))
		const declaredIndexes = HashSet.fromIterable(Arr.map(declaration.indexes, (i) => i.name))
		const builds = yield* Effect.forEach(declaration.indexes, (index) =>
			Effect.gen(function* () {
				if (Arr.contains(created, index.table)) {
					return [step("create", `index ${index.name}`, index.text)]
				}
				const columns = yield* Effect.forEach(index.columns, normaliseIndexColumn)
				const predicate = yield* normaliseModelExpression(index.predicate)
				const present = HashMap.get(catalog.indexes, index.name)
				if (Option.exists(present, (p) => sameIndex(index, columns, predicate, p))) return []
				const build: Step = {
					phase: "concurrent",
					kind: "create",
					object: `index ${index.name}`,
					sql: yield* qualifiedIndex(index.text, schema, { concurrently: true }),
					index: {
						name: index.name,
						table: index.table,
						plain: yield* qualifiedIndex(index.text, schema, { concurrently: false }),
					},
				}
				return Option.isSome(present)
					? [
							step(
								"drop",
								`index ${index.name}`,
								`DROP INDEX CONCURRENTLY IF EXISTS ${qualified(schema, index.name)}`,
								"concurrent"
							),
							build,
						]
					: [build]
			})
		)
		const undeclared = Arr.getSomes(
			Arr.map(Arr.fromIterable(HashMap.values(catalog.indexes)), (i) =>
				!i.constraint &&
				HashSet.has(declaredTables, i.table) &&
				!HashSet.has(declaredIndexes, i.name)
					? Option.some(
							step(
								"drop",
								`index ${i.name}`,
								`DROP INDEX CONCURRENTLY IF EXISTS ${qualified(schema, i.name)}`,
								"concurrent"
							)
						)
					: Option.none()
			)
		)
		const flat = Arr.flatten(builds)
		return [
			...Arr.filter(flat, (s) => s.phase === "transaction"),
			...Arr.filter(flat, (s) => s.phase === "concurrent" && s.kind === "drop"),
			...undeclared,
			...Arr.filter(flat, (s) => s.phase === "concurrent" && s.kind === "create"),
		]
	})

// ============================================================================
// Views
// ============================================================================

const viewComments = (
	schema: string,
	view: ViewModel,
	existing: Option.Option<{
		readonly comment: Option.Option<string>
		readonly columnComments: HashMap.HashMap<string, string>
	}>
): ReadonlyArray<Step> => {
	const target = `${view.materialized ? "MATERIALIZED VIEW" : "VIEW"} ${qualified(schema, view.name)}`
	const wanted = optionText(SmartTags.render(view))
	const declaredColumns = HashSet.fromIterable(Arr.map(view.columns, (c) => c.name))
	return [
		...(Option.exists(existing, (e) => sameOption(e.comment, wanted))
			? []
			: [commentStep(`view ${view.name}`, target, wanted)]),
		...Arr.getSomes(
			Arr.map(view.columns, (c) => {
				const declared = SmartTags.renderColumn(c)
				const present = Option.flatMap(existing, (e) => HashMap.get(e.columnComments, c.name))
				return Option.isSome(existing) && sameOption(present, declared)
					? Option.none()
					: Option.some(
							commentStep(
								`column ${view.name}.${c.name}`,
								`COLUMN ${qualified(schema, view.name)}.${quoteIdent(c.name)}`,
								declared
							)
						)
			})
		),
		...Arr.getSomes(
			Arr.map(
				Option.match(existing, {
					onNone: () => [],
					onSome: (e) => Arr.fromIterable(HashMap.keys(e.columnComments)),
				}),
				(column) =>
					HashSet.has(declaredColumns, column)
						? Option.none()
						: Option.some(
								commentStep(
									`column ${view.name}.${column}`,
									`COLUMN ${qualified(schema, view.name)}.${quoteIdent(column)}`,
									Option.none()
								)
							)
			)
		),
	]
}

type ViewChange = "same" | "create" | "replace" | "rebuild"

const viewChange = (
	view: ViewModel,
	catalog: CatalogModel,
	rendered: HashMap.HashMap<string, Option.Option<RenderedView>>
): ViewChange =>
	Option.match(HashMap.get(catalog.views, view.name), {
		onNone: () => "create",
		onSome: (present) => {
			if (present.materialized !== view.materialized) return "rebuild"
			if (view.materialized) return "same"
			return Option.match(Option.flatten(HashMap.get(rendered, view.name)), {
				onNone: () => "rebuild",
				onSome: (r) => {
					const sameColumns = (n: number) =>
						Arr.every(
							Arr.zip(Arr.take(r.columns, n), Arr.take(present.columns, n)),
							([a, b]) => a.name === b.name && a.pgType === b.pgType
						)
					if (
						r.definition === present.definition &&
						r.columns.length === present.columns.length &&
						sameColumns(r.columns.length)
					) {
						return "same"
					}
					return r.columns.length >= present.columns.length && sameColumns(present.columns.length)
						? "replace"
						: "rebuild"
				},
			})
		},
	})

const createView = (view: ViewModel, replace: boolean) =>
	`CREATE ${replace ? "OR REPLACE " : ""}${view.materialized ? "MATERIALIZED VIEW" : "VIEW"} ${quoteIdent(view.name)} AS ${view.text}`

interface ViewPlan {
	readonly drops: ReadonlyArray<Step>
	readonly creates: ReadonlyArray<Step>
	readonly drift: ReadonlyArray<string>
}

const viewPlan = (
	schema: string,
	declaration: ProjectorDeclaration,
	catalog: CatalogModel,
	rendered: HashMap.HashMap<string, Option.Option<RenderedView>>,
	reshaped: ReadonlyArray<string>
): ViewPlan =>
	Result.match(orderViews(declaration.views), {
		onFailure: (cycle) => ({
			drops: [],
			creates: [],
			drift: [`views read each other in a cycle: ${cycle.join(" → ")}`],
		}),
		onSuccess: (ordered) => {
			const changes = HashMap.fromIterable(
				Arr.map(ordered, (v) => [v.name, viewChange(v, catalog, rendered)] as const)
			)
			const existing = (v: ViewModel) => HashMap.has(catalog.views, v.name)
			// Rebuilt: changed beyond appended columns, reading a reshaped table, or
			// reading a rebuilt view (dependency order makes one pass enough).
			const rebuilt = Arr.reduce(ordered, HashSet.empty<string>(), (acc, v) =>
				existing(v) &&
				(HashMap.getUnsafe(changes, v.name) === "rebuild" ||
					Arr.some(v.dependsOn, (d) => Arr.contains(reshaped, d) || HashSet.has(acc, d)))
					? HashSet.add(acc, v.name)
					: acc
			)
			const drops = Arr.map(
				Arr.reverse(Arr.filter(ordered, (v) => HashSet.has(rebuilt, v.name))),
				(v) =>
					step(
						"drop",
						`view ${v.name}`,
						`DROP ${v.materialized ? "MATERIALIZED VIEW" : "VIEW"} ${qualified(schema, v.name)}`
					)
			)
			const creates = Arr.flatMap(ordered, (v): ReadonlyArray<Step> => {
				const change = HashMap.getUnsafe(changes, v.name)
				if (HashSet.has(rebuilt, v.name) || change === "create") {
					return [
						step("create", `view ${v.name}`, createView(v, false)),
						...viewComments(schema, v, Option.none()),
					]
				}
				const present = HashMap.get(catalog.views, v.name)
				return [
					...(change === "replace" ? [step("replace", `view ${v.name}`, createView(v, true))] : []),
					...viewComments(schema, v, present),
				]
			})
			return { drops, creates, drift: [] }
		},
	})

// ============================================================================
// plan
// ============================================================================

/**
 * The DDL that brings `catalog` (the schema as it is) to `declaration`, or
 * the drift that stops it. `rendered` holds the declared views as the server
 * prints them (`Catalog.renderViews`).
 */
export const plan = (options: {
	readonly projectorId: string
	readonly schema: string
	readonly declaration: ProjectorDeclaration
	readonly catalog: CatalogModel
	readonly rendered: HashMap.HashMap<string, Option.Option<RenderedView>>
}): Effect.Effect<DdlPlan, DeclarationDriftError | DdlParseError> =>
	Effect.gen(function* () {
		const { schema, declaration, catalog } = options
		const enums = enumPlan(schema, declaration, catalog)
		const tables = yield* tablePlan(schema, declaration, catalog)
		const views = viewPlan(schema, declaration, catalog, options.rendered, tables.reshaped)
		const indexes = yield* indexPlan(schema, declaration, catalog, tables.created)
		const drift = [...enums.drift, ...tables.drift, ...views.drift]
		if (drift.length > 0) {
			return yield* Effect.fail(
				new DeclarationDriftError({ projectorId: options.projectorId, schema, drift })
			)
		}
		const known = HashSet.fromIterable([
			...Arr.map(declaration.tables, (t) => t.name),
			...Arr.map(declaration.views, (v) => v.name),
			...Arr.map(
				Arr.filter(declaration.tables, (t) => t.deltas?.undo === true),
				(t) => appliedLogName(t.name)
			),
			"projection_checkpoints",
			"projection_setup",
			"projection_undecodable_events",
		])
		const ordered = [
			...Arr.filter(enums.steps, (s) => s.kind !== "comment"),
			...views.drops,
			...Arr.filter(tables.steps, (s) => s.kind !== "comment"),
			...logPlan(declaration, catalog),
			...Arr.filter(indexes, (s) => s.phase === "transaction"),
			...Arr.filter(views.creates, (s) => s.kind !== "comment"),
			...Arr.filter(enums.steps, (s) => s.kind === "comment"),
			...Arr.filter(tables.steps, (s) => s.kind === "comment"),
			...Arr.filter(views.creates, (s) => s.kind === "comment"),
			...Arr.filter(indexes, (s) => s.phase === "concurrent"),
		]
		return {
			steps: ordered,
			undeclared: pipe(
				[...HashMap.keys(catalog.tables), ...HashMap.keys(catalog.views)],
				Arr.filter((name) => !HashSet.has(known, name)),
				Arr.sort((a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0))
			),
		}
	})
