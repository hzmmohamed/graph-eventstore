import { Effect } from "effect"

import { backlinkTargets } from "./EventRegistry.js"

import type { SealedEventRegistry } from "./EventRegistry.js"

/**
 * Local-only tags: events this store keeps and never sends.
 *
 * Events of these tags are appended, read, queried, subscribed to and folded
 * like any other. They are never pending: `getPendingLocalEvents`,
 * `getPendingChains`, parking, `scopeProgress` and the pending counts of
 * `localStats` leave them out, and `markEventsSynced` / `recordSyncFailure`
 * ignore their ids. The device's own working state (an interview draft, a
 * reading it took from the server) is the case: a fact the phone folds over
 * that is not the hub's to hold.
 *
 * Upper bound: the set is a handful of tags (two today), checked by `Set.has`
 * per event, so the exclusion costs nothing on a 150k-event phone store.
 */
export interface LocalOnlyOptions {
	readonly localOnlyTags?: ReadonlyArray<string>
}

/**
 * The store's local-only set, checked against the registry once, at layer
 * construction.
 *
 * Dies when a tag is not in the registry (a typo would silently push the
 * events it meant to keep) or when any registry event backlinks a local-only
 * tag: a pushed child would carry a parent the hub never receives, and earn a
 * `MissingParentError` on every attempt.
 */
export const resolveLocalOnlyTags = (
	registry: SealedEventRegistry,
	options: LocalOnlyOptions | undefined
): Effect.Effect<ReadonlySet<string>> => {
	const tags = new Set(options?.localOnlyTags ?? [])
	if (tags.size === 0) return Effect.succeed(tags)

	const unknown = [...tags].filter((tag) => registry.events[tag] === undefined)
	if (unknown.length > 0) {
		return Effect.die(
			new Error(`localOnlyTags names tags this registry does not define: ${unknown.join(", ")}`)
		)
	}

	const offending = Object.entries(registry.events).flatMap(([tag, definition]) =>
		Object.entries(definition.backlinks).flatMap(([key, target]) =>
			backlinkTargets(target)
				.filter((parent) => tags.has(parent))
				.map((parent) => `${tag}.${key} -> ${parent}`)
		)
	)
	return offending.length > 0
		? Effect.die(
				new Error(
					`A local-only event is never sent, so no event may backlink one (its child would reach the hub without its parent): ${offending.join(", ")}`
				)
			)
		: Effect.succeed(tags)
}
