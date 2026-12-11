/**
 * The declarative projector runtime (docs/history/2026-10-15-projector-runtime-implementation.md),
 * exported as `graph-eventstore/projector`: the intent algebra and the
 * combiner (P0.3), the `ddl` tag and its parser (P0.1), the declaration model,
 * lint and smart tags (P0.2), the emitter (P0.4), the batch runtime with its
 * lookups and checkpoints (P0.5), the builder, the catalog diff and the
 * declared setup (P0.7), the row types (P0.8), the metadata (P0.9), the
 * unreadable-event log (`Undecodable`). The SQL test harness (P0.6) is
 * the subpath `graph-eventstore/projector/testing`.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
export { Projector, ProjectorBuilder } from "./Builder.js"
export type { ProjectorHandler } from "./Builder.js"
export * as CatchUp from "./CatchUp.js"
export type { CatchUpUnit, SetupReport, StepBound, StepOutcome } from "./CatchUp.js"
export * as Drain from "./Drain.js"
export * as Process from "./Process.js"
export { ApplyFailed, StepFailed } from "./CatchUp.js"
export * as Catalog from "./Catalog.js"
export * as Checkpoint from "./Checkpoint.js"
export * as Combine from "./Combine.js"
export type { Batch, BatchItem, Segment, TableIntents } from "./Combine.js"
export { ddl, DdlText } from "./Ddl.js"
export * as Declaration from "./Declaration.js"
export type {
	ColumnModel,
	EnumModel,
	IndexModel,
	ProjectorDeclaration,
	TableModel,
	ViewModel,
} from "./Declaration.js"
export * as Diff from "./Diff.js"
export type { DdlPlan, Step } from "./Diff.js"
export { DeclarationDriftError } from "./Diff.js"
export * as Emit from "./Emit.js"
export * as Feed from "./Feed.js"
export { EventFeed } from "./Feed.js"
export type {
	ConsumerMode,
	ConsumerSettings,
	FeedConfig,
	FeedItem,
	FeedStats,
	FeedTake,
	WindowState,
} from "./Feed.js"
export { Freshness, FreshnessRecord, Priority, Tier } from "./Freshness.js"
export type { Freshness as FreshnessRequirement } from "./Freshness.js"
export * as Freshnesses from "./Freshness.js"
export * as TieredSemaphore from "./TieredSemaphore.js"
export * as Consumer from "./Consumer.js"
export { BatchPermits } from "./Consumer.js"
export type { FeedConsumer } from "./Consumer.js"
export type { Carrier, EmitOptions, Rendered, StatementResult } from "./Emit.js"
export { EmitError } from "./Emit.js"
export * as Intent from "./Intent.js"
export { del, delta, insert, raw, restate, stamp, undo, upsert } from "./Intent.js"
export type { Key, Stamp } from "./Intent.js"
export * as Lint from "./Lint.js"
export * as Lookup from "./Lookup.js"
export type { AnyEvent, Row } from "./Lookup.js"
export type { Diagnostic } from "./Lint.js"
export * as Metadata from "./Metadata.js"
export type { CatalogStats, DeclarationView, LeaseView, ProjectorMetadata } from "./Metadata.js"
export { DdlParseError, parseDeclaration } from "./Parse.js"
export type { ParsedStatement } from "./Parse.js"
export * as ReadFreshnesses from "./ReadFreshness.js"
export { ReadFreshness } from "./ReadFreshness.js"
export type {
	EnsureReport,
	FreshnessRequirement as ReadRequirement,
	Placement,
	ReadFreshnessShape,
	UnitFreshness,
} from "./ReadFreshness.js"
export * as Rows from "./Rows.js"
export type { Ewkt, Intents, RowsShape, RowsSource, TableRows, Untyped } from "./Rows.js"
export * as Runtime from "./Runtime.js"
export type {
	BuiltRuntimeProjector,
	Handler,
	HandlerContext,
	HandlerSpec,
	RuntimePhase,
	RuntimeSpec,
	RuntimeStatus,
	LaneItem,
	Tenure,
} from "./Runtime.js"
export { DeclarationError, ProjectorPoisonError } from "./Runtime.js"
export * as Setup from "./Setup.js"
export type { Escape, Migration, SetupOutcome } from "./Setup.js"
export * as SmartTags from "./SmartTags.js"
export * as Undecodable from "./Undecodable.js"
