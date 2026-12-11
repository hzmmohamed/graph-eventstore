/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Rpc, RpcGroup } from "effect/rpc"
import { Schema, SchemaGetter } from "effect"

import { EventChainSchema } from "./EventChain.js"
import { EventIdSchema } from "./EventHash.js"
import { PersistedStorageError } from "./StoreErrors.js"
import {
	AuthzMetadataSchema,
	BatchTooLargeError,
	SubmitBatchResponseSchema,
} from "./SyncProtocol.js"
import {
	AuthorizationError,
	EventNotFoundInRemoteError,
	FetchEventResponseSchema,
} from "./SyncPorts.js"
import { SyncAuthMiddleware } from "./SyncRpcMiddleware.js"

/**
 * The RPC wire-protocol marker, carried as a request header in the RPC
 * envelope's `headers` tuples (not merely an HTTP header — the server's
 * `RpcSerialization` reads the decoded request body, so the header must ride
 * inside the framed message).
 *
 * The Effect 3 event-sync-server answers a v3 phone's RPC failures with a
 * v3-shaped cause tree by default (`apps/event-sync-server/src/v3-compat-serialization.ts`);
 * a v4 client sends this marker to opt into the plain v4 failure envelope
 * (an array of reasons). Shared here so both the observer (client) and
 * event-sync-server (server) use one definition.
 */
export const RPC_PROTOCOL_HEADER = "x-routelab-rpc"

/** Value a v4 (Effect 4) client sends for {@link RPC_PROTOCOL_HEADER}. */
export const RPC_PROTOCOL_EFFECT4 = "effect4"

/**
 * Wire-format schema for LineageEventFilter.
 * Simplified for RPC serialization — the server reconstructs the typed filter.
 */
export const LineageEventFilterWireSchema = Schema.Struct({
	eventTag: Schema.Trimmed.check(Schema.isNonEmpty()),
	payloadPredicate: Schema.Unknown,
	tracesTo: Schema.Record(Schema.String, Schema.Array(EventIdSchema)),
}).annotate({
	identifier: "LineageEventFilterWire",
	title: "Lineage Event Filter (Wire Format)",
})

export const FetchByFilterResponseSchema = Schema.Struct({
	events: Schema.Array(FetchEventResponseSchema),
	totalCount: Schema.Number,
	nextCursor: Schema.optional(Schema.String),
	/**
	 * Everything this page's events collectively descend from, minus the page
	 * itself — the **ancestor closure of the result set**, deduplicated once.
	 *
	 * A property of the answer rather than of each event in it. Per-event
	 * closures said the same thing many times over: siblings under one survey
	 * share nearly every ancestor, so a page of 100 repeated the same ~30 ids a
	 * hundred times. One union costs the caller nothing extra — the server reads
	 * it off the rows it already fetched, in the same round trip.
	 *
	 * Deliberately NOT clamped. The events array is, and a silently truncated
	 * closure is exactly the failure mode that made `FetchByFilter`'s limit of
	 * 100 a lossy cap on a request for 200 routes — except here truncation would
	 * cost a missing ancestor rather than a missing route, which is a broken
	 * backlink instead of a short list. The caller bounds the request; the
	 * closure of a bounded page is bounded by DAG depth.
	 */
	ancestorIds: Schema.Array(EventIdSchema),
})

export class EventSyncRpcs extends RpcGroup.make(
	Rpc.make("SubmitBatch", {
		payload: {
			chains: Schema.Array(EventChainSchema),
			deviceId: Schema.Trimmed.check(Schema.isNonEmpty()),
			authzMetadata: Schema.optional(AuthzMetadataSchema),
			pendingEventCount: Schema.optional(Schema.Number),
			lastSyncedAt: Schema.optional(Schema.DateTimeUtcFromString),
		},
		success: SubmitBatchResponseSchema,
		error: Schema.Union([AuthorizationError, BatchTooLargeError]),
	}),

	Rpc.make("FetchEvent", {
		payload: { eventId: EventIdSchema },
		success: FetchEventResponseSchema,
		error: Schema.Union([EventNotFoundInRemoteError, PersistedStorageError]),
	}),

	Rpc.make("FetchByFilter", {
		payload: {
			filters: Schema.Array(LineageEventFilterWireSchema),
			limit: Schema.Number.pipe(
				Schema.decode({
					decode: SchemaGetter.transform((n: number) => Math.min(100, Math.max(1, n))),
					encode: SchemaGetter.passthrough(),
				})
			),
			cursor: Schema.optional(Schema.String),
		},
		success: FetchByFilterResponseSchema,
		error: PersistedStorageError,
	}),

	Rpc.make("IsProcessed", {
		payload: { chainId: Schema.String.check(Schema.isUUID()) },
		success: Schema.Struct({ processed: Schema.Boolean }),
	})
).middleware(SyncAuthMiddleware) {}
