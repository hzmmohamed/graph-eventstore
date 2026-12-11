/**
 * EventChain Module
 *
 * Represents a persisted event chain ready for wire transmission.
 * Unlike DraftEventChain (which uses symbolic refs and input slots),
 * EventChain contains fully-resolved events with UUIDv7 IDs, backlinks,
 * and computed flatIds.
 *
 * This is the wire format for event synchronization between distributed
 * event stores (e.g., mobile app ↔ server).
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Brand, Schema as S } from "effect"

import { EventIdSchema } from "./EventHash.js"

import type { DateTime } from "effect"

// ============================================================================
// Branded Types
// ============================================================================

/**
 * A chain ID is a UUIDv7 that uniquely identifies a chain for ACK correlation.
 */
export type ChainId = string & Brand.Brand<"ChainId">

/**
 * Constructor for ChainId branded type.
 */
export const ChainId = Brand.nominal<ChainId>()

// ============================================================================
// Core Schemas
// ============================================================================

/**
 * A single persisted event ready for transmission.
 *
 * Properties:
 * - `id`: content-addressed event ID (hash of the event's canonical content)
 * - `tag`: Event type name (e.g., "TripDocumented")
 * - `payload`: JSON payload (validated per-tag by EventRegistry)
 * - `backlinks`: Resolved backlink IDs (all content addresses, no symbolic refs)
 * - `occurredAt`: Client-side timestamp when the event occurred
 *
 * **No ancestor closure.** It used to carry one, which the receiver recomputed
 * anyway — so it was upload bytes spent on an answer the other side refused to
 * use. Exactly the fields the id hashes over, and nothing else.
 */
export const PersistedEventSchema = S.Struct({
	id: EventIdSchema,
	tag: S.Trimmed.check(S.isNonEmpty()),
	payload: S.Unknown,
	backlinks: S.Record(S.String, EventIdSchema),
	occurredAt: S.DateTimeUtcFromString,
	/**
	 * The payload revision the writer encoded with (`docs/spec/event-id.md` §2),
	 * outside the id's preimage; absent for events stored before it was recorded.
	 */
	rev: S.optional(S.Number),
}).annotate({
	identifier: "PersistedEvent",
	title: "Persisted Event",
	description: "A single event with resolved IDs ready for wire transmission",
})

export type PersistedEvent = typeof PersistedEventSchema.Type

/**
 * An ordered sequence of events forming a causal subgraph.
 *
 * Always true of it:
 * - Events are topologically sorted (parents before children)
 * - All internal backlinks reference earlier events in the chain
 * - External backlinks reference events outside the chain (must exist in target store)
 * - chainId is a client-generated UUID for deduplication and ACK correlation
 */
export const EventChainSchema = S.Struct({
	chainId: S.String.check(S.isUUID()),
	events: S.Array(PersistedEventSchema),
	createdAt: S.DateTimeUtcFromString,
	deviceId: S.Trimmed.check(S.isNonEmpty()),
}).annotate({
	identifier: "EventChain",
	title: "Event Chain",
	description: "An ordered sequence of causally-related events for synchronization",
})

export type EventChain = typeof EventChainSchema.Type

// ============================================================================
// Derived Types
// ============================================================================

/**
 * An external backlink points to an event outside this chain.
 * Must be validated against the target event store before persistence.
 */
export interface ExternalBacklink {
	/** ID of the event within this chain that has the external backlink */
	readonly eventId: string
	/** The backlink field name (e.g., "project", "createdBy") */
	readonly backlinkKey: string
	/** The target event ID (external to this chain) */
	readonly targetId: string
}

/**
 * Result of internal chain validation.
 */
export type ValidationResult =
	| { readonly _tag: "Valid" }
	| {
			readonly _tag: "Invalid"
			readonly eventIndex: number
			readonly eventId: string
			readonly backlinkKey: string
			readonly targetId: string
			readonly reason: string
	  }

// ============================================================================
// Namespace with Type Helpers and Utilities
// ============================================================================

/**
 * Utilities for working with EventChain instances.
 */
// eslint-disable-next-line @typescript-eslint/no-namespace -- companion namespace for type helpers/utilities
export namespace EventChain {
	/**
	 * Extract all event IDs defined within a chain.
	 */
	export const getInternalIds = (chain: EventChain): Set<string> =>
		new Set(chain.events.map((e) => e.id))

	/**
	 * Extract external backlinks that need validation against the target store.
	 *
	 * An external backlink is any backlink that references an event ID
	 * not defined within this chain.
	 */
	export const getExternalBacklinks = (chain: EventChain): ExternalBacklink[] => {
		const internalIds = getInternalIds(chain)
		const externals: ExternalBacklink[] = []

		for (const event of chain.events) {
			for (const [key, targetId] of Object.entries(event.backlinks)) {
				if (!internalIds.has(targetId)) {
					externals.push({
						eventId: event.id,
						backlinkKey: key,
						targetId,
					})
				}
			}
		}

		return externals
	}

	/**
	 * Validate internal chain consistency.
	 *
	 * Checks that:
	 * 1. All internal backlinks reference events that appear earlier in the chain
	 * 2. No cycles exist within the chain
	 *
	 * External backlinks (to events outside the chain) are not validated here;
	 * they must be validated against the target event store.
	 */
	export const validateInternal = (chain: EventChain): ValidationResult => {
		const seen = new Set<string>()
		const internalIds = getInternalIds(chain)

		for (let i = 0; i < chain.events.length; i++) {
			const event = chain.events[i]

			for (const [key, targetId] of Object.entries(event.backlinks)) {
				// Only validate internal backlinks
				if (internalIds.has(targetId) && !seen.has(targetId)) {
					return {
						_tag: "Invalid",
						eventIndex: i,
						eventId: event.id,
						backlinkKey: key,
						targetId,
						reason: `Backlink to event "${targetId}" appears before it is defined in the chain`,
					}
				}
			}

			seen.add(event.id)
		}

		return { _tag: "Valid" }
	}

	/**
	 * Check if a chain has valid internal structure.
	 * Convenience wrapper around validateInternal.
	 */
	export const isValid = (chain: EventChain): boolean => validateInternal(chain)._tag === "Valid"

	/**
	 * Get the count of events in the chain.
	 */
	export const size = (chain: EventChain): number => chain.events.length

	/**
	 * Check if the chain is empty.
	 */
	export const isEmpty = (chain: EventChain): boolean => chain.events.length === 0

	/**
	 * Get all unique event tags in the chain.
	 */
	export const getTags = (chain: EventChain): Set<string> => new Set(chain.events.map((e) => e.tag))

	/**
	 * Get the root events (events with no internal backlinks).
	 * These are the events whose backlinks all point outside the chain.
	 */
	export const getRoots = (chain: EventChain): PersistedEvent[] => {
		const internalIds = getInternalIds(chain)

		return chain.events.filter((event) => {
			const backlinkIds = Object.values(event.backlinks)
			return backlinkIds.every((id) => !internalIds.has(id))
		})
	}

	/**
	 * Get the leaf events (events not referenced by any other event in the chain).
	 */
	export const getLeaves = (chain: EventChain): PersistedEvent[] => {
		const referencedIds = new Set<string>()

		for (const event of chain.events) {
			for (const targetId of Object.values(event.backlinks)) {
				referencedIds.add(targetId)
			}
		}

		return chain.events.filter((event) => !referencedIds.has(event.id))
	}

	/**
	 * Create an empty chain with the given metadata.
	 */
	export const empty = (
		chainId: string,
		deviceId: string,
		createdAt: DateTime.Utc
	): EventChain => ({
		chainId,
		events: [],
		createdAt,
		deviceId,
	})
}
