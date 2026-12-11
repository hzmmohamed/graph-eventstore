import {
	Array as Arr,
	Context,
	DateTime,
	Duration,
	Effect,
	Option,
	Result,
	Schema as S,
	Schema,
} from "effect"

import { Stream } from "effect"

import * as Actor from "./Actor.js"
import { readContext } from "./ContextReads.js"
import { DraftEventChain } from "./DraftEventChain.js"
import { Sequenced } from "./Sequenced.js"
import {
	EventNotFoundError,
	EventStore,
	EventStoreReader,
	makeGetByIdAndTag,
} from "./GraphEventStoreClient.js"

import type {
	AnyBoundPrecondition,
	BoundPrecondition,
	CombinedContext,
	MaterializedContext,
	PreconditionDescription,
	PreconditionMetadata,
} from "./CmdRegistry.js"
import type { ChainExecutionError } from "./DraftEventChain.js"
import type { PreconditionOutcome } from "./DomainPrecondition.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type {
	CommutativityViolationError,
	CycleDetected,
	DeprecatedEventEmitted,
	InvalidBacklinkTag,
	MissingCausalParent,
	OptimisticLockError,
	AppendResult,
	PersistedStorageError,
} from "./GraphEventStoreClient.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"

/**
 * Domain outcomes — the system worked correctly, the command was rejected
 * for business or input reasons. These are returned as Either.Left in the
 * success channel so OTEL spans stay UNSET (not ERROR).
 *
 * - PreconditionViolationError: business rule rejected the command
 * - OptimisticLockError: concurrent modification, client should refresh and retry (HTTP 409)
 * - Schema.SchemaError: invalid input from the client (HTTP 400)
 */
export type CommandDomainError =
	| PreconditionViolationError
	| OptimisticLockError
	| Schema.SchemaError

/**
 * Infrastructure errors — external system failures.
 * These remain in the Effect error channel so OTEL spans get status ERROR.
 */
export type CommandInfrastructureError = PersistedStorageError | ChainExecutionError

/**
 * Developer bugs — defects in command handler or event definitions.
 * These are converted to Effect.die (defects) at the command execution boundary.
 * They indicate code that needs fixing, not runtime conditions.
 *
 * - CycleDetected: handler created a circular reference in the DAG
 * - MissingCausalParent: handler referenced a non-existent parent event
 * - InvalidBacklinkTag: handler pointed a backlink at an event of a tag the
 *   registry doesn't declare for that key — the input schema's `eventId()`
 *   brand says what it should be; this is the runtime backstop (2026-11-08
 *   incident; the cast this closes was in the Observer, not a handler, but
 *   the store treats both the same way)
 * - CommutativityViolationError: handler violated commutativity rules
 * - EventNotFoundError: handler references an event that doesn't exist
 * - DeprecatedEventEmitted: handler emitted a deprecated event (the type level
 *   rejects it in `.emits([...])`; this is the runtime backstop)
 * - UndeclaredEventEmitted: handler's chain holds a tag the command does not
 *   declare in `.emits([...])` (the type level rejects it in `.handler`; this
 *   is the runtime backstop)
 */
export type CommandHandlerDefect =
	| CycleDetected
	| MissingCausalParent
	| InvalidBacklinkTag
	| CommutativityViolationError
	| EventNotFoundError
	| DeprecatedEventEmitted
	| UndeclaredEventEmitted

/**
 * All possible errors from command execution.
 * @deprecated Use CommandDomainError (Either.left) and CommandInfrastructureError (error channel).
 */
export type CommandExecutionError =
	| CommandDomainError
	| CommandInfrastructureError
	| CommandHandlerDefect

export class PreconditionViolationError extends S.TaggedError<PreconditionViolationError>()(
	"PreconditionViolationError",
	{
		preconditionName: S.NonEmptyString,
		errorTypeName: S.NonEmptyString,
		description: S.String.pipe(S.optional),
		message: S.String.pipe(S.optional),
		context: S.Unknown.pipe(S.optional),
		/** The entity the rule ran into, when the rule names one. */
		subjectId: S.String.pipe(S.optional),
	}
) {}

/**
 * A handler built a chain holding a tag its command does not declare in
 * `.emits([...])`: a defect in the handler, raised as `Effect.die` before
 * anything is appended.
 */
export class UndeclaredEventEmitted extends S.TaggedError<UndeclaredEventEmitted>()(
	"UndeclaredEventEmitted",
	{
		command: S.String,
		/** The chain's tags outside `emits`. */
		tags: S.Array(S.String),
		/** The tags the command declares. */
		emits: S.Array(S.String),
	}
) {}

/**
 * What a command returns when it succeeds: the ids of the chain it appended
 * (all of them, by name, and the ones this run wrote) and the commit token.
 *
 * `position` is the store's position after the append, as a `Sequenced` value
 * until opaque positions land (T27a). `reply` is the value the handler
 * produced for a command declared with `.reply(schema)`; `undefined` otherwise.
 */
export interface CommandSuccess<
	EReg extends SealedEventRegistry,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
> {
	readonly ids: AppendResult<EReg, Named>["ids"]
	readonly namedIds: AppendResult<EReg, Named>["namedIds"]
	readonly insertedIds: AppendResult<EReg, Named>["insertedIds"]
	readonly position: Sequenced
	readonly reply: Reply
}

export interface PreconditionErrorInfo {
	readonly errorTypeName: string
	readonly defaultMessage: string
}

export interface CommandDefinition<
	EReg extends SealedEventRegistry,
	Input extends S.Top = S.Top,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
	R = never,
> {
	readonly name: string
	readonly metadata: CommandMetadata
	readonly inputSchema: Input
	readonly emits: ReadonlyArray<keyof EReg["events"] & string>
	/** The schema declared with `.reply(schema)`, if any. */
	readonly replySchema: S.Top | undefined
	readonly preconditionErrors: ReadonlyArray<PreconditionErrorInfo>
	/** The orchestrated execution logic.
	 *
	 * Returns Result.succeed(CommandSuccess) on success, Result.fail(CommandDomainError)
	 * on domain rejection. Infrastructure errors remain in the Effect error channel.
	 * Handler defects (CycleDetected, MissingCausalParent, etc.) become Effect.die.
	 *
	 * This separation ensures OTEL spans are only marked ERROR for infrastructure
	 * failures, not business rule rejections (per OTEL semantic conventions).
	 *
	 * `R` is the services the command declares with `.uses(Tag)`: the caller
	 * provides them (the `Actor` among them, per request) besides the store.
	 */
	readonly execute: (
		input: unknown
	) => Effect.Effect<
		Result.Result<CommandSuccess<EReg, Named, Reply>, CommandDomainError>,
		CommandInfrastructureError,
		EventStore | R
	>
}

/**
 * Helper to reconstruct the nested stream structure for a specific precondition
 * from the flattened capture context.
 */
const getPreconditionStreams = (
	key: string,
	rule: ResolvedPrecondition["rule"],
	streams: Record<string, unknown>
) =>
	Object.fromEntries(Object.keys(rule.filters).map((fKey) => [fKey, streams[`inv_${key}_${fKey}`]]))

/**
 * Resolves precondition inputs and rules. Extracted to isolate the cast from
 * the generator body so it doesn't widen the Effect error/context types.
 */
interface ResolvedPrecondition {
	readonly key: string
	readonly input: unknown
	readonly rule: {
		readonly filters: Record<string, unknown>
		readonly validate: (input: unknown, ctx: unknown) => Effect.Effect<PreconditionOutcome>
	}
	readonly metadata: PreconditionMetadata
}

const resolvePreconditions = (
	requirements: Record<string, unknown>,
	payload: unknown
): Effect.Effect<Array<ResolvedPrecondition>, never, EventStoreReader> =>
	// Concurrently: a precondition whose filters resolve facts first
	// (`.resolvedFilters`) shares a batching resolver's read with its siblings.
	Effect.forEach(
		Object.entries(requirements),
		([key, bound]) => {
			const b = bound as {
				description: {
					metadata: PreconditionMetadata
					definition: (input: unknown) => Effect.Effect<
						{
							filters: Record<string, unknown>
							validate: (input: unknown, ctx: unknown) => Effect.Effect<PreconditionOutcome>
						},
						never,
						EventStoreReader
					>
				}
				map: (payload: unknown) => unknown
			}
			const input = b.map(payload)
			return Effect.map(b.description.definition(input), (rule) => ({
				key,
				input,
				rule,
				metadata: b.description.metadata,
			}))
		},
		{ concurrency: "unbounded" }
	)

/**
 * Runs a requirement's effect in a context without the `Actor` (DR-29):
 * requirements never read it, not even through `Effect.serviceOption`.
 */
const withoutActor = <A, E>(self: Effect.Effect<A, E>): Effect.Effect<A, E> =>
	Effect.updateContext(self, (context: Context.Context<never>) => Context.omit(Actor.Any)(context))

// Type-state markers for tracking handler definition
export type HasHandler = { readonly _tag: "HasHandler" }
export type NoHandler = { readonly _tag: "NoHandler" }

/**
 * Handler function that builds a DraftEventChain.
 *
 * The handler receives:
 * - input: The parsed payload and filter results
 * - chain: An EventChainBuilder pre-configured with the registry
 *
 * Services the command declares with `.uses(Tag)` (the `Actor`, say) are
 * read with `yield* Tag` in a `.handlerEffect` handler.
 *
 * Returns an EventChain that will be executed atomically.
 *
 * @example
 * ```typescript
 * // Single event
 * .handler(({ payload }, chain) =>
 *   chain.add("evt", {
 *     tag: "SomethingHappened",
 *     payload: { name: payload.name },
 *     backlinks: { owner: payload.ownerId }
 *   })
 * )
 *
 * // Multiple events with references
 * .handler(({ payload }, chain) =>
 *   chain
 *     .add("parent", {
 *       tag: "ParentCreated",
 *       payload: { name: payload.name },
 *       backlinks: { owner: payload.ownerId }
 *     })
 *     .add("child", (c) => ({
 *       tag: "ChildCreated",
 *       payload: { description: "Child of parent" },
 *       backlinks: { parent: c.refs.parent }
 *     }))
 * )
 * ```
 */
export type ChainHandler<
	EReg extends SealedEventRegistry,
	Input,
	Emits extends keyof EReg["events"] & string,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>>,
	Queries extends Record<string, LineageEventFilter<EReg>>,
	C extends SatisfiedChain<EReg> = SatisfiedChain<EReg>,
	Reply = undefined,
> = (
	input: HandlerInput<EReg, Input, Requirements, Queries>,
	chain: DraftEventChain<EReg, {}, {}>
) => HandlerOutput<C, Emits, Reply>

export type ChainHandlerEffect<
	EReg extends SealedEventRegistry,
	Input,
	Emits extends keyof EReg["events"] & string,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>>,
	Queries extends Record<string, LineageEventFilter<EReg>>,
	C extends SatisfiedChain<EReg> = SatisfiedChain<EReg>,
	Reply = undefined,
	Services = never,
> = (
	...args: Parameters<ChainHandler<EReg, Input, Emits, Requirements, Queries, C, Reply>>
) => Effect.Effect<HandlerOutput<C, Emits, Reply>, never, Services>

/** What a handler receives besides the chain. */
export interface HandlerInput<
	EReg extends SealedEventRegistry,
	Input,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>>,
	Queries extends Record<string, LineageEventFilter<EReg>>,
> {
	payload: Input
	filterResults: {
		readonly preconditions: CombinedContext<EReg, Requirements>
		readonly queries: MaterializedContext<EReg, Queries>
	}
}

/** A chain with every input slot filled: one a handler may return. */
export type SatisfiedChain<EReg extends SealedEventRegistry> = DraftEventChain<
	EReg,
	DraftEventChain.Defined,
	{},
	string
>

/** Every tag a chain appends: its named nodes' tags and its anonymous ones. */
export type ChainTags<C> =
	| DraftEventChain.InferDefined<C>[keyof DraftEventChain.InferDefined<C>]
	| DraftEventChain.InferAppended<C>

/**
 * `unknown` when every tag the chain appends is in `Emits`; otherwise an
 * object type the chain lacks, so returning it fails to compile with the
 * undeclared tags in the message.
 */
export type EmitsWithin<C, Emits extends string> = [Exclude<ChainTags<C>, Emits>] extends [never]
	? unknown
	: { readonly "undeclared tags (add them to .emits([...]))": Exclude<ChainTags<C>, Emits> }

/**
 * A handler returns its chain, or `{ chain, reply }` when the command declares
 * `.reply(schema)`. Either way the chain appends only tags in `Emits`.
 */
export type HandlerOutput<C, Emits extends string, Reply> = [Reply] extends [undefined]
	? C & EmitsWithin<C, Emits>
	: { readonly chain: C & EmitsWithin<C, Emits>; readonly reply: Reply }

/** The handler as the builder stores it: types erased, output normalized. */
type ErasedHandler<EReg extends SealedEventRegistry, Services> = (
	input: HandlerInput<EReg, unknown, Record<string, AnyBoundPrecondition<EReg>>, {}>,
	chain: DraftEventChain<EReg, {}, {}>
) => Effect.Effect<{ readonly chain: SatisfiedChain<EReg>; readonly reply: unknown }, never, Services>

type ErasedHandlerRaw<EReg extends SealedEventRegistry, Services> = (
	...args: Parameters<ErasedHandler<EReg, Services>>
) => Effect.Effect<unknown, never, Services>

/** Marker for a command without `.reply(schema)`. */
type NoReply = undefined

export class CommandBuilder<
	EReg extends SealedEventRegistry,
	Input extends S.Codec<unknown, unknown, EventStoreReader | never, never>,
	Emits extends keyof EReg["events"] & string,
	/** The services declared with `.uses(Tag)`, by their identifiers. */
	Services = never,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>> = {},
	Queries extends Record<string, LineageEventFilter<EReg>> = {},
	HandlerState extends HasHandler | NoHandler = NoHandler,
	Reply = NoReply,
	Named extends DraftEventChain.Defined = {},
> {
	constructor(
		private readonly eventRegistry: EReg,
		private readonly name: string,
		private readonly metadata: CommandMetadata,
		private readonly inputSchema: Input,
		private readonly emitTags: ReadonlyArray<Emits>,
		private readonly requirements: Requirements = {} as Requirements,
		private readonly queryFilters: (payload: S.Schema.Type<Input>) => Queries = () =>
			({}) as Queries,
		private readonly chainHandlerFn?: ErasedHandler<EReg, Services>,
		/**
		 * By-id fetch specs, keyed by query name. Each resolves a single event by
		 * its own id (from the payload) and exposes the resolved node to the
		 * handler via `filterResults.queries[key]` — the declarative alternative
		 * to `store.getById` inside the handler.
		 */
		private readonly queryByIdFn: (
			payload: S.Schema.Type<Input>
		) => Record<
			string,
			{ readonly id: string; readonly tag: keyof EReg["events"] & string }
		> = () => ({}),
		private readonly replySchema: S.Top | undefined = undefined
	) {}

	/**
	 * Declares a service the handler reads with `yield* Tag` (the `Actor`, a
	 * clock, a mailer): it joins the environment of `execute`, so running the
	 * command without providing it does not compile. Requirements never read
	 * services; the pipeline runs them without the `Actor`.
	 */
	uses<T extends Context.Key<any, any>>(
		_tag: T
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services | Context.Service.Identifier<T>,
		Requirements,
		Queries,
		HandlerState,
		Reply
	> {
		this.assertNoHandlerYet("uses")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			this.queryFilters,
			undefined,
			this.queryByIdFn,
			this.replySchema
		)
	}

	/**
	 * `chainHandlerFn`'s type is parameterized by every type parameter a
	 * builder method can still change (`Services`, `Requirements`,
	 * `Queries`), so it cannot be forwarded across one of those changes except
	 * when it is still unset — exactly the chain order this builder's own
	 * tests and every caller use (`require`/`query`/`queryById`/`uses`,
	 * then `handler`/`handlerEffect`, then `build`). This turns that into a
	 * checked precondition instead of an unchecked cast.
	 */
	private assertNoHandlerYet(method: string): void {
		if (this.chainHandlerFn !== undefined)
			throw new Error(`Command "${this.name}": ${method}() must be called before handler()`)
	}

	/**
	 * Adds a business rule requirement. Its input is computed from the payload
	 * only; requirements never read the `Actor` (DR-29).
	 */
	require<K extends string, I, F extends Record<string, LineageEventFilter<EReg>>>(
		key: K,
		precondition: PreconditionDescription<I, EReg, F>,
		map: (payload: S.Schema.Type<Input>) => I
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements & {
			[P in K]: BoundPrecondition<S.Schema.Type<Input>, I, EReg, F>
		},
		Queries,
		HandlerState,
		Reply
	> {
		this.assertNoHandlerYet("require")
		const bound: BoundPrecondition<S.Schema.Type<Input>, I, EReg, F> = {
			description: precondition,
			map,
		}
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			// The computed key `[key]` widens to `{ [x: string]: … }`; it is `K`.
			{ ...this.requirements, [key]: bound } as Requirements & {
				[P in K]: BoundPrecondition<S.Schema.Type<Input>, I, EReg, F>
			},
			this.queryFilters,
			undefined,
			this.queryByIdFn,
			this.replySchema
		)
	}

	/**
	 * Adds supplementary data fetching.
	 */
	query<C extends Record<string, LineageEventFilter<EReg>>>(
		queryFn: (payload: S.Schema.Type<Input>) => C
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries & C,
		HandlerState,
		Reply
	> {
		this.assertNoHandlerYet("query")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			(p) => ({ ...this.queryFilters(p), ...queryFn(p) }),
			undefined,
			this.queryByIdFn,
			this.replySchema
		)
	}

	/**
	 * Fetches a single event by its own id and exposes the resolved node to the
	 * handler via `filterResults.queries[key]` (as a single-element Stream, so it
	 * is consumed uniformly with `.query()` results).
	 *
	 * Use this instead of calling `store.getById` inside the handler when you need
	 * to read an event's payload/backlinks to build the emitted chain — e.g.
	 * resolving a grandparent id from a parent id passed in the input.
	 *
	 * `.queryById` results are NOT available to `.require()` preconditions
	 * (precondition mappers are payload-only). If an invariant needs the resolved
	 * event, it should fetch it itself via `makeGetByIdAndTag` in `.validate()`.
	 */
	queryById<K extends string, T extends keyof EReg["events"] & string>(
		key: K,
		getId: (payload: S.Schema.Type<Input>) => string,
		tag: T
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries & { [P in K]: LineageEventFilter<EReg, T> },
		HandlerState,
		Reply
	> {
		this.assertNoHandlerYet("queryById")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			// TS limitation, confirmed by removing the cast (TS2345): `Queries`
			// grows by this call's by-id key on the *type* level (consumed by
			// `MaterializedContext`/`build()`'s `queryByIdStreams`), but
			// `queryFilters` itself only ever produces the plain-filter-based
			// Queries, never the by-id keys — those come from `queryByIdFn`, a
			// separate function sharing the same `Queries` type parameter. No
			// value here actually has the combined shape; `build()` is what
			// merges both functions' outputs into one `Queries`-shaped object.
			this.queryFilters as unknown as (
				payload: S.Schema.Type<Input>
			) => Queries & { [P in K]: LineageEventFilter<EReg, T> },
			undefined,
			(p) => ({ ...this.queryByIdFn(p), [key]: { id: getId(p), tag } }),
			this.replySchema
		)
	}

	/**
	 * Defines the command handler that builds a DraftEventChain. A handler
	 * that reads a service declared with `.uses(Tag)` is a `.handlerEffect`.
	 *
	 * The handler receives an EventChainBuilder and must return a DraftEventChain.
	 * Events in the chain can reference each other using the refs object.
	 *
	 * @example
	 * ```typescript
	 * .handler(({ payload }, chain) =>
	 *   chain
	 *     .add("zone", {
	 *       tag: "ZoneCreated",
	 *       payload: { name: payload.name },
	 *       backlinks: { module: payload.moduleId }
	 *     })
	 *     .add("segment", (c) => ({
	 *       tag: "SegmentAdded",
	 *       payload: { name: "Default" },
	 *       backlinks: { zone: c.refs.zone }
	 *     }))
	 * )
	 * ```
	 */
	handler<C extends SatisfiedChain<EReg>>(
		fn: ChainHandler<
			EReg,
			S.Schema.Type<Input>,
			Emits,
			Requirements,
			Queries,
			C,
			Reply
		>
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HasHandler,
		Reply,
		DraftEventChain.InferDefined<C>
	> {
		return this.handlerEffect<C>((...args) => Effect.sync(() => fn(...args)))
	}
	handlerEffect<C extends SatisfiedChain<EReg>>(
		fn: ChainHandlerEffect<
			EReg,
			S.Schema.Type<Input>,
			Emits,
			Requirements,
			Queries,
			C,
			Reply,
			Services
		>
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HasHandler,
		Reply,
		DraftEventChain.InferDefined<C>
	> {
		const hasReply = this.replySchema !== undefined
		// The handler's own types are checked at its definition (above); stored,
		// it sees erased inputs and its output is normalized to `{ chain, reply }`.
		const erased: ErasedHandler<EReg, Services> = (input, chain) =>
			Effect.map(
				(fn as unknown as ErasedHandlerRaw<EReg, Services>)(input, chain),
				(output) =>
					hasReply
						? (output as { chain: SatisfiedChain<EReg>; reply: unknown })
						: { chain: output as SatisfiedChain<EReg>, reply: undefined }
			)
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			this.queryFilters,
			erased,
			this.queryByIdFn,
			this.replySchema
		)
	}

	/**
	 * Declares the reply: a typed value the handler produces besides its chain
	 * (a link to show once, say) and `execute` returns as `reply`. With a reply
	 * declared, the handler returns `{ chain, reply }`.
	 */
	reply<R extends S.Top>(
		schema: R
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HandlerState,
		S.Schema.Type<R>
	> {
		this.assertNoHandlerYet("reply")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			this.queryFilters,
			undefined,
			this.queryByIdFn,
			schema
		)
	}

	/**
	 * Builds the final CommandDefinition. Can only be called after handler() is defined.
	 */
	build(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			HasHandler,
			Reply,
			Named
		>
	): CommandDefinition<EReg, Input, Named, Reply, Services> {
		if (!this.chainHandlerFn) {
			throw new Error(
				`Cannot build command "${this.name}": handler() must be called before build()`
			)
		}

		const {
			eventRegistry,
			name,
			metadata,
			inputSchema,
			emitTags,
			requirements,
			queryFilters,
			chainHandlerFn,
			queryByIdFn,
			replySchema,
		} = this

		const preconditionErrors: PreconditionErrorInfo[] = Object.values(requirements).flatMap(
			(bound) => [
				{
					errorTypeName: bound.description.metadata.errorTypeName,
					defaultMessage: bound.description.metadata.defaultMessage,
				},
				...(bound.description.metadata.alsoRefusesWith ?? []),
			]
		)

		return {
			name,
			metadata,
			inputSchema,
			emits: emitTags,
			replySchema,
			preconditionErrors,
			execute: Effect.fn(`command.${name}.execute`)(
				function* (_payload: unknown) {
					const startTime = yield* DateTime.now

					yield* Effect.annotateCurrentSpan({
						"command.name": name,
						...(metadata.version === undefined ? {} : { "command.version": metadata.version }),
						"command.emits": emitTags.join(","),
					})

					yield* Effect.logTrace("Command execution started", {
						command: name,
						version: metadata.version,
					})

					const store = yield* EventStore

					// 0. Parse the command payload
					yield* Effect.logTrace("Parsing command payload")
					// The schemas may need the reader (`eventId(tag)` looks the id up);
					// their service channel is generic here, so it is fixed to the reader
					// and provided in full. The fields decode concurrently, so the lookups
					// overlap and a field that reads through a batching resolver (the
					// accounts of auth ids, commands.ts) shares one read with its siblings.
					const payload = yield* Schema.decodeUnknownEffect(
						inputSchema as S.Codec<S.Schema.Type<Input>, unknown, EventStoreReader>,
						{ concurrency: "unbounded" }
					)(_payload).pipe(Effect.provideService(EventStoreReader, store))

					yield* Effect.annotateCurrentSpan({ "command.payload_parsed": true })

					// 1. Resolve Runtime Preconditions & Collect Filters (without the Actor)
					const runtimePreconditions = yield* resolvePreconditions(requirements, payload).pipe(
						Effect.provideService(EventStoreReader, store),
						withoutActor
					)

					const preconditionNames = runtimePreconditions.map((i) => i.key)
					yield* Effect.annotateCurrentSpan({
						"command.precondition_count": runtimePreconditions.length,
						"command.preconditions": preconditionNames.join(","),
					})

					yield* Effect.logTrace("Resolved runtime preconditions", {
						preconditionCount: runtimePreconditions.length,
						preconditions: preconditionNames,
					})

					// Combine query filters with namespaced precondition filters
					const allFilters = {
						...queryFilters(payload),
						...Object.fromEntries(
							runtimePreconditions.flatMap(({ key, rule }) =>
								Object.entries(rule.filters).map(([fKey, filter]) => [`inv_${key}_${fKey}`, filter])
							)
						),
					}

					const filterCount = Object.keys(allFilters).length
					yield* Effect.annotateCurrentSpan({
						"command.filter_count": filterCount,
					})

					// 2. Capture Context. Equal filters are read once and each read runs
					// at most once (ContextReads.ts): a fold per direction replays the
					// first run's rows instead of querying again.
					yield* Effect.logTrace("Capturing causal context", { filterCount })
					const {
						context: combinedCausalContext,
						streams,
						distinctReads,
					} = yield* readContext((filters) => store.captureContext(filters), allFilters)

					yield* Effect.annotateCurrentSpan({
						"command.context_sequence": combinedCausalContext.atSequence,
						"command.distinct_reads": distinctReads,
					})

					// 2b. Resolve by-id queries (`.queryById`). Fetch each event by its
					// own id and expose it to the handler as a single-element stream.
					// Errors stay explicit and typed on the execute() channel (no orDie);
					// EventNotFoundError is already part of the command error union, and
					// a tag mismatch is surfaced as EventNotFoundError.
					const getByIdAndTag = makeGetByIdAndTag(eventRegistry)
					const queryByIdEntries = Object.entries(queryByIdFn(payload))
					const queryByIdStreams = Object.fromEntries(
						yield* Effect.forEach(queryByIdEntries, ([key, { id, tag }]) =>
							getByIdAndTag(id, tag).pipe(
								Effect.catchTag("EventTagMismatchError", (e) =>
									Effect.fail(new EventNotFoundError({ id: e.id }))
								),
								Effect.map((node) => [key, Stream.succeed(node)] as const)
							)
						).pipe(Effect.provideService(EventStoreReader, store))
					)

					// 3. Validate Preconditions in Parallel (without the Actor)
					yield* Effect.logTrace("Validating preconditions", {
						preconditionCount: runtimePreconditions.length,
					})

					yield* Effect.forEach(
						runtimePreconditions,
						({ key, input, rule, metadata }) =>
							Effect.gen(function* () {
								const precStreams = Object.fromEntries(
									Object.keys(rule.filters).map((fKey) => [fKey, streams[`inv_${key}_${fKey}`]])
								)

								const outcome = yield* rule.validate(input, precStreams)
								if (outcome !== true) {
									yield* Effect.logTrace("Precondition validation failed", {
										precondition: key,
									})
									const named = outcome === false ? undefined : outcome
									// The refusal names one of the errors the precondition declares.
									const refusal = yield* Option.match(Option.fromNullishOr(named?.errorTypeName), {
										onNone: () => Effect.succeed(metadata),
										onSome: (errorTypeName) =>
											Option.match(
												Arr.findFirst(
													[metadata, ...(metadata.alsoRefusesWith ?? [])],
													(error) => error.errorTypeName === errorTypeName
												),
												{
													onNone: () =>
														Effect.die(
															new Error(
																`Precondition "${key}" refused with ${errorTypeName}, which it does not declare.`
															)
														),
													onSome: Effect.succeed,
												}
											),
									})
									return yield* Effect.fail(
										new PreconditionViolationError({
											preconditionName: key,
											errorTypeName: refusal.errorTypeName,
											message: named?.message ?? refusal.defaultMessage,
											...(named?.subjectId === undefined ? {} : { subjectId: named.subjectId }),
										})
									)
								}
								yield* Effect.logTrace("Precondition validated", {
									precondition: key,
								})
							}),
						{ concurrency: "unbounded" }
					).pipe(withoutActor)

					yield* Effect.annotateCurrentSpan({
						"command.preconditions_validated": true,
					})

					// 4. Construct Final Handler Context
					const handlerContext = {
						// TS limitation, confirmed by removing the cast (TS2322, then TS2352
						// for a direct `as`, hence `as unknown as`): `Queries` mixes two
						// sources at the value level — plain-filter streams
						// (`streams`, keyed by filter name) and by-id
						// streams (`queryByIdStreams`, keyed by query name) — merged here by
						// object spread. The spread's inferred type keeps the full, wider
						// key set `streams` actually has (including
						// every `inv_${key}_...`-namespaced precondition filter), not the
						// narrower `Queries` this command's `.query()`/`.queryById()` calls
						// declared.
						queries: {
							...streams,
							...queryByIdStreams,
						} as unknown as MaterializedContext<EReg, Queries>,
						// TS limitation, confirmed by removing the cast (TS2322):
						// `getPreconditionStreams` rebuilds, per precondition, the slice of
						// `streams` namespaced under `inv_${key}_...` —
						// a runtime reshaping `CombinedContext<EReg, Requirements>`'s mapped
						// type can't be derived from structurally (each precondition's own
						// `MaterializedContext` is keyed by *its own* filter names, read back
						// out of a flat `Record<string, unknown>` by string-prefix convention,
						// not by a type-level relation `Requirements` exposes).
						preconditions: Object.fromEntries(
							runtimePreconditions.map(({ key, rule }) => [
								key,
								getPreconditionStreams(key, rule, streams),
							])
						) as CombinedContext<EReg, Requirements>,
					}

					// 5. Build EventChain from handler
					yield* Effect.logTrace("Building event chain from handler")
					const chainBuilder = DraftEventChain.create(eventRegistry)

					const { chain: eventChain, reply } = yield* chainHandlerFn(
						{
							payload,
							filterResults: handlerContext,
						},
						chainBuilder
					)

					// A tag outside `.emits([...])` is a handler defect (the handler's
					// type rejects it; this is the runtime backstop).
					const declared: ReadonlyArray<string> = emitTags
					const undeclared = Arr.dedupe(
						eventChain.nodes.map((node) => node.tag).filter((tag) => !declared.includes(tag))
					)
					if (undeclared.length > 0) {
						return yield* Effect.die(
							new UndeclaredEventEmitted({ command: name, tags: undeclared, emits: [...declared] })
						)
					}

					yield* Effect.annotateCurrentSpan({
						"command.chain_nodes": eventChain.nodes.length,
					})

					yield* Effect.logTrace("Event chain built", {
						nodeCount: eventChain.nodes.length,
						nodeNames: eventChain.nodes.map((n) => n.name),
					})

					// 6. Execute the EventChain
					yield* Effect.logTrace("Executing event chain")
					const appended = yield* store.append(eventChain, {
						validatedAgainst: combinedCausalContext,
					})
					const resolvedIds = appended.ids

					const durationMs = Duration.toMillis(DateTime.distance(startTime, yield* DateTime.now))

					yield* Effect.annotateCurrentSpan({
						"command.duration_ms": durationMs,
						"command.success": true,
						"command.events_appended": Object.keys(resolvedIds).length,
					})

					yield* Effect.logTrace("Command execution completed", {
						command: name,
						eventsAppended: Object.keys(resolvedIds).length,
						durationMs,
					})

					// The chain's names are the handler's (`Named`); the store's result
					// types them by the erased chain the builder stores.
					const success: CommandSuccess<EReg, Named, Reply> = {
						ids: appended.ids,
						namedIds: appended.namedIds as AppendResult<EReg, Named>["namedIds"],
						insertedIds: appended.insertedIds,
						position: Sequenced.of(appended.lastSequenceNumber),
						reply: reply as Reply,
					}
					return Result.succeed(success)
				},
				(effect) =>
					effect.pipe(
						// 1. Domain errors → Either.left (span stays UNSET)
						Effect.catchTag("PreconditionViolationError", (e) =>
							Effect.gen(function* () {
								yield* Effect.annotateCurrentSpan({
									"command.success": false,
									"command.outcome": "precondition_rejected",
									"command.precondition_error": e.errorTypeName,
									"command.precondition_message": e.message ?? "",
								})
								return Result.fail(e as CommandDomainError)
							})
						),
						Effect.catchTag("OptimisticLockError", (e) =>
							Effect.gen(function* () {
								yield* Effect.annotateCurrentSpan({
									"command.success": false,
									"command.outcome": "optimistic_lock",
								})
								return Result.fail(e as CommandDomainError)
							})
						),
						Effect.catchTag("SchemaError", (e) =>
							Effect.gen(function* () {
								yield* Effect.annotateCurrentSpan({
									"command.success": false,
									"command.outcome": "parse_error",
									"command.parse_error": String(e),
								})
								return Result.fail(e as CommandDomainError)
							})
						),
						// 2. Developer bugs → defects (span ERROR — correct, it's a bug)
						Effect.catchTags({
							CycleDetected: (e) => Effect.die(e),
							MissingCausalParent: (e) => Effect.die(e),
							InvalidBacklinkTag: (e) => Effect.die(e),
							CommutativityViolationError: (e) => Effect.die(e),
							EventNotFoundError: (e) => Effect.die(e),
							DeprecatedEventEmitted: (e) => Effect.die(e),
						}),
						// 3. Infrastructure errors remain in the error channel → span ERROR
						Effect.tapError((e) =>
							Effect.gen(function* () {
								const errorType = "_tag" in e ? (e._tag as string) : "Unknown"

								yield* Effect.annotateCurrentSpan({
									"command.success": false,
									"command.error": String(e),
									"command.error_type": errorType,
								})

								yield* Effect.logError("Command execution failed", {
									command: name,
									error: String(e),
									errorType,
								})
							})
						)
					)
			),
		}
	}
}

export interface CommandMetadata {
	/** Optional: a command needs no version to run. */
	readonly version?: string
	readonly summary?: string
	readonly deprecated?: {
		readonly reason: string
		readonly supersededBy?: string
	}
}
