import { Effect, Option, Result, Schema, SchemaIssue } from "effect"
import type { DateTime } from "effect"

import { UndecodableEvent } from "./EventStore.js"
import type {
	OptionalBacklink,
	OptionalBacklinkKeys,
	RequiredBacklinkKeys,
	SealedEventRegistry,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
import type { EncodedEventNode, OnUndecodable, UndecodableReason } from "./EventStore.js"
import type { DistributedEventIdBrand, EventIdBrand } from "./GraphNode.js"
import type { Position } from "./Position.js"

/**
 * What the store records about holding an event, filled by the store that
 * holds it and never part of the event's id: where the store placed it
 * (`position`, the same opaque position reads and appends hand out) and when it
 * first held it (`persistedAt`, the recorded time of `threat-model.md` §5).
 */
export interface StoredAt {
	readonly position: Position
	readonly persistedAt: DateTime.Utc
}

/** The tag(s) one backlink declaration names: one tag, a union's members, or an optional key's target. */
export type ParentTag<Target> =
	Target extends OptionalBacklink<infer Tag>
		? Tag
		: Target extends readonly (infer Tag extends string)[]
			? Tag
			: Target & string

/** The id type one backlink declaration names: one tag, or a union's members. */
type ParentId<Target> = Target extends readonly string[]
	? DistributedEventIdBrand<Target[number] & string>
	: EventIdBrand<Target & string>

/**
 * An event's direct parents, by backlink key: the id each required key names,
 * and each optional key's id when it is set (absent when not). The registry's
 * current view: a key `EventRegistry.addBacklink` added is derived for events
 * stored before it existed (the stored record is on {@link EncodedEventNode}).
 */
export type Parents<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> = {
	readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> & string]: ParentId<
		Reg["events"][Tag]["backlinks"][K]
	>
} & {
	readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]?: DistributedEventIdBrand<UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string>
}

/**
 * One stored event of one tag, as a read returns it: plain data, with no
 * effects, no store and no lazy fields. Use {@link StoredEvent} for a union of
 * tags.
 */
export interface StoredEventSingle<Reg extends SealedEventRegistry, Tag extends keyof Reg["events"] & string> {
	readonly id: EventIdBrand<Tag>
	readonly tag: Tag
	/** The payload, decoded with the registry's schema (so a `revisePayload` upcast has run). */
	readonly payload: Schema.Schema.Type<Reg["events"][Tag]["payload"]>
	/** When the event happened, as its writer claimed it; part of its id. */
	readonly occurredAt: DateTime.Utc
	readonly parents: Parents<Reg, Tag>
	/**
	 * Every event this one transitively descends from: its ancestor closure,
	 * the principal down-set of this event in the DAG. Unbranded, because a
	 * closure mixes every tag in the lineage.
	 */
	readonly ancestors: ReadonlyArray<string>
	readonly stored: StoredAt
}

/**
 * A stored event, discriminated by `tag`: when `Tag` is a union this is the
 * union of each tag's {@link StoredEventSingle}, so `Match.discriminators("tag")`
 * and `Extract<…, { tag: "A" }>` narrow it.
 */
export type StoredEvent<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
> = {
	[K in Tag]: StoredEventSingle<Reg, K>
}[Tag]

/**
 * One stored event, normalized to the shape every store's row maps to before
 * {@link buildStoredEvent} or {@link buildEncodedEventNode} assembles it.
 *
 * Postgres and SQLite columns are `snake_case`; the in-memory store holds
 * `camelCase` records. Each store renames its row, computes the event's
 * position with its instance id, and decodes its `payload` with
 * {@link decodeStoredPayload} before calling these helpers.
 */
export interface RawEventRecord {
	readonly id: string
	readonly tag: string
	/** Immediate backlink ids, keyed by backlink name, exactly as stored. */
	readonly backlinks: Readonly<Record<string, string>>
	readonly position: Position
	readonly occurredAt: DateTime.Utc
	readonly persistedAt: DateTime.Utc
	readonly ancestorClosure: ReadonlyArray<string>
	/** The stored payload revision (`docs/spec/event-id.md` §2); absent for rows stored before it was recorded. */
	readonly rev?: number | undefined
}

/**
 * The {@link StoredEvent} for one raw record and its decoded payload. `parents`
 * holds the registry's keys the stored record sets; a key added later by
 * `addBacklink` is filled by the store's backlink migration after this.
 */
export const buildStoredEvent = <
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string = keyof Reg["events"] & string,
>(
	registry: Reg,
	raw: RawEventRecord,
	payload: unknown
): StoredEvent<Reg, Tag> => {
	const definition = registry.events[raw.tag as Tag]
	const parents: Record<string, string> = {}
	for (const key of Object.keys(definition.backlinks)) {
		const id = raw.backlinks[key]
		if (id != null) parents[key] = id
	}
	const event = {
		id: raw.id,
		tag: raw.tag,
		payload,
		occurredAt: raw.occurredAt,
		parents,
		ancestors: raw.ancestorClosure,
		stored: { position: raw.position, persistedAt: raw.persistedAt },
	}
	// TS limitation: `StoredEvent<Reg, Tag>` distributes a mapped type over the
	// backlink keys the registry declares for `Tag`, built here by a runtime loop
	// over `definition.backlinks`; no type in this generic function proves the loop
	// filled exactly those keys (the registry's sealing does), and the tag and id
	// are runtime strings the read's filter narrows.
	return event as unknown as StoredEvent<Reg, Tag>
}

/**
 * The stored form of one raw record, for `query` with `decode: false`: no
 * payload decode and no backlink derivation; `parents` is the record as stored.
 */
export const buildEncodedEventNode = <Tag extends string>(
	raw: RawEventRecord,
	encodedPayload: unknown
): EncodedEventNode<Tag> => ({
	// TS limitation: the tag (and the id's brand) is a runtime string; the
	// filters the read ran with are what narrow it to `Tag`, which no guard can
	// re-derive from the string.
	id: raw.id as EventIdBrand<Tag>,
	tag: raw.tag as Tag,
	encodedPayload,
	parents: raw.backlinks,
	occurredAt: raw.occurredAt,
	ancestors: raw.ancestorClosure,
	stored: { position: raw.position, persistedAt: raw.persistedAt },
	...(raw.rev === undefined ? {} : { rev: raw.rev }),
})
const formatIssue = SchemaIssue.makeFormatterDefault()

/** What {@link decodeStoredPayload} reads of one stored row. */
export interface StoredPayloadRecord {
	readonly id: string
	readonly tag: string
	readonly sequenceNumber: number
	/** The payload exactly as stored (parsed JSON). */
	readonly payload: unknown
	/**
	 * The payload revision the writer recorded (`spec/event-id.md` §2), when the
	 * stored form carries one. Rows without it are read by shape.
	 */
	readonly rev?: number | undefined
}

/**
 * One stored row's payload decoded with the registry's schema (so a
 * `revisePayload` upcast runs), or the {@link UndecodableEvent} that says why
 * this build cannot read it, the same way on every store (contract rule 4,
 * `evolution.md` §2 rule 2):
 *
 * - `UNKNOWN_TAG`: the tag is not in this build's registry;
 * - `NEWER_REVISION`: the row records a payload revision newer than the
 *   registry's latest for its tag;
 * - `PAYLOAD`: the payload does not decode with the tag's schema.
 */
export const decodeStoredPayload = (
	registry: SealedEventRegistry,
	row: StoredPayloadRecord
): Result.Result<unknown, UndecodableEvent> => {
	const undecodable = (reason: UndecodableReason, detail: string) =>
		Result.fail(
			new UndecodableEvent({
				sequenceNumber: row.sequenceNumber,
				eventId: row.id,
				tag: row.tag,
				reason,
				detail,
			})
		)
	const definition = (registry.events as Partial<SealedEventRegistry["events"]>)[row.tag]
	if (definition === undefined) {
		return undecodable("UNKNOWN_TAG", `tag ${row.tag} is not in this build's registry`)
	}
	const known = definition.revision ?? 0
	if (row.rev !== undefined && row.rev > known) {
		return undecodable(
			"NEWER_REVISION",
			`payload revision ${row.rev} is newer than this build's latest (${known})`
		)
	}
	return Result.match(Schema.decodeUnknownResult(definition.payload)(row.payload, {
		onExcessProperty: "error",
	}), {
		onFailure: (error) => undecodable("PAYLOAD", formatIssue(error.issue)),
		onSuccess: (payload) => Result.succeed<unknown>(payload),
	})
}

/**
 * A decode result for the reads that can report per event: with a reporter,
 * an undecodable row is logged, handed to it and left out (`None`); without
 * one, the read dies with the named defect `StoredPayloadUndecodable`.
 */
export const reportUndecodable = <A>(
	result: Result.Result<A, UndecodableEvent>,
	onUndecodable: OnUndecodable | undefined
): Effect.Effect<Option.Option<A>> =>
	Result.match(result, {
		onSuccess: (value) => Effect.succeed(Option.some(value)),
		onFailure: (undecodable) =>
			onUndecodable === undefined
				? Effect.die(undecodable.toDefect())
				: Effect.logDebug(
						`Stored ${undecodable.tag} ${undecodable.eventId} (seq ${undecodable.sequenceNumber}) does not decode (${undecodable.reason}); reported and left out of the read`
					).pipe(Effect.andThen(onUndecodable(undecodable)), Effect.as(Option.none())),
	})
