/**
 * graph-eventstore-api: the exposed surface of a model (U01). `Api.make`
 * names the commands and queries a client may reach; the `Api` carries their
 * RPC group and handlers, served over HTTP by `Api.layerHttp` or one `fetch`
 * from `Api.toWebHandler`.
 *
 * @module
 */
export * as Api from "./Api.js"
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
