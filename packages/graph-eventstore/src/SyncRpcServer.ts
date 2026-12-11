/**
 * Wires EventSyncRpcs handlers to SyncServer business logic.
 * Provide this layer to an RpcServer to serve the sync protocol.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Context, DateTime, Effect, Result, Option } from "effect"

import {
	BatchTooLargeError,
	encodedBatchBytes,
	SYNC_MAX_BATCH_BYTES,
	SyncProtocol,
} from "./SyncProtocol.js"
import { EventSyncRpcs } from "./SyncRpc.js"
import { CurrentUserTag } from "./SyncRpcMiddleware.js"
import { SyncGatekeeper, SyncServer } from "./SyncServer.js"

/**
 * The largest SubmitBatch this server accepts, in bytes of its chains' JSON
 * encoding; a larger one fails whole with `BatchTooLargeError` before anything
 * is authorized or persisted. Defaults to `SYNC_MAX_BATCH_BYTES` (4 MiB, under
 * Lambda's 6 MB request limit); the host may provide another.
 */
export const SyncMaxBatchBytes = Context.Reference<number>("graph-eventstore/SyncMaxBatchBytes", {
	defaultValue: () => SYNC_MAX_BATCH_BYTES,
})

/**
 * When the application provides a `SyncGatekeeper` (to this layer), every
 * SubmitBatch, FetchEvent and FetchByFilter is authorized for the signed-in
 * caller (`CurrentUser`, from the auth middleware).
 */
export const EventSyncHandlers = EventSyncRpcs.toLayer(
	Effect.gen(function* () {
		const syncServer = yield* SyncServer
		const maxBytes = yield* SyncMaxBatchBytes
		const gatekeeper = yield* Effect.serviceOption(SyncGatekeeper)
		yield* Effect.logInfo(
			Option.isSome(gatekeeper)
				? "[sync] gatekeeper on: batches and fetches are authorized per caller"
				: "[sync] no gatekeeper: callers are authenticated only"
		)

		const callerGate = Option.match(gatekeeper, {
			onNone: () => Effect.succeed(undefined),
			onSome: (keeper) => Effect.flatMap(CurrentUserTag, (caller) => keeper.forCaller(caller)),
		})

		return {
			SubmitBatch: (payload) =>
				Effect.gen(function* () {
					const bytes = encodedBatchBytes(payload.chains)
					// The batch as the RPC span's attributes: one wide event per sync batch.
					const caller = yield* Effect.serviceOption(CurrentUserTag)
					yield* Effect.annotateCurrentSpan({
						"routelab.sync.chains": payload.chains.length,
						"routelab.sync.events": payload.chains.reduce((n, chain) => n + chain.events.length, 0),
						"routelab.sync.bytes": bytes,
						...Option.match(caller, {
							onNone: () => ({}),
							onSome: (user) => ({ "enduser.id": user.sub }),
						}),
					})
					if (bytes > maxBytes) {
						yield* Effect.annotateCurrentSpan("routelab.sync.outcome", "too_large")
						yield* Effect.logWarning(
							`[sync] batch refused: ${bytes} bytes over ${maxBytes} (${payload.chains.length} chains)`
						)
						return yield* new BatchTooLargeError({
							bytes,
							maxBytes,
							chains: payload.chains.length,
						})
					}
					const gate = yield* callerGate
					const results = yield* syncServer.processBatch(payload, gate)
					const failed = results.filter(Result.isFailure).length
					yield* Effect.annotateCurrentSpan({
						"routelab.sync.outcome":
							failed === 0 ? "ok" : failed === results.length ? "failed" : "partial",
						"routelab.sync.acked": results.length - failed,
						"routelab.sync.failed": failed,
					})
					return {
						results: results.map((r) =>
							Result.isSuccess(r) ? SyncProtocol.ack(r.success) : SyncProtocol.error(r.failure)
						),
						serverTime: yield* DateTime.now,
					}
				}),

			FetchEvent: ({ eventId }) =>
				Effect.flatMap(callerGate, (gate) => syncServer.fetchEvent({ eventId }, gate)),

			FetchByFilter: (payload) =>
				Effect.flatMap(callerGate, (gate) => syncServer.fetchByFilter(payload, gate)),

			IsProcessed: ({ chainId }) =>
				syncServer.isProcessed(chainId).pipe(Effect.map((processed) => ({ processed }))),
		}
	})
)
