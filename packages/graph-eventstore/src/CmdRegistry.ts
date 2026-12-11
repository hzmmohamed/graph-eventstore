import { MutableHashMap, Stream } from "effect"

import { CommandBuilder } from "./CommandBuilder.js"
import { PreconditionBuilder } from "./DomainPrecondition.js"

import type { CommandDefinition, CommandMetadata } from "./CommandBuilder.js"
import type { DraftEventChain } from "./DraftEventChain.js"
import type { PreconditionOutcome } from "./DomainPrecondition.js"
import type { EmittableTag, SealedEventRegistry } from "./EventRegistry.js"
import type {
	EventNotFoundError,
	EventStoreReader,
	EventTagMismatchError,
	PersistedStorageError,
} from "./GraphEventStoreClient.js"
import type {
	BasicLiveEventNode,
	GhostNode,
	LiveEventNode,
	LiveEventNodeSingle,
} from "./GraphNode.js"
import type { FilterExpr, TagsOfFilter } from "./LineageEventFilter.js"
import type { Effect, Option, Schema as S } from "effect"

// --- Types & Metadata ---

export interface PreconditionMetadata {
	readonly name: string
	readonly description: string
	readonly errorTypeName: string
	readonly defaultMessage: string
	/**
	 * More errors the rule refuses with, for a precondition that checks several
	 * rules over one read (each keeps its own error type and message). A
	 * `PreconditionViolated` names one by its `errorTypeName`; unnamed, the
	 * refusal is `errorTypeName` above.
	 */
	readonly alsoRefusesWith?: ReadonlyArray<{
		readonly errorTypeName: string
		readonly defaultMessage: string
	}>
}

/**
 * What a requirement's `resolve` step may read (B-14, `queries.md` §5): events
 * by id and the backlinks they hold. Both are immutable facts, so the filters
 * built from them need no pin; a read of a mutable answer must be one of the
 * requirement's own (pinned) filters instead.
 */
export interface FactReader<EReg extends SealedEventRegistry> {
	/** The event `id`, which must be tagged `tag`. */
	readonly getById: <T extends keyof EReg["events"] & string>(
		id: string,
		tag: T
	) => Effect.Effect<
		LiveEventNodeSingle<EReg, T>,
		EventNotFoundError | EventTagMismatchError | PersistedStorageError
	>
	/** Follows a required backlink: the event `node.backlinks.<key>` names. */
	readonly follow: <T extends keyof EReg["events"] & string>(
		ghost: GhostNode<EReg, T>
	) => Effect.Effect<LiveEventNode<EReg, T>, EventNotFoundError | PersistedStorageError>
	/** Follows an optional backlink: the event it names, if it is set. */
	readonly followOptional: <T extends keyof EReg["events"] & string>(
		backlink: Effect.Effect<
			Option.Option<GhostNode<EReg, T>>,
			EventNotFoundError | PersistedStorageError,
			EventStoreReader
		>
	) => Effect.Effect<
		Option.Option<LiveEventNode<EReg, T>>,
		EventNotFoundError | PersistedStorageError
	>
}

/**
 * LAYER 1: The Base Blueprint
 * Defined once globally.
 */
export interface PreconditionDescription<
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, FilterExpr<EReg>>,
> {
	readonly _tag: "Global"
	readonly metadata: PreconditionMetadata
	readonly inputSchema: S.Top
	/**
	 * A factory that produces the filters and the validation logic.
	 * This is the "blueprint" of the business rule. It reads only when the
	 * filters are scoped by facts it resolves first (`.resolvedFilters`),
	 * before the context is captured, and then only through `facts`.
	 */
	readonly definition: (
		input: I,
		facts: FactReader<EReg>
	) => Effect.Effect<
		{
			readonly filters: Filters
			readonly validate: (
				input: I,
				context: MaterializedContext<EReg, Filters>
			) => Effect.Effect<PreconditionOutcome>
		},
		never,
		never
	>
	readonly bindToCommand: <Payload>(
		map: (payload: Payload) => I
	) => BoundPrecondition<Payload, I, EReg, Filters>
}

/**
 * LAYER 2: The Binding
 * Created during command registration. Allows static introspection.
 */
export interface BoundPrecondition<
	Payload,
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, FilterExpr<EReg>>,
> {
	readonly description: PreconditionDescription<I, EReg, Filters>
	readonly map: (payload: Payload) => I
}

/** A bound requirement, for use in Requirements constraints. */
export type AnyBoundPrecondition<EReg extends SealedEventRegistry> = BoundPrecondition<
	unknown,
	unknown,
	EReg,
	Record<string, FilterExpr<EReg>>
>

/**
 * Materializes the raw filters into highly-typed Streams of event results.
 * By indexing Filters[K], we preserve the specific Tag and Payload for each key.
 */
export type MaterializedContext<
	EReg extends SealedEventRegistry,
	Filters extends Record<string, FilterExpr<EReg>>,
> = {
	readonly [K in keyof Filters]: Stream.Stream<
		BasicLiveEventNode<EReg, TagsOfFilter<Filters[K]>>,
		never,
		never
	>
}

/**
 * Merges the contexts of multiple invariants into one flat context for the handler.
 */
export type CombinedContext<
	EReg extends SealedEventRegistry,
	BoundPreconditions extends Record<string, AnyBoundPrecondition<EReg>>,
> = {
	readonly [PrecName in keyof BoundPreconditions]: MaterializedContext<
		EReg,
		Effect.Success<ReturnType<BoundPreconditions[PrecName]["description"]["definition"]>>["filters"]
	>
}

/**
 * A helper type that locks the Payload type 'P'
 * so .bind calls are automatically typed.
 */
export type PreconditionsBinder<P> = <
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
>(
	map: (payload: P) => I,
	precondition: PreconditionDescription<I, EReg, F>
) => BoundPrecondition<P, I, EReg, F>

// --- The Command Registry ---

export class CommandRegistry<EReg extends SealedEventRegistry> {
	// Storage for sync scripts to introspect without execution. Looked up by
	// name, a command's services (`.uses`) are not known: `R` is `unknown`.
	readonly commandSpecs = MutableHashMap.empty<
		string,
		CommandDefinition<EReg, S.Top, DraftEventChain.Defined, unknown, unknown>
	>()

	constructor(readonly eventRegistry: EReg) {}
	/**
	 * This helper ensures F is inferred as a specific mapping of keys
	 * to filter expressions.
	 */
	definePrecondition(metadata: PreconditionMetadata) {
		return new PreconditionBuilder<unknown, EReg, {}>(metadata, this.eventRegistry)
	}

	/**
	 * REGISTER: Adds a command. The handler context is automatically
	 * derived from the invariants' filters.
	 */
	defineCommand(name: string, metadata: CommandMetadata) {
		return {
			withInput: <P extends S.Codec<unknown, unknown, EventStoreReader | never, never>>(
				input: P
			) => ({
				// Deprecated tags are excluded: a command can no longer emit them.
				emits: <E extends EmittableTag<EReg> & keyof EReg["events"] & string>(
					tags: ReadonlyArray<E>
				) => new CommandBuilder<EReg, P, E>(this.eventRegistry, name, metadata, input, tags),
			}),
		}
	}

	registerCommand<R>(
		commandDef: CommandDefinition<EReg, S.Top, DraftEventChain.Defined, unknown, R>
	) {
		const { name } = commandDef
		if (MutableHashMap.has(this.commandSpecs, name)) {
			throw new Error(`Command "${name}" already exists.`)
		}

		MutableHashMap.set(this.commandSpecs, name, commandDef)
		return name
	}

	/**
	 * Helper to transform the raw PersistedEvent stream into the keyed Streams
	 * expected by the Domain Invariants and Command Handlers.
	 */
	materializeStreamContext = <Filters extends Record<string, FilterExpr<EReg>>>(
		eventStream: Stream.Stream<LiveEventNode<EReg>, never, never>,
		filters: Filters
	): MaterializedContext<EReg, Filters> => {
		const result: Record<string, unknown> = {}

		for (const [key, filter] of Object.entries(filters)) {
			const typedFilter = filter as FilterExpr<EReg>
			const tags: ReadonlyArray<string> =
				typedFilter._tag === "LineageEventFilter" ? [typedFilter.eventTag] : typedFilter.eventTags

			// Each field becomes a filtered view of the main stream
			result[key] = eventStream.pipe(
				Stream.filter((event) => tags.includes(event.tag)),
				Stream.map((event) => ({
					id: event.id,
					payload: event.payload,
					backlinks: event.backlinks, // Assuming backlinks are populated by the store
				}))
			)
		}

		return result as MaterializedContext<EReg, Filters>
	}
}
