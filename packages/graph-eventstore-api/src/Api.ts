/**
 * `Api` (U01, R2C-17): the commands and queries of a model a client may
 * reach, and the RPC group that serves them. Nothing is exposed by default
 * (DR-10): a command or query is reachable only when `expose` names it.
 *
 *     const LibraryApi = Api.make(
 *       { registry: libraryRegistry, commands, queries },
 *       { expose: { commands: ["LoanBook"], queries: ["OpenLoans"] } }
 *     )
 *
 *     LibraryApi.group      // an RpcGroup: one procedure per exposed command and query
 *     LibraryApi.handlers   // the layer that runs them against the store
 *     Api.layerHttp(LibraryApi)                 // the group on a host's HttpRouter
 *     Api.toWebHandler(LibraryApi, storeLayer)  // one `fetch` serving it
 *     Api.withRequestContext(LibraryApi, ctx)   // `.uses` services built per request
 *     Api.clientHttp(LibraryApi, { baseUrl })   // a typed client over HTTP
 *     Api.clientInProcess(LibraryApi)           // the same client, calling the handlers
 *
 * The model is `{ registry, commands, queries }` until `Model.make` (MD01)
 * lands. `access` (authorization) comes later.
 *
 * @module
 */
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"

import { provideRequestContext } from "./Middleware.js"
import { commandHandler, commandRpc, queryHandler, queryRpc } from "./Rpc.js"

import type { Handler, Request as RequestInfo, RequestContext } from "./Middleware.js"
import type { CommandRpc, CommandServices, QueryRpc } from "./Rpc.js"
import type { Rpc } from "effect/rpc"
import type {
	CommandName,
	CommandRegistry,
	EventStore,
	EventStoreReader,
	QueryRegistry,
	SealedEventRegistry,
} from "graph-eventstore"

/** What an `Api` is made from: a registry with its commands and queries. */
export interface ModelLike<
	EReg extends SealedEventRegistry = SealedEventRegistry,
	CR extends CommandRegistry<EReg, any> = CommandRegistry<EReg, any>,
	QR extends QueryRegistry.QueryRegistry<EReg, any> = QueryRegistry.QueryRegistry<EReg, any>,
> {
	readonly registry: EReg
	readonly commands: CR
	readonly queries: QR
}

/** The names of the commands and queries to expose; each list defaults to none. */
export interface Expose<CN extends string, QN extends string> {
	readonly commands?: ReadonlyArray<CN>
	readonly queries?: ReadonlyArray<QN>
}

/** The procedures of an `Api` exposing commands `CN` of `CR` and queries `QN` of `QR`. */
export type Rpcs<
	CR,
	QR extends QueryRegistry.QueryRegistry<any, any>,
	CN extends CommandName<CR>,
	QN extends QueryRegistry.QueryName<QR>,
> =
	| { readonly [N in CN]: CommandRpc<CR, N> }[CN]
	| { readonly [N in QN]: QueryRpc<QR, N> }[QN]

/** The services the handlers of an `Api` need: the store and the exposed commands' own. */
export type Services<CR, CN extends CommandName<CR>> =
	| EventStore
	| EventStoreReader
	| { readonly [N in CN]: CommandServices<CR, N> }[CN]

/**
 * An `Api` of model `M` exposing commands `CN` and queries `QN`, whose
 * request-context middleware provides services `P` and needs services `PR`.
 */
export interface Api<
	M extends ModelLike,
	CN extends CommandName<M["commands"]>,
	QN extends QueryRegistry.QueryName<M["queries"]>,
	P = never,
	PR = never,
> {
	readonly _tag: "Api"
	readonly model: M
	/** The exposed names, in the order given. */
	readonly exposed: { readonly commands: ReadonlyArray<CN>; readonly queries: ReadonlyArray<QN> }
	/** One procedure per exposed command and query, named as it is. */
	readonly group: RpcGroup.RpcGroup<Rpcs<M["commands"], M["queries"], CN, QN>>
	/**
	 * The handlers of `group`, run against the store, with the services the
	 * request-context middleware provides built per request.
	 */
	readonly handlers: Layer.Layer<
		Rpc.ToHandler<Rpcs<M["commands"], M["queries"], CN, QN>>,
		never,
		Exclude<Services<M["commands"], CN>, P> | PR
	>
	/** Each procedure's handler by name: what `handlers` serves and `clientInProcess` calls. */
	readonly procedures: { readonly [name: string]: Handler }
}

/** Any `Api`. */
export interface Any {
	readonly _tag: "Api"
	readonly model: ModelLike
	readonly exposed: { readonly commands: ReadonlyArray<string>; readonly queries: ReadonlyArray<string> }
	readonly group: RpcGroup.RpcGroup<any>
	readonly handlers: Layer.Layer<any, never, any>
	readonly procedures: { readonly [name: string]: Handler }
}

/**
 * The services an `Api`'s handlers need: the store, and the exposed commands'
 * `.uses` services its middleware does not provide, with the middleware's own.
 */
export type Requirements<A extends Any> =
	A["handlers"] extends Layer.Layer<any, any, infer R> ? R : never

/**
 * An `Api` exposing the named commands and queries of `model`, and only
 * those. A name the model does not hold, a name given twice, or a command and
 * a query of the same name is a construction error.
 */
export const make = <
	M extends ModelLike,
	const CN extends CommandName<M["commands"]> = never,
	const QN extends QueryRegistry.QueryName<M["queries"]> = never,
>(
	model: M,
	options: { readonly expose: Expose<CN, QN> }
): Api<M, CN, QN> => {
	const commandNames = options.expose.commands ?? []
	const queryNames = options.expose.queries ?? []
	const seen = new Set<string>()
	for (const name of [...commandNames, ...queryNames]) {
		if (seen.has(name)) throw new Error(`Api: "${name}" is exposed twice.`)
		seen.add(name)
	}
	const commands = commandNames.map((name) => {
		const definition = Object.hasOwn(model.commands.commands, name)
			? model.commands.commands[name]
			: undefined
		if (definition === undefined) throw new Error(`Api: the model has no command "${name}".`)
		return definition
	})
	const queries = queryNames.map((name) => {
		const query = Object.hasOwn(model.queries.queries, name) ? model.queries.queries[name] : undefined
		if (query === undefined) throw new Error(`Api: the model has no query "${name}".`)
		return query
	})

	const group = RpcGroup.make(...commands.map(commandRpc), ...queries.map(queryRpc))
	const procedures: Record<string, Handler> = Object.fromEntries([
		...commands.map((definition) => [definition.name, commandHandler(definition)]),
		...queries.map((query) => [query.name, queryHandler(query)]),
	])

	return {
		_tag: "Api",
		model,
		exposed: { commands: [...commandNames], queries: [...queryNames] },
		group: group as never,
		handlers: handlersOf(group, procedures) as never,
		procedures,
	}
}

/** The layer serving `procedures` as the handlers of `group`. */
const handlersOf = (group: RpcGroup.RpcGroup<any>, procedures: Record<string, Handler>) =>
	group.toLayer(
		Object.fromEntries(
			Object.entries(procedures).map(([name, handler]) => [
				name,
				(payload: unknown, options: { readonly headers: RequestInfo["headers"] }) =>
					handler(payload, { procedure: name, headers: options.headers, payload }),
			])
		) as never
	)

/**
 * The `Api` with request-context middleware: `context` builds, per request,
 * services the exposed commands declare with `.uses(Tag)` (the `Actor`, say),
 * and each handler runs with them. Its handlers no longer need what `context`
 * provides, and need what `context` itself needs. Applied again, the later
 * middleware runs first and the earlier one's services win on a clash.
 */
export const withRequestContext = <A extends Any, P, R = never>(
	api: A,
	context: RequestContext<P, R>
): WithRequestContext<A, P, R> => {
	const procedures: Record<string, Handler> = Object.fromEntries(
		Object.entries(api.procedures).map(([name, handler]) => [
			name,
			provideRequestContext(handler, context as RequestContext<unknown, unknown>),
		])
	)
	return {
		...api,
		handlers: handlersOf(api.group as never, procedures) as never,
		procedures,
	} as never
}

/**
 * `A` with middleware providing `P` and needing `R`: its handlers need
 * neither what `A`'s middleware nor what this one provides.
 */
export type WithRequestContext<A extends Any, P, R> =
	A extends Api<infer M, infer CN, infer QN, infer P0, infer R0> ? Api<M, CN, QN, P0 | P, Exclude<R0, P> | R> : never

/** Where `layerHttp` serves the RPC group unless told otherwise. */
export const defaultPath = "/rpc" as const

/**
 * The `Api`'s RPC group on a host's `HttpRouter` at `path` (default `/rpc`),
 * over HTTP with JSON serialization, its handlers included: a host mounts it
 * beside its other routes.
 */
export const layerHttp = <A extends Any>(
	api: A,
	options?: { readonly path?: HttpRouter.PathInput }
): Layer.Layer<never, never, HttpRouter.HttpRouter | Requirements<A>> =>
	RpcServer.layerHttp({
		group: api.group as unknown as RpcGroup.RpcGroup<Rpc.Any>,
		path: options?.path ?? defaultPath,
		protocol: "http",
	}).pipe(Layer.provide([api.handlers as unknown as Layer.Layer<never>, RpcSerialization.layerJson])) as never

/**
 * One web `fetch` serving the `Api` (`layerHttp` at `path`), its services
 * from `layer`. `dispose` releases them.
 */
export const toWebHandler = <A extends Any, E>(
	api: A,
	layer: Layer.Layer<Requirements<A>, E>,
	options?: { readonly path?: HttpRouter.PathInput }
): {
	readonly fetch: (request: Request) => Promise<Response>
	readonly ready: () => Promise<void>
	readonly dispose: () => Promise<void>
} => {
	const web = HttpRouter.toWebHandler(
		(layerHttp(api, options) as Layer.Layer<never, never, HttpRouter.HttpRouter>).pipe(
			Layer.provide(layer as unknown as Layer.Layer<never>)
		),
		{ disableLogger: true }
	)
	return { fetch: (request) => web.handler(request), ready: web.ready, dispose: web.dispose }
}

/** The procedures of an `Api`, as a union of `Rpc`s (for `RpcClient.RpcClient<RpcsOf<typeof api>>`). */
export type RpcsOf<A extends Any> = A["group"] extends RpcGroup.RpcGroup<infer R> ? R : never

export { clientHttp, clientInProcess, type ClientHttpOptions, type InProcessClient } from "./Client.js"
export type { Request, RequestContext } from "./Middleware.js"
