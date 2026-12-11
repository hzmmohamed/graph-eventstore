import { sha256 } from "@noble/hashes/sha2.js"
import { DateTime, Schema } from "effect"

import type { EventIdBrand } from "./GraphNode.js"

/**
 * Content-addressed event identity.
 *
 * An event's ID is the multibase-base32 encoding of the SHA-256 multihash of
 * its canonical content: `(tag, payload, occurredAt, resolved backlinks)`.
 * Because every backlink value is itself the content-address of a parent event,
 * an event's ID transitively commits to its entire causal history — the event
 * graph is an implicit **Merkle DAG**.
 *
 * Consequences that are now *contractual* rather than incidental:
 * - **Deterministic across stores.** The same event content produces the same
 *   ID in Postgres, SQLite, and memory — no coordination, no allocation.
 * - **Tamper-evident.** Altering any ancestor cascades a different ID up through
 *   every descendant. A recomputed hash that matches the claimed ID *proves*
 *   the event and its whole ancestry are intact.
 * - **Convergent, not deduplicated.** Two devices independently recording a
 *   bit-identical fact arrive at the same ID. That is correct: in event
 *   sourcing, witnessing the same fact and syncing that fact are indistinguishable.
 *
 * Identity of authorship is a *domain* concern, expressed through the
 * `actorAccountCreation` backlink on ACTOR events (and therefore folded into the
 * hash) — and deliberately absent from OBSERVATION events, whose author is
 * incidental to the fact. Authenticity of *transmission* (a per-writer signature
 * over this hash) is a separate, future concern that never touches identity.
 */

const MULTIBASE_BASE32_PREFIX = "b"
// multihash header for sha2-256 with a 32-byte digest: code 0x12, length 0x20
const MULTIHASH_SHA2_256 = 0x12
const MULTIHASH_LENGTH_32 = 0x20

// RFC 4648 base32 alphabet, lowercase (matches multibase 'b' — base32 lower, no padding)
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"

/**
 * The string form of a content-addressed event ID: a multibase 'b' prefix
 * followed by lowercase RFC-4648 base32 (no padding) of the sha2-256 multihash.
 */
/**
 * Runtime shape of a content-addressed event id — multibase 'b' + base32 — with
 * NO brand. Use this as the base when the caller supplies its own (tag) brand,
 * e.g. `eventIdSchema(registry, tag)` returns `EventIdBrand<Tag>`, not a double
 * `Brand<"EventId"> & Brand<Tag>`. It still enforces the same runtime pattern.
 */
export const EventIdString = Schema.String.check(Schema.isPattern(/^b[a-z2-7]+$/)).annotate({
	identifier: "EventIdString",
	description: "Multibase-base32 (b-prefixed) content-addressed event id",
})

/**
 * The wire/persistence event id: `EventIdString` branded `"EventId"`. This is the
 * validation-witness brand ("a string that passed the multibase shape check, tag
 * unknown"), kept distinct from the internal `EventIdBrand<Tag>` domain brand.
 */
export const EventIdSchema = EventIdString.pipe(Schema.brand("EventId")).annotate({
	identifier: "EventId",
	title: "Content-Addressed Event ID",
	description: "Multibase-base32 (b-prefixed) SHA-256 multihash of the event's canonical content",
})

export type EventId = Schema.Schema.Type<typeof EventIdSchema>

/**
 * Encode a byte array as lowercase RFC-4648 base32 (no padding).
 * Kept in-repo (rather than pulling a multiformats dependency) so the exact
 * same encoder runs on every platform — server, browser, and React Native —
 * guaranteeing byte-identical IDs. Divergence here would be silent and
 * catastrophic, so identity encoding is owned code, not a transitive dep.
 */
const base32LowerNoPad = (bytes: Uint8Array): string => {
	let bits = 0
	let value = 0
	let output = ""
	for (let i = 0; i < bytes.length; i++) {
		value = (value << 8) | bytes[i]!
		bits += 8
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
			bits -= 5
		}
	}
	if (bits > 0) {
		output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
	}
	return output
}

/**
 * Deterministic serialization of an object with sorted keys.
 *
 * The payload passed to {@link hashEvent} must ALREADY be in canonical form —
 * i.e. the result of encoding it through the event's declared Schema, so that a
 * `DateTime`, `HashSet`, etc. normalizes to the same shape on every store. This
 * function only fixes *key order*, which JSON does not otherwise guarantee.
 */
export const canonicalStringify = (value: unknown): string => {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null"
	}
	if (Array.isArray(value)) {
		return `[${value.map(canonicalStringify).join(",")}]`
	}
	// Keys whose value is `undefined` are OMITTED, not emitted as null.
	//
	// This is what makes the hash survive serialization, and getting it wrong
	// cost a real event its identity. A command handler that builds
	// `{ routeNumber: params.routeNumber, … }` for an absent optional produces an
	// object with the key present and undefined. Hashing that emitted
	// `"routeNumber":null`; `JSON.stringify` then dropped the key on the way to
	// the server, so the stored content re-hashed to something else and the id
	// could never be verified again. A content address has to be a function of
	// the fact, not of how a JavaScript object happened to be constructed.
	//
	// `null` is kept, deliberately: it survives JSON intact, so it is a real part
	// of the content. The rule is "canonicalize to what a round trip preserves",
	// which is the only rule under which an id means the same thing on both sides
	// of a wire. Arrays already agree — `[undefined]` and `[null]` both emit
	// `[null]`, matching what transport does.
	const source = value as Record<string, unknown>
	const keys = Object.keys(source)
		.filter((k) => source[k] !== undefined)
		.sort()
	const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(source[k])}`)
	return `{${entries.join(",")}}`
}

/**
 * The single source of event identity. Pure and deterministic.
 *
 * @param event.tag         The event tag (registry key).
 * @param event.payload     The payload in **canonical form** — encode it through
 *                          the event's `Schema` at the call site before passing.
 * @param event.occurredAt  When the fact occurred (part of the fact's identity).
 * @param event.backlinks   Resolved parent IDs, keyed by backlink name. Each
 *                          value is itself an {@link EventId}; this is what makes
 *                          the structure a Merkle DAG.
 */
export const hashEvent = <Tag extends string = string>(event: {
	readonly tag: Tag
	readonly payload: unknown
	readonly occurredAt: DateTime.Utc
	readonly backlinks: Record<string, string>
}): EventIdBrand<Tag> => {
	// Sort backlink entries so key order cannot affect the hash.
	const sortedBacklinks = Object.keys(event.backlinks)
		.sort()
		.reduce<Record<string, string>>((acc, k) => {
			acc[k] = event.backlinks[k]!
			return acc
		}, {})

	// Whole milliseconds — the same "canonicalize to what a round trip preserves"
	// rule as `canonicalStringify`. `DateTime.now` keeps whatever the Clock
	// returns, and an NTP-corrected clock returns fractions (an offset of
	// `((T2-T1)+(T3-T4))/2` is typically x.5 ms); the ISO wire form carries ms
	// only. Hashing the fraction gave events ids their own stored content could
	// never reproduce. Truncation matches `Date`, which is what the wire decodes to.
	const canonical = canonicalStringify({
		tag: event.tag,
		payload: event.payload,
		occurredAt: Math.trunc(DateTime.toEpochMillis(event.occurredAt)),
		backlinks: sortedBacklinks,
	})

	const digest = sha256(new TextEncoder().encode(canonical))

	const multihash = new Uint8Array(digest.length + 2)
	multihash[0] = MULTIHASH_SHA2_256
	multihash[1] = MULTIHASH_LENGTH_32
	multihash.set(digest, 2)

	return (MULTIBASE_BASE32_PREFIX + base32LowerNoPad(multihash)) as EventIdBrand<Tag>
}

/**
 * Content-address an arbitrary canonical value — the same derivation
 * {@link hashEvent} uses, minus the event-shaped preimage.
 *
 * Used to key things that are *described* rather than *recorded*: a replication
 * scope's `filterKey`, for instance, where the point is that two descriptions of
 * the same scope produce the same key on every store, forever. Callers are
 * responsible for normalizing the value first (sorting arrays whose order is not
 * semantic); {@link canonicalStringify} only fixes key order.
 */
export const hashCanonical = (value: unknown): string => {
	const digest = sha256(new TextEncoder().encode(canonicalStringify(value)))
	const multihash = new Uint8Array(digest.length + 2)
	multihash[0] = MULTIHASH_SHA2_256
	multihash[1] = MULTIHASH_LENGTH_32
	multihash.set(digest, 2)
	return MULTIBASE_BASE32_PREFIX + base32LowerNoPad(multihash)
}

// ============================================================================
// Boundary bridge: internal tag-branded ids  <->  wire/validation EventId
// ============================================================================
//
// `EventIdBrand<Tag>` (in GraphNode) and `EventId` (this module) are the same
// concept with different phantoms:
//   - EventIdBrand<Tag> — a COMPILE-TIME domain guarantee: this id names an
//     event of tag `Tag`. Used throughout the type-level event graph.
//   - EventId           — a RUNTIME-validation witness: this string passed the
//     multibase shape check. Used on the wire and in persistence, where the tag
//     is not statically known.
//
// They are deliberately distinct (Effect keeps validation-witness brands
// separate from domain phantom-brands). Convert only at the sync boundary.

/**
 * Widen an internal, tag-branded event id to the wire `EventId` type.
 * Always safe: a content-addressed id already has the right shape.
 */
export const toWireEventId = (id: EventIdBrand): EventId => id as unknown as EventId

/**
 * Widen a record of internal backlink ids to wire `EventId` values.
 */
export const toWireBacklinks = (backlinks: Record<string, EventIdBrand>): Record<string, EventId> =>
	backlinks as unknown as Record<string, EventId>

/**
 * Widen a list of internal ids (e.g. flat ancestor ids) to wire `EventId`s.
 */
export const toWireEventIds = (ids: Iterable<EventIdBrand>): ReadonlyArray<EventId> =>
	[...ids] as unknown as ReadonlyArray<EventId>

/**
 * Re-brand a decoded wire string as an internal, tag-unknown `EventIdBrand`.
 * Use when a wire id must flow back into graph APIs that expect `EventIdBrand`.
 * The tag is recovered later by narrowing (e.g. `getByIdAndTag`).
 */
export const fromWireEventId = (id: EventId): EventIdBrand => id as unknown as EventIdBrand
