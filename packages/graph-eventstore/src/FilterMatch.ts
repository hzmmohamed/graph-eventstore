import { DateTime, Predicate } from "effect"
import { matchesJsonLogic } from "json-logic-effect"

import { lineageConditions } from "./FilterLeaves.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr, LineageEventFilter, OccurredAtWindow } from "./LineageEventFilter.js"
import type { LineageCondition } from "./FilterLeaves.js"

/** Compile a window once into a predicate over epoch millis. */
export const windowContains = (
	window: OccurredAtWindow | undefined
): ((occurredAtMs: number) => boolean) => {
	const lo =
		window?.from === undefined ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(window.from)
	const hi = window?.to === undefined ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(window.to)
	return (occurredAtMs) => occurredAtMs >= lo && occurredAtMs < hi
}

/** A payload predicate threw while it was evaluated: a failure of the read, never "no match". */
export class PredicateEvaluationError extends Error {
	override readonly name = "PredicateEvaluationError"
	constructor(
		readonly predicate: unknown,
		override readonly cause: unknown
	) {
		super(`A payload predicate threw while it was evaluated: ${String(cause)}`)
	}
}

/**
 * Does the encoded `payload` satisfy `predicate`? The in-memory engine of
 * the predicate semantics the SQL stores share (DR-02, `json-logic-effect`'s
 * `matchesJsonLogic`). Throws {@link PredicateEvaluationError} when the
 * predicate throws.
 */
export const matchesPayload = (payload: unknown, predicate: unknown): boolean => {
	if (predicate === true) return true
	try {
		return matchesJsonLogic(predicate as never, payload)
	} catch (cause) {
		throw new PredicateEvaluationError(predicate, cause)
	}
}

/** The minimum a store must know about an event to match it. */
export interface MatchableEvent {
	/** The event's own id (a filter's `ids`). */
	readonly id: string
	readonly tag: string
	/** Epoch millis. */
	readonly occurredAt: number
	readonly payload: unknown
	/** Transitive ancestor ids (`flatIds` / `ancestorClosure`). */
	readonly ancestors: ReadonlyArray<string>
	/**
	 * The event's materialised `backlink_paths`, for role paths (`via`).
	 * Absent where a store keeps none (an event the memory store holds
	 * without materialised paths): a role path then matches as path-free
	 * lineage, a superset.
	 */
	readonly backlinkPaths?: Readonly<Record<string, unknown>>
}

/** Is `id` reached from `paths` through the backlink keys `via`? Unions are keyed `[Tag]` in between. */
const reachedThrough = (
	paths: Readonly<Record<string, unknown>>,
	via: ReadonlyArray<string>,
	id: string
): boolean => {
	let node: unknown = paths
	for (const key of via) {
		if (!Predicate.isObject(node)) return false
		let next: unknown = (node as Record<string, unknown>)[key]
		if (Predicate.isObject(next) && !("_id" in next)) {
			const members = Object.keys(next).filter((k) => k.startsWith("["))
			next = members.length === 1 ? (next as Record<string, unknown>)[members[0]] : undefined
		}
		node = next
	}
	return Predicate.isObject(node) && (node as { _id?: unknown })._id === id
}

interface CompiledLeaf {
	readonly _tag: "Leaf"
	readonly tag: string
	readonly inWindow: (occurredAtMs: number) => boolean
	/** The filter's `ids`, as a set; none when it names no ids (any id). */
	readonly ids: ReadonlySet<string> | undefined
	readonly lineage: ReadonlyArray<LineageCondition>
	readonly predicate: unknown
}

type Compiled =
	| CompiledLeaf
	| { readonly _tag: "Or" | "And"; readonly parts: ReadonlyArray<Compiled> }

const compile = (expr: FilterExpr<SealedEventRegistry, string>): Compiled =>
	expr._tag === "LineageEventFilter"
		? compileLeaf(expr)
		: { _tag: expr._tag === "FilterOr" ? "Or" : "And", parts: expr.filters.map(compile) }

const compileLeaf = (f: LineageEventFilter<SealedEventRegistry, string>): CompiledLeaf => ({
	_tag: "Leaf",
	tag: f.eventTag,
	inWindow: windowContains(f.occurredAt),
	ids: f.ids === undefined ? undefined : new Set(f.ids),
	lineage: lineageConditions(f.tracesTo as never),
	predicate: f.payloadPredicate,
})

const lineageHolds = (leaf: CompiledLeaf, event: Omit<MatchableEvent, "payload">): boolean =>
	leaf.lineage.every(
		(c) =>
			event.ancestors.includes(c.id) &&
			(c.via === undefined ||
				event.backlinkPaths === undefined ||
				reachedThrough(event.backlinkPaths, c.via, c.id))
	)

/** A leaf on everything but the payload. */
const leafAdmits = (leaf: CompiledLeaf, event: Omit<MatchableEvent, "payload">): boolean =>
	leaf.tag === event.tag &&
	leaf.inWindow(event.occurredAt) &&
	(leaf.ids === undefined || leaf.ids.has(event.id)) &&
	lineageHolds(leaf, event)

const evaluate = (
	node: Compiled,
	event: Omit<MatchableEvent, "payload">,
	payloadOk: (leaf: CompiledLeaf) => boolean
): boolean => {
	switch (node._tag) {
		case "Leaf":
			return leafAdmits(node, event) && payloadOk(node)
		case "Or":
			return node.parts.some((p) => evaluate(p, event, payloadOk))
		case "And":
			return node.parts.every((p) => evaluate(p, event, payloadOk))
	}
}

/**
 * The reference semantics of a filter expression, shared by every store
 * (contract rule 3).
 *
 * - a leaf matches on its own tag, window, ids, payload predicate and
 *   lineage: every id under `tracesTo` must be an ancestor (several ids
 *   under one key mean all of them), reached through the leaf's role path
 *   (`via`) when it names one;
 * - `or` matches when any part does, `and` when every part does; lineage is
 *   never pooled across leaves.
 *
 * A predicate that throws is a failure: `matches` throws
 * {@link PredicateEvaluationError}. `matcher.admitsWithoutPayload` answers
 * with every payload predicate taken as true, so a store can skip payload
 * reads for events no leaf could accept (with no `not`, it is a superset).
 */
export const filterMatcher = <Reg extends SealedEventRegistry>(expr: FilterExpr<Reg>) => {
	const compiled = compile(expr as FilterExpr<SealedEventRegistry, string>)

	const admitsWithoutPayload = (event: Omit<MatchableEvent, "payload">): boolean =>
		evaluate(compiled, event, () => true)

	const matches = (event: MatchableEvent): boolean =>
		evaluate(compiled, event, (leaf) => matchesPayload(event.payload, leaf.predicate))

	return Object.assign(matches, { admitsWithoutPayload })
}

export type FilterMatcher = ReturnType<typeof filterMatcher>
