import { CommandBuilder } from "./CommandBuilder.js"
import { PreconditionBuilder } from "./DomainPrecondition.js"

import type { CommandDefinition, CommandMetadata, NoHandler } from "./CommandBuilder.js"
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
import type { Effect, Option, Schema as S, Stream } from "effect"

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
 * Defined once, against the registry whose tags its filters name. A command
 * of another registry may `.require` it (R04): at run time it is filters and
 * a function evaluated by the one store.
 */
export interface PreconditionDescription<
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, FilterExpr<EReg>>,
	Metadata extends PreconditionMetadata = PreconditionMetadata,
> {
	readonly _tag: "Global"
	readonly metadata: Metadata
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
}

/**
 * LAYER 2: The Binding
 * Made by a command's `.require(key, precondition, map)`. Allows static
 * introspection. `EReg` is the precondition's registry, which need not be
 * the command's (R04).
 */
export interface BoundPrecondition<
	Payload,
	I,
	EReg extends SealedEventRegistry,
	Filters extends Record<string, FilterExpr<EReg>>,
	Metadata extends PreconditionMetadata = PreconditionMetadata,
> {
	readonly description: PreconditionDescription<I, EReg, Filters, Metadata>
	readonly map: (payload: Payload) => I
}

/** A bound requirement of any registry, for use in Requirements constraints. */
export type AnyBoundPrecondition = BoundPrecondition<
	unknown,
	unknown,
	any,
	any,
	PreconditionMetadata
>

/** The error type names a precondition's metadata declares: its own and `alsoRefusesWith`'s. */
export type ErrorTypeNamesOf<M extends PreconditionMetadata> =
	| M["errorTypeName"]
	| (M extends {
			readonly alsoRefusesWith: ReadonlyArray<{ readonly errorTypeName: infer E extends string }>
	  }
			? E
			: never)

/** The error type names every bound requirement of a command may refuse with. */
export type RequirementErrors<Bound extends Record<string, AnyBoundPrecondition>> = {
	[K in keyof Bound]: ErrorTypeNamesOf<Bound[K]["description"]["metadata"]>
}[keyof Bound]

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
 * The contexts of a command's requirements, one per requirement key, each
 * typed by its requirement's own registry (R04), not the command's.
 */
export type CombinedContext<Bound extends Record<string, AnyBoundPrecondition>> = {
	readonly [Name in keyof Bound]: Bound[Name] extends BoundPrecondition<
		any,
		any,
		infer PReg,
		infer F,
		any
	>
		? MaterializedContext<PReg, F>
		: never
}

// --- The Command Registry ---

/** A built command of any registry, input, reply, services, name, tags or errors. */
export type AnyCommandDefinition = CommandDefinition<any, any, any, any, any, string, string, string>

/**
 * `unknown` when `Name` is a literal not yet in `Taken`; otherwise an object
 * type the definition lacks, so `add` fails to compile naming the problem.
 */
export type NewCommandName<Name extends string, Taken> = string extends Name
	? { readonly "command name must be a string literal": Name }
	: [Extract<Name, Taken>] extends [never]
		? unknown
		: { readonly "command name already registered": Name }

/**
 * An immutable set of commands typed by one event registry. `add` returns a
 * new registry whose type records the command under its name, with its input,
 * errors, emitted tags and reply (`InputOf`, `ErrorsOf`, `EmitsOf`,
 * `ReplyOf`); the registry it was called on is unchanged.
 *
 * ```ts
 * const commands = new CommandRegistry(registry).add(loanBook).add(returnBook)
 * type In = InputOf<typeof commands, "LoanBook">
 * ```
 */
export class CommandRegistry<
	EReg extends SealedEventRegistry,
	Commands extends Record<string, AnyCommandDefinition> = {},
> {
	/** The commands by name (frozen). Looked up by name, a command's services are its own. */
	readonly commands: Commands

	constructor(
		readonly eventRegistry: EReg,
		commands: Commands = {} as Commands
	) {
		this.commands = Object.freeze({ ...commands })
	}

	/**
	 * Starts a precondition typed by this registry. A command of another
	 * registry may `.require` it (R04).
	 */
	definePrecondition<const M extends PreconditionMetadata>(metadata: M) {
		return new PreconditionBuilder<unknown, EReg, {}, M>(metadata)
	}

	/**
	 * Starts a command typed by this registry. Its handler context is derived
	 * from its requirements' and queries' filters.
	 */
	defineCommand<const Name extends string>(name: Name, metadata: CommandMetadata) {
		return {
			withInput: <P extends S.Codec<unknown, unknown, EventStoreReader | never, never>>(
				input: P
			) => ({
				// Deprecated tags are excluded: a command can no longer emit them.
				emits: <E extends EmittableTag<EReg> & keyof EReg["events"] & string>(
					tags: ReadonlyArray<E>
				) =>
					new CommandBuilder<EReg, P, E, never, {}, {}, NoHandler, undefined, {}, Name>(
						this.eventRegistry,
						name,
						metadata,
						input,
						tags
					),
			}),
		}
	}

	/**
	 * A new registry with `definition` added under its name. A name already
	 * in this registry, or one that is not a literal, does not compile; an
	 * existing name also fails here, when the registry is constructed.
	 */
	add<
		D extends CommandDefinition<
			EReg,
			any,
			any,
			any,
			any,
			string,
			any,
			string
		>,
	>(
		definition: D & NewCommandName<D["name"], keyof Commands>
	): CommandRegistry<EReg, Commands & { readonly [K in D["name"]]: D }> {
		const { name } = definition
		if (Object.hasOwn(this.commands, name))
			throw new Error(`Command "${name}" is already in this command registry.`)
		return new CommandRegistry(this.eventRegistry, {
			...this.commands,
			[name]: definition,
		} as Commands & { readonly [K in D["name"]]: D })
	}
}

/** The commands of a command registry, by name. */
export type CommandsOf<R> = R extends CommandRegistry<infer _EReg, infer C> ? C : never

/** The names of a command registry's commands. */
export type CommandName<R> = keyof CommandsOf<R> & string

/** The definition of command `N` in registry `R`. */
export type DefinitionOf<R, N extends CommandName<R>> = CommandsOf<R>[N]

/** The decoded input of command `N`: what its handler's `payload` is. */
export type InputOf<R, N extends CommandName<R>> = S.Schema.Type<DefinitionOf<R, N>["inputSchema"]>

/** The encoded input of command `N`: what a caller passes to `execute`. */
export type InputEncodedOf<R, N extends CommandName<R>> = S.Codec.Encoded<
	DefinitionOf<R, N>["inputSchema"]
>

/**
 * The error type names command `N`'s requirements may refuse it with (each
 * a `PreconditionViolationError`'s `errorTypeName`, or a violation's); `never`
 * for a command without requirements.
 */
export type ErrorsOf<R, N extends CommandName<R>> = DefinitionOf<
	R,
	N
>["preconditionErrors"][number]["errorTypeName"]

/** The tags command `N` declares in `.emits([...])`. */
export type EmitsOf<R, N extends CommandName<R>> = DefinitionOf<R, N>["emits"][number]

/** The reply command `N` declares with `.reply(schema)`; `undefined` without one. */
export type ReplyOf<R, N extends CommandName<R>> =
	DefinitionOf<R, N> extends CommandDefinition<
		any,
		any,
		any,
		infer Reply,
		any,
		string,
		any,
		string
	>
		? Reply
		: never
