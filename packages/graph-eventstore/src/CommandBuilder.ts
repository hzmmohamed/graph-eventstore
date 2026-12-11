import {
	Array as Arr,
	Context,
	DateTime,
	Duration,
	Effect,
	Option,
	Predicate,
	Result,
	Schema as S,
	Schema,
	SchemaIssue,
} from "effect"

import { Stream } from "effect"

import * as Actor from "./Actor.js"
import { readContext } from "./ContextReads.js"
import { makeLineageEventFilter } from "./LineageEventFilter.js"
import { DraftEventChain } from "./DraftEventChain.js"
import { drawCommandSeed } from "./EventHash.js"
import { identityOf } from "./EventRegistry.js"
import { EventStore, EventStoreReader } from "./EventStore.js"

import type {
	AnyBoundRequirement,
	BoundRequirement,
	CombinedContext,
	FactReader,
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
	RequirementErrors,
} from "./CommandRegistry.js"
import type { ChainExecutionError } from "./DraftEventChain.js"
import type * as Requirement from "./Requirement.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { AdvisoryRead } from "./ReadContext.js"
import type {
	AppendResult,
} from "./EventStore.js"
import type {
	CommutativityViolationError,
	DeprecatedEventEmitted,
	EventNotFoundError,
	InvalidBacklinkTag,
	MissingCausalParent,
	OptimisticLockError,
	PersistedStorageError,
} from "./StoreErrors.js"
import type { EventIdBrand } from "./GraphNode.js"
import type { StoredEvent } from "./Event.js"
import type { FilterExpr, LineageEventFilter } from "./LineageEventFilter.js"
import type { Position } from "./Position.js"

/**
 * Domain outcomes — the system worked correctly, the command was rejected
 * for business or input reasons. These are returned as Either.Left in the
 * success channel so OTEL spans stay UNSET (not ERROR).
 *
 * - RequirementFailed: business rules rejected the command (every
 *   failed one, in declaration order)
 * - OptimisticLockError: concurrent modification, client should refresh and retry (HTTP 409)
 * - Schema.SchemaError: invalid input from the client (HTTP 400), a `.queryById`
 *   id that names no event of its tag among them
 */
export type CommandDomainError =
	| RequirementFailed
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
 * - MissingCausalParent: handler referenced a non-existent parent event
 * - InvalidBacklinkTag: handler pointed a backlink at an event of a tag the
 *   registry doesn't declare for that key — the input schema's `eventId()`
 *   brand says what it should be; this is the runtime backstop
 * - CommutativityViolationError: handler violated commutativity rules
 * - EventNotFoundError: the store could not find an event the command needed
 *   (a `.queryById` miss is a SchemaError, not this)
 * - DeprecatedEventEmitted: handler emitted a deprecated event (the type level
 *   rejects it in `.emits([...])`; this is the runtime backstop)
 * - UndeclaredEventEmitted: handler's chain holds a tag the command does not
 *   declare in `.emits([...])` (the type level rejects it in `.handler`; this
 *   is the runtime backstop)
 */
export type CommandHandlerDefect =
	| MissingCausalParent
	| InvalidBacklinkTag
	| CommutativityViolationError
	| EventNotFoundError
	| DeprecatedEventEmitted
	| UndeclaredEventEmitted

/** One failed requirement: which, the error it refused with, and why. */
export const RequirementViolation = S.Struct({
	requirementName: S.NonEmptyString,
	errorTypeName: S.NonEmptyString,
	message: S.String.pipe(S.optional),
	/** The entity the rule ran into, when the rule names one. */
	subjectId: S.String.pipe(S.optional),
})
export type RequirementViolation = S.Schema.Type<typeof RequirementViolation>

/**
 * The command's requirements refused it. Every requirement is evaluated, so
 * `violations` holds each one that failed, in declaration order; the fields
 * beside it are the first's.
 */
export class RequirementFailed extends S.TaggedError<RequirementFailed>()(
	"RequirementFailed",
	{
		requirementName: S.NonEmptyString,
		errorTypeName: S.NonEmptyString,
		message: S.String.pipe(S.optional),
		/** The entity the rule ran into, when the rule names one. */
		subjectId: S.String.pipe(S.optional),
		/** Every failed requirement, in declaration order (at least one). */
		violations: S.Array(RequirementViolation),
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
 * `ids` and `position` together are the commit token (`docs/architecture/queries.md`
 * §4): `position` is the store's position after the append, issued by the
 * store and opaque to callers. `reply` is the value the handler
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
	readonly position: Position
	readonly reply: Reply
}

export interface RequirementErrorInfo<ErrorTypeName extends string = string> {
	readonly errorTypeName: ErrorTypeName
	readonly defaultMessage: string
}

export interface CommandDefinition<
	EReg extends SealedEventRegistry,
	Input extends S.Top = S.Top,
	Named extends DraftEventChain.Defined = DraftEventChain.Defined,
	Reply = unknown,
	R = never,
	Name extends string = string,
	Emits extends keyof EReg["events"] & string = keyof EReg["events"] & string,
	Errors extends string = string,
> {
	readonly name: Name
	readonly metadata: CommandMetadata
	readonly inputSchema: Input
	readonly emits: ReadonlyArray<Emits>
	/** The schema declared with `.reply(schema)`, if any. */
	readonly replySchema: S.Top | undefined
	/** The errors the command's requirements refuse with (`ErrorsOf`), in declaration order. */
	readonly requirementErrors: ReadonlyArray<RequirementErrorInfo<Errors>>
	/** The orchestrated execution logic.
	 *
	 * Returns Result.succeed(CommandSuccess) on success, Result.fail(CommandDomainError)
	 * on domain rejection. Infrastructure errors remain in the Effect error channel.
	 * Handler defects (MissingCausalParent, etc.) become Effect.die.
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

/** Requirements validated at once unless the command sets `requirementConcurrency`. */
export const DEFAULT_REQUIREMENT_CONCURRENCY = 8

/** How a command runs, set with `.limits(...)`. */
export interface CommandLimits {
	/**
	 * Requirements resolved and validated at once ({@link DEFAULT_REQUIREMENT_CONCURRENCY}
	 * by default). Every requirement runs either way; the violations come back
	 * in declaration order.
	 */
	readonly requirementConcurrency?: number
	/** Rows the command's context may memoize (`ContextReads.ts`'s budget by default). */
	readonly contextRowBudget?: number
}

/**
 * Options of a command's read declaration (`.query`, `.require`).
 */
export interface ReadDeclarationOptions {
	/**
	 * The declaration's reads are advisory: read inside the command's
	 * snapshot like any other, but left out of the conflict check at append,
	 * so an event they match landing after the snapshot does not fail the
	 * command (`CaptureOptions.advisory`). Absent: pinned.
	 *
	 * Only for facts a command cannot hold anyway (an app's version, a
	 * device's state): misused, it turns a requirement into a check-then-act
	 * race. The reason says why; it is not interpreted. A read another
	 * declaration of the same command pins stays pinned.
	 */
	readonly advisory?: AdvisoryRead
}

interface ExecutionSettings extends CommandLimits {
	/** Re-runs of the whole pipeline on an `OptimisticLockError`. */
	readonly retryOnConflict: number
}

const positiveInteger = (command: string, option: string, value: number, min: number): number => {
	if (!Number.isInteger(value) || value < min)
		throw new Error(`Command "${command}": ${option} must be an integer of at least ${min}, got ${value}`)
	return value
}

/** A requirement with its input computed and its filters resolved. */
interface ResolvedRequirement<EReg extends SealedEventRegistry> {
	readonly key: string
	readonly input: unknown
	readonly rule: {
		readonly filters: Readonly<Record<string, FilterExpr<EReg>>>
		readonly validate: (
			input: unknown,
			ctx: MaterializedContext<EReg, Record<string, FilterExpr<EReg>>>
		) => Effect.Effect<Requirement.Outcome>
	}
	readonly metadata: RequirementMetadata
	/** Declared advisory: its reads are left out of the conflict check. */
	readonly advisory: AdvisoryRead | undefined
}

/** Resolves requirement inputs and rules, in declaration order. */
const resolveRequirements = <EReg extends SealedEventRegistry>(
	requirements: Record<string, AnyBoundRequirement>,
	payload: unknown,
	facts: FactReader<EReg>,
	concurrency: number
): Effect.Effect<Array<ResolvedRequirement<EReg>>> =>
	// Concurrently: a requirement whose filters resolve facts first
	// (`.resolvedFilters`) shares a batching resolver's read with its siblings.
	Effect.forEach(
		Object.entries(requirements),
		([key, bound]) => {
			const { description } = bound
			const input = bound.map(payload)
			return Effect.map(description.definition(input, facts), (rule) => ({
				key,
				input,
				rule,
				metadata: description.metadata,
				advisory: bound.advisory,
			}))
		},
		{ concurrency }
	)

/** The reader a requirement's `resolve` gets: events by id and their backlinks (B-14). */
const makeFactReader = <EReg extends SealedEventRegistry>(
	registry: EReg,
	reader: EventStoreReader["Service"]
): FactReader<EReg> => {
	return {
		getById: (id, tag) => reader.getById<EReg, typeof tag>(id, tag),
		// TS limitation: `parents` is a mapped type over the registry's keys for
		// the event's tag; read here by a runtime key, as the id it holds.
		follow: (event, key) =>
			reader.getById((event.parents as Readonly<Record<string, string>>)[key] as string) as never,
		followOptional: (event, key) => {
			const id = (event.parents as Readonly<Record<string, string | undefined>>)[key]
			return (id === undefined ? Effect.succeedNone : Effect.asSome(reader.getById(id))) as never
		},
	}
}

/**
 * Where a context read's stream goes: a `.query()` key, a `.queryById` key,
 * or one of a requirement's own filters (by the requirement's position and
 * the filter's key). The context is captured under each read's position.
 */
type ReadSlot =
	| { readonly _tag: "Query"; readonly key: string }
	| { readonly _tag: "ById"; readonly key: string; readonly id: string; readonly tag: string }
	| { readonly _tag: "Requirement"; readonly requirement: number; readonly key: string }

type ContextStream<EReg extends SealedEventRegistry> = Stream.Stream<StoredEvent<EReg>>

/** A `.queryById` id that names no event of its tag: invalid input, like `eventIdSchema`'s miss. */
const queryByIdMiss = (key: string, id: string, tag: string) =>
	new Schema.SchemaError(
		new SchemaIssue.InvalidValue({
			message: `Referenced ${tag} ID ${id} does not exist in the Event Store (.queryById "${key}")`,
		})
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
	Requirements extends Record<string, AnyBoundRequirement>,
	Queries extends Record<string, FilterExpr<EReg>>,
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
	Requirements extends Record<string, AnyBoundRequirement>,
	Queries extends Record<string, FilterExpr<EReg>>,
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
	Requirements extends Record<string, AnyBoundRequirement>,
	Queries extends Record<string, FilterExpr<EReg>>,
> {
	payload: Input
	filterResults: {
		readonly requirements: CombinedContext<Requirements>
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
	input: HandlerInput<EReg, unknown, Record<string, AnyBoundRequirement>, {}>,
	chain: DraftEventChain<EReg, {}, {}>
) => Effect.Effect<{ readonly chain: SatisfiedChain<EReg>; readonly reply: unknown }, never, Services>

type ErasedHandlerRaw<EReg extends SealedEventRegistry, Services> = (
	...args: Parameters<ErasedHandler<EReg, Services>>
) => Effect.Effect<unknown, never, Services>

/** Marker for a command without `.reply(schema)`. */
type NoReply = undefined

/**
 * `unknown` when none of `Keys` is already a query key; otherwise an object
 * type the key lacks, so the call fails to compile naming the taken keys.
 */
export type NewQueryKeys<Keys, Taken> = [Extract<Keys, Taken>] extends [never]
	? unknown
	: { readonly "query keys already declared": Extract<Keys, Taken> }

export class CommandBuilder<
	EReg extends SealedEventRegistry,
	Input extends S.Codec<unknown, unknown, EventStoreReader | never, never>,
	Emits extends keyof EReg["events"] & string,
	/** The services declared with `.uses(Tag)`, by their identifiers. */
	Services = never,
	Requirements extends Record<string, AnyBoundRequirement> = {},
	Queries extends Record<string, FilterExpr<EReg>> = {},
	HandlerState extends HasHandler | NoHandler = NoHandler,
	Reply = NoReply,
	Named extends DraftEventChain.Defined = {},
	/** The command's name, as a literal: a command registry records it. */
	Name extends string = string,
> {
	constructor(
		private readonly eventRegistry: EReg,
		private readonly name: Name,
		private readonly metadata: CommandMetadata,
		private readonly inputSchema: Input,
		private readonly emitTags: ReadonlyArray<Emits>,
		private readonly requirements: Requirements = {} as Requirements,
		private readonly queryFilters: (payload: S.Schema.Type<Input>) => Queries = () =>
			({}) as Queries,
		/** The `.query()` keys declared advisory, with why (`.query(…, { advisory })`). */
		private readonly queryAdvisory: (
			payload: S.Schema.Type<Input>
		) => Readonly<Record<string, AdvisoryRead>> = () => ({}),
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
		private readonly replySchema: S.Top | undefined = undefined,
		private readonly execution: ExecutionSettings = { retryOnConflict: 0 }
	) {}

	/**
	 * Type only: makes `HandlerState` part of the builder's structure, so a
	 * builder with a handler is not one without (and `require`, `query`,
	 * `queryById`, `uses` and `reply` do not compile after `handler`).
	 */
	declare private readonly handlerState: HandlerState

	/**
	 * Declares a service the handler reads with `yield* Tag` (the `Actor`, a
	 * clock, a mailer): it joins the environment of `execute`, so running the
	 * command without providing it does not compile. Requirements never read
	 * services; the pipeline runs them without the `Actor`.
	 */
	uses<T extends Context.Key<any, any>>(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			NoHandler,
			Reply,
			Named,
			Name
		>,
		_tag: T
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services | Context.Service.Identifier<T>,
		Requirements,
		Queries,
		HandlerState,
		Reply,
		{},
		Name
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
			this.queryAdvisory,
			undefined,
			this.queryByIdFn,
			this.replySchema,
			this.execution
		)
	}

	/**
	 * `chainHandlerFn`'s type is parameterized by every type parameter a
	 * builder method can still change (`Services`, `Requirements`,
	 * `Queries`), so it cannot be forwarded across one of those changes except
	 * when it is still unset — exactly the chain order this builder's own
	 * tests and every caller use (`require`/`query`/`queryById`/`uses`,
	 * then `handler`/`handlerEffect`, then `build`). This turns that into a
	 * checked requirement instead of an unchecked cast.
	 */
	private assertNoHandlerYet(method: string): void {
		if (this.chainHandlerFn !== undefined)
			throw new Error(`Command "${this.name}": ${method}() must be called before handler()`)
	}

	/**
	 * Adds a business rule requirement. Its input is computed from the payload
	 * only; requirements never read the `Actor` (DR-29). The requirement may be
	 * defined against another registry than the command's, a domain's rule over
	 * its own tags (R04): its context in the handler is typed by its registry.
	 * With `options.advisory`, its reads are advisory
	 * ({@link ReadDeclarationOptions}).
	 */
	require<
		K extends string,
		I,
		PReg extends SealedEventRegistry,
		F extends Record<string, FilterExpr<PReg>>,
		M extends RequirementMetadata,
	>(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			NoHandler,
			Reply,
			Named,
			Name
		>,
		key: K,
		requirement: RequirementDescription<I, PReg, F, M>,
		map: (payload: S.Schema.Type<Input>) => I,
		options?: ReadDeclarationOptions
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements & {
			[P in K]: BoundRequirement<S.Schema.Type<Input>, I, PReg, F, M>
		},
		Queries,
		HandlerState,
		Reply,
		{},
		Name
	> {
		this.assertNoHandlerYet("require")
		const bound: BoundRequirement<S.Schema.Type<Input>, I, PReg, F, M> = {
			description: requirement,
			map,
			...(options?.advisory === undefined ? {} : { advisory: options.advisory }),
		}
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			// The computed key `[key]` widens to `{ [x: string]: … }`; it is `K`.
			{ ...this.requirements, [key]: bound } as Requirements & {
				[P in K]: BoundRequirement<S.Schema.Type<Input>, I, PReg, F, M>
			},
			this.queryFilters,
			this.queryAdvisory,
			undefined,
			this.queryByIdFn,
			this.replySchema,
			this.execution
		)
	}

	/**
	 * Adds supplementary data fetching. A key another `.query()` or a
	 * `.queryById` already declared does not compile. With
	 * `options.advisory`, every read of this call is advisory: read inside
	 * the command's snapshot, left out of the conflict check at append
	 * ({@link ReadDeclarationOptions}).
	 */
	query<C extends Record<string, FilterExpr<EReg>>>(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			NoHandler,
			Reply,
			Named,
			Name
		>,
		queryFn: (payload: S.Schema.Type<Input>) => C & NewQueryKeys<keyof C, keyof Queries>,
		options?: ReadDeclarationOptions
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries & C,
		HandlerState,
		Reply,
		{},
		Name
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
			options?.advisory === undefined
				? this.queryAdvisory
				: (p) => ({
						...this.queryAdvisory(p),
						...Object.fromEntries(Object.keys(queryFn(p)).map((key) => [key, options.advisory!])),
					}),
			undefined,
			this.queryByIdFn,
			this.replySchema,
			this.execution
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
	 * The event is read inside the command's captured context, as a `.query()`
	 * filter on its id and tag. An id that names no event of that tag is a
	 * domain outcome: `Result.fail(SchemaError)`, as an `eventIdSchema` input
	 * field that names none. A key a `.query()` already declared does not
	 * compile (and dies at run time, since `.query()` keys are computed).
	 *
	 * `.queryById` results are NOT available to `.require()` requirements
	 * (requirement mappers are payload-only). A requirement reads an event by
	 * id in its `resolve` step (`.resolvedFilters`).
	 */
	queryById<K extends string, T extends keyof EReg["events"] & string>(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			NoHandler,
			Reply,
			Named,
			Name
		>,
		key: K & NewQueryKeys<K, keyof Queries>,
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
			this.queryAdvisory,
			undefined,
			(p) => ({ ...this.queryByIdFn(p), [key]: { id: getId(p), tag } }),
			this.replySchema,
			this.execution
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
		DraftEventChain.InferDefined<C>,
		Name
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
		DraftEventChain.InferDefined<C>,
		Name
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
			this.queryAdvisory,
			erased,
			this.queryByIdFn,
			this.replySchema,
			this.execution
		)
	}

	/**
	 * Declares the reply: a typed value the handler produces besides its chain
	 * (a link to show once, say) and `execute` returns as `reply`. With a reply
	 * declared, the handler returns `{ chain, reply }`.
	 */
	reply<R extends S.Top>(
		this: CommandBuilder<
			EReg,
			Input,
			Emits,
			Services,
			Requirements,
			Queries,
			NoHandler,
			Reply,
			Named,
			Name
		>,
		schema: R
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HandlerState,
		S.Schema.Type<R>,
		{},
		Name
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
			this.queryAdvisory,
			undefined,
			this.queryByIdFn,
			schema,
			this.execution
		)
	}

	/**
	 * Re-runs the whole pipeline (parse, requirements, context, handler,
	 * append) up to `times` more times when the append fails with an
	 * `OptimisticLockError`; after the last, the conflict is the outcome as
	 * without retries. Every run reads a fresh context.
	 */
	retryOnConflict(
		times: number
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HandlerState,
		Reply,
		Named,
		Name
	> {
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			this.queryFilters,
			this.queryAdvisory,
			this.chainHandlerFn,
			this.queryByIdFn,
			this.replySchema,
			{ ...this.execution, retryOnConflict: positiveInteger(this.name, "retryOnConflict", times, 0) }
		)
	}

	/**
	 * Sets how many requirements run at once (default
	 * {@link DEFAULT_REQUIREMENT_CONCURRENCY}) and the row budget of the
	 * command's context memo.
	 */
	limits(
		limits: CommandLimits
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		Services,
		Requirements,
		Queries,
		HandlerState,
		Reply,
		Named,
		Name
	> {
		const { requirementConcurrency, contextRowBudget } = limits
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.requirements,
			this.queryFilters,
			this.queryAdvisory,
			this.chainHandlerFn,
			this.queryByIdFn,
			this.replySchema,
			{
				...this.execution,
				...(requirementConcurrency === undefined
					? {}
					: {
							requirementConcurrency: positiveInteger(
								this.name,
								"requirementConcurrency",
								requirementConcurrency,
								1
							),
						}),
				...(contextRowBudget === undefined
					? {}
					: {
							contextRowBudget: positiveInteger(this.name, "contextRowBudget", contextRowBudget, 0),
						}),
			}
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
			Named,
			Name
		>
	): CommandDefinition<
		EReg,
		Input,
		Named,
		Reply,
		Services,
		Name,
		Emits,
		RequirementErrors<Requirements>
	> {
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
			queryAdvisory,
			chainHandlerFn,
			queryByIdFn,
			replySchema,
			execution,
		} = this
		const requirementConcurrency =
			execution.requirementConcurrency ?? DEFAULT_REQUIREMENT_CONCURRENCY

		// Erased here; the metadata's `errorTypeName`s are the literals
		// `RequirementErrors<Requirements>` reads.
		const requirementErrors = Object.values(requirements).flatMap(
			(bound): ReadonlyArray<RequirementErrorInfo> => [
				{
					errorTypeName: bound.description.metadata.errorTypeName,
					defaultMessage: bound.description.metadata.defaultMessage,
				},
				...(bound.description.metadata.alsoRefusesWith ?? []),
			]
		)

		const execute = Effect.fn(`command.${name}.execute`)(
			function* (_payload: unknown, runSeed: () => Uint8Array) {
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

				// 1. Resolve the requirements' inputs and filters (without the
				// Actor). A `resolve` step reads only immutable facts (B-14).
				const runtimeRequirements = yield* resolveRequirements(
					requirements,
					payload,
					makeFactReader(eventRegistry, store),
					requirementConcurrency
				).pipe(withoutActor)

				const requirementNames = runtimeRequirements.map((i) => i.key)
				yield* Effect.annotateCurrentSpan({
					"command.requirement_count": runtimeRequirements.length,
					"command.requirements": requirementNames.join(","),
				})

				yield* Effect.logTrace("Resolved runtime requirements", {
					requirementCount: runtimeRequirements.length,
					requirements: requirementNames,
				})

				// Every read of the context, by where its stream goes: the
				// `.query()` filters, the `.queryById` events (a filter on the
				// id and tag) and each requirement's own filters.
				const queries = queryFilters(payload)
				const byId = queryByIdFn(payload)
				const clash = Object.keys(byId).filter((key) => Object.hasOwn(queries, key))
				if (clash.length > 0) {
					return yield* Effect.die(
						new Error(
							`Command "${name}": .queryById key(s) ${clash.join(", ")} also declared by .query()`
						)
					)
				}
				const queryAdvisories = queryAdvisory(payload)
				const reads: ReadonlyArray<{
					readonly slot: ReadSlot
					readonly filter: FilterExpr<EReg>
					readonly advisory: AdvisoryRead | undefined
				}> = [
					...Object.entries(queries).map(([key, filter]) => ({
						slot: { _tag: "Query" as const, key },
						filter,
						advisory: queryAdvisories[key],
					})),
					...Object.entries(byId).map(([key, { id, tag }]) => ({
						slot: { _tag: "ById" as const, key, id, tag },
						filter: makeLineageEventFilter(eventRegistry, tag, {
							ids: [id as EventIdBrand<typeof tag>],
						}),
						advisory: undefined,
					})),
					...runtimeRequirements.flatMap(({ rule, advisory }, requirement) =>
						Object.entries(rule.filters).map(([key, filter]) => ({
							slot: { _tag: "Requirement" as const, requirement, key },
							filter,
							advisory,
						}))
					),
				]
				// A command that pins nothing is checked against nothing: no
				// `validatedAgainst`, and with no reads at all no capture (B4).
				const pinsSomething = reads.some(({ advisory }) => advisory === undefined)

				yield* Effect.annotateCurrentSpan({
					"command.filter_count": reads.length,
				})

				// 2. Capture Context. Equal filters are read once and each read runs
				// at most once (ContextReads.ts): a fold per direction replays the
				// first run's rows instead of querying again.
				yield* Effect.logTrace("Capturing causal context", { filterCount: reads.length })
				const captured =
					reads.length === 0
						? Option.none()
						: Option.some(
								yield* readContext(
									(filters, options) => store.captureContext(filters, options),
									Object.fromEntries(reads.map(({ filter }, index) => [String(index), filter])),
									{
										advisory: Object.fromEntries(
											reads.flatMap(({ advisory }, index) =>
												advisory === undefined ? [] : [[String(index), advisory] as const]
											)
										),
										...(execution.contextRowBudget === undefined
											? {}
											: { rowBudget: execution.contextRowBudget }),
									}
								)
							)

				if (Option.isSome(captured)) {
					yield* Effect.annotateCurrentSpan({
						"command.context_at": captured.value.context.at,
						"command.distinct_reads": captured.value.distinctReads,
					})
				}

				// Each read's stream, to the slot that declared it.
				const queryResults: Record<string, ContextStream<EReg>> = {}
				const requirementStreams: Array<Record<string, ContextStream<EReg>>> =
					runtimeRequirements.map(() => ({}))
				for (const [index, { slot }] of reads.entries()) {
					// The context's rows are the nodes its filters matched.
					const stream = Option.match(captured, {
						onNone: () => Stream.empty,
						onSome: ({ streams }) => streams[String(index)] ?? Stream.empty,
					}) as ContextStream<EReg>
					switch (slot._tag) {
						case "Query":
							queryResults[slot.key] = stream
							break
						case "ById": {
							// 2b. A `.queryById` event must be there: a miss is invalid input.
							const node = yield* Stream.runHead(stream)
							if (Option.isNone(node))
								return yield* Effect.fail(queryByIdMiss(slot.key, slot.id, slot.tag))
							queryResults[slot.key] = Stream.succeed(node.value)
							break
						}
						case "Requirement":
							requirementStreams[slot.requirement]![slot.key] = stream
					}
				}

				// 3. Validate every requirement (without the Actor), with bounded
				// concurrency; the violations keep declaration order.
				yield* Effect.logTrace("Validating requirements", {
					requirementCount: runtimeRequirements.length,
				})

				const outcomes = yield* Effect.forEach(
					runtimeRequirements,
					({ key, input, rule, metadata }, index) =>
						Effect.gen(function* () {
							const outcome = yield* rule.validate(input, requirementStreams[index]!)
							if (outcome === true) {
								yield* Effect.logTrace("Requirement validated", { requirement: key })
								return Option.none<RequirementViolation>()
							}
							yield* Effect.logTrace("Requirement validation failed", {
								requirement: key,
							})
							const named = outcome === false ? undefined : outcome
							// The refusal names one of the errors the requirement declares.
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
														`Requirement "${key}" refused with ${errorTypeName}, which it does not declare.`
													)
												),
											onSome: Effect.succeed,
										}
									),
							})
							return Option.some<RequirementViolation>({
								requirementName: key,
								errorTypeName: refusal.errorTypeName,
								message: named?.message ?? refusal.defaultMessage,
								...(named?.subjectId === undefined ? {} : { subjectId: named.subjectId }),
							})
						}),
					{ concurrency: requirementConcurrency }
				).pipe(withoutActor)

				const violations = Arr.getSomes(outcomes)
				if (Arr.isReadonlyArrayNonEmpty(violations)) {
					return yield* Effect.fail(
						new RequirementFailed({ ...violations[0], violations })
					)
				}

				yield* Effect.annotateCurrentSpan({
					"command.requirements_validated": true,
				})

				// 4. Construct Final Handler Context
				const handlerContext: Parameters<typeof chainHandlerFn>[0]["filterResults"] = {
					queries: queryResults,
					requirements: Object.fromEntries(
						runtimeRequirements.map(({ key }, index) => [key, requirementStreams[index]!])
					),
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

				// An occurrence tag's nonce comes from the run's seed (spec §4.1).
				const seeded = eventChain.nodes.some((node) => identityOf(eventChain.registry, node.tag) === "occurrence")
					? { seed: runSeed() }
					: {}

				// 6. Execute the EventChain
				yield* Effect.logTrace("Executing event chain")
				const appended = yield* Option.match(
					Option.filter(captured, () => pinsSomething),
					{
						onNone: () => store.append(eventChain, seeded),
						onSome: ({ context }) => store.append(eventChain, { validatedAgainst: context, ...seeded }),
					}
				)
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
					position: appended.position,
					reply: reply as Reply,
				}
				return Result.succeed(success)
			},
			(effect) =>
				effect.pipe(
					// 0. A conflict re-runs the whole pipeline, when the command asks.
					(self) =>
						execution.retryOnConflict === 0
							? self
							: Effect.retry(self, {
									times: execution.retryOnConflict,
									while: (e) => Predicate.isTagged(e, "OptimisticLockError"),
								}),
					// 1. Domain errors → Either.left (span stays UNSET)
					Effect.catchTag("RequirementFailed", (e) =>
						Effect.gen(function* () {
							yield* Effect.annotateCurrentSpan({
								"command.success": false,
								"command.outcome": "requirement_failed",
								"command.requirement_error": e.errorTypeName,
								"command.requirement_message": e.message ?? "",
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
						MissingCausalParent: (e) => Effect.die(e),
						InvalidBacklinkTag: (e) => Effect.die(e),
						CommutativityViolationError: (e) => Effect.die(e),
						EventNotFoundError: (e) => Effect.die(e),
						DeprecatedEventEmitted: (e) => Effect.die(e),
						// The context came from the store the command appends to, so a
						// position from another instance is the store's bug, not the run's.
						PositionFromAnotherInstance: (e) => Effect.die(e),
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
		)

		return {
			name,
			metadata,
			inputSchema,
			emits: emitTags,
			replySchema,
			requirementErrors: requirementErrors as ReadonlyArray<
				RequirementErrorInfo<RequirementErrors<Requirements>>
			>,
			execute: (payload: unknown) => {
				// The run's seed (`docs/spec/event-id.md` §4.1): drawn once per run,
				// when its chain first needs one, and kept across conflict retries, so a
				// retry derives the same occurrence nonces.
				let seed: Uint8Array | undefined
				return execute(payload, () => (seed ??= drawCommandSeed()))
			},
		}
	}
}

export interface CommandMetadata {
	/** Optional: a command needs no version to run. */
	readonly version?: string
	readonly summary?: string
	/**
	 * Whether the command may be decided on a replica that cannot reach the
	 * others (V07): `true` says it runs offline, `false` that it runs online
	 * only. The under-merge check (`laws/Replicas.ts`) reads it: a rule
	 * declared `merge: "coordinated"` that commands all marked `offline: true`
	 * can break under merge is a contradiction. Unset, the command is not
	 * counted as offline.
	 */
	readonly offline?: boolean
}
