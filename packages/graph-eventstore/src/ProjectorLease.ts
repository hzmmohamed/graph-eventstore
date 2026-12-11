/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Data, Duration, Effect, Option, Schedule } from "effect"
import type * as SqlError from "effect/sql/SqlError"
import type { Context } from "effect"

import { LeaseSession } from "./LeaseSession.js"

/**
 * The projector no longer owns its lease: the lock session died, the heartbeat
 * could not prove it alive, or a checkpoint write was fenced off because
 * another instance claimed a newer epoch.
 *
 * {@link runWhileLeased} treats this as "go back to standby", never as fatal.
 */
export class ProjectorLeaseLostError extends Data.TaggedError("ProjectorLeaseLostError")<{
	readonly leaseKey: string
	readonly reason: string
}> {}

const isLeaseLost = (e: unknown): e is ProjectorLeaseLostError =>
	e instanceof ProjectorLeaseLostError

export interface ProjectorLeaseOptions {
	/** How often a standby instance retries the lock. Default 5s. */
	readonly pollInterval?: Duration.Input
	/** How often the holder proves its lock session is alive. Default 10s. */
	readonly heartbeatInterval?: Duration.Input
	/** A heartbeat slower than this counts as a lost lease. Default 5s. */
	readonly heartbeatTimeout?: Duration.Input
	/** Runs when another instance holds the lease and this one stands by (the runner's page shows it). */
	readonly onStandby?: Effect.Effect<void>
}

/**
 * Runs `body` only while this process holds the Postgres session advisory
 * lock for `leaseKey`, so at most one instance runs a given projector at a
 * time (e.g. during a rolling restart, when old and new pods overlap).
 *
 * Election: `pg_try_advisory_lock` on a connection reserved from the pool for
 * the whole tenure. The lock belongs to that session, so a crashed or killed
 * holder releases it without cleanup: there is no lock row that can outlive
 * its owner. The lock must be taken against the database the projector
 * writes to, directly or through PgBouncer in SESSION mode only; transaction
 * mode hands the session to other clients and the lock means nothing.
 *
 * Liveness: a heartbeat checks, on the lock session itself, that the lock is
 * still granted. If it fails or stalls, `body` is interrupted and this fails
 * with {@link ProjectorLeaseLostError}.
 *
 * The lock alone is not a safety guarantee: if the holder's lock session
 * dies while the process lives, Postgres frees the lock and a new holder may
 * start before the old one notices. Callers must also fence their writes
 * (the relational projectors do it with an epoch on their checkpoint row).
 */
export const withProjectorLease = <A, E, R>(
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | ProjectorLeaseLostError | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.flatMap(Effect.serviceOption(LeaseSession), (session) =>
		Option.isSome(session)
			? withSharedLease(session.value, leaseKey, body, options)
			: withOwnLeaseConnection(leaseKey, body, options)
	)

/**
 * The lease on the process's shared session (`LeaseSession.ts`, shared feed
 * plan §2.2): the same election, standby and loss semantics, with the lock on
 * the one session every projector shares and the session's heartbeat.
 */
const withSharedLease = <A, E, R>(
	session: Context.Service.Shape<typeof LeaseSession>,
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | ProjectorLeaseLostError | SqlError.SqlError, R> =>
	Effect.scoped(
		Effect.gen(function* () {
			const pollInterval = options?.pollInterval ?? "5 seconds"
			// One attempt; a granted lock's release is registered in the same
			// uninterruptible region, so it is never orphaned.
			const tryAcquire = Effect.uninterruptible(
				session.tryAcquire(leaseKey).pipe(
					Effect.tap(
						Option.match({
							onNone: () => Effect.void,
							onSome: (handle) => Effect.addFinalizer(() => handle.release),
						})
					)
				)
			)
			const first = yield* tryAcquire
			const handle = Option.isSome(first)
				? first.value
				: yield* Effect.gen(function* () {
						yield* Effect.logInfo(`Lease ${leaseKey} is held by another instance; standing by`)
						if (options?.onStandby !== undefined) yield* options.onStandby
						return yield* tryAcquire.pipe(
							Effect.delay(pollInterval),
							Effect.repeat({ until: Option.isSome }),
							Effect.flatMap(
								Option.match({
									onNone: () =>
										Effect.die(new Error(`lease ${leaseKey}: repeat ended without the lock`)),
									onSome: Effect.succeed,
								})
							)
						)
					})
			yield* Effect.logInfo(`Lease ${leaseKey} acquired (shared lease session)`)
			const lost = Effect.flatMap(handle.lost, (reason) =>
				Effect.fail(new ProjectorLeaseLostError({ leaseKey, reason }))
			)
			return yield* Effect.raceFirst(body, lost)
		})
	).pipe(Effect.annotateLogs("lease.key", leaseKey))

const withOwnLeaseConnection = <A, E, R>(
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | ProjectorLeaseLostError | SqlError.SqlError, R | SqlClient.SqlClient> =>
	Effect.scoped(
		Effect.gen(function* () {
			const pollInterval = options?.pollInterval ?? "5 seconds"
			const heartbeatInterval = options?.heartbeatInterval ?? "10 seconds"
			const heartbeatTimeout = options?.heartbeatTimeout ?? "5 seconds"

			const sql = yield* SqlClient.SqlClient
			const conn = yield* sql.reserve
			const query = (text: string, params: ReadonlyArray<unknown> = []) =>
				conn.execute(text, params, undefined)

			// The server only notices a vanished client (node loss, partition)
			// through TCP keepalives, and the default is ~2h. Shorten it on the
			// lock session so a dead holder's lock frees in about a minute.
			yield* query(
				`SELECT set_config('tcp_keepalives_idle', '30', false),
				        set_config('tcp_keepalives_interval', '10', false),
				        set_config('tcp_keepalives_count', '3', false)`
			)

			const unlock = query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [leaseKey]).pipe(
				Effect.timeout("5 seconds"),
				Effect.ignore
			)

			// One attempt; on success the unlock finalizer is registered in the
			// same uninterruptible region, so a granted lock is never orphaned.
			// Only the query is masked: the sleep between attempts stays
			// interruptible so a standby shuts down promptly.
			const tryAcquire = Effect.uninterruptible(
				query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [leaseKey]).pipe(
					Effect.map((rows) => rows[0]?.acquired === true),
					Effect.tap((acquired) => (acquired ? Effect.addFinalizer(() => unlock) : Effect.void))
				)
			)

			const acquiredFirstTry = yield* tryAcquire
			if (!acquiredFirstTry) {
				yield* Effect.logInfo(`Lease ${leaseKey} is held by another instance; standing by`)
				if (options?.onStandby !== undefined) yield* options.onStandby
				yield* tryAcquire.pipe(
					Effect.repeat({
						schedule: Schedule.spaced(pollInterval),
						until: (acquired) => acquired,
					})
				)
			}
			yield* Effect.logInfo(`Lease ${leaseKey} acquired`)

			const lost = (reason: string) => new ProjectorLeaseLostError({ leaseKey, reason })

			const heartbeat = query(
				`SELECT EXISTS (
					SELECT 1 FROM pg_locks
					WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
				) AS held`
			).pipe(
				Effect.mapError((e) => lost(`heartbeat failed: ${e.message}`)),
				Effect.timeoutOrElse({
					duration: heartbeatTimeout,
					orElse: () =>
						Effect.fail(
							lost(
								`heartbeat exceeded ${Duration.format(Duration.fromInputUnsafe(heartbeatTimeout))}`
							)
						),
				}),
				Effect.filterOrFail(
					(rows) => rows[0]?.held === true,
					() => lost("lock no longer granted to this session")
				),
				Effect.repeat(Schedule.spaced(heartbeatInterval)),
				Effect.andThen(Effect.never)
			)

			return yield* Effect.raceFirst(body, heartbeat)
		})
	).pipe(Effect.annotateLogs("lease.key", leaseKey))

/**
 * {@link withProjectorLease}, looping: whenever the lease is lost (lock
 * session gone, heartbeat failed, or a fenced write), wait and stand by for
 * it again. Any other failure of `body` propagates.
 */
export const runWhileLeased = <A, E, R>(
	leaseKey: string,
	body: Effect.Effect<A, E, R>,
	options?: ProjectorLeaseOptions
): Effect.Effect<A, E | ProjectorLeaseLostError | SqlError.SqlError, R | SqlClient.SqlClient> =>
	withProjectorLease(leaseKey, body, options).pipe(
		Effect.tapError((e) =>
			isLeaseLost(e)
				? Effect.logWarning(`Lease ${e.leaseKey} lost (${e.reason}); returning to standby`)
				: Effect.void
		),
		Effect.retry({
			while: isLeaseLost,
			schedule: Schedule.spaced(options?.pollInterval ?? "5 seconds"),
		})
	)
