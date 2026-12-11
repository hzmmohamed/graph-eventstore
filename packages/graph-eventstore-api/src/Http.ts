/**
 * The `Api` as plain HTTP with an OpenAPI document (U02, first half): one
 * endpoint per exposed command and query on Effect's `HttpApi`, and
 * `/openapi.json` generated from it, for scripts and tools that speak HTTP
 * rather than Effect RPC.
 *
 *     const LibraryHttp = Http.toHttpApi(LibraryApi)   // the `HttpApi`
 *     const document = Http.openApi(LibraryApi)         // the OpenAPI document, as a value
 *     Http.layer(LibraryApi)                            // its routes on a host's HttpRouter
 *     Http.toWebHandler(LibraryApi, storeLayer)         // one `fetch` serving them
 *
 * Endpoints (all `POST`, JSON in and out):
 *
 * - `/commands/{name}`: the command's encoded input as the body; answers
 *   `{ ids, namedIds, insertedIds, position, reply }`.
 * - `/queries/{name}`: the query's encoded parameters as the body; answers
 *   `{ value, frontier }`.
 * - `GET /openapi.json`: the document (`openApi`).
 *
 * A failure answers with the error catalogue's status (ER01, DR-10) and the
 * error as tagged JSON (`{ "_tag": "RequirementFailed", ... }`): a refusal
 * 409, an input or body that does not decode `InvalidInput` 400, a storage
 * failure 503. A defect answers 500 with no detail; its cause is logged on
 * the server.
 *
 * A `description` annotation on a command's input schema, or on a query's
 * parameters schema, is its operation's description in the document:
 *
 *     .withInput(S.Struct({ book: S.String, member: S.String }).annotate({ description: "Loan a book to a member." }))
 *
 * The request-context middleware of the `Api` (`Api.withRequestContext`)
 * runs for every endpoint, with the request's HTTP headers.
 *
 * @module
 */
import { Effect, Layer, Schema as S, SchemaAST } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ChainExecutionError, PersistedStorageError, RequirementFailed } from "graph-eventstore"

import {
	commandSuccess,
	ConflictRetryExhausted,
	httpStatusOf,
	InvalidInput,
	querySuccess,
} from "./Rpc.js"

import type { Any, Requirements } from "./Api.js"
import type { Request as RequestInfo } from "./Middleware.js"
import type { AnyQuery } from "./Rpc.js"
import type { HttpServerRequest } from "effect/http"
import type { AnyCommandDefinition } from "graph-eventstore"

/** Options of the `HttpApi` and its OpenAPI document. */
export interface Options {
	/** The document's title; the model's name unless given. */
	readonly title?: string
	/** The document's version (of the `Api`, not of the library); `0.1.0` unless given. */
	readonly version?: string
	/** The document's description. */
	readonly description?: string
}

/** Where `layer` serves the OpenAPI document. */
export const openApiPath = "/openapi.json" as const

/** The groups of endpoints: commands and queries. */
export const commandsGroup = "commands" as const
export const queriesGroup = "queries" as const

/** An error schema with the HTTP status the catalogue gives its tag. */
const withCatalogueStatus = <Schema extends S.Top>(tag: string, schema: Schema) =>
	schema.pipe(HttpApiSchema.status(httpStatusOf({ _tag: tag })))

const commandErrors = [
	withCatalogueStatus("RequirementFailed", RequirementFailed),
	withCatalogueStatus("InvalidInput", InvalidInput),
	withCatalogueStatus("ConflictRetryExhausted", ConflictRetryExhausted),
	withCatalogueStatus("ChainExecutionError", ChainExecutionError),
	withCatalogueStatus("PersistedStorageError", PersistedStorageError),
] as const

const queryErrors = [
	withCatalogueStatus("InvalidInput", InvalidInput),
	withCatalogueStatus("PersistedStorageError", PersistedStorageError),
] as const

/** The operation's description: the `description` annotation of `schema`, if it has one. */
const describe = <E extends HttpApiEndpoint.Top>(endpoint: E, schema: S.Top): E => {
	const description = SchemaAST.resolveDescription(schema.ast)
	return description === undefined
		? endpoint
		: (endpoint.annotateMerge(OpenApi.annotations({ description })) as E)
}

const commandEndpoint = (definition: AnyCommandDefinition): HttpApiEndpoint.Top =>
	describe(
		HttpApiEndpoint.post(definition.name, `/commands/${definition.name}`, {
			payload: definition.inputSchema as S.Top as S.Codec<unknown>,
			success: commandSuccess(definition),
			error: commandErrors,
		}) as unknown as HttpApiEndpoint.Top,
		definition.inputSchema
	)

const queryEndpoint = (query: AnyQuery): HttpApiEndpoint.Top =>
	describe(
		HttpApiEndpoint.post(query.name, `/queries/${query.name}`, {
			payload: query.params as S.Codec<unknown>,
			success: querySuccess,
			error: queryErrors,
		}) as unknown as HttpApiEndpoint.Top,
		query.params
	)

const definitionsOf = (api: Any) => ({
	commands: api.exposed.commands.map((name) => api.model.commands.commands[name] as AnyCommandDefinition),
	queries: api.exposed.queries.map(
		(name) => api.model.queries.find((query) => query.name === name) as AnyQuery
	),
})

const cache = new WeakMap<Any, Map<string, HttpApi.Top>>()

/**
 * The `Api` as an Effect `HttpApi`: a `commands` group with one `POST
 * /commands/{name}` per exposed command and a `queries` group with one `POST
 * /queries/{name}` per exposed query (a group with no endpoint is left out).
 * The same `Api` and options give the same value.
 */
export const toHttpApi = (api: Any, options?: Options): HttpApi.Top => {
	const key = JSON.stringify(options ?? {})
	let byOptions = cache.get(api)
	if (byOptions === undefined) {
		byOptions = new Map()
		cache.set(api, byOptions)
	}
	const cached = byOptions.get(key)
	if (cached !== undefined) return cached

	const { commands, queries } = definitionsOf(api)
	let http: HttpApi.Top = HttpApi.make(api.model.name) as unknown as HttpApi.Top
	if (commands.length > 0) {
		const [first, ...rest] = commands.map(commandEndpoint)
		http = http.add(HttpApiGroup.make(commandsGroup).add(first!, ...rest) as never) as never
	}
	if (queries.length > 0) {
		const [first, ...rest] = queries.map(queryEndpoint)
		http = http.add(HttpApiGroup.make(queriesGroup).add(first!, ...rest) as never) as never
	}
	http = http.annotateMerge(
		OpenApi.annotations({
			title: options?.title ?? api.model.name,
			version: options?.version ?? "0.1.0",
			...(options?.description === undefined ? {} : { description: options.description }),
		})
	) as HttpApi.Top
	byOptions.set(key, http)
	return http
}

/**
 * The OpenAPI 3.1 document of the `Api` (what `layer` serves at
 * `/openapi.json`), as a JSON value: a stack can publish it as an Output.
 */
export const openApi = (api: Any, options?: Options): OpenApi.OpenAPISpec => OpenApi.fromApi(toHttpApi(api, options))

/** The body of a request as JSON; a body that is not JSON is `InvalidInput`. */
const bodyOf = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<unknown, InvalidInput> =>
	Effect.flatMap(
		Effect.mapError(request.text, () => new InvalidInput({ message: "The request body could not be read." })),
		(text) =>
			Effect.try({
				try: () => (text.trim() === "" ? undefined : (JSON.parse(text) as unknown)),
				catch: () => new InvalidInput({ message: "The request body is not JSON." }),
			})
	)

interface RawRequest {
	readonly request: HttpServerRequest.HttpServerRequest
}

/**
 * The handler of a command's endpoint: the body, undecoded, to the command's
 * procedure (which decodes it, so a bad input is `InvalidInput`).
 */
const commandHandler =
	(api: Any, name: string) =>
	({ request }: RawRequest): Effect.Effect<unknown, unknown, unknown> =>
		Effect.flatMap(bodyOf(request), (payload) =>
			api.procedures[name]!(payload, { procedure: name, headers: request.headers, payload } satisfies RequestInfo)
		)

/**
 * The handler of a query's endpoint: the body decoded with the parameters'
 * schema (a failure is `InvalidInput`), then the query's procedure.
 */
const queryHandler = (api: Any, query: AnyQuery) => {
	const decode = S.decodeUnknownEffect(S.toCodecJson(query.params as S.Codec<unknown>))
	return ({ request }: RawRequest): Effect.Effect<unknown, unknown, unknown> =>
		Effect.flatMap(bodyOf(request), (body) =>
			Effect.flatMap(
				Effect.mapError(decode(body), (error) => new InvalidInput({ message: error.message })),
				(payload) =>
					api.procedures[query.name]!(payload, {
						procedure: query.name,
						headers: request.headers,
						payload,
					} satisfies RequestInfo)
			)
		)
}

const groupLayer = (
	http: HttpApi.Top,
	group: string,
	handlers: ReadonlyArray<readonly [string, (request: RawRequest) => Effect.Effect<unknown, unknown, unknown>]>
): Layer.Layer<never, never, any> =>
	HttpApiBuilder.group(http as never, group as never, (builder: any) =>
		handlers.reduce((acc, [name, handler]) => acc.handleRaw(name, handler), builder)
	) as never

/**
 * The `Api`'s endpoints and `/openapi.json` on a host's `HttpRouter`, their
 * handlers included: a host mounts it beside its other routes (the RPC group
 * of `Api.layerHttp`, say).
 */
export const layer = <A extends Any>(
	api: A,
	options?: Options
): Layer.Layer<never, never, HttpRouter.HttpRouter | Requirements<A>> => {
	const http = toHttpApi(api, options)
	const { commands, queries } = definitionsOf(api)
	const groups: Array<Layer.Layer<never, never, any>> = []
	if (commands.length > 0) {
		groups.push(
			groupLayer(
				http,
				commandsGroup,
				commands.map((definition) => [definition.name, commandHandler(api, definition.name)] as const)
			)
		)
	}
	if (queries.length > 0) {
		groups.push(
			groupLayer(
				http,
				queriesGroup,
				queries.map((query) => [query.name, queryHandler(api, query)] as const)
			)
		)
	}
	return HttpApiBuilder.layer(http as never, { openapiPath: openApiPath }).pipe(
		Layer.provide(Layer.mergeAll(Layer.empty, ...groups)),
		Layer.provide(HttpServer.layerServices)
	) as never
}

/**
 * One web `fetch` serving the `Api`'s endpoints and `/openapi.json`
 * (`layer`), its services from `storeLayer`. `dispose` releases them.
 */
export const toWebHandler = <A extends Any, E>(
	api: A,
	storeLayer: Layer.Layer<Requirements<A>, E>,
	options?: Options
): {
	readonly fetch: (request: Request) => Promise<Response>
	readonly ready: () => Promise<void>
	readonly dispose: () => Promise<void>
} => {
	const web = HttpRouter.toWebHandler(
		(layer(api, options) as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
			Layer.provide(storeLayer as unknown as Layer.Layer<never>)
		),
		{ disableLogger: true }
	)
	return { fetch: (request) => web.handler(request), ready: web.ready, dispose: web.dispose }
}
