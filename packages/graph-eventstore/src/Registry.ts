/**
 * What a registry says about itself (`docs/architecture/evolution.md` §2).
 *
 * Imported as a namespace: `Registry.define({ … })`, `Registry.optional("Tag")`,
 * `Registry.fingerprint(registry)`,
 * `Registry.describe(registry)`, `Registry.evolution(previous, next)`.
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

/** One backlink of a tag, as a registry describes it. */
export interface BacklinkDescription {
	/** The tags it may point at, sorted. */
	readonly targets: ReadonlyArray<string>
	/** Declared with an array of targets, even of one tag. */
	readonly union: boolean
	readonly required: boolean
}

/** One tag of a registry, as it describes it. */
export interface TagDescription {
	/** The index of its latest `.revisePayload` (0 for a tag never revised). */
	readonly revision: number
	/** Each backlink key, `.addBacklink` keys included. */
	readonly backlinks: Readonly<Record<string, BacklinkDescription>>
	/** Absent (`null`), or the tags that supersede it, sorted. */
	readonly deprecation: { readonly supersededBy: ReadonlyArray<string> } | null
}

/** What a registry accepts and writes, by tag: plain data, what {@link fingerprint} hashes. */
export type RegistryDescription = Readonly<Record<string, TagDescription>>

/**
 * The canonical description of a registry, per tag:
 *
 * - its current payload revision: the index of the latest `.revisePayload`
 *   (0 for a tag never revised). The schema itself is not described: a
 *   payload change is a revision, and the revision index is what stored
 *   events record;
 * - its backlinks: each key with its target tags (sorted), whether it is a
 *   union and whether it is required — `.addBacklink` keys included;
 * - its deprecation: absent, or the tags that supersede it (sorted). The
 *   reason is prose and is not described.
 *
 * Not described: the domain label, the description, commutativity rules
 * (checked on append, never stored) and backlink migrations (functions).
 * Plain JSON data, so a deploy can keep the previous one and compare
 * ({@link evolution}).
 */
export const describe = (registry: SealedEventRegistry): RegistryDescription =>
	Object.fromEntries(
		Object.entries(registry.events).map(([tag, definition]) => [
			tag,
			{
				revision: definition.revision ?? 0,
				backlinks: Object.fromEntries(
					Object.entries(definition.backlinks).map(([key, backlink]) => [key, describeBacklink(backlink)])
				),
				deprecation:
					definition.deprecation === undefined
						? null
						: { supersededBy: [...definition.deprecation.supersededBy].sort() },
			},
		])
	)

/**
 * A stable hash of what a registry accepts and writes, independent of the
 * order its tags were registered in. The deployment manifest (L02) records it,
 * and the sync handshake (EV02) will exchange it, so it changes only when a
 * deploy or a peer would care.
 *
 * It covers exactly {@link describe}. The description is a record keyed by
 * tag, so `canonicalStringify`'s sorted keys make registration order
 * irrelevant; the value is `hashCanonical` of `{ fingerprint: 1, tags }` (a
 * multibase sha2-256 string), where `1` is the version of this description.
 */
export const fingerprint = (registry: SealedEventRegistry): string =>
	hashCanonical({ fingerprint: 1, tags: describe(registry) })

/**
 * Why a registry cannot follow another: what the previous one wrote that the
 * next one cannot read (`docs/architecture/evolution.md` §2).
 */
export type Incompatibility =
	| { readonly _tag: "TagRemoved"; readonly tag: string; readonly message: string }
	| {
			readonly _tag: "RevisionLowered"
			readonly tag: string
			readonly from: number
			readonly to: number
			readonly message: string
	  }
	| { readonly _tag: "BacklinkRemoved"; readonly tag: string; readonly key: string; readonly message: string }
	| {
			readonly _tag: "BacklinkTargetRemoved"
			readonly tag: string
			readonly key: string
			readonly target: string
			readonly message: string
	  }

/**
 * What `next` cannot read of what a build of `previous` wrote, in tag order;
 * empty when `next` may follow `previous` (a deploy gate's registry check,
 * L07):
 *
 * - **a tag removed**: its stored events have no definition any more (removing
 *   a tag is never a registry change; it is `deprecate`);
 * - **a revision lowered**: events written at the later revision cannot be
 *   decoded (old readers never decode new shapes);
 * - **a backlink key removed**: stored events name it, and their ids hash it;
 * - **a backlink target removed**: a stored event may point at that tag.
 *
 * Adding tags, revisions, backlink keys (`.addBacklink`) or targets, and
 * deprecating, are compatible. The check reads descriptions only; reading a
 * history written under `previous` with `next` is V03's evolution law.
 */
export const evolution = (
	previous: RegistryDescription,
	next: RegistryDescription
): ReadonlyArray<Incompatibility> => {
	const found: Array<Incompatibility> = []
	for (const tag of Object.keys(previous).sort()) {
		const was = previous[tag]!
		const is = next[tag]
		if (is === undefined) {
			found.push({
				_tag: "TagRemoved",
				tag,
				message: `${tag} was removed; stored ${tag} events could no longer be read (deprecate it instead)`,
			})
			continue
		}
		if (is.revision < was.revision)
			found.push({
				_tag: "RevisionLowered",
				tag,
				from: was.revision,
				to: is.revision,
				message: `${tag} is at payload revision ${is.revision}, below the deployed ${was.revision}; events written at revision ${was.revision} could no longer be decoded`,
			})
		for (const key of Object.keys(was.backlinks).sort()) {
			const before = was.backlinks[key]!
			const after = is.backlinks[key]
			if (after === undefined) {
				found.push({
					_tag: "BacklinkRemoved",
					tag,
					key,
					message: `${tag}.${key} was removed; stored ${tag} events name it`,
				})
				continue
			}
			for (const target of before.targets)
				if (!after.targets.includes(target))
					found.push({
						_tag: "BacklinkTargetRemoved",
						tag,
						key,
						target,
						message: `${tag}.${key} no longer accepts ${target}; stored ${tag} events may point at one`,
					})
		}
	}
	return found
}

export {
	define,
	optional,
	type BacklinkDefinition,
	type DefinedRegistry,
	type DomainsDefinition,
	type EventDefinition,
	type EventsOf,
	type OneFactPer,
} from "./RegistryDefine.js"
