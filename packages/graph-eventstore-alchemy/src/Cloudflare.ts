/**
 * graph-eventstore-alchemy/Cloudflare: the Cloudflare Layers.
 *
 * This entry holds the Worker's Postgres Layer ({@link postgres}) and {@link serve}, the generated surfaces of an
 * `Api` on one Worker `fetch`; units, wake, drain, archive, blobs and identity come later
 * (`docs/architecture/alchemy-integration.md` §3.2).
 */
import { PgClient } from "@effect/sql-pg"
import { Context, Effect, Layer, Option, Ref, Scope } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Ai, Api, Http, httpStatusOf } from "graph-eventstore-api"
import { PostgresStoreLayer } from "graph-eventstore-postgres"
import type { PostgresStoreOptions } from "graph-eventstore-postgres"
import type { Position, SealedEventRegistry } from "graph-eventstore"
import type { HttpServerError } from "effect/http"
import { Hyperdrive } from "./internal/alchemy.js"
import type { RuntimeContext } from "./internal/alchemy.js"

/**
 * The options of {@link postgres}: the Postgres store's, without the live machinery. A Worker is a short-lived
 * host: it neither listens, polls, migrates nor backfills, so `live` and `migrate` can only
 * be `false`, and the options that tune the live machinery or the backfill are not offered. The store's schema is
 * the deploy step's.
 */
export interface WorkerPostgresOptions<Reg extends SealedEventRegistry = SealedEventRegistry>
	extends Omit<
		PostgresStoreOptions,
		| "live"
		| "migrate"
		| "listenCycleInterval"
		| "livePollInterval"
		| "gapTimeout"
		| "stallWarnAfter"
		| "backfillBacklinkMigrations"
		| "trackPending"
	> {
	/** The model's sealed registry. */
	readonly registry: Reg
	/** Always `false`: a Worker runs no LISTEN session, frontier poll or subscription. */
	readonly live?: false
	/** Always `false`: a Worker never runs DDL; the deploy step owns the schema. */
	readonly migrate?: false
}

/** The services {@link postgres}'s Layer provides: the store and its capabilities, without the outbound queue. */
export type WorkerPostgresServices = Layer.Success<ReturnType<typeof storeLayerOf>>

/** Why {@link postgres}'s Layer fails to build: a database error, the schema not applied yet, or a newer layout. */
export type WorkerPostgresError = Layer.Error<ReturnType<typeof storeLayerOf>>

const storeLayerOf = (options: WorkerPostgresOptions) => {
	const { registry, ...rest } = options
	return PostgresStoreLayer(registry, {
		...rest,
		live: false,
		migrate: false,
		backfillBacklinkMigrations: false,
		trackPending: false,
	})
}

/**
 * The Postgres store in a Cloudflare Worker, over Hyperdrive: `@effect/sql-pg` runs unchanged over
 * the Workers TCP socket that Hyperdrive's binding opens.
 *
 * Run it in the Worker's construction phase: it binds `connection` to the Worker (so the deploy writes the
 * Hyperdrive binding and `alchemy dev` emulates it against the connection's `dev` origin; no environment variable is
 * written by hand) and returns the store's Layer. Provide that Layer to each handler, not to the construction
 * phase: a workerd socket, and Hyperdrive's host and password, belong to the event that opened them, so the Layer
 * opens its connection and builds the store per event (one round trip, the store's instance id), and closes the
 * connection when the event settles.
 *
 * ```ts
 * Effect.gen(function* () {
 *   const store = yield* GraphCloudflare.postgres(CompanyDb, { registry: company })
 *   return { fetch: handler.pipe(Effect.provide(store)) }
 * }).pipe(Effect.provide(Hyperdrive.ConnectBinding))
 * ```
 *
 * The store is built with `live: false` and `migrate: false`, whatever the options say: no LISTEN, no frontier
 * poll, no DDL, no backfill; `subscribe` is unavailable and `Sequenced.head` is the highest sequence number. Its
 * build fails with `EventStoreSchemaPendingError` until the deploy step has applied the schema.
 */
export const postgres = <Reg extends SealedEventRegistry>(
	connection: Hyperdrive.Connection,
	options: WorkerPostgresOptions<Reg>
): Effect.Effect<
	Layer.Layer<WorkerPostgresServices, WorkerPostgresError, RuntimeContext>,
	never,
	Hyperdrive.Connect
> =>
	Effect.map(Hyperdrive.Connect(connection), (hyperdrive) =>
		storeLayerOf(options).pipe(
			Layer.provide(
				Layer.unwrap(
					// The pool opens its connections on first use; Hyperdrive pools the ones to the origin.
					Effect.map(hyperdrive.connectionString, (url) => PgClient.layer({ url }))
				)
			)
		)
	)

// --- serve ---

/**
 * The response header that carries a command's commit token: the position its append left the store at, as the
 * command's answer has it (`position`). A response that ran several commands (an RPC batch) carries the last one's.
 * A host that forwards the request to another host forwards this header back.
 */
export const commitTokenHeader = "graph-commit-token" as const

/** What the Worker's request-context middleware sees: the procedure's request, and the Worker request itself. */
export interface WorkerRequest extends Api.Request {
	/** The Worker request the procedure was called by (over HTTP, RPC or MCP). `source` is workerd's `Request`. */
	readonly request: HttpServerRequest.HttpServerRequest
}

/**
 * The Worker `fetch` adapter of the request context: builds, per call, the services `P` the exposed commands
 * `.uses` (the `Actor` among them) from the Worker request, with services `R` from the Worker.
 */
export type WorkerRequestContext<P, R = never> = (
	request: WorkerRequest
) => Effect.Effect<Context.Context<P>, never, R>

/**
 * The options of {@link serve}: which surfaces, where, the request context and the store. All three surfaces are on
 * unless turned off.
 */
export interface ServeOptions<P = never, R = never, S = never, SE = never, SR = never> {
	/** The HTTP endpoints (`POST /commands/{name}`, `POST /queries/{name}`) and `GET /openapi.json`; `false` leaves them out. */
	readonly http?: false | Http.Options
	/** Where the RPC group is served (what `Api.clientHttp` calls); `/rpc` unless given; `false` leaves it out. */
	readonly rpc?: false | HttpRouter.PathInput
	/** The MCP endpoint's options (`/mcp` unless `path` says otherwise); `false` leaves it out. */
	readonly mcp?: false | Ai.McpOptions
	/** The request context built from each Worker request; none unless given. */
	readonly context?: WorkerRequestContext<P, R>
	/**
	 * The store's Layer ({@link postgres}'s), built per request. If it fails to build, the request answers 503
	 * (the error catalogue's status for an unavailable store) and the cause is logged. Without it, `fetch` needs
	 * the store's services from the Worker.
	 */
	readonly store?: Layer.Layer<S, SE, SR>
}

/** What {@link serve} gives the Worker: its `fetch`. */
export interface Served<R> {
	/**
	 * The Worker's `fetch`: every enabled surface of the `Api` on one router. It needs `R` per request: the store's
	 * services (provide {@link postgres}'s Layer to it) and what the request context needs.
	 */
	readonly fetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		HttpServerError.HttpServerError,
		HttpServerRequest.HttpServerRequest | Scope.Scope | R
	>
}

/** The services the `fetch` of `serve(api, { context })` needs per request. */
export type ServeRequirements<A extends Api.Any, P, R> = Api.Requirements<Api.WithRequestContext<A, P, R>>

/** A procedure's handler, as an `Api` keeps it. */
type Handler = Api.Any["procedures"][string]

/** The per-request cell the commands' procedures write their commit token to. */
class CommitTokenCell extends Context.Service<CommitTokenCell, Ref.Ref<Option.Option<Position>>>()(
	"graph-eventstore-alchemy/CommitTokenCell"
) {}

/** `api` with each command's procedure writing its position to the request's {@link CommitTokenCell}. */
const recordingCommitTokens = <A extends Api.Any>(api: A): A => {
	const commands = new Set(api.exposed.commands)
	const procedures: Record<string, Handler> = Object.fromEntries(
		Object.entries(api.procedures).map(([name, handler]): [string, Handler] => [
			name,
			commands.has(name)
				? (payload, request) =>
						Effect.tap(handler(payload, request), (success) =>
							Effect.flatMap(Effect.serviceOption(CommitTokenCell), (cell) =>
								Option.isSome(cell)
									? Ref.set(cell.value, Option.some((success as { readonly position: Position }).position))
									: Effect.void
							)
						)
				: handler,
		])
	)
	return {
		...api,
		procedures,
		// The RPC group's handlers, rebuilt over the new procedures (as `Api.make` builds them).
		handlers: api.group.toLayer(
			Object.fromEntries(
				Object.entries(procedures).map(([procedure, handler]) => [
					procedure,
					(payload: unknown, options: { readonly headers: Api.Request["headers"] }) =>
						handler(payload, { procedure, headers: options.headers, payload }),
				])
			) as never
		),
	}
}

/**
 * The generated surfaces of `api` on one Worker `fetch`: the HTTP endpoints with their OpenAPI document
 * (`Http.layer`), the RPC group (`Api.layerHttp`, at `/rpc`) and the MCP tools (`Ai.toMcp`, at `/mcp`).
 *
 * ```ts
 * Effect.gen(function* () {
 *   const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company })
 *   const api = yield* GraphCloudflare.serve(CompanyApi, { context: actorFromHeaders })
 *   return { fetch: api.fetch.pipe(Effect.provide(store)) }
 * })
 * ```
 *
 * Run it in the Worker's construction phase. The router is built once per isolate, on the first request, and
 * kept (workerd never tears an isolate down, so its scope is never closed); MCP sessions live in it, so a
 * sessionful MCP client reaches the same isolate or opens a new session. The store is not part of it: `fetch`
 * needs the store's services per request, so the Layer {@link postgres} returns is provided to `fetch` and opens
 * its connection per request.
 *
 * `context` is the Worker's request-context adapter: per call, it builds the services the exposed commands
 * `.uses` (the `Actor`) from the Worker request, its headers and the procedure called (`Api.withRequestContext`).
 * A response to a request that ran a command carries the command's commit token in {@link commitTokenHeader}.
 * Failures answer with the error catalogue's statuses (DR-10), as each surface does on its own.
 */
export const serve = <A extends Api.Any, P = never, R = never, S = never, SE = never, SR = never>(
	api: A,
	options?: ServeOptions<P, R, S, SE, SR>
): Effect.Effect<Served<Exclude<ServeRequirements<A, P, R>, S> | SR>> =>
	Effect.gen(function* () {
		const context = options?.context
		const withContext: Api.Any =
			context === undefined
				? api
				: Api.withRequestContext(api, (request) =>
						Effect.flatMap(Effect.service(HttpServerRequest.HttpServerRequest), (worker) =>
							context({ ...request, request: worker })
						) as Effect.Effect<Context.Context<P>, never, R>
					)
		const served = recordingCommitTokens(withContext)

		const surfaces: Array<Layer.Layer<never, unknown, any>> = []
		if (options?.http !== false) surfaces.push(Http.layer(served, options?.http))
		if (options?.rpc !== false) surfaces.push(Api.layerHttp(served, { path: options?.rpc ?? Api.defaultPath }))
		if (options?.mcp !== false) surfaces.push(Ai.toMcp(served, options?.mcp))
		const app = Layer.mergeAll(Layer.empty, ...surfaces).pipe(Layer.provide(HttpRouter.disableLogger))

		// Built in an empty context, so that nothing of the first request (its store, its Worker request) is
		// captured by the handlers: each request's services come from that request's fiber.
		const router = yield* Effect.cached(
			Effect.flatMap(Scope.make(), (scope) =>
				HttpRouter.toHttpEffect(app as Layer.Layer<never>).pipe(
					Effect.updateContext(() => Context.make(Scope.Scope, scope)),
					Effect.orDie
				)
			)
		)

		const store = options?.store
		const fetch = Effect.gen(function* () {
			const handle = yield* router
			const cell = yield* Ref.make(Option.none<Position>())
			let request = Effect.provideService(handle, CommitTokenCell, cell)
			if (store !== undefined) {
				const services = yield* Effect.exit(Layer.build(store))
				if (services._tag === "Failure") {
					yield* Effect.logError("graph-eventstore-alchemy: the store could not be built", services.cause)
					return HttpServerResponse.jsonUnsafe(
						{ _tag: "PersistedStorageError", message: "The store is unavailable." },
						{ status: httpStatusOf({ _tag: "PersistedStorageError" }) }
					)
				}
				request = Effect.provideContext(request, services.value as Context.Context<never>)
			}
			const response = yield* request
			const token = yield* Ref.get(cell)
			return Option.isSome(token)
				? HttpServerResponse.setHeader(response, commitTokenHeader, token.value)
				: response
		})
		return { fetch } as unknown as Served<Exclude<ServeRequirements<A, P, R>, S> | SR>
	})
