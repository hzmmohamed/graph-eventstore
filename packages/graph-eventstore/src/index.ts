export * as Actor from "./Actor.js"
export * from "./CommandRegistry.js"
export * as Requirement from "./Requirement.js"
export {
	type CommandDefinition,
	type CommandDomainError,
	type CommandInfrastructureError,
	type CommandHandlerDefect,
	type CommandLimits,
	type ReadDeclarationOptions,
	type CommandSuccess,
	DEFAULT_REQUIREMENT_CONCURRENCY,
	type RequirementErrorInfo,
	RequirementViolation,
	RequirementFailed,
	UndeclaredEventEmitted,
} from "./CommandBuilder.js"
export { type Fold, type FoldKit } from "./Fold.js"
export { queryKit, type AnswerOf, type Query, type QueryKit } from "./Query.js"
export * as Model from "./Model.js"
export * as Rule from "./Rule.js"
export * as QueryRegistry from "./QueryRegistry.js"
export * as Queries from "./Queries.js"
// The registry. Helper types and functions only the registry itself reads
// (the path-builder internals, `WritePayloadSchema`, `DeprecationInfo`,
// `deprecationOf`, `tagsReaching`) stay inside the module.
export {
	backlinkTagMismatch,
	backlinkTargets,
	EventRegistry,
	EventTagSchema,
	ghostTagOf,
	isOptionalBacklink,
	isUnionBacklink,
	type EmittableTag,
	type IdentityMode,
	type OptionalBacklink,
	type OptionalBacklinkKeys,
	type RequiredBacklinkKeys,
	type SchemaNoContext,
	type SealedEventRegistry,
	type UnwrapBacklinkTarget,
	type WritePayloadEncoded,
} from "./EventRegistry.js"
export {
	type AnyTypedCommutativityRule,
	type CommutativityRule,
	type PathBuilder,
	type PathStep,
	type TypedCommutativityRule,
} from "./CommutativityPath.js"
export { ensureEmittable } from "./AppendChecks.js"
export { eventIdSchema, liveEventNodeSchema } from "./StoreSchemas.js"
export * as Registry from "./Registry.js"
export * as DomainMap from "./DomainMap.js"
export * as DomainLint from "./DomainLint.js"
export * as Deployment from "./Deployment.js"
export {
	backlinkMigrationsOf,
	type BacklinkMigrationSpec,
	type ClosureBacklinks,
	type ClosureNode,
	type ClosureNodeSingle,
} from "./BacklinkMigration.js"
export {
	EventIdSchema,
	EventIdString,
	CanonicalRefusal,
	PayloadNotCanonical,
	canonicalStringify,
	hashCanonical,
	hashEvent,
	type EventId,
} from "./EventHash.js"
export * from "./LineageEventFilter.js"
export * from "./FilterMatch.js"
export * as Filter from "./Filter.js"
export * from "./DisplayAlias.js"
export {
	Position,
	PositionAhead,
	PositionFromAnotherInstance,
	type Delivered,
	type QueryBounds,
	type SubscribeFrom,
	type SubscribeOptions,
} from "./Position.js"
export type { AdvisoryRead, CaptureOptions, ReadContext } from "./ReadContext.js"

export * from "./DraftEventChain.js"
export {
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	UndecodableEvent,
	projectLayer,
	readerOf,
	writerOf,
} from "./EventStore.js"
export type {
	AppendResult,
	EncodedEventNode,
	EncodedQueryOptions,
	GetById,
	OnUndecodable,
	QueryOptions,
	Unbounded,
	UndecodableReason,
} from "./EventStore.js"
export * from "./StoreErrors.js"
export { Prunable, Sequenced } from "./StoreCapabilities.js"
export type {
	Head,
	RangeItem,
	RangeRead,
	RangeReadOptions,
	SequenceNumber,
	UnregisteredTagCount,
} from "./StoreCapabilities.js"
export { StoreLayoutTooNew, type StoreLayout } from "./Migrations.js"
export { ErrorCatalogue, type ErrorCatalogueEntry, type ErrorLayer } from "./ErrorCatalogue.js"
// `buildPendingChains` and `isPending` are the stores' own (T19), not exported.
export {
	chainBounds,
	selectPendingChains,
	takeWithinBudget,
	type ChainBounds,
	type PendingChainsOptions,
} from "./PendingChains.js"
export { resolveLocalOnlyTags, type LocalOnlyOptions } from "./LocalOnly.js"
export {
	type DistributedEventIdBrand,
	type EventIdBrand,
	type LiveEventNode,
	type LiveEventNodeSingle,
} from "./GraphNode.js"
export * from "./InMemoryProjector.js"
export * from "./ProjectorLease.js"
export { LeaseSession, layer as leaseSessionLayer } from "./LeaseSession.js"
export type { LeaseHandle, LeaseSessionOptions } from "./LeaseSession.js"
export * from "./ProjectorSetup.js"
export * from "./ProjectorTrace.js"
export * from "./RelationalProjector.js"
export * from "./TransientError.js"
export { failureFields, failureMessage } from "./PostgresUtils.js"

// Replication streams — declarative scopes over the sync substrate
export {
	constant as constantReplicationStream,
	define as defineReplicationStream,
	deriveSeedKey,
	deriveStreamKey,
	isUnfiltered,
	ReplicationStreamDescriptor,
	seedOf,
	type StreamKey,
	type StreamSeed,
} from "./ReplicationStream.js"
export {
	makeReplicator,
	RemoteSource,
	ReplicationDenied,
	ReplicationIntegrityError,
	ReplicationStorageError,
	ReplicationUnavailable,
	ReplicationUnsupported,
	Replicator,
	type FetchByFilterResult,
	type RemoteCounts,
	type RemoteSourceService,
	type ReplicationError,
	type ReplicationPlan,
	type ReplicatorService,
	type RunStats,
} from "./Replicator.js"

export {
	emptyStreamState,
	isCold,
	isFresh,
	makeKVStreamStateStore,
	type StreamStateKV,
	makeMemoryStreamStateStore,
	oldestSeedConvergedAt,
	recordedCounts,
	RUN_HISTORY_LIMIT,
	type ScopeState,
	scopeConvergedAt,
	type SeedWatermark,
	SeedWatermarkSchema,
	unconfirmedSeeds,
	RunRecordSchema,
	StreamStateSchema,
	StreamStateStore,
	type RunRecord,
	type StreamState,
	type StreamStateStoreService,
} from "./StreamState.js"

// Sync protocol and server
export * from "./SyncPorts.js"
export * from "./SyncProtocol.js"
export { SyncGatekeeper, SyncServer, SyncServerLive } from "./SyncServer.js"
export type { GateReadableNode, SyncCallerGate, SyncServerService } from "./SyncServer.js"

// RPC contract, middleware, and server handlers
export * from "./SyncRpc.js"
export {
	CurrentUser,
	CurrentUserTag,
	SyncAuthDenied,
	SyncAuthMiddleware,
} from "./SyncRpcMiddleware.js"
export { EventSyncHandlers, SyncMaxBatchBytes } from "./SyncRpcServer.js"

// EventChain (resolved chain type used by transport/sync)
export { ChainId, EventChainSchema, type EventChain } from "./EventChain.js"

// Transport ports + the outbound worker
export {
	defaultWorkerConfig,
	drainPending,
	initialSyncHealth,
	pushOnce,
	Sender,
	submitWithinBytes,
	SubmitTransportError,
	SyncWorker,
	SyncWorkerLive,
	Transport,
} from "./SyncClient.js"
export type {
	DrainResult,
	DrainStop,
	PushBudget,
	PushCycle,
	RemoteEventSender,
	SyncHealth,
	SyncTransport,
	SyncWorkerService,
	WorkerConfig,
} from "./SyncClient.js"

// Push scheduling — which pending work goes next
export {
	PushScheduler,
	PushSchedulerLive,
	allPending,
	allWindow,
	between,
	defaultPushSchedulerConfig,
	defaultPushSettings,
	olderThan,
	since,
} from "./PushScheduler.js"
export type {
	PushBatch,
	PushSchedulerConfig,
	PushSchedulerService,
	PushSelector,
	PushSettings,
	PushTier,
	PushWindow,
	StandingScope,
} from "./PushScheduler.js"
