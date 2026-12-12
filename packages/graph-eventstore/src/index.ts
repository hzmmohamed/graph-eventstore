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
// The registry. It is written with `Registry.define` only (DR-65): the
// `EventRegistry` builder behind it and its `.add` chain are not exported.
// Helper types and functions only the registry itself reads (the
// path-builder internals, `WritePayloadSchema`, `DeprecationInfo`,
// `deprecationOf`, `tagsReaching`) stay inside the module.
export {
	backlinkTagMismatch,
	backlinkTargets,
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
// The type of a registry `Registry.define` returns, named at the root so a
// package that exports one can name its type in its declarations (an
// interface is never inlined there; the type aliases it is built from are).
export type { DefinedRegistry } from "./RegistryDefine.js"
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
export {
	Position,
	PositionAhead,
	sequencePosition,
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
	EventStoreShape,
	GetById,
	OnUndecodable,
	QueryOptions,
	UndecodableReason,
} from "./EventStore.js"
export * from "./StoreErrors.js"
export { Prunable, Sequenced } from "./StoreCapabilities.js"
export type {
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
export { type DistributedEventIdBrand, type EventIdBrand } from "./GraphNode.js"
export type { Parents, StoredAt, StoredEvent, StoredEventSingle } from "./Event.js"
export {
	withAncestors,
	type AncestorError,
	type Ancestors,
	type GhostNode,
	type WithAncestors,
} from "./Ancestors.js"

// Not exported by any entry point (DR-15, T43): sync and its ports, the
// replicator, the push scheduler, leases, and the relational and in-memory
// projectors stay in the source tree, compiled and tested, until later
// milestones rebuild them.
