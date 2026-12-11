/**
 * Live delivery machinery for the Postgres store (internal).
 *
 * Live subscriptions are driven by SEQUENCE, never by notification payloads:
 * every subscription reads "everything after my high-water mark, up to the safe
 * frontier". NOTIFY only wakes the frontier tracker early; a periodic tick and a
 * rescan after every LISTEN (re)connect make a lost notification cost latency,
 * never an event.
 *
 * The SAFE FRONTIER is the highest sequence number S such that every number at
 * or below S is resolved: its row is committed and visible, or it will never
 * appear (rolled back, or burned by `INSERT … ON CONFLICT DO NOTHING`). Identity
 * values are handed out at insert time but become visible at commit, so a row
 * above a missing number may be visible while the missing one is still in
 * flight. The tracker advances through contiguous numbers freely; at a gap it
 * waits until no transaction that could hold the missing number is still open.
 *
 * Why that wait is sound: a missing number g sits below a visible M, so g was
 * allocated before M, and M committed before the scan that saw it. Any
 * transaction that inserted into the table holds RowExclusiveLock on it from
 * before its first allocation until it ends (and releases it only after its
 * commit is visible). So the set H of RowExclusiveLock holders read AFTER that
 * scan contains g's writer if it is still open; once every member of H has
 * ended, g is resolved, and any later snapshot shows it if it committed. In the
 * common case H is empty (a burned or rolled-back number, no writer in flight)
 * and the gap is skipped on the spot. A gap timeout is the last-resort backstop
 * for a holder that never ends.
 *
 * @internal
 */
import {
	Cause,
	Data,
	Deferred,
	Duration,
	Effect,
	Exit,
	HashSet,
	Option,
	Queue,
	Redacted,
	Ref,
	Schedule,
	Semaphore,
	SubscriptionRef,
} from "effect"
import * as Arr from "effect/Array"
import * as Clock from "effect/Clock"
import * as Pg from "pg"
import type * as SqlError from "effect/sql/SqlError"
import type { PgClient } from "@effect/sql-pg"

// ============================================================================
// Safe frontier
// ============================================================================

/** A gap the frontier is waiting on. */
export interface PendingGap {
	/** A visible number above the gap(s); everything at or below it resolves together. */
	readonly upTo: number
	/** Open writers (virtual transaction ids) when the gap was first seen. */
	readonly holders: HashSet.HashSet<string>
	/** When the gap was first seen (ms). */
	readonly since: number
}

export interface FrontierState {
	readonly frontier: number
	readonly pending: Option.Option<PendingGap>
}

/** What the watchdog reads. */
export interface FrontierView {
	readonly frontier: number
	/** When the frontier last moved (ms). */
	readonly advancedAt: number
	readonly pending: Option.Option<PendingGap>
}

export interface LiveFrontier {
	/** The safe frontier; changes only when it advances. */
	readonly frontier: SubscriptionRef.SubscriptionRef<number>
	readonly view: Ref.Ref<FrontierView>
	/** Ask for a scan now (NOTIFY, reconnect). Coalesces. */
	readonly wake: Effect.Effect<void>
	/** Scan now and return the up-to-date frontier. */
	readonly refresh: Effect.Effect<number, SqlError.SqlError>
	/** The tracker loop; fork it. Never fails, never ends. */
	readonly run: Effect.Effect<never>
}

/**
 * The end of the contiguous run that starts right after `frontier`.
 * `seqs` ascends.
 */
export const contiguousEnd = (frontier: number, seqs: ReadonlyArray<number>): number =>
	Arr.reduce(seqs, { end: frontier, open: true }, (acc, seq) =>
		!acc.open || seq <= acc.end
			? acc
			: seq === acc.end + 1
				? { end: seq, open: true }
				: { end: acc.end, open: false }
	).end

const disjoint = (a: HashSet.HashSet<string>, b: HashSet.HashSet<string>) =>
	HashSet.size(HashSet.intersection(a, b)) === 0

export const makeLiveFrontier = (options: {
	readonly sql: PgClient.PgClient
	readonly table: string
	readonly pollInterval: Duration.Duration
	readonly gapTimeout: Duration.Duration
	readonly scanLimit?: number
}): Effect.Effect<LiveFrontier, SqlError.SqlError> =>
	Effect.gen(function* () {
		const { sql, table } = options
		const scanLimit = options.scanLimit ?? 5_000
		const gapTimeoutMs = Duration.toMillis(options.gapTimeout)

		const maxSequence = sql<{ max_seq: string | number }>`
			SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM ${sql(table)}
		`.withoutTransform.pipe(Effect.map((rows) => Number(rows[0]?.max_seq ?? 0)))

		// Index-only on the sequence_number index.
		const scan = (after: number) =>
			sql<{ sequence_number: string | number }>`
				SELECT sequence_number FROM ${sql(table)}
				WHERE sequence_number > ${after}
				ORDER BY sequence_number ASC
				LIMIT ${scanLimit}
			`.withoutTransform.pipe(Effect.map((rows) => rows.map((r) => Number(r.sequence_number))))

		// Every other open transaction that has written (or is about to write)
		// to the table. pg_locks includes fast-path locks and prepared
		// transactions (pid NULL), and is readable by every role.
		const holders = sql<{ vxid: string }>`
			SELECT DISTINCT virtualtransaction AS vxid FROM pg_locks
			WHERE locktype = 'relation'
			  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
			  AND relation = to_regclass(quote_ident(${table}))
			  AND mode = 'RowExclusiveLock'
			  AND pid IS DISTINCT FROM pg_backend_pid()
		`.withoutTransform.pipe(Effect.map((rows) => HashSet.fromIterable(rows.map((r) => r.vxid))))

		// Resolve a gap seen earlier: wait for its holders to finish.
		const resolvePending = (state: FrontierState, now: number) =>
			Option.match(state.pending, {
				onNone: () => Effect.succeed(state),
				onSome: (gap) =>
					Effect.flatMap(holders, (current) =>
						disjoint(current, gap.holders)
							? Effect.succeed<FrontierState>({
									frontier: Math.max(state.frontier, gap.upTo),
									pending: Option.none(),
								})
							: now - gap.since >= gapTimeoutMs
								? Effect.logWarning(
										`eventstore live: skipping sequence gap(s) in ${table} after ${gapTimeoutMs}ms while writers that may hold them are still open`,
										{
											frontier: state.frontier,
											upTo: gap.upTo,
											openWriters: Arr.fromIterable(HashSet.intersection(current, gap.holders)),
										}
									).pipe(
										Effect.as<FrontierState>({
											frontier: Math.max(state.frontier, gap.upTo),
											pending: Option.none(),
										})
									)
								: Effect.succeed(state)
					),
			})

		const step = (state: FrontierState) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const resolved = yield* resolvePending(state, now)
				const seqs = yield* scan(resolved.frontier)
				const end = contiguousEnd(resolved.frontier, seqs)
				const top = Option.getOrElse(Arr.last(seqs), () => resolved.frontier)
				// A gap that filled in (or that we walked past) is no longer pending.
				const pending = Option.filter(resolved.pending, (gap) => gap.upTo > end)
				const next: FrontierState =
					top > end && Option.isNone(pending)
						? yield* Effect.map(holders, (open) =>
								HashSet.size(open) === 0
									? // Nobody who could hold a missing number is still open.
										{ frontier: top, pending: Option.none() }
									: {
											frontier: end,
											pending: Option.some({
												upTo: top,
												holders: open,
												since: now,
											}),
										}
							)
						: { frontier: end, pending }
				return {
					state: next,
					more: seqs.length === scanLimit && next.frontier === top,
				}
			})

		const drive = (state: FrontierState): Effect.Effect<FrontierState, SqlError.SqlError> =>
			Effect.flatMap(step(state), (round) =>
				round.more ? drive(round.state) : Effect.succeed(round.state)
			)

		// Initial frontier: the current maximum, once every writer open right now
		// has finished (bounded by the gap timeout).
		const initialFrontier = Effect.gen(function* () {
			const top = yield* maxSequence
			const open = yield* holders
			const awaitOpen: Effect.Effect<HashSet.HashSet<string>, SqlError.SqlError> = holders.pipe(
				Effect.repeat(
					Schedule.spaced("50 millis").pipe(
						Schedule.setInputType<HashSet.HashSet<string>>(),
						Schedule.upTo({ duration: options.gapTimeout }),
						Schedule.while(({ input }) => !disjoint(input, open)),
						Schedule.passthrough
					)
				)
			)
			let last = open
			if (HashSet.size(open) !== 0) last = yield* awaitOpen
			yield* Effect.when(
				Effect.logWarning(
					`eventstore live: starting the frontier for ${table} at ${top} with writers still open after ${gapTimeoutMs}ms`
				),
				Effect.sync(() => !disjoint(last, open))
			)
			return top
		})

		const start = yield* initialFrontier
		const now = yield* Clock.currentTimeMillis
		const frontier = yield* SubscriptionRef.make(start)
		const view = yield* Ref.make<FrontierView>({
			frontier: start,
			advancedAt: now,
			pending: Option.none(),
		})
		const wakeQueue = yield* Queue.sliding<void>(1)

		const publish = (state: FrontierState) =>
			Effect.gen(function* () {
				const at = yield* Clock.currentTimeMillis
				const previous = yield* Ref.get(view)
				const advanced = state.frontier > previous.frontier
				yield* Ref.set(view, {
					frontier: Math.max(previous.frontier, state.frontier),
					advancedAt: advanced ? at : previous.advancedAt,
					pending: state.pending,
				})
				yield* Effect.when(
					SubscriptionRef.set(frontier, state.frontier),
					Effect.sync(() => advanced)
				)
			})

		// One scan at a time: the loop and on-demand refreshes share the state.
		const state = yield* Ref.make<FrontierState>({
			frontier: start,
			pending: Option.none(),
		})
		const lock = yield* Semaphore.make(1)
		const refresh = lock.withPermits(1)(
			Ref.get(state).pipe(
				Effect.flatMap(drive),
				Effect.tap((next) => Ref.set(state, next)),
				Effect.tap(publish),
				Effect.map((next) => next.frontier)
			)
		)

		const tick = Queue.take(wakeQueue).pipe(
			Effect.timeoutOption(options.pollInterval),
			Effect.andThen(refresh),
			// Interruption is not a failed scan: it is the store closing. Swallowing
			// it kept this forever-loop alive after its scope closed, so a CLI
			// command that had finished never exited (legacy import, 2026-11-01).
			Effect.catchCause((cause) =>
				Cause.hasInterrupts(cause)
					? Effect.interrupt
					: Effect.logWarning(
							`eventstore live: frontier scan of ${table} failed; retrying on the next tick`,
							cause
						)
			)
		)

		return {
			frontier,
			view,
			wake: Queue.offer(wakeQueue, undefined).pipe(Effect.asVoid),
			refresh,
			run: Effect.forever(tick),
		}
	})

// ============================================================================
// Stall watchdog
// ============================================================================

export interface HighWaterMark {
	readonly seq: number
	/** When `seq` last moved (ms). */
	readonly at: number
}

/**
 * Warn (never restart) when a subscription stops advancing while the store
 * has moved on: the frontier stuck at a gap, or the subscription stuck behind
 * the frontier. At most one warning per `stallAfter`.
 */
export const watchSubscription = (options: {
	readonly subscription: string
	readonly table: string
	readonly hwm: Ref.Ref<HighWaterMark>
	readonly view: Ref.Ref<FrontierView>
	readonly globalMax: Effect.Effect<number, unknown>
	readonly stallAfter: Duration.Duration
}): Effect.Effect<never> => {
	const stallMs = Duration.toMillis(options.stallAfter)
	const check = (lastWarnAt: number) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const hwm = yield* Ref.get(options.hwm)
			const view = yield* Ref.get(options.view)
			const frontierStale = now - view.advancedAt > stallMs
			const hwmStale = now - hwm.at > stallMs
			if (!(frontierStale || hwmStale) || now - lastWarnAt < stallMs) {
				return lastWarnAt
			}
			const globalMax = yield* options.globalMax
			// The frontier stuck below committed rows (a gap that won't resolve),
			// or this subscription not pulling while the frontier is ahead.
			const frontierStalled = frontierStale && globalMax > view.frontier
			const subscriptionStalled = hwmStale && view.frontier > hwm.seq
			if (!(frontierStalled || subscriptionStalled)) return lastWarnAt
			yield* Effect.logWarning(
				frontierStalled
					? `eventstore live: subscription ${options.subscription} on ${options.table} stalled: the safe frontier has not advanced for ${Math.round((now - view.advancedAt) / 1000)}s while the store has moved on`
					: `eventstore live: subscription ${options.subscription} on ${options.table} stalled behind the safe frontier: not pulled for ${Math.round((now - hwm.at) / 1000)}s`,
				{
					subscription: options.subscription,
					hwm: hwm.seq,
					frontier: view.frontier,
					globalMax,
					pendingGap: Option.getOrUndefined(
						Option.map(view.pending, (gap) => ({
							upTo: gap.upTo,
							openWriters: HashSet.size(gap.holders),
							waitingMs: now - gap.since,
						}))
					),
				}
			)
			return now
		}).pipe(
			// A failed check is skipped; an interruption ends the watchdog (see the frontier loop).
			Effect.catchCause((cause) =>
				Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(lastWarnAt)
			)
		)

	const every = Duration.millis(Math.max(1_000, Math.floor(stallMs / 4)))
	const loop = (lastWarnAt: number): Effect.Effect<never> =>
		Effect.sleep(every).pipe(Effect.andThen(check(lastWarnAt)), Effect.flatMap(loop))
	return loop(0)
}

// ============================================================================
// LISTEN connection
// ============================================================================

export class ListenConnectionError extends Data.TaggedError("ListenConnectionError")<{
	readonly reason: string
	readonly cause?: unknown
}> {}

/**
 * A dedicated LISTEN connection, built from the PgClient's own config. It is
 * owned here (not via `PgClient.listen`) so that a broken socket surfaces as
 * an error instead of silence, and so closing it never waits on an UNLISTEN
 * over a dead socket: ending the session drops its LISTEN server-side.
 */
const clientConfig = (
	config: PgClient.PgClientConfig
): Effect.Effect<Pg.ClientConfig, ListenConnectionError> =>
	Effect.gen(function* () {
		// v4 may hand the password as an effect (rotating credentials).
		const password = Effect.isEffect(config.password)
			? Redacted.value(yield* config.password)
			: config.password
				? Redacted.value(config.password)
				: undefined
		return {
			connectionString: config.url ? Redacted.value(config.url) : undefined,
			user: config.username,
			host: config.host,
			database: config.database,
			password,
			ssl: config.ssl,
			port: config.port,
			...(config.stream ? { stream: config.stream as Pg.ClientConfig["stream"] } : {}),
			connectionTimeoutMillis: Duration.toMillis(config.connectTimeout ?? "10 seconds"),
			application_name: `${config.applicationName ?? "@effect/sql-pg"}:listen`,
			keepAlive: true,
		}
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.fail(new ListenConnectionError({ reason: "password lookup failed", cause }))
		)
	)

const destroySocket = (client: Pg.Client) =>
	Effect.sync(() => {
		const socket = (
			client as unknown as {
				readonly connection?: { readonly stream?: { destroy?: () => void } }
			}
		).connection?.stream
		socket?.destroy?.()
	})

/**
 * One LISTEN session. Fails when the connection breaks or stops answering
 * pings; succeeds after `cycleInterval`. `onListening` runs once LISTEN is
 * active, so the caller can rescan whatever this session did not hear.
 */
export const runListenSession = (options: {
	readonly config: PgClient.PgClientConfig
	readonly channel: string
	readonly cycleInterval: Duration.Duration
	readonly pingInterval: Duration.Duration
	readonly pingTimeout: Duration.Duration
	readonly onNotification: (payload: string) => Effect.Effect<void>
	readonly onListening: Effect.Effect<void>
}): Effect.Effect<void, ListenConnectionError> =>
	Effect.scoped(
		Effect.gen(function* () {
			const failed = yield* Deferred.make<never, ListenConnectionError>()
			const notifications = yield* Queue.unbounded<string>()

			const pgConfig = yield* clientConfig(options.config)
			const client = yield* Effect.acquireRelease(
				Effect.tryPromise({
					try: async () => {
						const c = new Pg.Client(pgConfig)
						// Never unhandled: an 'error' with no listener crashes the process.
						c.on("error", () => {})
						await c.connect()
						return c
					},
					catch: (cause) => new ListenConnectionError({ reason: "connect failed", cause }),
				}).pipe(
					Effect.timeoutOrElse({
						duration: options.pingTimeout,
						orElse: () => Effect.fail(new ListenConnectionError({ reason: "connect timed out" })),
					})
				),
				(c) =>
					Effect.tryPromise(() => c.end()).pipe(
						Effect.ignore,
						Effect.interruptible,
						Effect.timeoutOption("2 seconds"),
						Effect.flatMap((ended) => (Option.isSome(ended) ? Effect.void : destroySocket(c)))
					)
			)

			yield* Effect.acquireRelease(
				Effect.sync(() => {
					const onNotification = (msg: Pg.Notification) => {
						if (msg.channel === options.channel) {
							Queue.offerUnsafe(notifications, msg.payload ?? "")
						}
					}
					const onError = (cause: Error) =>
						Deferred.doneUnsafe(
							failed,
							Exit.fail(new ListenConnectionError({ reason: "connection error", cause }))
						)
					const onEnd = () =>
						Deferred.doneUnsafe(
							failed,
							Exit.fail(new ListenConnectionError({ reason: "connection ended" }))
						)
					client.on("notification", onNotification)
					client.on("error", onError)
					client.on("end", onEnd)
					return { onNotification, onError, onEnd }
				}),
				(handlers) =>
					Effect.sync(() => {
						client.off("notification", handlers.onNotification)
						client.off("error", handlers.onError)
						client.off("end", handlers.onEnd)
					})
			)

			const query = (text: string, reason: string) =>
				Effect.tryPromise({
					try: () => client.query(text),
					catch: (cause) => new ListenConnectionError({ reason, cause }),
				}).pipe(
					Effect.timeoutOrElse({
						duration: options.pingTimeout,
						orElse: () =>
							Effect.fail(new ListenConnectionError({ reason: `${reason}: timed out` })),
					}),
					Effect.asVoid
				)

			yield* query(`LISTEN ${Pg.escapeIdentifier(options.channel)}`, "LISTEN failed")
			yield* options.onListening

			const drain = Queue.take(notifications).pipe(
				Effect.flatMap(options.onNotification),
				Effect.forever
			)
			// A half-open socket never errors on its own; a ping that goes
			// unanswered does.
			const ping = query("SELECT 1", "ping failed").pipe(
				Effect.delay(options.pingInterval),
				Effect.forever
			)

			yield* Deferred.await(failed).pipe(
				Effect.raceFirst(drain),
				Effect.raceFirst(ping),
				Effect.raceFirst(Effect.sleep(options.cycleInterval))
			)
		})
	)
