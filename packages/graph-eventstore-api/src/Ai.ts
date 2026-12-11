/**
 * The `Api` as tools for agents (U02, R2C-17): one tool per exposed command
 * and query, on `effect/ai`'s `Toolkit`, served over MCP by `McpServer`.
 *
 *     const tools = Ai.toToolkit(LibraryApi)          // a Toolkit: LoanBook, LoansOf, …
 *     const handlers = Ai.toolkitHandlers(LibraryApi) // its handlers, run against the store
 *     Ai.mcpTools(LibraryApi)                         // the tools registered on an McpServer
 *     Ai.toMcp(LibraryApi)                            // an MCP endpoint on a host's HttpRouter
 *
 * A tool is named as its command or query. Its description is the
 * `description` annotation of the command's input schema or the query's
 * parameters schema (what the OpenAPI document shows too):
 *
 *     .withInput(S.Struct({ book: S.String, member: S.String }).annotate({ description: "Loan a book to a member." }))
 *
 * A command's tool takes the command's encoded input and answers with what
 * the command's procedure answers (`ids`, `namedIds`, `insertedIds`,
 * `position`, `reply`); a query's tool takes its parameters and answers with
 * `{ value, frontier }`. A query's tool is marked read-only; a command's tool
 * only appends, so it is marked neither read-only nor destructive.
 *
 * A failure is the tool's result, not an error of the call: over MCP, a
 * result with `isError: true`, its text the failure as tagged JSON (a refusal
 * is `{ "_tag": "RequirementFailed", "errorTypeName": …, … }`, as the error
 * catalogue names it) and its `_meta` classification `{ kind: "failure", tag }`.
 * Arguments that do not match the tool's input schema are refused by the MCP
 * server before the command runs (`invalidInput`); an input its schema then
 * refuses is `InvalidInput`. A defect is an internal error with no detail,
 * its cause logged on the server.
 *
 * The request-context middleware of `Api.withRequestContext` runs for every
 * call, with the HTTP request's headers when the tools are served over HTTP
 * (`toMcp`) and no headers otherwise.
 *
 * Limits (the same Alchemy states): every caller is listed every exposed
 * tool (no per-caller tool listing), and a call runs without asking anyone
 * first (no approval prompt). Who may call what is `access` (later).
 *
 * @module
 */
import { Effect, Layer, Option, Schema as S, SchemaAST } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { Headers, HttpServerRequest } from "effect/http"
import { PersistedStorageError } from "graph-eventstore"

import { commandFailure, commandSuccess, querySuccess } from "./Rpc.js"

import type { Any, Requirements } from "./Api.js"
import type { Cause } from "effect"
import type { HttpRouter } from "effect/http"

/** The tool names of an `Api`: its exposed commands and queries. */
export type ToolName<A extends Any> = A["exposed"]["commands"][number] | A["exposed"]["queries"][number]

/** The tools of an `Api`, by name. */
export type Tools<A extends Any> = { readonly [N in ToolName<A>]: Tool.Any }

/** The `description` annotation of `schema`, or `fallback`. */
const descriptionOf = (schema: S.Top, fallback: string): string =>
	SchemaAST.resolveDescription(schema.ast) ?? fallback

/**
 * A tool's parameters from `schema`: its encoded side (what a caller sends),
 * or `Tool.EmptyParams` for a struct with no fields, which MCP needs as an
 * object.
 */
const parametersOf = (schema: S.Top): S.Top => {
	const encoded = SchemaAST.toEncoded(schema.ast)
	return SchemaAST.isObjects(encoded) &&
		encoded.propertySignatures.length === 0 &&
		encoded.indexSignatures.length === 0
		? Tool.EmptyParams
		: S.toEncoded(schema)
}

const toolsOf = (api: Any): ReadonlyArray<Tool.Any> => {
	const commands = api.exposed.commands.map((name) => {
		const definition = api.model.commands.commands[name]!
		return Tool.make(name, {
			description: descriptionOf(definition.inputSchema, `Runs the command ${name}.`),
			parameters: parametersOf(definition.inputSchema),
			success: commandSuccess(definition),
			failure: commandFailure,
			failureMode: "return",
		})
			.annotate(Tool.Readonly, false)
			.annotate(Tool.Destructive, false)
			.annotate(Tool.OpenWorld, false)
	})
	const queries = api.exposed.queries.map((name) => {
		const query = api.model.queries.find((candidate) => candidate.name === name)!
		return Tool.make(name, {
			description: descriptionOf(query.params, `Answers the query ${name}.`),
			// The handler takes the decoded parameters, unless they are empty.
			parameters: parametersOf(query.params) === Tool.EmptyParams ? Tool.EmptyParams : query.params,
			success: querySuccess,
			failure: PersistedStorageError,
			failureMode: "return",
		})
			.annotate(Tool.Readonly, true)
			.annotate(Tool.Idempotent, true)
			.annotate(Tool.OpenWorld, false)
	})
	return [...commands, ...queries] as ReadonlyArray<Tool.Any>
}

/**
 * The `Api` as a `Toolkit`: one tool per exposed command and query, in the
 * order exposed. Its handlers are `toolkitHandlers(api)`.
 */
export const toToolkit = <A extends Any>(api: A): Toolkit.Toolkit<Tools<A>> =>
	Toolkit.make(...toolsOf(api)) as never

/** The request's HTTP headers, when the call came over HTTP; none otherwise. */
const requestHeaders: Effect.Effect<Headers.Headers> = Effect.map(
	Effect.serviceOption(HttpServerRequest.HttpServerRequest),
	Option.match({ onNone: () => Headers.empty, onSome: (request) => request.headers })
)

/**
 * The handlers of `toToolkit(api)`: each runs its procedure, with the
 * `Api`'s request-context middleware, against the services the `Api` needs.
 */
export const toolkitHandlers = <A extends Any>(
	api: A
): Layer.Layer<Tool.HandlersFor<Tools<A>>, never, Requirements<A>> =>
	(toToolkit(api) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).toLayer(
		Object.fromEntries(
			Object.entries(api.procedures).map(([procedure, handler]) => [
				procedure,
				(payload: unknown) =>
					Effect.flatMap(requestHeaders, (headers) => handler(payload, { procedure, headers, payload })),
			])
		) as never
	) as never

/**
 * The `Api`'s tools registered on the `McpServer`, their handlers included:
 * what `McpServer.layerStdio`, `McpServer.layerHttp` or `McpTest.makeClient`
 * take as `registrations`.
 */
export const mcpTools = <A extends Any>(api: A): Layer.Layer<never, never, McpServer.McpServer | Requirements<A>> =>
	McpServer.toolkit(toToolkit(api) as unknown as Toolkit.Toolkit<Record<string, Tool.Any>>).pipe(
		Layer.provide(toolkitHandlers(api) as unknown as Layer.Layer<never>)
	) as never

/** Where `toMcp` serves the tools unless told otherwise. */
export const defaultMcpPath = "/mcp" as const

/** The MCP protocol revisions `toMcp` accepts unless told otherwise, newest first. */
export const defaultMcpProtocols = [
	McpProtocol.v2026_07_28,
	McpProtocol.v2025_11_25,
	McpProtocol.v2025_06_18,
	McpProtocol.v2025_03_26,
] as const

/** Options of `toMcp`. */
export interface McpOptions {
	/** Where the endpoint is mounted on the host's router; `/mcp` (`defaultMcpPath`) unless given. */
	readonly path?: HttpRouter.PathInput
	/** The server's name, as MCP clients see it; the model's name unless given. */
	readonly name?: string
	/** The server's version, as MCP clients see it; `0.0.0` unless given. */
	readonly version?: string
	/** What the server tells an agent about itself. */
	readonly instructions?: string
	/** The protocol revisions accepted (`defaultMcpProtocols` unless given). */
	readonly protocols?: readonly [McpProtocol.ProtocolAdapter, ...Array<McpProtocol.ProtocolAdapter>]
	/** Browser origins allowed to call (none unless given); a request without `Origin` is always accepted. */
	readonly allowedOrigins?: ReadonlyArray<string>
}

/**
 * The `Api`'s tools as a Streamable HTTP MCP endpoint on a host's
 * `HttpRouter`, at `path` (default `/mcp`): mounted beside `Api.layerHttp` on
 * the same app. The host binds the server and authenticates requests; the
 * request-context middleware sees each request's HTTP headers.
 */
export const toMcp = <A extends Any>(
	api: A,
	options?: McpOptions
): Layer.Layer<never, Cause.IllegalArgumentError, HttpRouter.HttpRouter | Requirements<A>> =>
	McpServer.layerHttp({
		name: options?.name ?? api.model.name,
		version: options?.version ?? "0.0.0",
		...(options?.instructions === undefined ? {} : { instructions: options.instructions }),
		...(options?.allowedOrigins === undefined ? {} : { allowedOrigins: options.allowedOrigins }),
		path: options?.path ?? defaultMcpPath,
		protocols: options?.protocols ?? defaultMcpProtocols,
		registrations: mcpTools(api) as Layer.Layer<never>,
	}) as never
