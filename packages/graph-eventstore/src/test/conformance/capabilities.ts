/**
 * What a store offers beyond the core contract, as named capabilities (T03,
 * names per T28). Contexts are core on every store (contract rule 2), so they
 * are not a capability; neither is a frontier.
 *
 * A case that needs a capability is skipped, visibly, on a store that does not
 * declare it. Today every store still carries every member on its service; a
 * store without a capability makes those members die (pinned by the harness),
 * until T28 takes them off the core.
 */
export interface Capabilities {
	/** Sequence numbers: `getLatestSequenceNumber`, and `queryStream`'s sequence bounds. */
	readonly sequenced: boolean
	/** `deleteEvents`. */
	readonly prunable: boolean
	/** The outbound queue: `getPendingLocalEvents`, `getPendingChains`, `markEventsSynced`. */
	readonly syncQueue: boolean
	/** The inbound side: `insertReplicatedEvent`. */
	readonly syncInbox: boolean
	/** Per-event sync status: `recordSyncFailure`, `getParkedEvents`, `scopeProgress`. */
	readonly syncStatus: boolean
}

/** The memory store: everything but per-event sync status. */
export const memoryCapabilities: Capabilities = {
	sequenced: true,
	prunable: true,
	syncQueue: true,
	syncInbox: true,
	syncStatus: false,
}

/** The SQLite store: as memory. */
export const sqliteCapabilities: Capabilities = memoryCapabilities

/** The Postgres store: as memory. */
export const postgresCapabilities: Capabilities = memoryCapabilities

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
