/**
 * What every store shares for `EventStore.deleteEvents`: which tags may hold
 * an event's children, the refusal rules, and the order deletions are written
 * in.
 *
 * The rules (the same in all four stores):
 * - An event may go only if no stored event outside the deletion has it in
 *   its causal past (`flat_ids` / `flatIds`, the transitive ancestor set; an
 *   added backlink points into it too, see BacklinkMigration.ts). Otherwise
 *   `HAS_DESCENDANTS`: the DAG's guarantee that a backlink's parent is there
 *   would break for that descendant.
 * - An event authored here and not yet synced may not go, unless its tag is
 *   local-only (`PENDING`): it exists nowhere else. A replicated event may go
 *   (the hub holds it), and so may a synced one.
 * - A refusal refuses the whole call: nothing is deleted.
 *
 * Ids are content addresses, so a deletion never changes another event's id.
 */
import { Array as Arr, Order } from "effect"

import { backlinkMigrationsOf } from "./BacklinkMigration.js"
import { backlinkTargets } from "./EventRegistry.js"
import { EventDeletionRefused } from "./GraphEventStoreClient.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { DeletionRefusalReason } from "./GraphEventStoreClient.js"

/**
 * For each tag, the tags whose events may backlink it directly: by the
 * registry's backlinks or an added one (`addBacklink`; the registry never
 * removes a backlink, so this covers every event ever stored). A stored
 * descendant implies a stored direct child (stores refuse an event whose
 * parents they lack, and refuse to delete an event with a child), so checking
 * these tags' events finds every descendant.
 *
 * Bound: one pass over the registry (~260 tags), once per store.
 */
export const childTagsByParent = (
	registry: SealedEventRegistry
): ReadonlyMap<string, ReadonlySet<string>> =>
	Object.entries(registry.events).reduce((byParent, [childTag, definition]) => {
		const targets = [
			...Object.values(definition.backlinks).flatMap(backlinkTargets),
			...backlinkMigrationsOf(registry, childTag).flatMap((spec) => spec.targets),
		]
		targets.forEach((parent) => {
			const children = byParent.get(parent) ?? new Set<string>()
			children.add(childTag)
			byParent.set(parent, children)
		})
		return byParent
	}, new Map<string, Set<string>>())

/** A stored event a deletion names, as the refusal rules need it. */
export interface DeletionCandidate {
	readonly id: string
	readonly tag: string
	/** Authored here, unsynced, and not of a local-only tag. */
	readonly pending: boolean
}

interface Refusal {
	readonly id: string
	readonly reason: DeletionRefusalReason
}

/**
 * Every refusal among `candidates`, given the candidates that a stored event
 * outside the deletion descends from. Empty when the deletion may go ahead.
 */
export const refusalsOf = (
	candidates: ReadonlyArray<DeletionCandidate>,
	withDescendants: ReadonlySet<string>
): ReadonlyArray<Refusal> =>
	candidates.flatMap(
		(candidate): ReadonlyArray<Refusal> =>
			candidate.pending
				? [{ id: candidate.id, reason: "PENDING" }]
				: withDescendants.has(candidate.id)
					? [{ id: candidate.id, reason: "HAS_DESCENDANTS" }]
					: []
	)

/** The refusal to fail with, when there is one. */
export const refusalOf = (
	candidates: ReadonlyArray<DeletionCandidate>,
	withDescendants: ReadonlySet<string>
): EventDeletionRefused | null => {
	const refused = refusalsOf(candidates, withDescendants)
	return refused.length === 0 ? null : new EventDeletionRefused({ refused })
}

/**
 * Descendants before their ancestors: a descendant's ancestor set strictly
 * contains its ancestor's (and the ancestor itself), so it is strictly larger.
 * A store without transactions (KV) writes in this order, so a crash midway
 * leaves no event whose parent is gone.
 */
export const descendantsFirst = <A extends { readonly flatIds: ReadonlyArray<string> }>(
	entries: ReadonlyArray<A>
): ReadonlyArray<A> =>
	Arr.sort(entries, Order.flip(Order.mapInput(Order.Number, (entry: A) => entry.flatIds.length)))
