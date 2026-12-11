/**
 * The events a store's {@link SyncQueue} still has to send, in its pending
 * chains' order: what the deleted `getPendingLocalEvents` listed (T28, part 3).
 */
import { Effect } from "effect"

import { SyncQueue } from "../SyncPorts.js"

export const pendingEvents = Effect.flatMap(SyncQueue, (queue) =>
	Effect.map(queue.getPendingChains("test-device"), (chains) => chains.flatMap((chain) => chain.events))
)

/** The ids of {@link pendingEvents}, sorted. */
export const pendingIds = Effect.map(pendingEvents, (events) => events.map((e) => String(e.id)).sort())
