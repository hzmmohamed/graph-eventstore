/**
 * The RPC procedures of an `Api` (U01): one per exposed command and query,
 * their wire schemas, and the handlers that run them against the store.
 *
 * A command's procedure takes the command's *encoded* input (what `execute`
 * takes) and decodes it in the handler, so every decode failure of the input
 * reaches the caller as `InvalidInput` (400 in the error catalogue). Its
 * failures are the catalogue's tags: `RequirementFailed` (its `errorTypeName`
 * typed by the refusals the command declares), `InvalidInput`,
 * `ConflictRetryExhausted`, `ChainExecutionError` and `PersistedStorageError`.
 * A defect reaches the caller as a defect with no detail (500); its cause is
 * logged on the server.
 *
 * A query's procedure takes the query's parameters through their own schema
 * (the client encodes them, the server decodes them) and answers with the
 * value and its frontier. A query carries no schema for its answer yet, so the
 * answer travels as it is: over HTTP it must be a JSON value.
 *
 * @module
 */
import { Effect, Result, Schema as S } from "effect"
import { Rpc } from "effect/rpc"
import {
	ChainExecutionError,
	ErrorCatalogue,
	PersistedStorageError,
	Position,
	Queries,
	RequirementFailed,
} from "graph-eventstore"

import type {
	AnyCommandDefinition,
	CommandDefinition,
	CommandName,
	CommandSuccess,
	DefinitionOf,
	ErrorsOf,
	EventStore,
	EventStoreReader,
	InputEncodedOf,
	QueryRegistry,
} from "graph-eventstore"

/** Any query of a model. */
export type AnyQuery = QueryRegistry.AnyQuery
type ParamsOf<Q> = QueryRegistry.ParamsOf<Q>
type AnswerOf<Q> = QueryRegistry.AnswerOf<Q>

// --- Errors of the surface ---

/**
 * The input of a command did not decode with its schema. `message` says why;
 * nothing was read or appended.
 */
export class InvalidInput extends S.TaggedError<InvalidInput>()("InvalidInput", {
	message: S.String,
}) {}

/**
 * A command's append conflicted with a concurrent one more often than its
 * retries allow (the public name of the internal `OptimisticLockError`).
 * Repeating the request can succeed.
 */
export class ConflictRetryExhausted extends S.TaggedError<ConflictRetryExhausted>()(
	"ConflictRetryExhausted",
	{ message: S.String }
) {}

/** A requirement's refusal, its `errorTypeName` one of `E`. */
export type Refusal<E extends string> = RequirementFailed & { readonly errorTypeName: E }

/** Every error tag an `Api`'s procedures can fail with. */
export type WireError =
	| RequirementFailed
	| InvalidInput
	| ConflictRetryExhausted
	| ChainExecutionError
	| PersistedStorageError

/**
 * The HTTP status the error catalogue (ER01, DR-10) gives an error tag, for a
 * surface that answers with HTTP statuses; 500 for a tag it does not list.
 */
export const httpStatusOf = (error: { readonly _tag: string }): number =>
	(ErrorCatalogue as Record<string, { readonly http: number } | undefined>)[error._tag]?.http ?? 500

// --- Types of the procedures ---

type DefinitionIn<CR, N extends CommandName<CR>> = DefinitionOf<CR, N>

/** What command `N` answers: the ids it appended, its position and its reply. */
export type CommandResult<CR, N extends CommandName<CR>> =
	DefinitionIn<CR, N> extends CommandDefinition<
		infer EReg,
		any,
		infer Named,
		infer Reply,
		any,
		string,
		any,
		string
	>
		? CommandSuccess<EReg, Named, Reply>
		: never

/** How command `N` fails: its declared refusals and the surface's errors. */
export type CommandFailure<CR, N extends CommandName<CR>> =
	| ([ErrorsOf<CR, N>] extends [never] ? never : Refusal<ErrorsOf<CR, N>>)
	| InvalidInput
	| ConflictRetryExhausted
	| ChainExecutionError
	| PersistedStorageError

/** The services command `N` declares with `.uses(Tag)`. */
export type CommandServices<CR, N extends CommandName<CR>> =
	DefinitionIn<CR, N> extends CommandDefinition<any, any, any, any, infer R, string, any, string>
		? R
		: never

/** A wire schema whose type, and constructor input, is `T`. */
export type Typed<T> = S.Codec<T, unknown> & { readonly "~type.make.in": T }

/** The procedure of command `N`: its encoded input in, its result or failure out. */
export type CommandRpc<CR, N extends CommandName<CR>> = Rpc.Rpc<
	N,
	Typed<InputEncodedOf<CR, N>>,
	S.Codec<CommandResult<CR, N>, unknown>,
	S.Codec<CommandFailure<CR, N>, unknown>
>

/** The procedure of query `Q`: its parameters in, its answer out. */
export type QueryRpc<Q extends AnyQuery> = Rpc.Rpc<
	Q["name"],
	Typed<ParamsOf<Q>>,
	S.Codec<Queries.Answer<AnswerOf<Q>>, unknown>,
	S.Codec<PersistedStorageError, unknown>
>

// --- Procedures ---

/** How a command fails on the wire: the catalogue's tags it can answer with. */
export const commandFailure = S.Union([
	RequirementFailed,
	InvalidInput,
	ConflictRetryExhausted,
	ChainExecutionError,
	PersistedStorageError,
])

/** What a command answers on the wire: the ids it appended, its position and its reply. */
export const commandSuccess = (definition: AnyCommandDefinition) =>
	S.Struct({
		ids: S.Array(S.String),
		namedIds: S.Record(S.String, S.String),
		insertedIds: S.Array(S.String),
		position: Position,
		reply: definition.replySchema ?? S.optional(S.Undefined),
	})

/** What a query answers on the wire: its value (any JSON value) and its frontier. */
export const querySuccess = S.Struct({ value: S.Unknown, frontier: Position })

/** The procedure of a command (runtime; `CommandRpc` is its type). */
export const commandRpc = (definition: AnyCommandDefinition): Rpc.Any =>
	Rpc.make(definition.name, {
		payload: S.Unknown,
		success: commandSuccess(definition),
		error: commandFailure,
	})

/** The procedure of a query (runtime; `QueryRpc` is its type). */
export const queryRpc = (query: AnyQuery): Rpc.Any =>
	Rpc.make(query.name, {
		payload: query.params,
		success: querySuccess,
		error: PersistedStorageError,
	})

// --- Handlers ---

/** A storage failure as the caller sees it: the tag, without the store's detail. */
const storageUnavailable = () => new PersistedStorageError({ message: "The store is unavailable." })

/** Logs a defect's cause on the server and answers with a defect of no detail. */
export const withoutDefectDetail = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.catchDefect(self, (defect) =>
		Effect.logError("graph-eventstore-api: a procedure died", defect).pipe(
			Effect.andThen(Effect.die("Internal error"))
		)
	)

/** Runs a command for its procedure: the domain result as success or a wire error. */
export const commandHandler =
	(definition: AnyCommandDefinition) =>
	(input: unknown): Effect.Effect<unknown, WireError, EventStore> =>
		definition.execute(input).pipe(
			Effect.catchTag("PersistedStorageError", () => Effect.fail(storageUnavailable())),
			Effect.flatMap(
				Result.match({
					onSuccess: (success) => Effect.succeed(success),
					onFailure: (error): Effect.Effect<never, WireError> => {
						switch (error._tag) {
							case "RequirementFailed":
								return Effect.fail(error)
							case "OptimisticLockError":
								return Effect.fail(new ConflictRetryExhausted({ message: error.message }))
							case "SchemaError":
								return Effect.fail(new InvalidInput({ message: error.message }))
						}
					},
				})
			),
			withoutDefectDetail
		) as Effect.Effect<unknown, WireError, EventStore>

/** Answers a query for its procedure. */
export const queryHandler =
	(query: AnyQuery) =>
	(params: unknown): Effect.Effect<unknown, PersistedStorageError, EventStoreReader> =>
		Queries.run(query as never, params as never).pipe(
			Effect.catchTag("PersistedStorageError", () => Effect.fail(storageUnavailable())),
			// The frontier is the store's own head: never another instance's.
			Effect.catchTag("PositionFromAnotherInstance", (e) => Effect.die(e)),
			withoutDefectDetail
		)
