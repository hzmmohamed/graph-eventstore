/**
 * Fixtures for the registry-evolution tests (every store): a registry whose
 * `TripObserved` gained backlinks after events were stored, and those events
 * as an older build stored them.
 */
import { DateTime, Effect, Option, Schema as S } from "effect"

import { hashEvent, toWireEventId } from "../EventHash.js"
import * as Registry from "../Registry.js"
import { EventStore } from "../EventStore.js"
import { SyncInbox } from "../SyncPorts.js"

import type { EventId } from "../EventHash.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { StoredEventSingle } from "../Event.js"

// ============================================================================
// Registry: Network ← Route ← Trip, then Trip gains `network` (required,
// derived through the route), `originRoute` (optional, derived) and `note`
// (optional, never derivable). OldThing is deprecated in favour of NewThing.
// ============================================================================

export const base = Registry.define({
	Net: {
		NetworkCreated: { payload: { name: S.String }, oneFactPer: ["name"] },
		RouteAdded: {
			payload: { name: S.String },
			backlinks: { network: "NetworkCreated" },
			oneFactPer: ["network", "name"],
		},
		NoteWritten: { payload: { text: S.String }, oneFactPer: ["text"] },
		TripObserved: { payload: { count: S.Number }, backlinks: { route: "RouteAdded" }, oneFactPer: ["route"] },
		OldThing: { payload: { name: S.String }, oneFactPer: ["name"] },
		NewThing: { payload: { name: S.String }, oneFactPer: ["name"] },
	},
})

export const registry = base
	.addBacklink("TripObserved", {
		key: "network",
		target: "NetworkCreated",
		required: true,
		// The trip's network is its route's network: reached by following the
		// event's own backlinks, nothing else.
		migrate: (event) =>
			event.backlinks.route.pipe(Effect.map((route) => route.parents.network)),
	})
	.addBacklink("TripObserved", {
		key: "originRoute",
		target: "RouteAdded",
		required: false,
		// A later migration sees the key derived by the earlier one.
		migrate: (event) =>
			Effect.succeed(
				event.parents.network.length > 0
					? Option.some(event.parents.route)
					: Option.none()
			),
	})
	.addBacklink("TripObserved", {
		key: "note",
		target: "NoteWritten",
		migrate: () => Effect.succeed(Option.none()),
	})
	.deprecate("OldThing", {
		reason: "split into finer events",
		supersededBy: ["NewThing"],
	})

// ============================================================================
// Old events, as an older build stored them
// ============================================================================

export const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

export const stored = (tag: string, payload: unknown, backlinks: Record<string, EventId>) => {
	const id = toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks }))
	return { id, tag, payload, backlinks, occurredAt: at, persistedAt: at }
}

export const brand = <T extends string>(id: string) => id as unknown as EventIdBrand<T>

export const network = stored("NetworkCreated", { name: "Cairo" }, {})
export const otherNetwork = stored("NetworkCreated", { name: "Alex" }, {})
export const route = stored("RouteAdded", { name: "R1" }, { network: network.id })
export const oldTrip = stored("TripObserved", { count: 3 }, { route: route.id })
export const oldThing = stored("OldThing", { name: "legacy" }, {})

export const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const inbox = yield* SyncInbox
	yield* Effect.forEach(
		[network, otherNetwork, route, oldTrip, oldThing],
		(event) => inbox.insertReplicatedEvent(event),
		{ discard: true }
	)
	return store
})

export type Trip = StoredEventSingle<typeof registry, "TripObserved">
