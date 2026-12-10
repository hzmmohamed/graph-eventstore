import { MutableHashMap, Stream } from "effect"

import { CommandBuilder } from "./CommandBuilder.js"
import { PreconditionBuilder, UserScopedPreconditionBuilder } from "./DomainPrecondition.js"

import type { CommandDefinition, CommandMetadata } from "./CommandBuilder.js"
import type { PreconditionOutcome } from "./DomainPrecondition.js"
import type { EmittableTag, SealedEventRegistry } from "./EventRegistry.js"
import type { EventStoreReader } from "./GraphEventStoreClient.js"
import type { BasicLiveEventNode, LiveEventNode } from "./GraphNode.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import type { Effect, Schema as S } from "effect"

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
 * LAYER 1: The Base Blueprint
 * Defined once globally.
 */
export interface PreconditionDescription<
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, LineageEventFilter<EReg>>,
> {
	readonly _tag: "Global"
	readonly metadata: PreconditionMetadata
	readonly inputSchema: S.Top
	/**
	 * A factory that produces the filters and the validation logic.
	 * This is the "blueprint" of the business rule. It reads the store only
	 * when the filters are scoped by facts it resolves first
	 * (`.resolvedFilters`), before the context is captured.
	 */
	readonly definition: (input: I) => Effect.Effect<
		{
			readonly filters: Filters
			readonly validate: (
				input: I,
				context: MaterializedContext<EReg, Filters>
			) => Effect.Effect<PreconditionOutcome>
		},
		never,
		EventStoreReader
	>
	readonly bindToCommand: <Payload>(
		map: (payload: Payload) => I
	) => BoundPrecondition<Payload, I, EReg, Filters>
}

/**
 * A user-scoped invariant receives the acting user's identity
 * in addition to the standard input. The `definition` factory
 * receives `(input, userData)` so filters can use the user ID
 * in `tracesTo` queries.
 */
export interface UserScopedPreconditionDescription<
	I,
	U,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, LineageEventFilter<EReg>>,
> {
	readonly _tag: "UserScoped"
	readonly metadata: PreconditionMetadata
	readonly inputSchema: S.Top
	readonly definition: (
		input: I,
		userData: U
	) => Effect.Effect<
		{
			readonly filters: Filters
			readonly validate: (
				input: I,
				context: MaterializedContext<EReg, Filters>
			) => Effect.Effect<PreconditionOutcome>
		},
		never,
		EventStoreReader
	>
	readonly bindToCommand: <Payload>(
		map: (payload: Payload, userData: U) => I
	) => BoundUserScopedPrecondition<Payload, U, I, EReg, Filters>
}

/**
 * LAYER 2: The Binding
 * Created during command registration. Allows static introspection.
 */
export interface BoundPrecondition<
	Payload,
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, LineageEventFilter<EReg>>,
> {
	readonly description: PreconditionDescription<I, EReg, Filters>
	readonly map: (payload: Payload) => I
}

export interface BoundUserScopedPrecondition<
	Payload,
	U,
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, LineageEventFilter<EReg>>,
> {
	readonly description: UserScopedPreconditionDescription<I, U, EReg, Filters>
	readonly map: (payload: Payload, userData: U) => I
}
/** Union of both bound invariant types for use in Requirements constraints. */
export type AnyBoundPrecondition<EReg extends SealedEventRegistry> =
	| BoundPrecondition<unknown, unknown, EReg, Record<string, LineageEventFilter<EReg>>>
	| BoundUserScopedPrecondition<
			unknown,
			unknown,
			unknown,
			EReg,
			Record<string, LineageEventFilter<EReg>>
	  >

/**
 * Materializes the raw filters into highly-typed Streams of event results.
 * By indexing Filters[K], we preserve the specific Tag and Payload for each key.
 */
export type MaterializedContext<
	EReg extends SealedEventRegistry,
	Filters extends Record<string, LineageEventFilter<EReg>>,
> = {
	readonly [K in keyof Filters]: Filters[K] extends LineageEventFilter<EReg, infer Tag>
		? Stream.Stream<BasicLiveEventNode<EReg, Tag>, never, never>
		: never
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
	F extends Record<string, LineageEventFilter<EReg>>,
>(
	map: (payload: P) => I,
	precondition: PreconditionDescription<I, EReg, F>
) => BoundPrecondition<P, I, EReg, F>

// --- The Command Registry ---

export class CommandRegistry<EReg extends SealedEventRegistry> {
	// Storage for sync scripts to introspect without execution
	readonly commandSpecs = MutableHashMap.empty<string, CommandDefinition<EReg>>()

	constructor(readonly eventRegistry: EReg) {}
	/**
	 * This helper ensures F is inferred as a specific mapping of keys
	 * to unique LineageEventFilter instances.
	 */
	definePrecondition(metadata: PreconditionMetadata) {
		return new PreconditionBuilder<unknown, EReg, {}>(metadata, this.eventRegistry)
	}

	defineUserScopedPrecondition(metadata: PreconditionMetadata) {
		return new UserScopedPreconditionBuilder<unknown, unknown, EReg, {}>(
			metadata,
			this.eventRegistry
		)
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

	registerCommand(commandDef: CommandDefinition<EReg>) {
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
	materializeStreamContext = <Filters extends Record<string, LineageEventFilter<EReg>>>(
		eventStream: Stream.Stream<LiveEventNode<EReg>, never, never>,
		filters: Filters
	): MaterializedContext<EReg, Filters> => {
		const result: Record<string, unknown> = {}

		for (const [key, filter] of Object.entries(filters)) {
			const typedFilter = filter as LineageEventFilter<EReg>

			// Each field becomes a filtered view of the main stream
			result[key] = eventStream.pipe(
				Stream.filter((event) => event.tag === typedFilter.eventTag),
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
