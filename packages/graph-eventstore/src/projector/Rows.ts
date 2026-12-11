/**
 * Row types from the declaration (projector runtime plan P0.8; findings
 * F§8.1 "Typing against the declarations").
 *
 * `apps/projectors-runner/scripts/generate-rows.ts` reads each projector's
 * declaration and writes one interface per projector, a {@link RowsShape}: per
 * table its writable row (generated columns left out), its key columns, its
 * numeric columns and its LWW groups. A projector passes it to the builder
 * (`Projector.for(registry).rows<DemandPeriodsRows>()`), which then takes only
 * declared table names, and takes the typed intent constructors from
 * {@link intents}: a wrong column name, a key that is not the key, or a delta on
 * a column that is not numeric does not compile. Without generated rows the
 * constructors of `Intent.ts` stay typed over plain strings.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import type { Brand } from "effect"

import { baseType } from "./Declaration.js"
import type { ProjectorDeclaration, TableModel } from "./Declaration.js"
import * as Intent from "./Intent.js"
import type { Key, Restate, Stamp } from "./Intent.js"

/** A PostGIS value as the emitter carries it: EWKT text (`SRID=4326;POINT(31.2 30.0)`). */
export type Ewkt = string & Brand.Brand<"Ewkt">

/** One table's types. */
export interface TableRows {
	/** The writable columns and their TypeScript types (nullable columns include `null`). */
	readonly row: object
	/** The primary-key columns. */
	readonly key: string
	/** Columns a delta may add to. */
	readonly numeric: string
	/** The table's LWW stamp groups (and `restated` groups). */
	readonly groups: string
}

/**
 * A projector's rows: each key a table. Written as a mapped constraint
 * (`R extends RowsShape<R>`) so a generated interface, which has no index
 * signature, satisfies it.
 */
export type RowsShape<R> = { readonly [T in keyof R]: TableRows }

/** Rows of a projector without generated types: any table, any column. */
export interface Untyped {
	readonly [table: string]: {
		readonly row: Readonly<Record<string, unknown>>
		readonly key: string
		readonly numeric: string
		readonly groups: string
	}
}

type Row<R extends RowsShape<R>, T extends keyof R> = R[T]["row"]

export type KeyOf<R extends RowsShape<R>, T extends keyof R> = {
	readonly [C in R[T]["key"] & keyof Row<R, T>]: Row<R, T>[C]
}

export type SetOf<R extends RowsShape<R>, T extends keyof R> = Partial<Row<R, T>>

export type NumericOf<R extends RowsShape<R>, T extends keyof R> = Partial<
	Readonly<Record<R[T]["numeric"], number>>
>

/** The intent constructors of `Intent.ts`, typed by a projector's rows. */
export interface Intents<R extends RowsShape<R>> {
	readonly upsert: <T extends keyof R & string>(
		table: T,
		key: KeyOf<R, T>,
		set: SetOf<R, T>,
		at: Stamp,
		options?: { readonly group?: R[T]["groups"]; readonly insert?: SetOf<R, T> }
	) => Intent.Upsert
	/** A row created once, never updated (`INSERT … ON CONFLICT DO NOTHING`). */
	readonly insert: <T extends keyof R & string>(
		table: T,
		key: KeyOf<R, T>,
		values: SetOf<R, T>,
		at: Stamp
	) => Intent.Upsert
	readonly delta: <T extends keyof R & string>(
		table: T,
		key: KeyOf<R, T>,
		add: NumericOf<R, T>,
		event: Intent.EventId
	) => Intent.Delta
	readonly del: <T extends keyof R & string>(table: T, key: KeyOf<R, T>, at: Stamp) => Intent.Delete
	readonly undo: <T extends keyof R & string>(
		table: T,
		key: KeyOf<R, T>,
		of: Intent.EventId
	) => Intent.Undo
	readonly restate: <T extends keyof R & string>(table: T, key: Key, run: Restate["run"]) => Restate
}

/** The typed constructors: `Intent.ts`'s, with the projector's row types. */
export const intents = <R extends RowsShape<R> = Untyped>(): Intents<R> => ({
	upsert: (table, key, set, at, options) =>
		Intent.upsert(table, key as Key, set as Intent.Values, at, {
			group: options?.group,
			insert: options?.insert as Intent.Values | undefined,
		}),
	insert: (table, key, values, at) => Intent.insert(table, key as Key, values as Intent.Values, at),
	delta: (table, key, add, event) =>
		Intent.delta(table, key as Key, add as Intent.AddVector, event),
	del: (table, key, at) => Intent.del(table, key as Key, at),
	undo: (table, key, of) => Intent.undo(table, key as Key, of),
	restate: (table, key, run) => Intent.restate(table, key, run),
})

// ============================================================================
// Rendering the generated file (apps/projectors-runner/scripts/generate-rows.ts)
// ============================================================================

export interface RowsSource {
	/** The projector id; the interface is its PascalCase name + `Rows`. */
	readonly id: string
	readonly declaration: ProjectorDeclaration
	/** Enum types declared outside the projector (`public.day_of_week`), with their values. */
	readonly externalEnums?: Readonly<Record<string, ReadonlyArray<string>>>
}

const INTEGER_TYPES = ["integer", "bigint", "smallint", "double precision", "real"]
const NUMERIC_TYPES = [...INTEGER_TYPES, "numeric"]

const pascal = (id: string) =>
	id
		.split(/[^a-zA-Z0-9]+/)
		.filter((part) => part.length > 0)
		.map((part) => {
			const first = part[0]
			return first === undefined ? part : first.toUpperCase() + part.slice(1)
		})
		.join("")

const literalUnion = (values: ReadonlyArray<string>) =>
	values.length === 0 ? "never" : values.map((v) => JSON.stringify(v)).join(" | ")

interface Rendered {
	readonly text: string
	readonly uses: ReadonlyArray<"DateTime" | "Ewkt">
}

/** A column's TypeScript type: the base by the carrier map, `ReadonlyArray` per array dimension. */
const tsType = (
	pgType: string,
	enums: Readonly<Record<string, ReadonlyArray<string>>>
): Rendered => {
	const base = baseType(pgType)
	const dims = (pgType.match(/\[\]/g) ?? []).length
	const scalar: Rendered =
		base in enums
			? { text: literalUnion(enums[base] ?? []), uses: [] }
			: INTEGER_TYPES.includes(base)
				? { text: "number", uses: [] }
				: base === "boolean"
					? { text: "boolean", uses: [] }
					: base === "timestamp with time zone"
						? { text: "DateTime.Utc", uses: ["DateTime"] }
						: base === "jsonb"
							? { text: "unknown", uses: [] }
							: base === "geometry" || base === "geography"
								? { text: "Ewkt", uses: ["Ewkt"] }
								: { text: "string", uses: [] }
	const wrapped = Array.from({ length: dims }).reduce<string>(
		(inner) => `ReadonlyArray<${inner}>`,
		scalar.text.includes("|") && dims > 0 ? `(${scalar.text})` : scalar.text
	)
	return { text: wrapped, uses: scalar.uses }
}

const renderTable = (
	table: TableModel,
	enums: Readonly<Record<string, ReadonlyArray<string>>>
): Rendered => {
	const columns = table.columns.filter((c) => c.generated === undefined)
	const fields = columns.map((c) => {
		const t = tsType(c.pgType, enums)
		return {
			line: `\t\t\treadonly ${c.name}: ${t.text}${c.nullable ? " | null" : ""}`,
			uses: t.uses,
		}
	})
	const numeric = columns.filter(
		(c) =>
			!table.primaryKey.includes(c.name) &&
			!c.pgType.endsWith("[]") &&
			NUMERIC_TYPES.includes(baseType(c.pgType))
	)
	return {
		text: [
			`\treadonly ${table.name}: {`,
			`\t\treadonly row: {`,
			...fields.map((f) => f.line),
			`\t\t}`,
			`\t\treadonly key: ${literalUnion(table.primaryKey)}`,
			`\t\treadonly numeric: ${literalUnion(numeric.map((c) => c.name))}`,
			`\t\treadonly groups: ${literalUnion([...table.lww, ...table.restated])}`,
			`\t}`,
		].join("\n"),
		uses: fields.flatMap((f) => f.uses),
	}
}

/** The generated file: one `<Id>Rows` interface per projector, in the given order. */
export const render = (sources: ReadonlyArray<RowsSource>): string => {
	const blocks = sources.map((source) => {
		const enums = {
			...source.externalEnums,
			...Object.fromEntries(source.declaration.enums.map((e) => [e.name, e.values] as const)),
		}
		const tables = source.declaration.tables
			.filter((t) => !t.unchecked)
			.map((t) => renderTable(t, enums))
		return {
			text: [
				`/** ${source.id}: the rows of its declared tables. */`,
				`export interface ${pascal(source.id)}Rows {`,
				...tables.map((t) => t.text),
				`}`,
			].join("\n"),
			uses: tables.flatMap((t) => t.uses),
		}
	})
	const uses = new Set(blocks.flatMap((b) => b.uses))
	return [
		"/**",
		" * Row types of the declared projectors (projector runtime plan P0.8).",
		" * Generated by apps/projectors-runner/scripts/generate-rows.ts from each",
		" * projector's declaration: do not edit; run `pnpm --filter @routelab/projectors-runner generate:rows`.",
		" */",
		...(uses.has("DateTime") ? [`import type { DateTime } from "effect"`] : []),
		...(uses.has("Ewkt") ? [`import type { Ewkt } from "graph-eventstore/projector"`] : []),
		"",
		blocks.map((b) => b.text).join("\n\n"),
		"",
	].join("\n")
}
