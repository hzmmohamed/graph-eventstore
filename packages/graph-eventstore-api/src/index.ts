/**
 * graph-eventstore-api: the exposed surface of a model (U01). `Api.make`
 * names the commands and queries a client may reach; the `Api` carries their
 * RPC group and handlers, served over HTTP by `Api.layerHttp` or one `fetch`
 * from `Api.toWebHandler`. `Api.withRequestContext` builds the services the
 * commands `.uses` (the `Actor`) per request; `Api.clientHttp` and
 * `Api.clientInProcess` are its typed clients. `Http.toHttpApi` serves the
 * same `Api` as plain HTTP endpoints with an OpenAPI document;
 * `Ai.toToolkit` and `Ai.toMcp` give it to agents as tools, over MCP (U02).
 *
 * @module
 */
export * as Ai from "./Ai.js"
export * as Api from "./Api.js"
export * as Http from "./Http.js"
export {
	ConflictRetryExhausted,
	httpStatusOf,
	InvalidInput,
	type CommandFailure,
	type CommandResult,
	type CommandRpc,
	type QueryRpc,
	type Refusal,
	type WireError,
} from "./Rpc.js"
