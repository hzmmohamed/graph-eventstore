/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Array as Arr, Cause, Duration, Effect, Option, pipe, Predicate, Schedule } from "effect"

/**
 * Postgres SQLSTATEs that say "try again": nothing is wrong with the work
 * itself, it lost a race or the connection went away.
 *
 * - 40P01 deadlock_detected, 40001 serialization_failure: the transaction was
 *   chosen as the victim; rerunning it is the documented remedy.
 * - 55P03 lock_not_available: a `lock_timeout` (or NOWAIT) gave up waiting.
 * - 57P01/57P02/57P03: the server is shutting down, crashed or still starting.
 * - 53300 too_many_connections.
 * - Class 08 (connection exception) is matched by prefix, see below.
 */
const TRANSIENT_SQLSTATES: ReadonlySet<string> = new Set([
	"40P01",
	"40001",
	"55P03",
	"57P01",
	"57P02",
	"57P03",
	"53300",
])

/** Node socket errors: the connection to the database was lost or refused. */
const TRANSIENT_NODE_CODES: ReadonlySet<string> = new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"ECONNABORTED",
	"ETIMEDOUT",
	"EPIPE",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
])

/**
 * node-postgres reports a dropped or never-established connection as a plain
 * Error without a code; these are its messages (and the pool's).
 */
const TRANSIENT_MESSAGES: ReadonlyArray<RegExp> = [
	/Connection terminated/i,
	/timeout exceeded when trying to connect/i,
	/Client has encountered a connection error/i,
	/Connection ended unexpectedly/i,
]

const MAX_CAUSE_DEPTH = 8

const codeIsTransient = (code: string): boolean =>
	TRANSIENT_SQLSTATES.has(code) ||
	TRANSIENT_NODE_CODES.has(code) ||
	// Class 08: connection_exception and its subclasses (08000, 08003, 08006, …)
	(code.length === 5 && code.startsWith("08"))

const ownIsTransient = (u: object): boolean =>
	pipe(
		Option.fromNullishOr((u as { code?: unknown }).code),
		Option.filter(Predicate.isString),
		Option.exists(codeIsTransient)
	) ||
	pipe(
		Option.fromNullishOr((u as { message?: unknown }).message),
		Option.filter(Predicate.isString),
		Option.exists((message) => TRANSIENT_MESSAGES.some((re) => re.test(message)))
	)

/**
 * Whether an error (a SqlError, a driver error, or anything wrapping one
 * through `cause` chains, such as a PersistedStorageError) is transient: a
 * deadlock, serialization failure, lock timeout or lost connection. Running
 * the same work again later is expected to succeed.
 */
export const isTransientError = (u: unknown, depth = 0): boolean =>
	depth <= MAX_CAUSE_DEPTH &&
	Predicate.isObject(u) &&
	(ownIsTransient(u) ||
		isTransientError((u as { cause?: unknown }).cause, depth + 1) ||
		// AggregateError (e.g. a connect attempt to several addresses)
		pipe(
			Option.fromNullishOr((u as { errors?: unknown }).errors),
			Option.filter(Array.isArray),
			Option.exists((errors) => errors.some((e) => isTransientError(e, depth + 1)))
		))

/**
 * Whether a Cause is worth retrying: it is not an interruption, and one of its
 * failures or defects is transient (see {@link isTransientError}).
 */
export const isTransientCause = (cause: Cause.Cause<unknown>): boolean =>
	!Cause.hasInterruptsOnly(cause) && Arr.some(failuresAndDefects(cause), (e) => isTransientError(e))

/** The typed failures and defects of a cause, in reason order (flat v4 Cause). */
const failuresAndDefects = (cause: Cause.Cause<unknown>): ReadonlyArray<unknown> =>
	Arr.getSomes(
		Arr.map(cause.reasons, (reason) =>
			Cause.isFailReason(reason)
				? Option.some(reason.error)
				: Cause.isDieReason(reason)
					? Option.some(reason.defect)
					: Option.none()
		)
	)

/**
 * The SQLSTATE or error code that made a cause transient, for log lines
 * ("deadlock 40P01"). None when no failure carries a code.
 */
export const transientCode = (cause: Cause.Cause<unknown>): Option.Option<string> => {
	const codeOf = (u: unknown, depth: number): Option.Option<string> =>
		depth > MAX_CAUSE_DEPTH || !Predicate.isObject(u)
			? Option.none()
			: pipe(
					Option.fromNullishOr((u as { code?: unknown }).code),
					Option.filter(Predicate.isString),
					Option.filter(codeIsTransient),
					Option.orElse(() => codeOf((u as { cause?: unknown }).cause, depth + 1))
				)
	return Arr.findFirst(failuresAndDefects(cause), (e) => codeOf(e, 0))
}

/**
 * Default backoff for transient failures: exponential from 1s, capped at 60s,
 * jittered; forgets past failures after 10 minutes without one, so a
 * deadlock days later starts again at 1s.
 */
export const transientRetrySchedule: Schedule.Schedule<unknown, unknown> = Schedule.min([
	Schedule.exponential("1 second"),
	Schedule.spaced("60 seconds"),
]).pipe(Schedule.jittered, resetAfter(Duration.minutes(10)))

/**
 * v3's `Schedule.resetAfter`: the schedule starts over when more than
 * `duration` has passed since its previous recurrence. v4 has no built-in
 * (checked again in 4.2.1); a fresh step is acquired from the inner schedule
 * when the gap is exceeded.
 */
function resetAfter(duration: Duration.Input) {
	const resetMs = Duration.toMillis(duration)
	return <Output, Input, Error, Env>(
		self: Schedule.Schedule<Output, Input, Error, Env>
	): Schedule.Schedule<Output, Input, Error, Env> =>
		Schedule.fromStep(
			Effect.map(Schedule.toStep(self), (first) => {
				let step = first
				let lastAt: number | undefined
				return (now: number, input: Input) => {
					const stale = lastAt !== undefined && now - lastAt > resetMs
					lastAt = now
					return stale
						? Effect.flatMap(Schedule.toStep(self), (fresh) => {
								step = fresh
								return step(now, input)
							})
						: step(now, input)
				}
			})
		)
}

export interface RetryTransientOptions {
	/** Names the work in log lines, e.g. "Projector Network Model Projector". */
	readonly label: string
	/** Backoff between attempts. Default {@link transientRetrySchedule}. */
	readonly schedule?: Schedule.Schedule<unknown, unknown>
}

/**
 * Retries `effect` for as long as it fails transiently (failure or defect,
 * see {@link isTransientCause}), with backoff, logging each retry. Any other
 * failure propagates unchanged on the first occurrence, logged as
 * terminating: retrying a deterministic error (a constraint violation, a
 * handler bug) would only repeat it.
 */
export const retryTransient =
	(options: RetryTransientOptions) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		effect.pipe(
			Effect.sandbox,
			Effect.tapError((cause) =>
				isTransientCause(cause)
					? Effect.logWarning(
							`${options.label}: transient database error${pipe(
								transientCode(cause),
								Option.match({ onNone: () => "", onSome: (code) => ` (${code})` })
							)}; will retry with backoff`,
							cause
						)
					: Cause.hasInterruptsOnly(cause)
						? Effect.void
						: Effect.logError(
								`${options.label}: non-transient error; terminating (not retried)`,
								cause
							)
			),
			Effect.retry({
				schedule: options.schedule ?? transientRetrySchedule,
				while: isTransientCause,
			}),
			Effect.catch((cause) => Effect.failCause(cause))
		)

// ============================================================================
// Lost races between transactions: bounded retries at a transaction boundary
// ============================================================================

/**
 * A transaction that lost a race with another: Postgres chose it as a
 * deadlock's victim (40P01) or could not serialize it (40001). Rerunning the
 * whole transaction is the documented remedy, and is safe wherever the
 * transaction is idempotent (a projector step: its handlers are idempotent
 * and order-insensitive, and its checkpoint only moves forward).
 */
const CONFLICT_SQLSTATES: ReadonlySet<string> = new Set(["40P01", "40001"])

/** `effect/sql`'s classified reasons for the same SQLSTATEs (`SqlError.reason._tag`). */
const CONFLICT_REASONS: ReadonlySet<string> = new Set(["DeadlockError", "SerializationError"])

/** A `lock_timeout` (or NOWAIT) gave up waiting for a lock: 55P03, `LockTimeoutError`. */
const LOCK_TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(["55P03"])
const LOCK_TIMEOUT_REASONS: ReadonlySet<string> = new Set(["LockTimeoutError"])

const ownMatches =
	(codes: ReadonlySet<string>, reasons: ReadonlySet<string>) =>
	(u: object): boolean =>
		pipe(
			Option.fromNullishOr((u as { code?: unknown }).code),
			Option.filter(Predicate.isString),
			Option.exists((code) => codes.has(code))
		) ||
		pipe(
			Option.fromNullishOr((u as { reason?: unknown }).reason),
			Option.filter(Predicate.isObject),
			Option.flatMap((reason) => Option.fromNullishOr((reason as { _tag?: unknown })._tag)),
			Option.filter(Predicate.isString),
			Option.exists((tag) => reasons.has(tag))
		)

const alongChain =
	(own: (u: object) => boolean) =>
	(u: unknown): boolean => {
		const go = (link: unknown, depth: number): boolean =>
			depth <= MAX_CAUSE_DEPTH &&
			Predicate.isObject(link) &&
			(own(link) || go((link as { cause?: unknown }).cause, depth + 1))
		return go(u, 0)
	}

/**
 * Whether an error is a lost race between transactions (a deadlock or a
 * serialization failure: {@link CONFLICT_SQLSTATES}), anywhere along its
 * `cause` chain (a `StepFailed` > `ApplyFailed` > `SqlError` > `DeadlockError`
 * > the driver's error). Narrower than {@link isTransientError}: a lost
 * connection or a lock timeout is not a conflict.
 */
export const isConflictError: (u: unknown) => boolean = alongChain(
	ownMatches(CONFLICT_SQLSTATES, CONFLICT_REASONS)
)

/** Whether an error is a `lock_timeout` giving up (55P03), anywhere along its `cause` chain. */
export const isLockTimeoutError: (u: unknown) => boolean = alongChain(
	ownMatches(LOCK_TIMEOUT_SQLSTATES, LOCK_TIMEOUT_REASONS)
)

/**
 * The bounded backoff of a conflict retry: 250 ms doubling, jittered, at most
 * 4 retries (5 attempts, about 4 s of waiting in all). A deadlock that
 * recurs that often is not a race any more; the failure is the caller's.
 */
export const conflictRetrySchedule: Schedule.Schedule<unknown, unknown> = Schedule.exponential(
	"250 millis"
).pipe(Schedule.jittered, Schedule.upTo({ times: 4 }))

export interface RetryConflictsOptions {
	/** Names the work in the retry's log line, e.g. "projector step". */
	readonly label: string
	/** Backoff between attempts. Default {@link conflictRetrySchedule}. */
	readonly schedule?: Schedule.Schedule<unknown, unknown>
	/**
	 * Also rerun on a `lock_timeout` (55P03): for DDL run under one, which
	 * gives up rather than queue every reader of its table behind it.
	 */
	readonly lockTimeouts?: boolean
}

/** Whether {@link retryConflicts} with `options` reruns after `error`. */
export const isRetriedConflict =
	(options: Pick<RetryConflictsOptions, "lockTimeouts">) =>
	(error: unknown): boolean =>
		isConflictError(error) || (options.lockTimeouts === true && isLockTimeoutError(error))

/**
 * Reruns `effect` (one whole transaction, or an idempotent statement: the
 * retry must be at its boundary, never inside a transaction) when it fails
 * as a lost race ({@link isConflictError}; with `lockTimeouts`, also
 * {@link isLockTimeoutError}), a bounded number of times with backoff,
 * logging each retry at WARN with the SQLSTATE. Any other failure, and the
 * last conflict, propagate unchanged. Defects and interruptions are never
 * retried.
 */
export const retryConflicts =
	(options: RetryConflictsOptions) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
		const retried = isRetriedConflict(options)
		return effect.pipe(
			Effect.tapError((error) =>
				retried(error)
					? Effect.logWarning(`${options.label}: lost a lock conflict; retrying`).pipe(
							Effect.annotateLogs({
								pg_code: Option.getOrElse(transientCode(Cause.fail(error)), () => "unknown"),
							})
						)
					: Effect.void
			),
			Effect.retry({ schedule: options.schedule ?? conflictRetrySchedule, while: retried })
		)
	}
