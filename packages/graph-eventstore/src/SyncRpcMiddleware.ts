/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { RpcMiddleware } from "effect/rpc"
import { Context, Schema } from "effect"

// ─── CurrentUser ────────────────────────────────────────────────────────────

/** Authenticated user identity extracted from JWT */
export class CurrentUser extends Schema.Class<CurrentUser>("CurrentUser")({
	sub: Schema.String,
	email: Schema.optional(Schema.String),
}) {}

export class CurrentUserTag extends Context.Service<CurrentUserTag, CurrentUser>()(
	"@graph-eventstore/CurrentUser"
) {}

// ─── Auth Middleware ────────────────────────────────────────────────────────

/**
 * Auth rejection, as a TYPED failure rather than a defect.
 *
 * It used to die, which made a rejected or expired token indistinguishable
 * from an unreachable server once it reached the client. Those call for
 * opposite responses: unreachable is a state you wait out, denied is a state
 * you act on. A client that cannot tell them apart reports "working offline"
 * forever for a condition no amount of waiting fixes.
 *
 * Deliberately carries no detail about *why* — a caller that cannot present a
 * valid token learns nothing useful from the distinction between "malformed"
 * and "expired", and an unauthenticated peer should not be told which.
 */
export class SyncAuthDenied extends Schema.TaggedError<SyncAuthDenied>()("SyncAuthDenied", {}) {}

export class SyncAuthMiddleware extends RpcMiddleware.Service<
	SyncAuthMiddleware,
	{ provides: CurrentUserTag }
>()("@graph-eventstore/SyncAuthMiddleware", {
	error: SyncAuthDenied,
	requiredForClient: true,
}) {}
