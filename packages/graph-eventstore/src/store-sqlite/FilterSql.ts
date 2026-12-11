/**
 * The SQLite store's one filter compiler (T23): `query`,
 * `query` with `decode: false`, `count` and the conflict check build their WHERE
 * clause here, following the reference matcher (`FilterMatch.ts`, contract
 * rule 3):
 *
 * - a leaf is its own tag, window, ids, payload predicate and lineage, AND-ed;
 * - `or` is OR, `and` is AND over its parts (an empty `or` matches nothing, an
 *   empty `and` everything); nothing is pooled across leaves (B2, B38);
 * - a lineage condition is an ancestor id in `flat_ids` and, when it names a
 *   role path (`via`, DR-06), that id at the end of the path in the stored
 *   `backlink_paths` (layout 4).
 *
 * Every id, tag, bound, JSON path and literal is a bound parameter. Not part of
 * the public surface.
 */
import { DateTime } from "effect"
import { compileFragment, introspectSchema, jsonLogicToSqliteWhere } from "json-logic-effect"

import { backlinkTargets, isUnionBacklink } from "../EventRegistry.js"
import { lineageConditions } from "../FilterLeaves.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { LineageCondition } from "../FilterLeaves.js"
import type { FilterExpr, LineageEventFilter } from "../LineageEventFilter.js"

/**
 * A SQL text fragment and the values its `?` placeholders bind, in order.
 * SQLite's `?` has no numbering, so fragments join by joining their text and
 * concatenating their params in the same order.
 */
export interface SqlWithParams {
	readonly sql: string
	readonly params: ReadonlyArray<string | number | boolean | null>
}

/** Sequence bounds of a read or a check, both inclusive. */
export interface SequenceBounds {
	readonly from?: number
	readonly to?: number
}

const TRUE: SqlWithParams = { sql: "1", params: [] }
const FALSE: SqlWithParams = { sql: "0", params: [] }

/** `?, ?, …` for each value. */
export const placeholders = (values: ReadonlyArray<unknown>): string =>
	values.map(() => "?").join(", ")

const join = (parts: ReadonlyArray<SqlWithParams>, operator: "AND" | "OR"): SqlWithParams =>
	parts.length === 0
		? operator === "AND"
			? TRUE
			: FALSE
		: parts.length === 1
			? parts[0]!
			: {
					sql: `(${parts.map((p) => `(${p.sql})`).join(` ${operator} `)})`,
					params: parts.flatMap((p) => p.params),
				}

/** Every part, AND-ed; true for none. */
export const allOf = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => join(parts, "AND")

/** Any part, OR-ed; false for none. */
export const anyOf = (parts: ReadonlyArray<SqlWithParams>): SqlWithParams => join(parts, "OR")

/** A JSON path step, quoted for SQLite's `json_extract`. */
const step = (key: string): string => `."${key}"`

/**
 * The `backlink_paths` JSON paths at which a role path from `tag` ends in an
 * `_id`: one per union member met on the way (a union backlink's entry is
 * keyed `[Tag]`, `backlinkPathEntry`). A key the registry does not know is
 * taken as a plain backlink.
 */
export const rolePathJsonPaths = (
	registry: SealedEventRegistry,
	tag: string,
	via: ReadonlyArray<string>
): ReadonlyArray<string> => {
	type Step = { readonly tag: string | undefined; readonly path: string }
	let frontier: ReadonlyArray<Step> = [{ tag, path: "$" }]
	for (const key of via) {
		frontier = frontier.flatMap(({ tag: current, path }): ReadonlyArray<Step> => {
			const definition: unknown =
				current === undefined ? undefined : registry.events?.[current]?.backlinks?.[key]
			const targets = backlinkTargets(definition)
			if (definition === undefined || targets.length === 0)
				return [{ tag: undefined, path: `${path}${step(key)}` }]
			return isUnionBacklink(definition)
				? targets.map((t) => ({ tag: t, path: `${path}${step(key)}${step(`[${t}]`)}` }))
				: targets.map((t) => ({ tag: t, path: `${path}${step(key)}` }))
		})
	}
	return [...new Set(frontier.map(({ path }) => `${path}${step("_id")}`))]
}

/**
 * Compiles filter expressions for one store's registry. Payload schemas are
 * introspected once per tag, not once per filter per query.
 */
export const makeSqliteFilterCompiler = (registry: SealedEventRegistry) => {
	const fieldTypes = new Map<string, ReturnType<typeof introspectSchema>>()
	const fieldTypesOf = (tag: string) => {
		let types = fieldTypes.get(tag)
		if (types === undefined) {
			types = introspectSchema(registry.events[tag]!.payload)
			fieldTypes.set(tag, types)
		}
		return types
	}

	const payloadCondition = (leaf: LineageEventFilter<SealedEventRegistry, string>): SqlWithParams =>
		leaf.payloadPredicate === true
			? TRUE
			: compileFragment(
					jsonLogicToSqliteWhere(leaf.payloadPredicate, fieldTypesOf(leaf.eventTag), "payload"),
					"sqlite"
				)

	/**
	 * `occurred_at` is `DateTime.formatIso` text, fixed-width UTC, so text
	 * comparison orders it; `from` inclusive, `to` exclusive (`windowContains`).
	 */
	const windowCondition = (
		leaf: LineageEventFilter<SealedEventRegistry, string>
	): ReadonlyArray<SqlWithParams> => [
		...(leaf.occurredAt?.from === undefined
			? []
			: [{ sql: "occurred_at >= ?", params: [DateTime.formatIso(leaf.occurredAt.from)] }]),
		...(leaf.occurredAt?.to === undefined
			? []
			: [{ sql: "occurred_at < ?", params: [DateTime.formatIso(leaf.occurredAt.to)] }]),
	]

	const idsCondition = (ids: ReadonlyArray<string> | undefined): ReadonlyArray<SqlWithParams> =>
		ids === undefined
			? []
			: ids.length === 0
				? [FALSE]
				: [{ sql: `id IN (${placeholders(ids)})`, params: ids }]

	const lineageCondition = (tag: string, c: LineageCondition): SqlWithParams =>
		allOf([
			{ sql: "EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = ?)", params: [c.id] },
			...(c.via === undefined
				? []
				: [
						anyOf(
							rolePathJsonPaths(registry, tag, c.via).map((path) => ({
								sql: "json_extract(backlink_paths, ?) = ?",
								params: [path, c.id],
							}))
						),
					]),
		])

	const leafCondition = (leaf: LineageEventFilter<SealedEventRegistry, string>): SqlWithParams =>
		allOf([
			{ sql: "tag = ?", params: [leaf.eventTag] },
			...windowCondition(leaf),
			...idsCondition(leaf.ids),
			...lineageConditions(leaf.tracesTo as never).map((c) => lineageCondition(leaf.eventTag, c)),
			payloadCondition(leaf),
		].filter((p) => p !== TRUE))

	const exprCondition = (expr: FilterExpr<SealedEventRegistry, string>): SqlWithParams =>
		expr._tag === "LineageEventFilter"
			? leafCondition(expr)
			: expr._tag === "FilterOr"
				? anyOf(expr.filters.map(exprCondition))
				: allOf(expr.filters.map(exprCondition))

	/**
	 * The WHERE condition of `expr` within `bounds`. Several expressions (a
	 * context's pinned reads) are one `Filter.or` of them.
	 */
	const compileFilter = (
		expr: FilterExpr<SealedEventRegistry, string>,
		bounds: SequenceBounds = {}
	): SqlWithParams => {
		const condition = allOf([
			exprCondition(expr),
			...(bounds.from === undefined ? [] : [{ sql: "sequence_number >= ?", params: [bounds.from] }]),
			...(bounds.to === undefined ? [] : [{ sql: "sequence_number <= ?", params: [bounds.to] }]),
		])
		// Parenthesised, so a caller can AND more onto it.
		return { sql: `(${condition.sql})`, params: condition.params }
	}

	return { compileFilter }
}

export type SqliteFilterCompiler = ReturnType<typeof makeSqliteFilterCompiler>
