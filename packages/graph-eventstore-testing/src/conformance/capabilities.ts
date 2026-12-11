/**
 * What a store offers beyond the core contract, as named capabilities (T03,
 * names per T28). Contexts are core on every store (contract rule 2), so they
 * are not a capability; neither is a frontier.
 *
 * Every flag comes from the store's layer type ({@link CapabilitiesOf}): a
 * store cannot declare a capability or sync port its layer does not provide,
 * nor leave out one it does.
 *
 * A case that needs a capability is skipped, visibly, on a store that does not
 * have it.
 */
import type { Prunable, Sequenced } from "graph-eventstore"
import type { SyncInbox, SyncQueue, SyncStatus } from "../internal/coreSource.js"

/** The capability and sync-port services a store layer may provide. */
export type Capability = Sequenced | Prunable | SyncQueue | SyncInbox | SyncStatus

export interface Capabilities {
	/** {@link Sequenced}: sequence numbers and the head. */
	readonly sequenced: boolean
	/** {@link Prunable}: `deleteEvents`. */
	readonly prunable: boolean
	/** {@link SyncQueue}: `getPendingChains`, `recordSyncOutcome`. */
	readonly syncQueue: boolean
	/** {@link SyncInbox}: `replicateFromRemote`, `insertReplicatedEvent`. */
	readonly syncInbox: boolean
	/** {@link SyncStatus}: `syncProgress`. */
	readonly syncStatus: boolean
}

/** The capabilities of a store whose layer provides `Caps`: every flag is fixed by the type. */
export type CapabilitiesOf<Caps> = Capabilities & {
	readonly sequenced: [Sequenced] extends [Caps] ? true : false
	readonly prunable: [Prunable] extends [Caps] ? true : false
	readonly syncQueue: [SyncQueue] extends [Caps] ? true : false
	readonly syncInbox: [SyncInbox] extends [Caps] ? true : false
	readonly syncStatus: [SyncStatus] extends [Caps] ? true : false
}

/**
 * Every capability and sync port: the flags of a store whose layer provides all of {@link Capability}
 * (in 0.1, memory, SQLite, and Postgres with `trackPending: true`).
 */
export const everyCapability: CapabilitiesOf<Capability> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
	syncStatus: true,
}

/** No capability and no sync port: the flags of a store whose layer provides only the core contract. */
export const noCapability: CapabilitiesOf<never> = {
	sequenced: false,
	prunable: false,
	syncQueue: false,
	syncInbox: false,
	syncStatus: false,
}

/**
 * A divergence from the contract, by its id in `docs/architecture/module-analysis.md` §2.
 * A store lists the ones it has; a case written to the rule runs as `it.fails`
 * on a store that lists its bug, so the marker is real: fixing the store turns
 * the case red until the id comes off the store's list.
 */
export type BugId = `B${number}`

/**
 * A todo (or the part of one) a store waits on before it can answer a case
 * written to the rule, under the parts rule ("For every todo" in the plan):
 * the case is `it.fails` on that store until the part lands. `T23` is the SQL
 * filter compiler (PR40 Postgres, PR41 SQLite); `T27b` and `T27c` were
 * positions on Postgres (PR69) and SQLite (PR72).
 */
export type TodoId = `T${number}` | `T${number}${"a" | "b" | "c" | "d"}`

/** What marks a case `it.fails` on a store: a known bug, or a part not yet landed. */
export type KnownGap = BugId | TodoId
