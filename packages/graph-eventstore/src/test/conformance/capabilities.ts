/**
 * What a store offers beyond the core contract, as named capabilities (T03,
 * names per T28). Contexts are core on every store (contract rule 2), so they
 * are not a capability; neither is a frontier.
 *
 * `sequenced` and `prunable` come from the store's layer type
 * ({@link CapabilitiesOf}): a store cannot declare a capability its layer does
 * not provide, nor leave out one it does. The sync flags stay declared until
 * the sync ports take those members off the core (T28, part 3).
 *
 * A case that needs a capability is skipped, visibly, on a store that does not
 * have it.
 */
import type { Prunable, Sequenced } from "../../StoreCapabilities.js"

/** The capability services a store layer may provide. */
export type Capability = Sequenced | Prunable

export interface Capabilities {
	/** {@link Sequenced}: sequence numbers and the head. */
	readonly sequenced: boolean
	/** {@link Prunable}: `deleteEvents`. */
	readonly prunable: boolean
	/** The outbound queue: `getPendingLocalEvents`, `getPendingChains`, `markEventsSynced`. */
	readonly syncQueue: boolean
	/** The inbound side: `insertReplicatedEvent`. */
	readonly syncInbox: boolean
}

/** The capabilities of a store whose layer provides `Caps`: `sequenced` and `prunable` are fixed by the type. */
export type CapabilitiesOf<Caps> = Capabilities & {
	readonly sequenced: [Sequenced] extends [Caps] ? true : false
	readonly prunable: [Prunable] extends [Caps] ? true : false
}

/** The memory store. */
export const memoryCapabilities: CapabilitiesOf<Sequenced | Prunable> = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
}

/** The SQLite store: as memory. */
export const sqliteCapabilities: CapabilitiesOf<Sequenced | Prunable> = memoryCapabilities

/** The Postgres store: as memory. */
export const postgresCapabilities: CapabilitiesOf<Sequenced | Prunable> = memoryCapabilities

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
