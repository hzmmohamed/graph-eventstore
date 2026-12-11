/**
 * The sync ports' service keys and the remote's not-found error, owned here (T47). DR-15 keeps the core's
 * sync modules out of every published entry point through 0.1, so the published suite cannot import their
 * values; the core's `./internal` entry exports their types. A service key's runtime identity is its string
 * key (`Context.Service`), so each key below, typed by the core's service, reaches the same slot a store
 * layer fills. `src/test/syncPorts.test.ts` checks each key against the core's.
 */
import { Context, Schema as S } from "effect"
import { EventIdSchema } from "graph-eventstore"
import type {
	Fetcher as CoreFetcher,
	SyncInbox as CoreSyncInbox,
	SyncQueue as CoreSyncQueue,
	SyncStatus as CoreSyncStatus,
} from "graph-eventstore/internal"

/** The outbound queue (the core's `SyncQueue`). */
export const SyncQueue = Context.Service<CoreSyncQueue, Context.Service.Shape<typeof CoreSyncQueue>>("SyncQueue")

/** The inbound side (the core's `SyncInbox`). */
export const SyncInbox = Context.Service<CoreSyncInbox, Context.Service.Shape<typeof CoreSyncInbox>>("SyncInbox")

/** What a store holds by sync state (the core's `SyncStatus`). */
export const SyncStatus = Context.Service<CoreSyncStatus, Context.Service.Shape<typeof CoreSyncStatus>>("SyncStatus")

/** The remote event fetcher (the core's `Fetcher`). */
export const Fetcher = Context.Service<CoreFetcher, Context.Service.Shape<typeof CoreFetcher>>(
	"@graph-eventstore/RemoteEventFetcher"
)

/** The remote does not hold the event (the core's `EventNotFoundInRemoteError`: same tag, same fields). */
export class EventNotFoundInRemoteError extends S.TaggedError<EventNotFoundInRemoteError>()(
	"EventNotFoundInRemoteError",
	{ eventId: EventIdSchema }
) {}

// The service types, under the keys' names, as the core's classes give both.
export type SyncQueue = CoreSyncQueue
export type SyncInbox = CoreSyncInbox
export type SyncStatus = CoreSyncStatus
export type Fetcher = CoreFetcher
