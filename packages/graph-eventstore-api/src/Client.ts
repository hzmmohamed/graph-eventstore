/**
 * The typed clients of an `Api` (U01, R2C-17), both typed from its
 * declaration: one procedure per exposed command and query, their inputs,
 * answers and refusals as the `Api` declares them.
 *
 *     const client = yield* Api.clientHttp(LibraryApi, { baseUrl: "https://library.example" })
 *     const local = Api.clientInProcess(LibraryApi)
 *
 *     yield* client.LoanBook({ book, member })   // over HTTP
 *     yield* local.LoanBook({ book, member })    // in process: needs the store
 *
 * `clientHttp` calls the `Api`'s RPC group over HTTP with JSON (what
 * `Api.layerHttp` and `Api.toWebHandler` serve); a refusal arrives as its
 * error catalogue tag, decoded to its class. `clientInProcess` calls the
 * handlers directly, in the caller's fiber: its calls need what the handlers
 * need (`Api.Requirements`), the store among them, from the caller.
 *
 * @module
 */
import { Effect, Layer } from "effect"
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from "effect/http"
import { RpcClient, RpcSerialization } from "effect/rpc"

import type { Any, Requirements, RpcsOf } from "./Api.js"
import type { Scope } from "effect"
import type { Rpc, RpcClientError, RpcGroup } from "effect/rpc"

/** Options of `clientHttp`. */
export interface ClientHttpOptions {
	/** Where the host serves the `Api`: its origin, and any path prefix. */
	readonly baseUrl: string
	/** The path of the RPC group under `baseUrl`; `/rpc` (`Api.defaultPath`) unless the host chose another. */
	readonly path?: string
	/**
	 * HTTP headers sent with every call (a bearer token the request-context
	 * middleware reads, say). A call's own `{ headers }` are added to them; a
	 * name given in both reaches the middleware with both values joined.
	 */
	readonly headers?: Headers.Input
	/** The `fetch` to call: the global one unless given (a Worker's service binding, a test's handler). */
	readonly fetch?: typeof globalThis.fetch
}

/**
 * A client of the `Api` over HTTP: one method per exposed command and query,
 * typed by the declaration. A transport failure is an `RpcClientError`.
 */
export const clientHttp = <A extends Any>(
	api: A,
	options: ClientHttpOptions
): Effect.Effect<RpcClient.RpcClient<RpcsOf<A>, RpcClientError.RpcClientError>, never, Scope.Scope> => {
	const url = `${options.baseUrl.replace(/\/+$/, "")}${options.path ?? "/rpc"}`
	const headers = options.headers === undefined ? undefined : Headers.fromInput(options.headers)
	const fetch = options.fetch
	const transformClient = <E, R>(client: HttpClient.HttpClient.With<E, R>): HttpClient.HttpClient.With<E, R> => {
		const withHeaders =
			headers === undefined ? client : HttpClient.mapRequest(client, HttpClientRequest.setHeaders(headers))
		// The fetch client reads `Fetch` from the fiber making the request.
		return fetch === undefined
			? withHeaders
			: HttpClient.transform(withHeaders, (effect) => Effect.provideService(effect, FetchHttpClient.Fetch, fetch))
	}
	return RpcClient.make(api.group as RpcGroup.RpcGroup<Rpc.Any>).pipe(
		Effect.provide(
			RpcClient.layerProtocolHttp({ url, transformClient }).pipe(
				Layer.provide([FetchHttpClient.layer, RpcSerialization.layerJson])
			)
		)
	) as never
}

/**
 * A client of the `Api` in process: one method per exposed command and query,
 * each the procedure's handler, needing `R` from the caller.
 */
export type InProcessClient<Rpcs extends Rpc.Any, R> = {
	readonly [Current in Rpcs as Current["_tag"]]: (
		input: Rpc.PayloadConstructor<Current>
	) => Effect.Effect<Rpc.Success<Current>, Rpc.Error<Current>, R>
}

/**
 * A client of the `Api` that calls its handlers directly, with no
 * serialization: the same procedures, inputs, answers and refusals as
 * `clientHttp`. `headers` is what the request-context middleware sees as the
 * request's headers.
 */
export const clientInProcess = <A extends Any>(
	api: A,
	options?: { readonly headers?: Headers.Input }
): InProcessClient<RpcsOf<A>, Requirements<A>> => {
	const headers = Headers.fromInput(options?.headers)
	return Object.fromEntries(
		Object.entries(api.procedures).map(([procedure, handler]) => [
			procedure,
			(payload: unknown) => handler(payload, { procedure, headers, payload }),
		])
	) as never
}
