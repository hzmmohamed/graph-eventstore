import { Effect, Option } from "effect"
import type { DateTime } from "effect"

import { ghostTagOf, isOptionalBacklink } from "./EventRegistry.js"
import { makeGhost } from "./GraphNode.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { EventIdBrand, LiveEventNode } from "./GraphNode.js"
import type { EncodedEventNode } from "./GraphEventStoreClient.js"

/**
 * One stored event, normalized to the shape every store's row maps to before
 * {@link buildLiveEventNode} assembles it into a `LiveEventNode`.
 *
 * Postgres and SQLite columns are `snake_case`; the in-memory graph and the
 * KV (MMKV) store are `camelCase` records. Each store's own `toLiveEventNode`
 * wrapper does that renaming and decodes (or, for SQLite, deliberately does
 * not decode — see `LiveEventNodeSingle.encodedPayload`'s doc comment in
 * `GraphNode.ts`) its `payload` before calling this helper, so this type
 * carries no payload field: `payload`/`encodedPayload` are passed to
 * {@link buildLiveEventNode} directly, already in their store-specific form.
 */
export interface RawEventRecord {
	readonly id: string
	readonly tag: string
	/** Immediate backlink ids, keyed by backlink name, exactly as stored. */
	readonly backlinks: Readonly<Record<string, string>>
	readonly sequenceNumber: number
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	readonly syncedAt: DateTime.Utc
	readonly ancestorClosure: ReadonlyArray<string>
	/** The stored payload revision (`docs/spec/event-id.md` §2); absent for rows stored before it was recorded. */
	readonly rev?: number | undefined
}

/**
 * Builds the ghost backlink graph and assembles the `LiveEventNode` for one
 * raw record plus its payload (decoded or not, per the calling store).
 *
 * This is the single home for the pattern every store (`GraphEventStoreClientPostgres`,
 * `…Sqlite`, `…KV`, `…Memory`) used to duplicate as its own `toLiveEventNode`/
 * `buildLiveEventNode`: walk the event's backlink definitions, wrap each
 * immediate backlink id as a ghost (`makeGhost`), and assemble the result.
 * Each store still owns its own row→`RawEventRecord` mapping and payload
 * decoding (they differ: Postgres pre-decodes to report errors as a `Result`;
 * KV decodes inline and raises a named `StoredPayloadUndecodable`; SQLite
 * intentionally does not decode at all).
 *
 * The two casts below are the one place in the package where a ghost's
 * target tag — at runtime a plain `string`, possibly a `" | "`-joined union
 * when the backlink is polymorphic (`ghostTagOf`) — is handed to `makeGhost`,
 * which is typed to a compile-time tag union `Tag`. **TS limitation**: there
 * is no guard or brand constructor that reconstructs a type-level union from
 * a runtime string here — the registry only carries that union at the type
 * level, and the "guard" would just be re-deriving the same union from the
 * string, which is what the cast already does. Flagged for the owner in
 * `docs/plans/effect-v4-progress.md` ("packages/graph-eventstore type-escape
 * sweep, take 2"); `makeGhost`'s own internals (`GraphNode.ts`) carry the
 * same, already-reviewed exemption for the same reason.
 */
export const buildLiveEventNode = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	raw: RawEventRecord,
	payload: unknown,
	encodedPayload: unknown
): LiveEventNode<Reg, Tag> => {
	const tag = raw.tag as Tag
	const definition = registry.events[tag]

	const typedBacklinkIds: Record<string, unknown> = {}
	const ghostBacklinks: Record<string, unknown> = {}

	for (const key of Object.keys(definition.backlinks)) {
		const target = definition.backlinks[key]
		const id = raw.backlinks[key]
		// TS limitation: see the module doc comment above.
		const targetTag = ghostTagOf(target) as Tag

		if (isOptionalBacklink(target)) {
			typedBacklinkIds[key] = id != null ? Option.some(id) : Option.none()
			ghostBacklinks[key] =
				id != null
					? Effect.succeed(Option.some(makeGhost(registry, targetTag, id as EventIdBrand<Tag>)))
					: Effect.succeed(Option.none())
		} else {
			typedBacklinkIds[key] = id
			ghostBacklinks[key] = makeGhost(registry, targetTag, id as EventIdBrand<Tag>)
		}
	}

	const node: Record<string, unknown> = {
		id: raw.id,
		tag,
		payload,
		encodedPayload,
		encodedBacklinks: raw.backlinks,
		sequenceNumber: raw.sequenceNumber,
		occurredAt: raw.occurredAt,
		persistedAt: raw.persistedAt,
		syncedAt: raw.syncedAt,
		...(raw.rev === undefined ? {} : { rev: raw.rev }),
		immediateBacklinkIds: typedBacklinkIds,
		backlinks: ghostBacklinks,
		ancestorClosure: raw.ancestorClosure,
	}

	// TS limitation: `LiveEventNode<Reg, Tag>` distributes a mapped type over
	// every backlink key declared in the registry for `Tag`, built here from a
	// runtime `Object.keys` loop over `definition.backlinks`. No type in this
	// function's signature proves the loop populated exactly those keys with
	// exactly those (ghost / `Option<ghost>`) shapes — that correspondence is
	// enforced by `EventRegistry`'s own guarantees (every registered event's
	// `backlinks` map is sealed at registration), not by anything expressible
	// in this generic function's types. Exact tsgo error without the cast
	// (TS2352): "Conversion of type 'Record<string, unknown>' to type
	// 'LiveEventNode<Reg, Tag>' may be a mistake because neither type
	// sufficiently overlaps with the other. If this was intentional, convert
	// the expression to 'unknown' first. Type 'Record<string, unknown>' is
	// missing the following properties from type 'LiveEventNodeSingle<Reg,
	// Tag>': id, tag, payload, encodedPayload, and 8 more."
	return node as unknown as LiveEventNode<Reg, Tag>
}

/**
 * The stored form of one raw record, for `queryEncodedStream`: no payload
 * decode, no ghosts, no backlink derivation. Every store maps its row to a
 * {@link RawEventRecord} first, as for {@link buildLiveEventNode}.
 */
export const buildEncodedEventNode = <Tag extends string>(
	raw: RawEventRecord,
	encodedPayload: unknown
): EncodedEventNode<Tag> => ({
	// TS limitation: see the module doc comment above — the tag (and the id's
	// brand) is a runtime string; the filters the read ran with are what narrow
	// it to `Tag`, which no guard can re-derive from the string.
	id: raw.id as EventIdBrand<Tag>,
	tag: raw.tag as Tag,
	encodedPayload,
	encodedBacklinks: raw.backlinks,
	sequenceNumber: raw.sequenceNumber,
	occurredAt: raw.occurredAt,
	persistedAt: raw.persistedAt,
	syncedAt: raw.syncedAt,
	...(raw.rev === undefined ? {} : { rev: raw.rev }),
})
