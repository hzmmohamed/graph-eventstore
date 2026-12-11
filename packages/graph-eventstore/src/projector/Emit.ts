/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Data, DateTime, Effect, Result, HashMap, Metric, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"
import type * as SqlError from "effect/sql/SqlError"

import { sumContributions } from "./Combine.js"
import type { CombinedUpsert, TableIntents } from "./Combine.js"
import { baseType } from "./Declaration.js"
import type { ColumnModel, TableModel } from "./Declaration.js"
import type { Key, TableName } from "./Intent.js"

// ============================================================================
// Errors and results
// ============================================================================

export class EmitError extends Data.TaggedError("EmitError")<{
	readonly table: string
	readonly reason:
		| "UNDECLARED_TABLE"
		| "UNKNOWN_COLUMN"
		| "UNDECLARED_GROUP"
		| "KEY_MISMATCH"
		| "UNDO_WITHOUT_LOG"
		| "NO_PRIMARY_KEY"
	readonly detail: string
}> {}

export type StatementKind = "delete" | "upsert" | "update" | "undo" | "delta"

export interface Rendered {
	readonly table: TableName
	readonly kind: StatementKind
	readonly text: string
	readonly params: ReadonlyArray<unknown>
	/** Rows sent (keys, or `(event, key)` pairs for a logged delta or an undo). */
	readonly rows: number
}

export interface StatementResult {
	readonly table: TableName
	readonly kind: StatementKind
	readonly rows: number
	readonly touched: number
	readonly missed: number
}

export type Carrier = "auto" | "unnest" | "recordset"

export interface EmitOptions {
	/** Force a carrier (benchmarks, tests). Default `auto`: `recordset` only for statements with an array column. */
	readonly carrier?: Carrier
}

// ============================================================================
// Carriers: Postgres type → how a column travels
// ============================================================================

export const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`

const isArrayType = (pgType: string) => pgType.endsWith("[]")

const spatial = (pgType: string): Option.Option<"geometry" | "geography"> => {
	const base = baseType(pgType)
	return base === "geometry" || base === "geography" ? Option.some(base) : Option.none()
}

/** The cast of the column's array parameter in the `unnest` form. */
export const arrayCast = (pgType: string): string =>
	Option.isSome(spatial(pgType)) ? "text[]" : `${baseType(pgType)}[]`

/** The column's type in the `jsonb_to_recordset` column definition list. */
export const recordType = (pgType: string): string =>
	Option.isSome(spatial(pgType)) ? "text" : pgType

/** The select-list expression that turns the carried value into the column's value. */
const wrap = (pgType: string, expr: string): string =>
	Option.match(spatial(pgType), {
		onNone: () => expr,
		onSome: (kind) =>
			kind === "geometry" ? `ST_GeomFromEWKT(${expr})` : `ST_GeogFromText(${expr})`,
	})

const isJsonb = (pgType: string) => baseType(pgType) === "jsonb" && !isArrayType(pgType)

/** A JS value as a JSON-able value: `DateTime` as ISO text; the rest as is. */
const plain = (value: unknown): unknown =>
	DateTime.isDateTime(value)
		? DateTime.formatIso(value)
		: value instanceof Date
			? value.toISOString()
			: value

/** A value as an element of an array parameter. */
const paramValue = (pgType: string, value: unknown): unknown =>
	value === undefined || value === null
		? null
		: isJsonb(pgType)
			? JSON.stringify(plain(value))
			: plain(value)

const INT4_MIN = -2_147_483_648
const INT4_MAX = 2_147_483_647

/**
 * The element type `@effect/sql-pg` infers for one array element
 * (`inferScalar`, PgConnection.ts; same in 4.1.1 and 4.2.1): a number is
 * int4, int8 or float8 by its value. `other` for what a literal cannot carry
 * (a `Date`, bytes, a typed `PgTypes` parameter): those stay native.
 */
const inferredElementType = (
	value: unknown
): "int4" | "int8" | "float8" | "text" | "bool" | "other" =>
	typeof value === "number"
		? Number.isInteger(value) && value >= INT4_MIN && value <= INT4_MAX
			? "int4"
			: Number.isSafeInteger(value)
				? "int8"
				: "float8"
		: typeof value === "bigint"
			? "int8"
			: typeof value === "string"
				? "text"
				: typeof value === "boolean"
					? "bool"
					: "other"

/** One element of a Postgres array literal: quoted with `"` and `\` escaped, or `NULL`. */
const literalElement = (value: unknown): string =>
	value === null ? "NULL" : `"${String(value).replace(/["\\]/g, (c) => `\\${c}`)}"`

/**
 * An array as `@effect/sql-pg` can bind it. The driver infers an array
 * parameter's element OID from its values, never from the statement's
 * `::type[]` cast or column (`inferParameter`, PgConnection.ts), and throws
 * when typed elements disagree ("Array parameter elements must have the same
 * inferred OID": `[31, 31.25]` is int4 then float8, `[1, 5e9]` int4 then
 * int8 — GPS coordinates, accuracies and speeds in production's backfill,
 * 2026-11-06). Such an array goes over as the Postgres array literal instead
 * (a plain, untyped string), which the backend parses against the
 * placeholder's `::type[]` or the column like any other untyped string
 * parameter. An array the driver binds as it is stays native.
 *
 * Since `@effect/sql-pg` 4.2.0 the driver does the same itself for an array
 * of only strings and nulls (4.1.1 threw "Cannot infer the type of an array
 * containing only null values" for the all-null case, which this function
 * used to cover), so only the mixed-number case is left here.
 */
export const bindableArray = (elements: ReadonlyArray<unknown>): unknown => {
	const types = Arr.dedupe(
		Arr.map(
			Arr.filter(elements, (v) => v !== null),
			inferredElementType
		)
	)
	const literal = types.length > 1 && !types.includes("other")
	return literal ? `{${Arr.map(elements, literalElement).join(",")}}` : elements
}

/** A column's values as the `unnest($n::<type>[])` parameter ({@link bindableArray}). */
export const arrayParam = (pgType: string, values: ReadonlyArray<unknown>): unknown =>
	bindableArray(Arr.map(values, (v) => paramValue(pgType, v)))

// ============================================================================
// Sources: N rows of typed columns, as a sub-select
// ============================================================================

interface SourceColumn {
	readonly name: string
	readonly pgType: string
	readonly values: ReadonlyArray<unknown>
}

interface Source {
	/** `SELECT <columns> FROM unnest(…)` / `FROM jsonb_to_recordset(…)`, columns already wrapped. */
	readonly select: string
	readonly params: ReadonlyArray<unknown>
}

const source = (columns: ReadonlyArray<SourceColumn>, rows: number, carrier: Carrier): Source => {
	const recordset =
		carrier === "recordset" ||
		(carrier === "auto" && Arr.some(columns, (c) => isArrayType(c.pgType)))
	const selectList = Arr.map(
		columns,
		(c) => `${wrap(c.pgType, `r.${quoteIdent(c.name)}`)} AS ${quoteIdent(c.name)}`
	).join(", ")
	if (recordset) {
		const records = Arr.map(Arr.range(0, rows - 1), (i) =>
			Object.fromEntries(Arr.map(columns, (c) => [c.name, plain(c.values[i] ?? null)] as const))
		)
		return {
			select: `SELECT ${selectList} FROM jsonb_to_recordset($1::jsonb) AS r(${Arr.map(
				columns,
				(c) => `${quoteIdent(c.name)} ${recordType(c.pgType)}`
			).join(", ")})`,
			params: [JSON.stringify(records)],
		}
	}
	return {
		select: `SELECT ${selectList} FROM unnest(${Arr.map(
			columns,
			(c, i) => `$${i + 1}::${arrayCast(c.pgType)}`
		).join(", ")}) AS r(${Arr.map(columns, (c) => quoteIdent(c.name)).join(", ")})`,
		params: Arr.map(columns, (c) => arrayParam(c.pgType, c.values)),
	}
}

// ============================================================================
// Table helpers
// ============================================================================

const fail = (table: string, reason: EmitError["reason"], detail: string) =>
	Result.fail(new EmitError({ table, reason, detail }))

const columnOf = (model: TableModel, name: string): Result.Result<ColumnModel, EmitError> =>
	Result.fromOption(
		Arr.findFirst(model.columns, (c) => c.name === name),
		() =>
			new EmitError({
				table: model.name,
				reason: "UNKNOWN_COLUMN",
				detail: `column ${name} is not declared on ${model.name}`,
			})
	)

const columnsOf = (model: TableModel, names: ReadonlyArray<string>) =>
	Result.all(Arr.map(names, (n) => columnOf(model, n)))

const primaryKey = (model: TableModel): Result.Result<ReadonlyArray<ColumnModel>, EmitError> =>
	model.primaryKey.length === 0
		? fail(model.name, "NO_PRIMARY_KEY", `${model.name} declares no primary key`)
		: columnsOf(model, model.primaryKey)

const checkKey = (model: TableModel, key: Key): Result.Result<Key, EmitError> => {
	const sorted = (xs: ReadonlyArray<string>) => Arr.sort(xs, Order.String).join(",")
	return sorted(Object.keys(key)) === sorted(model.primaryKey)
		? Result.succeed(key)
		: fail(
				model.name,
				"KEY_MISMATCH",
				`key (${Object.keys(key).join(", ")}) is not the primary key (${model.primaryKey.join(", ")})`
			)
}

const tupleEq = (a: string, b: string, cols: ReadonlyArray<string>) =>
	Arr.isReadonlyArrayNonEmpty(cols) && cols.length === 1
		? (() => {
				const col = Arr.headNonEmpty(cols)
				return `${a}.${quoteIdent(col)} = ${b}.${quoteIdent(col)}`
			})()
		: `(${Arr.map(cols, (c) => `${a}.${quoteIdent(c)}`).join(", ")}) = (${Arr.map(
				cols,
				(c) => `${b}.${quoteIdent(c)}`
			).join(", ")})`

const keyColumns = (pk: ReadonlyArray<ColumnModel>, keys: ReadonlyArray<Key>) =>
	Arr.map(pk, (c) => ({
		name: c.name,
		pgType: c.pgType,
		values: Arr.map(keys, (k) => k[c.name]),
	}))

/** Numeric columns outside the key: what a delta may add to. */
const NUMERIC = ["integer", "bigint", "smallint", "numeric", "double precision", "real"]

const numericColumns = (model: TableModel) =>
	Arr.filter(
		model.columns,
		(c) =>
			!Arr.contains(model.primaryKey, c.name) &&
			!isArrayType(c.pgType) &&
			Arr.contains(NUMERIC, baseType(c.pgType))
	)

/** The contribution log of an undoable delta table. */
export const appliedLogName = (table: string): string => `${table}__applied`

/** DDL of the contribution log (`deltas: { undo: true }`), unqualified. */
export const appliedLogDdl = (table: string): ReadonlyArray<string> => [
	`CREATE TABLE IF NOT EXISTS ${quoteIdent(appliedLogName(table))} (
		event_id TEXT NOT NULL,
		key JSONB NOT NULL,
		delta JSONB,
		undone_at TIMESTAMPTZ,
		PRIMARY KEY (event_id, key)
	)`,
	`COMMENT ON TABLE ${quoteIdent(appliedLogName(table))} IS E'@omit\\nContribution log of ${table}: what each event added per key, and whether it was undone'`,
]

const returning = (cte: string) => `SELECT count(*)::int AS touched, 0 AS missed FROM ${cte}`

// ============================================================================
// Deletes
// ============================================================================

const renderDeletes = (
	model: TableModel,
	intents: TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const keys = Arr.map(Arr.fromIterable(HashMap.values(intents.deletes)), (d) => d.key)
	return keys.length === 0
		? Result.succeed([])
		: Result.gen(function* () {
				const pk = yield* primaryKey(model)
				yield* Result.all(Arr.map(keys, (k) => checkKey(model, k)))
				const src = source(keyColumns(pk, keys), keys.length, carrier)
				const names = Arr.map(pk, (c) => c.name)
				return [
					{
						table: model.name,
						kind: "delete" as const,
						text: `WITH d AS (DELETE FROM ${quoteIdent(model.name)} AS t USING (${src.select}) AS u WHERE ${tupleEq("t", "u", names)} RETURNING 1) ${returning("d")}`,
						params: src.params,
						rows: keys.length,
					},
				]
			})
}

// ============================================================================
// Upserts
// ============================================================================

interface Signature {
	readonly insert: Option.Option<ReadonlyArray<string>>
	readonly groups: ReadonlyArray<readonly [string, ReadonlyArray<string>]>
}

const signatureOf = (u: CombinedUpsert): Signature => ({
	insert: Option.map(u.insert, (i) => Arr.sort(Object.keys(i.values), Order.String)),
	groups: Arr.map(
		Arr.sort(
			Arr.fromIterable(u.groups),
			Order.mapInput(Order.String, ([g]: readonly [string, unknown]) => g)
		),
		([g, w]) => [g, Arr.sort(Object.keys(w.set), Order.String)] as const
	),
})

/** A group's stamp columns: declared ones, else `<g>_at`, `<g>_event`. */
export const stampColumnsOf = (model: TableModel, group: string): readonly [string, string] => {
	const stamp = model.stamps[group]
	return stamp === undefined ? [`${group}_at`, `${group}_event`] : [stamp.at, stamp.event]
}

const newer = (model: TableModel, group: string, incoming: string, target: string) => {
	const [at, event] = Arr.map(stampColumnsOf(model, group), quoteIdent)
	return `(${incoming}.${at}, ${incoming}.${event} COLLATE "C") > (${target}.${at}, ${target}.${event} COLLATE "C")`
}

const renderUpsertGroup = (
	model: TableModel,
	pk: ReadonlyArray<ColumnModel>,
	signature: Signature,
	upserts: ReadonlyArray<CombinedUpsert>,
	carrier: Carrier
): Result.Result<Rendered, EmitError> =>
	Result.gen(function* () {
		// A group that writes no column and is not declared is an insert-only
		// upsert's: it writes nothing and has no stamp.
		const groups = Arr.filter(
			signature.groups,
			([g, cols]) =>
				cols.length > 0 || Arr.contains(model.lww, g) || Arr.contains(model.restated, g)
		)
		const undeclared = Arr.filter(
			groups,
			([g]) => !Arr.contains(model.lww, g) && !Arr.contains(model.restated, g)
		)
		if (Arr.isReadonlyArrayNonEmpty(undeclared)) {
			return yield* fail(
				model.name,
				"UNDECLARED_GROUP",
				`stamp group ${Arr.headNonEmpty(undeclared)[0]} is not in ${model.name}'s lww groups (${model.lww.join(", ")}) nor its restated groups (${model.restated.join(", ")})`
			)
		}
		const keys = Arr.map(upserts, (u) => u.key)
		yield* Result.all(Arr.map(keys, (k) => checkKey(model, k)))
		const writeOf = (u: CombinedUpsert, g: string) => HashMap.getUnsafe(u.groups, g)
		const isStamped = (g: string) => Arr.contains(model.lww, g)
		const insertNames = Option.getOrElse(signature.insert, () => [])
		const insertColumns = yield* columnsOf(model, insertNames)
		const groupColumns = yield* Result.all(
			Arr.map(groups, ([g, cols]) =>
				Result.map(columnsOf(model, cols), (columns) => ({ group: g, columns }))
			)
		)
		// The touch column: the greatest stamp time among the key's writes.
		const touch = Option.filter(
			Option.fromNullishOr(model.touch),
			(t) => !Arr.contains(insertNames, t) && !Arr.some(groups, ([, cols]) => Arr.contains(cols, t))
		)
		const touchAt = (u: CombinedUpsert) =>
			Arr.reduce(
				[
					...Option.toArray(Option.map(u.insert, (i) => i.stamp.at)),
					...Arr.map(groups, ([g]) => writeOf(u, g).stamp.at),
				],
				Option.none<DateTime.Utc>(),
				(max, at) =>
					Option.some(Option.match(max, { onNone: () => at, onSome: (m) => DateTime.max(m, at) }))
			)
		const sourceColumns: ReadonlyArray<SourceColumn> = [
			...keyColumns(pk, keys),
			...Arr.map(insertColumns, (c) => ({
				name: c.name,
				pgType: c.pgType,
				values: Arr.map(upserts, (u) =>
					Option.match(u.insert, { onNone: () => null, onSome: (i) => i.values[c.name] })
				),
			})),
			...Arr.flatMap(groupColumns, ({ group, columns }) => [
				...Arr.map(columns, (c) => ({
					name: c.name,
					pgType: c.pgType,
					values: Arr.map(upserts, (u) => writeOf(u, group).set[c.name]),
				})),
				...(isStamped(group)
					? [
							{
								name: stampColumnsOf(model, group)[0],
								pgType: "timestamp with time zone",
								values: Arr.map(upserts, (u) => writeOf(u, group).stamp.at),
							},
							{
								name: stampColumnsOf(model, group)[1],
								pgType: "text",
								values: Arr.map(upserts, (u) => writeOf(u, group).stamp.event),
							},
						]
					: []),
			]),
			...Option.match(touch, {
				onNone: () => [],
				onSome: (t) => [
					{
						name: t,
						pgType: "timestamp with time zone",
						values: Arr.map(upserts, (u) => Option.getOrNull(touchAt(u))),
					},
				],
			}),
		]
		const src = source(sourceColumns, upserts.length, carrier)
		const pkNames = Arr.map(pk, (c) => c.name)
		const written = Arr.map(groupColumns, ({ group, columns }) => ({
			group,
			stamped: isStamped(group),
			columns: [
				...Arr.map(columns, (c) => c.name),
				...(isStamped(group) ? stampColumnsOf(model, group) : []),
			],
		}))
		const stamped = Arr.filter(written, (w) => w.stamped)
		// Restated groups write unconditionally, so a statement that has one has no guard.
		const guarded = stamped.length === written.length
		const caseNeeded = written.length > 1
		const guard = (incoming: string) =>
			Arr.map(stamped, ({ group }) => newer(model, group, incoming, "t")).join(" OR ")
		const assignments = (incoming: string) =>
			[
				...Arr.flatMap(written, ({ group, stamped: isGroupStamped, columns }) =>
					Arr.map(columns, (c) =>
						caseNeeded && isGroupStamped
							? `${quoteIdent(c)} = CASE WHEN ${newer(model, group, incoming, "t")} THEN ${incoming}.${quoteIdent(c)} ELSE t.${quoteIdent(c)} END`
							: `${quoteIdent(c)} = ${incoming}.${quoteIdent(c)}`
					)
				),
				...Option.match(touch, {
					onNone: () => [],
					onSome: (t) => [
						`${quoteIdent(t)} = GREATEST(t.${quoteIdent(t)}, ${incoming}.${quoteIdent(t)})`,
					],
				}),
			].join(", ")
		const where = (incoming: string) => (guarded ? ` WHERE ${guard(incoming)}` : "")

		if (Option.isSome(signature.insert)) {
			const absent = Arr.filter(model.lww, (g) => !Arr.some(written, (w) => w.group === g))
			const insertList = [
				...Arr.map(sourceColumns, (c) => quoteIdent(c.name)),
				...Arr.flatMap(absent, (g) => Arr.map(stampColumnsOf(model, g), quoteIdent)),
			].join(", ")
			const selectList = [
				...Arr.map(sourceColumns, (c) => `u.${quoteIdent(c.name)}`),
				...Arr.flatMap(absent, () => [`'-infinity'::timestamptz`, `''`]),
			].join(", ")
			const conflict =
				written.length === 0
					? "DO NOTHING"
					: `DO UPDATE SET ${assignments("EXCLUDED")}${where("EXCLUDED")}`
			return {
				table: model.name,
				kind: "upsert" as const,
				text: `WITH w AS (INSERT INTO ${quoteIdent(model.name)} AS t (${insertList}) SELECT ${selectList} FROM (${src.select}) AS u ON CONFLICT (${Arr.map(pkNames, quoteIdent).join(", ")}) ${conflict} RETURNING 1) ${returning("w")}`,
				params: src.params,
				rows: upserts.length,
			}
		}
		if (written.length === 0) {
			// Nothing to write and nothing to insert: a no-op the caller still counts.
			return {
				table: model.name,
				kind: "update" as const,
				text: `SELECT 0 AS touched, 0 AS missed`,
				params: [],
				rows: upserts.length,
			}
		}
		return {
			table: model.name,
			kind: "update" as const,
			text: `WITH u AS (${src.select}), w AS (UPDATE ${quoteIdent(model.name)} AS t SET ${assignments("u")} FROM u WHERE ${tupleEq("t", "u", pkNames)}${guarded ? ` AND (${guard("u")})` : ""} RETURNING 1) SELECT (SELECT count(*) FROM w)::int AS touched, (SELECT count(*) FROM u WHERE NOT EXISTS (SELECT 1 FROM ${quoteIdent(model.name)} AS t WHERE ${tupleEq("t", "u", pkNames)}))::int AS missed`,
			params: src.params,
			rows: upserts.length,
		}
	})

const renderUpserts = (
	model: TableModel,
	intents: TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const upserts = Arr.fromIterable(HashMap.values(intents.upserts))
	if (upserts.length === 0) return Result.succeed([])
	return Result.flatMap(primaryKey(model), (pk) => {
		const bySignature = Arr.groupBy(upserts, (u) => JSON.stringify(signatureOf(u)))
		return Result.all(
			Arr.map(
				Arr.sort(
					Object.entries(bySignature),
					Order.mapInput(Order.String, ([s]: readonly [string, unknown]) => s)
				),
				([, group]) => renderUpsertGroup(model, pk, signatureOf(group[0]), group, carrier)
			)
		)
	})
}

// ============================================================================
// Deltas and undos
// ============================================================================

const keyJson = (key: Key) =>
	Object.fromEntries(
		Arr.sort(
			Object.entries(key),
			Order.mapInput(Order.String, ([k]: readonly [string, unknown]) => k)
		)
	)

const renderDeltas = (
	model: TableModel,
	intents: TableIntents,
	carrier: Carrier
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const deltas = Arr.filter(
		Arr.fromIterable(HashMap.values(intents.deltas)),
		(d) => !HashMap.isEmpty(d.contributions)
	)
	if (deltas.length === 0) return Result.succeed([])
	return Result.gen(function* () {
		const pk = yield* primaryKey(model)
		yield* Result.all(Arr.map(deltas, (d) => checkKey(model, d.key)))
		const added = Arr.sort(
			Arr.dedupe(
				Arr.flatMap(deltas, (d) =>
					Arr.flatMap(Arr.fromIterable(HashMap.values(d.contributions)), (add) => Object.keys(add))
				)
			),
			Order.String
		)
		const addColumns = yield* columnsOf(model, added)
		const pkNames = Arr.map(pk, (c) => c.name)
		const conflictSet = Arr.map(
			added,
			(c) => `${quoteIdent(c)} = t.${quoteIdent(c)} + EXCLUDED.${quoteIdent(c)}`
		).join(", ")
		const targetList = [...pkNames, ...added].map(quoteIdent).join(", ")
		const onConflict = `ON CONFLICT (${pkNames.map(quoteIdent).join(", ")}) DO UPDATE SET ${conflictSet}`

		if (model.deltas?.undo !== true) {
			const sums = Arr.map(deltas, sumContributions)
			const src = source(
				[
					...keyColumns(
						pk,
						Arr.map(deltas, (d) => d.key)
					),
					...Arr.map(addColumns, (c) => ({
						name: c.name,
						pgType: c.pgType,
						values: Arr.map(sums, (s) => s[c.name] ?? 0),
					})),
				],
				deltas.length,
				carrier
			)
			return [
				{
					table: model.name,
					kind: "delta" as const,
					text: `WITH w AS (INSERT INTO ${quoteIdent(model.name)} AS t (${targetList}) SELECT ${targetList} FROM (${src.select}) AS u ${onConflict} RETURNING 1) ${returning("w")}`,
					params: src.params,
					rows: deltas.length,
				},
			]
		}

		// Logged: one source row per (key, event); only pairs the log did not hold are added.
		const pairs = Arr.flatMap(deltas, (d) =>
			Arr.map(Arr.fromIterable(d.contributions), ([event, add]) => ({ key: d.key, event, add }))
		)
		const src = source(
			[
				...keyColumns(
					pk,
					Arr.map(pairs, (p) => p.key)
				),
				...Arr.map(addColumns, (c) => ({
					name: c.name,
					pgType: c.pgType,
					values: Arr.map(pairs, (p) => p.add[c.name] ?? 0),
				})),
				{ name: "__event", pgType: "text", values: Arr.map(pairs, (p) => p.event) },
				{ name: "__key", pgType: "jsonb", values: Arr.map(pairs, (p) => keyJson(p.key)) },
				{ name: "__delta", pgType: "jsonb", values: Arr.map(pairs, (p) => p.add) },
			],
			pairs.length,
			carrier
		)
		const log = quoteIdent(appliedLogName(model.name))
		return [
			{
				table: model.name,
				kind: "delta" as const,
				text: `WITH u AS (${src.select}), logged AS (INSERT INTO ${log} (event_id, key, delta) SELECT u.__event, u.__key, u.__delta FROM u ON CONFLICT (event_id, key) DO NOTHING RETURNING event_id, key), sums AS (SELECT ${Arr.map(
					pkNames,
					(c) => `u.${quoteIdent(c)}`
				).join(
					", "
				)}, ${Arr.map(added, (c) => `sum(u.${quoteIdent(c)}) AS ${quoteIdent(c)}`).join(", ")} FROM u JOIN logged l ON l.event_id = u.__event AND l.key = u.__key GROUP BY ${Arr.map(
					pkNames,
					(c) => `u.${quoteIdent(c)}`
				).join(
					", "
				)}), w AS (INSERT INTO ${quoteIdent(model.name)} AS t (${targetList}) SELECT ${targetList} FROM sums ${onConflict} RETURNING 1) ${returning("w")}`,
				params: src.params,
				rows: pairs.length,
			},
		]
	})
}

const renderUndos = (
	model: TableModel,
	intents: TableIntents
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const pairs = Arr.flatMap(Arr.fromIterable(HashMap.values(intents.deltas)), (d) =>
		Arr.map(Arr.fromIterable(d.undos), (event) => ({ key: d.key, event }))
	)
	if (pairs.length === 0) return Result.succeed([])
	if (model.deltas?.undo !== true) {
		return fail(
			model.name,
			"UNDO_WITHOUT_LOG",
			`${model.name} receives undos but is not declared deltas: { undo: true }`
		)
	}
	return Result.gen(function* () {
		const pk = yield* primaryKey(model)
		yield* Result.all(Arr.map(pairs, (p) => checkKey(model, p.key)))
		const counters = numericColumns(model)
		const log = quoteIdent(appliedLogName(model.name))
		const src = source(
			[
				{ name: "key", pgType: "jsonb", values: Arr.map(pairs, (p) => keyJson(p.key)) },
				{ name: "event_id", pgType: "text", values: Arr.map(pairs, (p) => p.event) },
			],
			pairs.length,
			"unnest"
		)
		const sums = Arr.map(
			counters,
			(c) => `sum(COALESCE((p.delta->>${literal(c.name)})::numeric, 0)) AS ${quoteIdent(c.name)}`
		).join(", ")
		const subtract = Arr.map(
			counters,
			(c) => `${quoteIdent(c.name)} = t.${quoteIdent(c.name)} - s.${quoteIdent(c.name)}`
		).join(", ")
		const keyMatch = Arr.map(
			pk,
			(c) => `t.${quoteIdent(c.name)} = (s.key->>${literal(c.name)})::${c.pgType}`
		).join(" AND ")
		return [
			{
				table: model.name,
				kind: "undo" as const,
				// A key left with no applied contribution loses its row, as in the
				// model (a row exists while something counts in it), so a delta and its
				// undo give the same rows whether they meet in one batch or not.
				text: `WITH u AS (${src.select}), prev AS (SELECT a.key, a.delta FROM ${log} AS a JOIN u ON a.event_id = u.event_id AND a.key = u.key WHERE a.undone_at IS NULL AND a.delta IS NOT NULL), marked AS (INSERT INTO ${log} AS a (event_id, key, delta, undone_at) SELECT u.event_id, u.key, NULL, now() FROM u ON CONFLICT (event_id, key) DO UPDATE SET undone_at = now() WHERE a.undone_at IS NULL RETURNING 1), s AS (SELECT p.key${counters.length === 0 ? "" : `, ${sums}`} FROM prev AS p GROUP BY p.key), remaining AS (SELECT DISTINCT a.key FROM ${log} AS a JOIN s ON a.key = s.key WHERE a.undone_at IS NULL AND a.delta IS NOT NULL AND NOT EXISTS (SELECT 1 FROM u WHERE u.event_id = a.event_id AND u.key = a.key)), gone AS (DELETE FROM ${quoteIdent(model.name)} AS t USING s WHERE ${keyMatch} AND s.key NOT IN (SELECT key FROM remaining) RETURNING 1)${
					counters.length === 0
						? " SELECT (SELECT count(*) FROM gone)::int AS touched, 0 AS missed"
						: `, w AS (UPDATE ${quoteIdent(model.name)} AS t SET ${subtract} FROM s WHERE ${keyMatch} AND s.key IN (SELECT key FROM remaining) RETURNING 1) SELECT ((SELECT count(*) FROM w) + (SELECT count(*) FROM gone))::int AS touched, 0 AS missed`
				}`,
				params: src.params,
				rows: pairs.length,
			},
		]
	})
}

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

// ============================================================================
// A segment's data, ordered
// ============================================================================

/** Parent tables a table's `@foreignKey` tags reference, among `declared`. */
const parentsOf = (model: TableModel, declared: HashMap.HashMap<string, TableModel>) =>
	Arr.getSomes(
		Arr.map(model.tags.foreignKey ?? [], (fk) =>
			pipe(
				Arr.head(fk.references.split("(")),
				Option.map((ref) => ref.trim()),
				Option.flatMap((ref) => Arr.last(ref.split("."))),
				Option.filter((name) => name !== model.name && HashMap.has(declared, name))
			)
		)
	)

/** Depth in the FK forest: 0 for a table with no declared parent. Cycles are cut. */
const depthOf = (
	name: string,
	declared: HashMap.HashMap<string, TableModel>,
	path: ReadonlyArray<string> = []
): number =>
	Option.match(HashMap.get(declared, name), {
		onNone: () => 0,
		onSome: (model) =>
			Arr.reduce(
				Arr.filter(parentsOf(model, declared), (p) => !Arr.contains(path, p)),
				0,
				(max, parent) => Math.max(max, 1 + depthOf(parent, declared, [...path, name]))
			),
	})

/**
 * Renders a segment's combined data: deletes (children first), upserts
 * (parents first), then undos and deltas. Tables in the segment that are not
 * declared are an `EmitError`.
 */
export const render = (
	declared: HashMap.HashMap<string, TableModel>,
	tables: HashMap.HashMap<TableName, TableIntents>,
	options: EmitOptions = {}
): Result.Result<ReadonlyArray<Rendered>, EmitError> => {
	const carrier = options.carrier ?? "auto"
	return Result.gen(function* () {
		const entries = yield* Result.all(
			Arr.map(Arr.fromIterable(tables), ([name, intents]) =>
				Result.map(
					Result.fromOption(
						HashMap.get(declared, name),
						() =>
							new EmitError({
								table: name,
								reason: "UNDECLARED_TABLE",
								detail: `${name} is not a declared table`,
							})
					),
					(model) => ({ model, intents, depth: depthOf(name, declared) })
				)
			)
		)
		const byDepth = Order.mapInput(
			Order.Tuple([Order.Number, Order.String]),
			(e: (typeof entries)[number]) => [e.depth, e.model.name] as const
		)
		const parentsFirst = Arr.sort(entries, byDepth)
		const childrenFirst = Arr.sort(entries, Order.flip(byDepth))
		const deletes = yield* Result.all(
			Arr.map(childrenFirst, (e) => renderDeletes(e.model, e.intents, carrier))
		)
		const upserts = yield* Result.all(
			Arr.map(parentsFirst, (e) => renderUpserts(e.model, e.intents, carrier))
		)
		const deltas = yield* Result.all(
			Arr.map(parentsFirst, (e) =>
				Result.map(
					Result.all([renderUndos(e.model, e.intents), renderDeltas(e.model, e.intents, carrier)]),
					Arr.flatten
				)
			)
		)
		return [...Arr.flatten(deletes), ...Arr.flatten(upserts), ...Arr.flatten(deltas)]
	})
}

// ============================================================================
// Execution
// ============================================================================

/** Non-insert upserts that found no row: lost writes, now visible. */
export const upsertMisses = Metric.counter("projector_upsert_misses", {
	description: "Upserts without an insert part whose row did not exist (lost writes)",
})

/**
 * Runs rendered statements in order on the current connection (the batch's
 * transaction, when called inside one), counting upsert misses per table.
 */
export const execute = (
	rendered: ReadonlyArray<Rendered>,
	options: { readonly projector: string }
): Effect.Effect<ReadonlyArray<StatementResult>, SqlError.SqlError, SqlClient.SqlClient> =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		Effect.forEach(rendered, (r) =>
			sql.unsafe<{ touched: number; missed: number }>(r.text, r.params).withoutTransform.pipe(
				Effect.map((rows) => ({
					table: r.table,
					kind: r.kind,
					rows: r.rows,
					touched: Number(rows[0]?.touched ?? 0),
					missed: Number(rows[0]?.missed ?? 0),
				})),
				Effect.tap((result) =>
					result.missed > 0
						? Metric.update(
								upsertMisses.pipe(
									Metric.withAttributes({ projector: options.projector }),
									Metric.withAttributes({ table: r.table })
								),
								result.missed
							)
						: Effect.void
				)
			)
		)
	)

/** Renders and runs a segment's data. */
export const emit = (
	declared: HashMap.HashMap<string, TableModel>,
	tables: HashMap.HashMap<TableName, TableIntents>,
	options: EmitOptions & { readonly projector: string }
): Effect.Effect<
	ReadonlyArray<StatementResult>,
	EmitError | SqlError.SqlError,
	SqlClient.SqlClient
> =>
	Effect.flatMap(Effect.fromResult(render(declared, tables, options)), (rendered) =>
		execute(rendered, options)
	)
