/**
 * What a registry says about itself (`docs/architecture/evolution.md` §2).
 *
 * Imported as a namespace: `Registry.fingerprint(registry)`.
 */
import { hashCanonical } from "./EventHash.js"
import { backlinkTargets, isOptionalBacklink, isUnionBacklink, type SealedEventRegistry } from "./EventRegistry.js"

/**
 * The canonical description of one backlink: its target tags (sorted), whether
 * it is a union (declared with an array, even of one tag) and whether it is
 * required.
 */
const describeBacklink = (definition: unknown) => ({
	targets: [...backlinkTargets(definition)].sort(),
	union: isUnionBacklink(definition),
	required: !isOptionalBacklink(definition),
})

/**
 * A stable hash of what a registry accepts and writes, independent of the
 * order its tags were registered in. The deployment manifest (L02) records it,
 * and the sync handshake (EV02) will exchange it, so it changes only when a
 * deploy or a peer would care.
 *
 * Exactly what it covers, per tag:
 *
 * - the tag's name;
 * - its current payload revision: the index of the latest `.revisePayload`
 *   (0 for a tag never revised). The schema itself is not hashed: a payload
 *   change is a revision, and the revision index is what stored events record;
 * - its backlinks: each key with its target tags (sorted), whether it is a
 *   union and whether it is required — `.addBacklink` keys included;
 * - its deprecation: absent, or the tags that supersede it (sorted). The
 *   reason is prose and is not hashed.
 *
 * Not covered: the domain label, the description, commutativity rules (checked
 * on append, never stored) and backlink migrations (functions).
 *
 * The description is a record keyed by tag, so `canonicalStringify`'s sorted
 * keys make registration order irrelevant; the value is `hashCanonical` of
 * `{ fingerprint: 1, tags }` (a multibase sha2-256 string), where `1` is the
 * version of this description.
 */
export const fingerprint = (registry: SealedEventRegistry): string =>
	hashCanonical({
		fingerprint: 1,
		tags: Object.fromEntries(
			Object.entries(registry.events).map(([tag, definition]) => [
				tag,
				{
					revision: definition.revision ?? 0,
					backlinks: Object.fromEntries(
						Object.entries(definition.backlinks).map(([key, backlink]) => [
							key,
							describeBacklink(backlink),
						])
					),
					deprecation:
						definition.deprecation === undefined
							? null
							: { supersededBy: [...definition.deprecation.supersededBy].sort() },
				},
			])
		),
	})
