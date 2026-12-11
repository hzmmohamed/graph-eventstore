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
 *
 * The model is `{ registry, commands, queries }` until `Model.make` (MD01)
 * lands. `access` (authorization) and the typed clients (`clientHttp`,
 * `clientInProcess`) and request-context middleware come later.
 *
 * @module
 */
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"

import { commandHandler, commandRpc, queryHandler, queryRpc } from "./Rpc.js"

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

export interface Api<
	M extends ModelLike,
	CN extends CommandName<M["commands"]>,
	QN extends QueryRegistry.QueryName<M["queries"]>,
> {
	readonly _tag: "Api"
	readonly model: M
	/** The exposed names, in the order given. */
	readonly exposed: { readonly commands: ReadonlyArray<CN>; readonly queries: ReadonlyArray<QN> }
	/** One procedure per exposed command and query, named as it is. */
	readonly group: RpcGroup.RpcGroup<Rpcs<M["commands"], M["queries"], CN, QN>>
	/** The handlers of `group`, run against the store. */
	readonly handlers: Layer.Layer<
		Rpc.ToHandler<Rpcs<M["commands"], M["queries"], CN, QN>>,
		never,
		Services<M["commands"], CN>
	>
}

/** Any `Api`. */
export type Any = Api<ModelLike, any, any>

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
	const handlers = group.toLayer(
		Object.fromEntries([
			...commands.map((definition) => [definition.name, commandHandler(definition)]),
			...queries.map((query) => [query.name, queryHandler(query)]),
		]) as never
	)

	return {
		_tag: "Api",
		model,
		exposed: { commands: [...commandNames], queries: [...queryNames] },
		group: group as never,
		handlers: handlers as never,
	}
}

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
): Layer.Layer<never, never, HttpRouter.HttpRouter | Services<A["model"]["commands"], A["exposed"]["commands"][number]>> =>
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
	layer: Layer.Layer<Services<A["model"]["commands"], A["exposed"]["commands"][number]>, E>,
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
