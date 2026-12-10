import { DateTime } from "effect"

// eslint-disable-next-line import-x/default
import jsonLogicJs from "json-logic-js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageEventFilter, OccurredAtWindow } from "./LineageEventFilter.js"

const { apply: jsonLogicApply } = jsonLogicJs

/** Compile a window once into a predicate over epoch millis. */
export const windowContains = (
	window: OccurredAtWindow | undefined
): ((occurredAtMs: number) => boolean) => {
	const lo =
		window?.from === undefined ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(window.from)
	const hi = window?.to === undefined ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(window.to)
	return (occurredAtMs) => occurredAtMs >= lo && occurredAtMs < hi
}

export const matchesPayload = (payload: unknown, predicate: unknown): boolean => {
	if (predicate === true) return true
	try {
		return !!jsonLogicApply(predicate as never, payload)
	} catch {
		return false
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
}

interface CompiledFilter {
	readonly inWindow: (occurredAtMs: number) => boolean
	/** The filter's `ids`, as a set; none when it names no ids (any id). */
	readonly ids: ReadonlySet<string> | undefined
	readonly predicate: unknown
}

/**
 * Exact match of one event against a filter set, shared by every store.
 *
 * - tag: any filter's tag;
 * - lineage: every ancestor named by ANY filter must be present (pooled, the
 *   stores' existing semantics);
 * - window, ids AND payload: evaluated per filter, so one filter's window
 *   or ids never combine with another filter's predicate.
 *
 * `matcher.admitsWithoutPayload` answers from tag, lineage and window alone, so
 * a store can skip payload reads for events no filter could accept.
 */
export const filterMatcher = <Reg extends SealedEventRegistry>(
	filters: ReadonlyArray<LineageEventFilter<Reg>>
) => {
	const ancestors = filters.flatMap((f) =>
		Object.values(f.tracesTo).flat()
	) as ReadonlyArray<string>
	const byTag = filters.reduce<Map<string, ReadonlyArray<CompiledFilter>>>((acc, f) => {
		acc.set(f.eventTag, [
			...(acc.get(f.eventTag) ?? []),
			{
				inWindow: windowContains(f.occurredAt),
				ids: f.ids === undefined ? undefined : new Set(f.ids),
				predicate: f.payloadPredicate,
			},
		])
		return acc
	}, new Map())

	const lineageOk = (event: Pick<MatchableEvent, "ancestors">) =>
		ancestors.every((id) => event.ancestors.includes(id))

	const admitsAt = (f: CompiledFilter, event: Omit<MatchableEvent, "payload">) =>
		f.inWindow(event.occurredAt) && (f.ids === undefined || f.ids.has(event.id))

	const admitsWithoutPayload = (event: Omit<MatchableEvent, "payload">): boolean =>
		lineageOk(event) && (byTag.get(event.tag) ?? []).some((f) => admitsAt(f, event))

	const matches = (event: MatchableEvent): boolean =>
		lineageOk(event) &&
		(byTag.get(event.tag) ?? []).some(
			(f) => admitsAt(f, event) && matchesPayload(event.payload, f.predicate)
		)

	return Object.assign(matches, { admitsWithoutPayload })
}

export type FilterMatcher = ReturnType<typeof filterMatcher>
