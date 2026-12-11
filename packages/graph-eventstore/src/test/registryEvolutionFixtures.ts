/**
 * Fixtures for the registry-evolution tests (every store): a registry whose
 * `TripObserved` gained backlinks after events were stored, and those events
 * as an older build stored them.
 */
import { DateTime, Effect, Option, Schema as S } from "effect"

import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../EventStore.js"
import { SyncInbox } from "../SyncPorts.js"

import type { EventId } from "../EventHash.js"
import type { EventIdBrand, LiveEventNodeSingle } from "../GraphNode.js"

// ============================================================================
// Registry: Network ← Route ← Trip, then Trip gains `network` (required,
// derived through the route), `originRoute` (optional, derived) and `note`
// (optional, never derivable). OldThing is deprecated in favour of NewThing.
// ============================================================================

export const base = new EventRegistry()
	.add("NetworkCreated", {
		identity: { key: ["name"] },
		domain: "Net",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("RouteAdded", {
		identity: { key: ["network", "name"] },
		domain: "Net",
		payload: S.Struct({ name: S.String }),
		backlinks: { network: "NetworkCreated" },
	})
	.add("NoteWritten", {
		identity: { key: ["text"] },
		domain: "Net",
		payload: S.Struct({ text: S.String }),
		backlinks: {},
	})
	.add("TripObserved", {
		identity: { key: ["route"] },
		domain: "Net",
		payload: S.Struct({ count: S.Number }),
		backlinks: { route: "RouteAdded" },
	})
	.add("OldThing", {
		domain: "Net",
		identity: { key: ["name"] },
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("NewThing", {
		identity: { key: ["name"] },
		domain: "Net",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})

export const registry = base
	.addBacklink("TripObserved", {
		key: "network",
		target: "NetworkCreated",
		required: true,
		// The trip's network is its route's network: reached by following the
		// event's own backlinks, nothing else.
		migrate: (event) =>
			event.backlinks.route.pipe(Effect.map((route) => route.immediateBacklinkIds.network)),
	})
	.addBacklink("TripObserved", {
		key: "originRoute",
		target: "RouteAdded",
		required: false,
		// A later migration sees the key derived by the earlier one.
		migrate: (event) =>
			Effect.succeed(
				event.immediateBacklinkIds.network.length > 0
					? Option.some(event.immediateBacklinkIds.route)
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
	.seal()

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

export type Trip = LiveEventNodeSingle<typeof registry, "TripObserved">
