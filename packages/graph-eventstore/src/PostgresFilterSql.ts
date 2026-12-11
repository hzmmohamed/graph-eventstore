/**
 * The Postgres filter compiler (T23): one WHERE clause for a filter
 * expression, used by `queryStream`, `queryCount`, the conflict check and
 * `captureContext`, so a read and the check of what it read select the same
 * events. It follows the reference semantics of `filterMatcher` (contract
 * rule 3): `or` is `OR`, `and` is `AND`, and each leaf is its own tag,
 * `occurredAt` window, `ids`, payload predicate and lineage, never pooled
 * with another leaf's.
 */
import { DateTime } from "effect"
import { introspectSchema, jsonLogicToPostgresWhere } from "json-logic-effect"

import { backlinkTargets, isUnionBacklink } from "./EventRegistry.js"
import { lineageConditions } from "./FilterLeaves.js"

import type { SqlClient, Statement } from "effect/sql"
import type { FieldTypeMap } from "json-logic-effect"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageCondition } from "./FilterLeaves.js"
import type { FilterExpr, LineageEventFilter } from "./LineageEventFilter.js"

/**
 * The (tag, ancestor) key of a row, `{ "<tag>": flat_ids }`, which the lineage
 * index is built on. GIN `jsonb_path_ops` hashes each path whole, so the index
 * holds one entry per (tag, ancestor) pair: a probe for one tag's events under
 * an ancestor reads exactly those, however many events of other tags the
 * ancestor has (an account is the ancestor of every ping its field researcher
 * sent; chained lineage filters §3c). `jsonb_set` is IMMUTABLE, so it is
 * indexable as is (`jsonb_build_object` is STABLE and is not): no wrapper
 * function, so a query never depends on DDL having run. Queries must spell it
 * exactly so, or the planner won't match the index expression.
 */
export const TAG_LINEAGE = "jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)"

/**
 * `tag`'s events whose ancestor closure holds every id in `ancestors`, as a
 * probe of the (tag, ancestor) lineage index. Callers keep their own
 * `tag = …`: it is implied, but without it a generic plan (a prepared
 * statement Postgres has stopped re-planning) intersects the probe with the
 * whole sequence index for a `sequence_number` range; with it, with the tag's
 * rows of the (tag, sequence_number) index, as before this index.
 */
export const tagLineageCondition = (
	sql: SqlClient.SqlClient,
	tag: string,
	/** Ancestor ids; `unknown` because a filter's `tracesTo` values flatten to it. */
	ancestors: ReadonlyArray<unknown>
) => sql`${sql.literal(TAG_LINEAGE)} @> ${JSON.stringify({ [tag]: ancestors })}::jsonb`

/** Sequence bounds of a read, both inclusive; absent: unbounded. */
export interface SequenceBounds {
	readonly from?: number | undefined
	readonly to?: number | undefined
}

/**
 * The `backlink_paths` shapes that reach `id` from an event tagged `tag`
 * through the backlink keys `via` (DR-06), one per union member taken on the
 * way (a union backlink keys its entry `[Tag]`, `backlinkPathEntry`). Only
 * paths that end at `target` count. `backlink_paths @> shape` is the stored
 * form of the reference matcher's `reachedThrough`.
 */
export const rolePathShapes = (
	registry: SealedEventRegistry,
	tag: string,
	target: string,
	via: ReadonlyArray<string>,
	id: string
): ReadonlyArray<Record<string, unknown>> => {
	const walk = (
		current: string,
		rest: ReadonlyArray<string>
	): ReadonlyArray<Record<string, unknown>> => {
		if (rest.length === 0) return current === target ? [{ _id: id }] : []
		const [key, ...tail] = rest as readonly [string, ...Array<string>]
		const definition: unknown = registry.events[current]?.backlinks[key]
		const union = isUnionBacklink(definition)
		return backlinkTargets(definition).flatMap((next) =>
			walk(next, tail).map((inner) => ({ [key]: union ? { [`[${next}]`]: inner } : inner }))
		)
	}
	// Containment: the entries on the way carry their own `_id` and parent
	// paths besides the next key; only the last `_id` is required.
	return walk(tag, via)
}

/**
 * The filter compiler of one store: `compileFilter(expr, bounds)` is the
 * WHERE clause (without `WHERE`) of the events `expr` selects within
 * `bounds`. Payload type maps are introspected once per tag.
 */
export const makePostgresFilterCompiler = (
	sql: SqlClient.SqlClient,
	registry: SealedEventRegistry
) => {
	const typeMaps = new Map<string, FieldTypeMap>()
	const typeMapOf = (tag: string): FieldTypeMap => {
		const cached = typeMaps.get(tag)
		if (cached !== undefined) return cached
		const typeMap = introspectSchema(registry.events[tag]!.payload)
		typeMaps.set(tag, typeMap)
		return typeMap
	}

	const joined = (parts: ReadonlyArray<Statement.Fragment>, op: "AND" | "OR") =>
		parts.length === 0
			? op === "AND"
				? sql`true`
				: sql`false`
			: parts.slice(1).reduce((acc, part) => sql`${acc} ${sql.literal(op)} ${part}`, parts[0]!)

	/** A role-path condition: the ancestor reached through `via` (path-free ones need nothing more than the probe). */
	const rolePath = (tag: string, target: string, condition: LineageCondition) => {
		const shapes = rolePathShapes(registry, tag, target, condition.via ?? [], condition.id)
		return sql`(${joined(
			shapes.map((shape) => sql`backlink_paths @> ${JSON.stringify(shape)}::jsonb`),
			"OR"
		)})`
	}

	/**
	 * One leaf: its tag, payload predicate, window, ids and lineage. Every
	 * ancestor it names, whatever the path, goes into one probe of the
	 * (tag, ancestor) index; a role path then narrows on `backlink_paths`.
	 */
	const compileLeaf = (leaf: LineageEventFilter<SealedEventRegistry, string>) => {
		const tag = leaf.eventTag
		const parts: Array<Statement.Fragment> = [
			sql`tag = ${tag}`,
			// The fragment carries its own bound parameters; field keys are
			// literal SQL (`literalKeys`) so an expression index on a payload
			// field matches.
			jsonLogicToPostgresWhere(leaf.payloadPredicate as never, typeMapOf(tag), "payload", {
				literalKeys: true,
			}),
		]
		if (leaf.occurredAt?.from !== undefined)
			parts.push(sql`occurred_at >= ${DateTime.formatIso(leaf.occurredAt.from)}::timestamptz`)
		if (leaf.occurredAt?.to !== undefined)
			parts.push(sql`occurred_at < ${DateTime.formatIso(leaf.occurredAt.to)}::timestamptz`)
		if (leaf.ids !== undefined)
			parts.push(leaf.ids.length === 0 ? sql`false` : sql`id IN ${sql.in([...leaf.ids])}`)
		const byTarget = Object.entries(
			leaf.tracesTo as Readonly<Record<string, Parameters<typeof lineageConditions>[0][string]>>
		).map(([target, entry]) => [target, lineageConditions({ [target]: entry })] as const)
		const ancestors = byTarget.flatMap(([, conditions]) => conditions.map((c) => c.id))
		if (ancestors.length > 0) parts.push(tagLineageCondition(sql, tag, ancestors))
		for (const [target, conditions] of byTarget)
			for (const condition of conditions)
				if (condition.via !== undefined) parts.push(rolePath(tag, target, condition))
		return sql`(${joined(parts, "AND")})`
	}

	const compileExpr = (expr: FilterExpr<SealedEventRegistry, string>): Statement.Fragment =>
		expr._tag === "LineageEventFilter"
			? compileLeaf(expr)
			: sql`(${joined(expr.filters.map(compileExpr), expr._tag === "FilterOr" ? "OR" : "AND")})`

	/** The WHERE clause (no `WHERE`) of the events `expr` selects within `bounds`. */
	const compileFilter = (
		expr: FilterExpr<SealedEventRegistry, string>,
		bounds: SequenceBounds = {}
	): Statement.Fragment => {
		const parts = [compileExpr(expr)]
		if (bounds.from !== undefined) parts.push(sql`sequence_number >= ${bounds.from}`)
		if (bounds.to !== undefined) parts.push(sql`sequence_number <= ${bounds.to}`)
		return joined(parts, "AND")
	}

	return { compileFilter, typeMapOf }
}

export type PostgresFilterCompiler = ReturnType<typeof makePostgresFilterCompiler>
