/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import * as SqlClient from "effect/sql/SqlClient"
import {
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	HashMap,
	HashSet,
	Layer,
	Metric,
	Option,
	Ref,
	Schedule,
	Scope,
	Semaphore,
} from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

export interface LeaseSessionOptions {
	/** How often the session proves its keys are still granted. Default 10s. */
	readonly heartbeatInterval?: Duration.Input
	/** A heartbeat slower than this ends the generation. Default 5s. */
	readonly heartbeatTimeout?: Duration.Input
}

/** A granted key: `lost` resolves with a reason when the key is no longer held. */
export interface LeaseHandle {
	readonly key: string
	readonly lost: Effect.Effect<string>
	/** Unlocks the key (best effort; a dead generation has nothing to unlock). */
	readonly release: Effect.Effect<void>
}

export class LeaseSession extends Context.Service<
	LeaseSession,
	{
		/** One attempt: the handle when the key was granted, None when another session holds it. */
		readonly tryAcquire: (
			key: string
		) => Effect.Effect<Option.Option<LeaseHandle>, SqlError.SqlError>
		/** The keys this process holds. */
		readonly held: Effect.Effect<HashSet.HashSet<string>>
		/** Whether a generation (the reserved connection) is open. */
		readonly up: Effect.Effect<boolean>
	}
>()("graph-eventstore/LeaseSession") {}

export const sessionUpGauge = Metric.gauge("projector_lease_session_up", {
	description:
		"1 while the shared lease session (one reserved connection for every advisory lock) is open",
})

export const sessionKeysGauge = Metric.gauge("projector_lease_session_keys", {
	description: "Advisory locks the shared lease session holds",
})

interface Generation {
	readonly id: number
	readonly query: (
		text: string,
		params?: ReadonlyArray<unknown>
	) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError.SqlError>
	readonly scope: Scope.Closeable
	/** key → its holder's loss signal. */
	readonly holders: Ref.Ref<HashMap.HashMap<string, Deferred.Deferred<string>>>
	readonly ended: Deferred.Deferred<string>
}

export const make = (
	options?: LeaseSessionOptions
): Effect.Effect<
	Context.Service.Shape<typeof LeaseSession>,
	never,
	SqlClient.SqlClient | Scope.Scope
> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const heartbeatInterval = options?.heartbeatInterval ?? "10 seconds"
		const heartbeatTimeout = options?.heartbeatTimeout ?? "5 seconds"
		const current = yield* Ref.make(Option.none<Generation>())
		const opening = yield* Semaphore.make(1)
		const counter = yield* Ref.make(0)

		const publishKeys = Effect.flatMap(Ref.get(current), (gen) =>
			Option.match(gen, {
				onNone: () =>
					Effect.all([Metric.update(sessionKeysGauge, 0), Metric.update(sessionUpGauge, 0)]),
				onSome: (g) =>
					Effect.flatMap(Ref.get(g.holders), (holders) =>
						Effect.all([
							Metric.update(sessionKeysGauge, HashMap.size(holders)),
							Metric.update(sessionUpGauge, 1),
						])
					),
			})
		).pipe(Effect.asVoid)

		/** Ends a generation once: every holder loses, the locks are dropped, the connection goes back. */
		const end = (gen: Generation, reason: string) =>
			Effect.gen(function* () {
				const first = yield* Deferred.succeed(gen.ended, reason)
				if (!first) return
				yield* Ref.update(current, (c) =>
					Option.isSome(c) && c.value.id === gen.id ? Option.none() : c
				)
				const holders = yield* Ref.getAndSet(gen.holders, HashMap.empty())
				yield* Effect.forEach(HashMap.values(holders), (d) => Deferred.succeed(d, reason), {
					discard: true,
				})
				yield* Effect.logWarning(
					`Lease session ${gen.id} ended (${reason}); ${HashMap.size(holders)} lease(s) lost`
				)
				// The query interruptible inside this masked region, so the timeout can end it.
				yield* Effect.interruptible(gen.query(`SELECT pg_advisory_unlock_all()`)).pipe(
					Effect.timeout("5 seconds"),
					Effect.ignore
				)
				yield* Scope.close(gen.scope, Exit.void)
				yield* publishKeys
			}).pipe(Effect.uninterruptible)

		const heartbeatOf = (gen: Generation) =>
			Effect.gen(function* () {
				const holders = yield* Ref.get(gen.holders)
				const keys = Arr.fromIterable(HashMap.keys(holders))
				const rows = yield* gen.query(
					`SELECT k AS key FROM unnest($1::text[]) AS k
					 WHERE EXISTS (
						SELECT 1 FROM pg_locks l
						WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
						  AND l.objsubid = 1
						  AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(k, 0)
					 )`,
					[keys]
				)
				const granted = HashSet.fromIterable(Arr.map(rows, (r) => String(r["key"])))
				// Only keys present when the read began can be judged by it.
				const gone = Arr.filter(keys, (k) => !HashSet.has(granted, k))
				yield* Effect.forEach(
					gone,
					(key) =>
						Effect.flatMap(
							Ref.modify(gen.holders, (h) => [HashMap.get(h, key), HashMap.remove(h, key)]),
							(d) =>
								Option.match(d, {
									onNone: () => Effect.void,
									onSome: (deferred) =>
										Deferred.succeed(
											deferred,
											"lock no longer granted to the shared lease session"
										),
								})
						),
					{ discard: true }
				)
				yield* publishKeys
			}).pipe(
				Effect.timeoutOrElse({
					duration: heartbeatTimeout,
					orElse: () =>
						Effect.fail(
							`heartbeat exceeded ${Duration.format(Duration.fromInputUnsafe(heartbeatTimeout))}`
						),
				}),
				Effect.catchTag("SqlError", (e) => Effect.fail(`heartbeat failed: ${e.message}`)),
				Effect.repeat(Schedule.spaced(heartbeatInterval)),
				// Forked: `end` closes the scope this heartbeat fiber runs in, and a
				// fiber cannot await its own interruption.
				Effect.catch((reason) => Effect.forkDetach(end(gen, reason))),
				Effect.asVoid
			)

		const open = Effect.gen(function* () {
			const id = yield* Ref.updateAndGet(counter, (n) => n + 1)
			const scope = yield* Scope.make()
			const conn = yield* Scope.provide(sql.reserve, scope).pipe(
				Effect.tapError(() => Scope.close(scope, Exit.void))
			)
			const query = (text: string, params: ReadonlyArray<unknown> = []) =>
				conn.execute(text, params, undefined) as Effect.Effect<
					ReadonlyArray<Record<string, unknown>>,
					SqlError.SqlError
				>
			// The server only notices a vanished client through TCP keepalives
			// (default ~2h): shorten them so a dead holder's locks free in about a
			// minute.
			yield* query(
				`SELECT set_config('tcp_keepalives_idle', '30', false),
				        set_config('tcp_keepalives_interval', '10', false),
				        set_config('tcp_keepalives_count', '3', false)`
			).pipe(Effect.tapError(() => Scope.close(scope, Exit.void)))
			const gen: Generation = {
				id,
				query,
				scope,
				holders: yield* Ref.make(HashMap.empty<string, Deferred.Deferred<string>>()),
				ended: yield* Deferred.make<string>(),
			}
			// Interruptible: a fiber forked in a masked region inherits the mask,
			// and its scope's close would wait on it for ever.
			yield* Effect.forkIn(Effect.interruptible(heartbeatOf(gen)), scope)
			yield* Ref.set(current, Option.some(gen))
			yield* Effect.logInfo(
				`Lease session ${id} opened (one connection for every projector's lease)`
			)
			yield* publishKeys
			return gen
		})

		const generation = opening.withPermits(1)(
			Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, { onNone: () => open, onSome: Effect.succeed })
			)
		)

		const tryAcquire = (key: string) =>
			Effect.flatMap(generation, (gen) => Effect.uninterruptible(acquireOn(gen, key)))

		const acquireOn = (gen: Generation, key: string) =>
			Effect.gen(function* () {
				if (HashMap.has(yield* Ref.get(gen.holders), key)) return Option.none<LeaseHandle>()
				const lost = yield* Deferred.make<string>()
				const rows = yield* gen
					.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [key])
					.pipe(Effect.tapError((e) => end(gen, `acquire failed: ${e.message}`)))
				if (rows[0]?.["acquired"] !== true) return Option.none<LeaseHandle>()
				yield* Ref.update(gen.holders, HashMap.set(key, lost))
				yield* publishKeys
				const release = Effect.gen(function* () {
					const mine = yield* Ref.modify(gen.holders, (h) =>
						Option.match(HashMap.get(h, key), {
							onNone: () => [false, h] as const,
							onSome: (d) =>
								d === lost ? ([true, HashMap.remove(h, key)] as const) : ([false, h] as const),
						})
					)
					if (!mine) return
					yield* Effect.interruptible(
						gen.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [key])
					).pipe(Effect.timeout("5 seconds"), Effect.ignore)
					yield* publishKeys
				})
				return Option.some<LeaseHandle>({
					key,
					lost: Effect.raceFirst(Deferred.await(lost), Deferred.await(gen.ended)),
					release,
				})
			})

		yield* Effect.addFinalizer(() =>
			Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, {
					onNone: () => Effect.void,
					onSome: (g) => end(g, "process shutting down"),
				})
			)
		)

		return {
			tryAcquire,
			held: Effect.flatMap(Ref.get(current), (gen) =>
				Option.match(gen, {
					onNone: () => Effect.succeed(HashSet.empty<string>()),
					onSome: (g) =>
						Effect.map(Ref.get(g.holders), (h) => HashSet.fromIterable(HashMap.keys(h))),
				})
			),
			up: Effect.map(Ref.get(current), Option.isSome),
		}
	})

/** The shared session for the process; built once, closed with the layer's scope. */
export const layer = (
	options?: LeaseSessionOptions
): Layer.Layer<LeaseSession, never, SqlClient.SqlClient> =>
	Layer.effect(LeaseSession, make(options))
