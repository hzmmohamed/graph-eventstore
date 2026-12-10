import {
	Array as Arr,
	DateTime,
	Duration,
	Effect,
	Option,
	Result,
	Schema as S,
	Schema,
} from "effect"

import { Stream } from "effect"

import { readContext } from "./ContextReads.js"
import { DraftEventChain } from "./DraftEventChain.js"
import {
	EventNotFoundError,
	EventStore,
	EventStoreReader,
	makeGetByIdAndTag,
} from "./GraphEventStoreClient.js"

import type {
	AnyBoundPrecondition,
	BoundPrecondition,
	BoundUserScopedPrecondition,
	CombinedContext,
	MaterializedContext,
	PreconditionDescription,
	PreconditionMetadata,
	UserScopedPreconditionDescription,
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
	PersistedStorageError,
	SequenceNumber,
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
 */
export type CommandHandlerDefect =
	| CycleDetected
	| MissingCausalParent
	| InvalidBacklinkTag
	| CommutativityViolationError
	| EventNotFoundError
	| DeprecatedEventEmitted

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

export interface PreconditionErrorInfo {
	readonly errorTypeName: string
	readonly defaultMessage: string
}

export interface CommandDefinition<EReg extends SealedEventRegistry, Input extends S.Top = S.Top> {
	readonly name: string
	readonly metadata: CommandMetadata
	readonly inputSchema: Input
	readonly emits: ReadonlyArray<keyof EReg["events"] & string>
	readonly preconditionErrors: ReadonlyArray<PreconditionErrorInfo>
	/** The orchestrated execution logic.
	 *
	 * Returns Either.Right(SequenceNumber) on success, Either.Left(CommandDomainError)
	 * on domain rejection. Infrastructure errors remain in the Effect error channel.
	 * Handler defects (CycleDetected, MissingCausalParent, etc.) become Effect.die.
	 *
	 * This separation ensures OTEL spans are only marked ERROR for infrastructure
	 * failures, not business rule rejections (per OTEL semantic conventions).
	 */
	readonly execute: (
		_payload: unknown,
		_userData: unknown
	) => Effect.Effect<
		Result.Result<SequenceNumber, CommandDomainError>,
		CommandInfrastructureError,
		EventStore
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
 * Resolves precondition inputs and rules, handling both global and user-scoped
 * preconditions. Extracted to isolate the `any` cast from the generator body
 * so it doesn't widen the Effect error/context types.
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
	payload: unknown,
	userData: unknown
): Effect.Effect<Array<ResolvedPrecondition>, never, EventStoreReader> =>
	// Concurrently: a precondition whose filters resolve facts first
	// (`.resolvedFilters`) shares a batching resolver's read with its siblings.
	Effect.forEach(
		Object.entries(requirements),
		([key, bound]) => {
			const b = bound as {
				description: {
					_tag: "Global" | "UserScoped"
					metadata: PreconditionMetadata
					definition: (...args: unknown[]) => Effect.Effect<
						{
							filters: Record<string, unknown>
							validate: (input: unknown, ctx: unknown) => Effect.Effect<PreconditionOutcome>
						},
						never,
						EventStoreReader
					>
				}
				map: (...args: unknown[]) => unknown
			}
			const input = b.description._tag === "UserScoped" ? b.map(payload, userData) : b.map(payload)
			const rule =
				b.description._tag === "UserScoped"
					? b.description.definition(input, userData)
					: b.description.definition(input)
			return Effect.map(rule, (rule) => ({ key, input, rule, metadata: b.description.metadata }))
		},
		{ concurrency: "unbounded" }
	)

// Type-state markers for tracking handler definition
export type HasHandler = { readonly _tag: "HasHandler" }
export type NoHandler = { readonly _tag: "NoHandler" }

/**
 * Handler function that builds a DraftEventChain.
 *
 * The handler receives:
 * - input: The parsed payload, filter results, and user data
 * - chain: An EventChainBuilder pre-configured with the registry
 *
 * Returns an EventChain that will be executed atomically.
 *
 * @example
 * ```typescript
 * // Single event
 * .handler(({ payload, userData }, chain) =>
 *   chain
 *     .add("evt", {
 *       tag: "SomethingHappened",
 *       payload: { name: payload.name },
 *       backlinks: { createdBy: userData.id }
 *     })
 *     .build()
 * )
 *
 * // Multiple events with references
 * .handler(({ payload, userData }, chain) =>
 *   chain
 *     .add("parent", {
 *       tag: "ParentCreated",
 *       payload: { name: payload.name },
 *       backlinks: { createdBy: userData.id }
 *     })
 *     .add("child", (refs) => ({
 *       tag: "ChildCreated",
 *       payload: { description: "Child of parent" },
 *       backlinks: { parent: refs.parent, createdBy: userData.id }
 *     }))
 *     .build()
 * )
 * ```
 */
export type ChainHandler<
	EReg extends SealedEventRegistry,
	Input,
	_Emits extends keyof EReg["events"] & string,
	UserDataSchema,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>>,
	Queries extends Record<string, LineageEventFilter<EReg>>,
> = (
	input: {
		payload: Input
		filterResults: {
			readonly preconditions: CombinedContext<EReg, Requirements>
			readonly queries: MaterializedContext<EReg, Queries>
		}
		userData: UserDataSchema
	},
	chain: DraftEventChain<EReg, {}, {}>
) => DraftEventChain<EReg, DraftEventChain.Defined, {}>

export type ChainHandlerEffect<
	EReg extends SealedEventRegistry,
	Input,
	_Emits extends keyof EReg["events"] & string,
	UserDataSchema,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>>,
	Queries extends Record<string, LineageEventFilter<EReg>>,
> = (
	...args: Parameters<ChainHandler<EReg, Input, _Emits, UserDataSchema, Requirements, Queries>>
) => Effect.Effect<DraftEventChain<EReg>, never, never>

export class CommandBuilder<
	EReg extends SealedEventRegistry,
	Input extends S.Codec<unknown, unknown, EventStoreReader | never, never>,
	Emits extends keyof EReg["events"] & string,
	UserDataSchema extends S.Codec<unknown, unknown, EventStoreReader | never, never> = S.Struct<{}>,
	Requirements extends Record<string, AnyBoundPrecondition<EReg>> = {},
	Queries extends Record<string, LineageEventFilter<EReg>> = {},
	HandlerState extends HasHandler | NoHandler = NoHandler,
> {
	constructor(
		private readonly eventRegistry: EReg,
		private readonly name: string,
		private readonly metadata: CommandMetadata,
		private readonly inputSchema: Input,
		private readonly emitTags: ReadonlyArray<Emits>,
		private readonly UserDataSchema: UserDataSchema = S.Struct({}) as unknown as UserDataSchema,
		private readonly requirements: Requirements = {} as Requirements,
		private readonly queryFilters: (payload: S.Schema.Type<Input>) => Queries = () =>
			({}) as Queries,
		private readonly chainHandlerFn?: ChainHandlerEffect<
			EReg,
			S.Schema.Type<Input>,
			Emits,
			S.Schema.Type<UserDataSchema>,
			Requirements,
			Queries
		>,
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
		> = () => ({})
	) {}

	/**
	 * Sets the user data schema for this command.
	 * User data is typically extracted from authentication tokens on the server side.
	 */
	withUserData<U extends S.Codec<unknown, unknown, EventStoreReader | never, never>>(
		schema: U
	): CommandBuilder<EReg, Input, Emits, U, Requirements, Queries, HandlerState> {
		this.assertNoHandlerYet("withUserData")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			schema,
			this.requirements,
			this.queryFilters,
			undefined,
			this.queryByIdFn
		)
	}

	/**
	 * `chainHandlerFn`'s type is parameterized by every type parameter a
	 * builder method can still change (`UserDataSchema`, `Requirements`,
	 * `Queries`), so it cannot be forwarded across one of those changes except
	 * when it is still unset — exactly the chain order this builder's own
	 * tests and every caller use (`require`/`query`/`queryById`/`withUserData`,
	 * then `handler`/`handlerEffect`, then `build`). This turns that into a
	 * checked precondition instead of an unchecked cast.
	 */
	private assertNoHandlerYet(method: string): void {
		if (this.chainHandlerFn !== undefined)
			throw new Error(`Command "${this.name}": ${method}() must be called before handler()`)
	}

	/**
	 * Adds a business rule requirement.
	 *
	 * Accepts both global and user-scoped preconditions. When a user-scoped
	 * precondition is passed, the map function receives `(payload, userData)`
	 * and userData is forwarded to the precondition's filters at runtime.
	 */
	require<K extends string, I, F extends Record<string, LineageEventFilter<EReg>>>(
		key: K,
		precondition: PreconditionDescription<I, EReg, F>,
		map: (payload: S.Schema.Type<Input>) => I
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		UserDataSchema,
		Requirements & {
			[P in K]: BoundPrecondition<S.Schema.Type<Input>, I, EReg, F>
		},
		Queries,
		HandlerState
	>
	require<K extends string, I, U, F extends Record<string, LineageEventFilter<EReg>>>(
		key: K,
		precondition: UserScopedPreconditionDescription<I, U, EReg, F>,
		map: (payload: S.Schema.Type<Input>, userData: S.Schema.Type<UserDataSchema>) => I
	): CommandBuilder<
		EReg,
		Input,
		Emits,
		UserDataSchema,
		Requirements & {
			[P in K]: BoundUserScopedPrecondition<
				S.Schema.Type<Input>,
				S.Schema.Type<UserDataSchema>,
				I,
				EReg,
				F
			>
		},
		Queries,
		HandlerState
	>
	// The implementation signature below cannot be typed more precisely than
	// `any` throughout (params and return): the two overloads above each bind
	// their own `I`/`F` (and, for the user-scoped one, `U`) and return a
	// different, precise `Requirements & { [P in K]: ... }` intersection, with
	// `I` appearing in both a covariant and a contravariant position across
	// `PreconditionDescription`/`BoundPrecondition`. Confirmed by trying
	// `unknown`-based params and a widened `Record<string,
	// AnyBoundPrecondition<EReg>>` return instead (TS2394, "This overload
	// signature is not compatible with its implementation signature" —
	// unresolvable for an implementation meant to serve two overloads with
	// independent generics, not a single caller's concrete types).
	/* eslint-disable @typescript-eslint/no-explicit-any -- see above */
	require(
		key: string,
		precondition:
			| PreconditionDescription<any, EReg, any>
			| UserScopedPreconditionDescription<any, any, EReg, any>,
		map: (...args: any[]) => any
	): any {
		/* eslint-enable @typescript-eslint/no-explicit-any */
		this.assertNoHandlerYet("require")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.UserDataSchema,
			{
				...this.requirements,
				[key]: { description: precondition, map },
			},
			this.queryFilters,
			undefined,
			this.queryByIdFn
		)
	}

	/**
	 * Adds supplementary data fetching.
	 */
	query<C extends Record<string, LineageEventFilter<EReg>>>(
		queryFn: (payload: S.Schema.Type<Input>) => C
	): CommandBuilder<EReg, Input, Emits, UserDataSchema, Requirements, Queries & C, HandlerState> {
		this.assertNoHandlerYet("query")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.UserDataSchema,
			this.requirements,
			(p) => ({ ...this.queryFilters(p), ...queryFn(p) }),
			undefined,
			this.queryByIdFn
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
		UserDataSchema,
		Requirements,
		Queries & { [P in K]: LineageEventFilter<EReg, T> },
		HandlerState
	> {
		this.assertNoHandlerYet("queryById")
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.UserDataSchema,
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
			(p) => ({ ...this.queryByIdFn(p), [key]: { id: getId(p), tag } })
		)
	}

	/**
	 * Defines the command handler that builds a DraftEventChain.
	 *
	 * The handler receives an EventChainBuilder and must return a DraftEventChain.
	 * Events in the chain can reference each other using the refs object.
	 *
	 * @example
	 * ```typescript
	 * .handler(({ payload, userData }, chain) =>
	 *   chain
	 *     .add("zone", {
	 *       tag: "ZoneCreated",
	 *       payload: { name: payload.name },
	 *       backlinks: { module: payload.moduleId, createdBy: userData.id }
	 *     })
	 *     .add("segment", (refs) => ({
	 *       tag: "SegmentAdded",
	 *       payload: { name: "Default" },
	 *       backlinks: { zone: refs.zone, addedBy: userData.id }
	 *     }))
	 *     .build()
	 * )
	 * ```
	 */
	handler(
		fn: ChainHandler<
			EReg,
			S.Schema.Type<Input>,
			Emits,
			S.Schema.Type<UserDataSchema>,
			Requirements,
			Queries
		>
	): CommandBuilder<EReg, Input, Emits, UserDataSchema, Requirements, Queries, HasHandler> {
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.UserDataSchema,
			this.requirements,
			this.queryFilters,
			(...args: Parameters<typeof fn>) => Effect.succeed(fn(...args)),
			this.queryByIdFn
		)
	}
	handlerEffect(
		fn: ChainHandlerEffect<
			EReg,
			S.Schema.Type<Input>,
			Emits,
			S.Schema.Type<UserDataSchema>,
			Requirements,
			Queries
		>
	): CommandBuilder<EReg, Input, Emits, UserDataSchema, Requirements, Queries, HasHandler> {
		return new CommandBuilder(
			this.eventRegistry,
			this.name,
			this.metadata,
			this.inputSchema,
			this.emitTags,
			this.UserDataSchema,
			this.requirements,
			this.queryFilters,
			fn,
			this.queryByIdFn
		)
	}

	/**
	 * Builds the final CommandDefinition. Can only be called after handler() is defined.
	 */
	build(
		this: CommandBuilder<EReg, Input, Emits, UserDataSchema, Requirements, Queries, HasHandler>
	): CommandDefinition<EReg, Input> {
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
			UserDataSchema,
			requirements,
			queryFilters,
			chainHandlerFn,
			queryByIdFn,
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
			preconditionErrors,
			execute: Effect.fn(`command.${name}.execute`)(
				function* (_payload: unknown, _userData: unknown = {}) {
					const startTime = yield* DateTime.now

					yield* Effect.annotateCurrentSpan({
						"command.name": name,
						"command.version": metadata.version,
						"command.emits": emitTags.join(","),
					})

					yield* Effect.logTrace("Command execution started", {
						command: name,
						version: metadata.version,
					})

					const store = yield* EventStore

					// 0. Parse the command payload and user data
					yield* Effect.logTrace("Parsing command payload and user data")
					// The schemas may need the reader (`eventId(tag)` looks the id up);
					// their service channel is generic here, so it is fixed to the reader
					// and provided in full. The fields decode concurrently, so the lookups
					// overlap and a field that reads through a batching resolver (the
					// accounts of auth ids, commands.ts) shares one read with its siblings.
					const payload = yield* Schema.decodeUnknownEffect(
						inputSchema as S.Codec<S.Schema.Type<Input>, unknown, EventStoreReader>,
						{ concurrency: "unbounded" }
					)(_payload).pipe(Effect.provideService(EventStoreReader, store))

					const userData = yield* Schema.decodeUnknownEffect(
						UserDataSchema as S.Codec<S.Schema.Type<UserDataSchema>, unknown, EventStoreReader>
					)(_userData).pipe(Effect.provideService(EventStoreReader, store))

					yield* Effect.annotateCurrentSpan({
						"command.payload_parsed": true,
						"command.user_data_parsed": true,
					})

					// 1. Resolve Runtime Preconditions & Collect Filters
					const runtimePreconditions = yield* resolvePreconditions(
						requirements,
						payload,
						userData
					).pipe(Effect.provideService(EventStoreReader, store))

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

					// 3. Validate Preconditions in Parallel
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
					)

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

					const eventChain = yield* chainHandlerFn(
						{
							payload,
							filterResults: handlerContext,
							userData,
						},
						chainBuilder
					)

					yield* Effect.annotateCurrentSpan({
						"command.chain_nodes": eventChain.nodes.length,
					})

					yield* Effect.logTrace("Event chain built", {
						nodeCount: eventChain.nodes.length,
						nodeNames: eventChain.nodes.map((n) => n.name),
					})

					// 6. Execute the EventChain
					yield* Effect.logTrace("Executing event chain")
					const { ids: resolvedIds, lastSequenceNumber } = yield* store.append(eventChain, {
						validatedAgainst: combinedCausalContext,
					})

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

					return Result.succeed(lastSequenceNumber)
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
	readonly version: string
	readonly summary?: string
	readonly deprecated?: {
		readonly reason: string
		readonly supersededBy?: string
	}
}
