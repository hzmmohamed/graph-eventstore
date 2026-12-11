/**
 * The store kit: what the store packages (`graph-eventstore-postgres`, `graph-eventstore-sqlite`) need
 * from the core beyond its root entry (T44a), and what graph-eventstore-testing's conformance suite and laws
 * need besides (T47). Not public API: no semver promise covers this entry, it may change in any release, and
 * only the store packages and the testing package of this repository import it.
 *
 * It exports no symbol the root entry exports (one entry per symbol). The sync ports and the event chain
 * (DR-15: outside every published entry point in 0.1) appear here as types only, because the store
 * layers name them in their types; no sync value is reachable from any entry.
 *
 * @internal
 */
export { backlinkPathEntry, presentBacklinks } from "../AppendChecks.js"
export type { CommutativityReader } from "../AppendChecks.js"
export { planAppend } from "../AppendPlan.js"
export { lacksMigratedKey, makeBacklinkMigrator } from "../BacklinkMigration.js"
export type { BacklinkMigrator } from "../BacklinkMigration.js"
export { resolveChain } from "../ChainResolution.js"
export type { ResolvedEvent } from "../ChainResolution.js"
export { buildEncodedEventNode, buildStoredEvent, decodeStoredPayload, reportUndecodable } from "../Event.js"
export type { RawEventRecord } from "../Event.js"
export { deprecationOf } from "../EventRegistry.js"
export type { DeprecationInfo } from "../EventRegistry.js"
export type { EventChain, PersistedEvent } from "../EventChain.js"
export { refusalOf } from "../EventDeletion.js"
export { isCanonicalValue, toWireEventId } from "../EventHash.js"
export { coreOf, getByIdWithTag, queryOf } from "../EventStore.js"
export type { AppendableChain, AppendError, AppendOptions } from "../EventStore.js"
export type { FoldKind } from "../Fold.js"
export * as Footprint from "../Footprint.js"
export { leavesOf, lineageConditions, lineageIds } from "../FilterLeaves.js"
export type { LineageCondition } from "../FilterLeaves.js"
export { ID_FORMAT_VERSION, ensureMetaTable, knownLayoutVersion, readLayoutVersion, runMigrations } from "../Migrations.js"
export type { MigrationStep } from "../Migrations.js"
export { buildPendingChains, isPending } from "../PendingChains.js"
export type { PendingMeta } from "../PendingChains.js"
export {
	decodePosition,
	encodePosition,
	ownPositions,
	positionSequence,
	seqPositionFor,
	sequenceBounds,
	sequenceOf,
	sequenceRange,
	sequenceStart,
} from "../Position.js"
export type { ParamsOf } from "../Query.js"
export { pinnedFilters } from "../ReadContext.js"
export { paramsFor } from "../RuleParams.js"
export { checkReplicated, replicateFromRemote } from "../Replication.js"
export type { ReplicatedEventRefused, ReplicatedParent } from "../Replication.js"
export { allSyncPorts, sequencedOf, storeLayer } from "../StoreCapabilities.js"
export type { SequencedPrunableServices, StoreInstance, SyncedStoreServices } from "../StoreCapabilities.js"
export { eventIdFields } from "../StoreSchemas.js"
export type {
	EventNotFoundInRemoteError,
	FetchEventResponse,
	Fetcher,
	LocalTagStats,
	RemoteEventFetcher,
	SyncInbox,
	SyncQueue,
	SyncStatus,
} from "../SyncPorts.js"
export { hashDdl } from "./DdlHash.js"
