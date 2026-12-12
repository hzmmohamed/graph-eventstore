/** @effect-diagnostics missingEffectContext:skip-file */
/**
 * T9 of the shared feed plan: the load benchmark. Runs only with
 * `GES_PG_URL` and `FEED_LOAD=1`, one path per process:
 *
 *   FEED_LOAD_PATH=old   the subscription per projector, a reserved lease
 *                        connection per projector, pools 62/40 (the runner's
 *                        defaults without the flag);
 *   FEED_LOAD_PATH=feed  the shared feed, one lease session, BATCH_CONCURRENCY,
 *                        pools 16/16 (the defaults with the shared feed).
 *
 * In a THROWAWAY database (`zz_feed_bench_<random>`, created and dropped
 * here), never the dev store's events: 35 declared projectors (insert-once
 * handlers, 3 of 20 tags each) run while 4 writers append 100,000 events in
 * transactions of 50 that sleep 0–100 ms before committing (so the frontier
 * meets holes with open writers). Then every checkpoint is reset to 0 and the
 * 35 restart: the cold catch-up. A side connection samples pg_stat_activity
 * by application name every 500 ms; the process samples its heap and RSS.
 *
 * Heap: the old path holds an unbounded queue per projector; give the
 * process room (NODE_OPTIONS=--max-old-space-size=6144) so the numbers show
 * its peak instead of an OOM.
 */
import { sequenceOf } from "../../../../graph-eventstore/src/Position.js"
import { randomBytes } from "node:crypto"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import {
	Clock,
	DateTime,
	Duration,
	Effect,
	Fiber,
	HashMap,
	Layer,
	Metric,
	Option,
	Random,
	Ref,
	Schedule,
	Schema as S,
} from "effect"
import * as Arr from "effect/Array"

import { pgEnabled, pgLayer } from "../postgresFixtures.js"
import { hashEvent } from "../../../../graph-eventstore/src/EventHash.js"
import type { SealedEventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import * as Registry from "../../../../graph-eventstore/src/Registry.js"
import { PostgresStoreLayer } from "../../Layers.js"
import * as LeaseSession from "../../../../graph-eventstore/src/LeaseSession.js"
import { readCheckpoint } from "../../../../graph-eventstore/src/projector/Checkpoint.js"
import * as Consumer from "../../../../graph-eventstore/src/projector/Consumer.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Feed from "../../../../graph-eventstore/src/projector/Feed.js"
import { insert, stamp } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { Intent } from "../../../../graph-eventstore/src/projector/Intent.js"
import * as Runtime from "../../../../graph-eventstore/src/projector/Runtime.js"

const enabled = pgEnabled && process.env["FEED_LOAD"] === "1"
const path = process.env["FEED_LOAD_PATH"] === "old" ? "old" : "feed"
const EVENTS = Number(process.env["FEED_LOAD_EVENTS"] ?? 100_000)
const PROJECTORS = Number(process.env["FEED_LOAD_PROJECTORS"] ?? 35)
const WRITERS = 4
const PER_TXN = 50
const TAGS = Arr.map(Arr.range(0, 19), (i) => `E${i}`)

/** FEED_LOAD_BATCH_RESERVED=0,0,0: one shared pool of 8 (the D5 default is 2,2,1 + 3 shared). */
const batchReserved = ((): readonly [number, number, number] => {
	const parts = (process.env["FEED_LOAD_BATCH_RESERVED"] ?? "2,2,1").split(",").map(Number)
	return [parts[0] ?? 2, parts[1] ?? 2, parts[2] ?? 1]
})()

const database = `zz_feed_bench_${randomBytes(4).toString("hex")}`
const app = (role: string) => `bench-${path}:${role}`

const connection = (db: string | undefined, applicationName: string, maxConnections: number) =>
	pgLayer({
		database: db,
		maxConnections,
		applicationName,
		connectTimeout: Duration.seconds(30),
	})

const admin = (statement: string) =>
	Effect.runPromise(
		Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
			Effect.provide(connection(undefined, "bench:admin", 1)),
			Effect.asVoid
		)
	)

// ============================================================================
// Registry, projectors
// ============================================================================

const payload = S.Struct({
	n: S.Number,
	lat: S.Number,
	lng: S.Number,
	accuracy: S.Number,
	at: S.String,
})

// Generated tags: the domains are built in code, so the literal's type checks are widened here.
const registry: SealedEventRegistry = Registry.define({
	B: Object.fromEntries(TAGS.map((tag) => [tag, { payload: payload.fields, oneFactPer: [] }])),
} as never)

const tagsOf = (i: number) =>
	Arr.dedupe([TAGS[i % 20]!, TAGS[(i * 7 + 3) % 20]!, TAGS[(i * 3 + 11) % 20]!])

const projectorIds = Arr.map(Arr.range(0, PROJECTORS - 1), (i) => `bench_${path}_${i}`)

const projectorOf = (i: number) =>
	Runtime.make({
		id: projectorIds[i]!,
		name: projectorIds[i]!,
		schema: projectorIds[i]!,
		registry,
		declaration: [
			Declaration.table("seen", ddl`CREATE TABLE seen (id TEXT PRIMARY KEY, seq BIGINT NOT NULL)`, {
				lww: ["row"],
			}),
		],
		handlers: Object.fromEntries(
			Arr.map(tagsOf(i), (tag) => [
				tag,
				{
					run: (e) =>
						Effect.succeed<ReadonlyArray<Intent>>([
							insert("seen", { id: e.id }, { seq: sequenceOf(e) }, stamp(e)),
						]),
				},
			])
		),
	})

// ============================================================================
// Writers
// ============================================================================

const base = DateTime.makeUnsafe("2026-10-15T00:00:00Z")

/** One transaction of PER_TXN events, held open 0–100 ms before it commits. */
const writeTxn = (writer: number, txn: number) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			Effect.gen(function* () {
				const rows = Arr.map(Arr.range(0, PER_TXN - 1), (k) => {
					const n = (writer * 1_000_000 + txn) * PER_TXN + k
					const tag = TAGS[n % 20]!
					const occurredAt = DateTime.add(base, { milliseconds: n })
					const p = {
						n,
						lat: 30 + (n % 1000) / 1e4,
						lng: 31 + (n % 997) / 1e4,
						accuracy: 5,
						at: DateTime.formatIso(occurredAt),
					}
					return {
						id: hashEvent({ tag, payload: p, occurredAt, backlinks: {} }),
						tag,
						payload: JSON.stringify(p),
						occurred_at: DateTime.toDateUtc(occurredAt),
					}
				})
				yield* sql`
					INSERT INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
					SELECT r.id, r.tag, r.payload::jsonb, '{}'::jsonb, '[]'::jsonb, r.occurred_at::timestamptz, now(), now()
					FROM json_to_recordset(${JSON.stringify(rows)}::json)
						AS r(id text, tag text, payload text, occurred_at text)
				`
				const hold = yield* Random.nextIntBetween(0, 100, { halfOpen: true })
				yield* sql`SELECT pg_sleep(${hold / 1000})`
			})
		)
	)

const writeAll = Effect.forEach(
	Arr.range(0, WRITERS - 1),
	(w) =>
		Effect.forEach(Arr.range(0, Math.ceil(EVENTS / WRITERS / PER_TXN) - 1), (t) => writeTxn(w, t), {
			discard: true,
		}),
	{ concurrency: "unbounded", discard: true }
)

const head = Effect.flatMap(SqlClient.SqlClient, (sql) =>
	sql<{ max: string | number | null }>`SELECT max(sequence_number) AS max FROM events`.pipe(
		Effect.map((rows) => Number(rows[0]?.max ?? 0))
	)
)

// ============================================================================
// Sampling
// ============================================================================

interface Peak {
	readonly connections: number
	readonly active: number
	readonly byApp: Readonly<Record<string, number>>
	readonly heapUsed: number
	readonly rss: number
}

const emptyPeak: Peak = { connections: 0, active: 0, byApp: {}, heapUsed: 0, rss: 0 }

const activity = Effect.flatMap(
	SqlClient.SqlClient,
	(sql) =>
		sql<{ application_name: string; state: string | null; n: number }>`
		SELECT application_name, state, count(*)::int AS n FROM pg_stat_activity
		WHERE datname = ${database} AND application_name LIKE ${`bench-${path}:%`}
		GROUP BY 1, 2
	`.withoutTransform
)

const sample = (peak: Ref.Ref<Peak>) =>
	Effect.gen(function* () {
		const rows = yield* activity
		const mem = process.memoryUsage()
		const byApp = Arr.reduce(rows, {} as Record<string, number>, (acc, r) => ({
			...acc,
			[r.application_name]: (acc[r.application_name] ?? 0) + r.n,
		}))
		const total = Arr.reduce(rows, 0, (n, r) => n + r.n)
		const active = Arr.reduce(rows, 0, (n, r) => n + (r.state === "idle" ? 0 : r.n))
		yield* Ref.update(peak, (p) => ({
			connections: Math.max(p.connections, total),
			active: Math.max(p.active, active),
			byApp: Object.fromEntries(
				Arr.map(Arr.dedupe([...Object.keys(p.byApp), ...Object.keys(byApp)]), (k) => [
					k,
					Math.max(p.byApp[k] ?? 0, byApp[k] ?? 0),
				])
			),
			heapUsed: Math.max(p.heapUsed, mem.heapUsed),
			rss: Math.max(p.rss, mem.rss),
		}))
	}).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("500 millis")))

const allAt = (seq: number) =>
	Effect.map(
		Effect.forEach(projectorIds, (id) =>
			readCheckpoint(id, id).pipe(Effect.orElseSucceed(() => 0))
		),
		(cps) => Arr.every(cps, (cp) => cp >= seq)
	)

const waitAllAt = (seq: number) =>
	allAt(seq).pipe(Effect.repeat({ schedule: Schedule.spaced("250 millis"), until: (ok) => ok }))

/** p50/p95/p99/max of the apply latency over every projector's histogram (bucket upper bounds). */
const applyLatency = Effect.gen(function* () {
	const states = yield* Effect.forEach(projectorIds, (id) =>
		Metric.value(Consumer.applyLatencyOf(id))
	)
	const buckets = Arr.reduce(states, HashMap.empty<number, number>(), (acc, s) =>
		Arr.reduce(s.buckets, acc, (m, [bound, count]) =>
			HashMap.modifyAt(m, bound, (c) => Option.some(Option.getOrElse(c, () => 0) + count))
		)
	)
	const count = Arr.reduce(states, 0, (n, s) => n + s.count)
	const max = Arr.reduce(states, 0, (n, s) => Math.max(n, s.max))
	const sorted = Arr.sort(
		Arr.fromIterable(HashMap.entries(buckets)),
		(a: readonly [number, number], b: readonly [number, number]) =>
			a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
	)
	const q = (p: number) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(sorted, ([, c]) => c >= p * count),
				([bound]) => bound
			),
			() => max
		)
	return { count, p50: q(0.5), p95: q(0.95), p99: q(0.99), max }
})

// ============================================================================
// Layers per path
// ============================================================================

const storeLayer = PostgresStoreLayer(registry, {
	migrate: true,
	...(path === "feed" ? { gapTimeout: "60 seconds" } : {}),
}).pipe(Layer.provide(connection(database, app("eventstore"), path === "feed" ? 16 : 62)))

const targetLayer = connection(database, app("target"), path === "feed" ? 16 : 40)

const runtimeLayer =
	path === "feed"
		? Layer.mergeAll(
				Feed.layer({}),
				Consumer.batchPermitsLayer(8, batchReserved),
				LeaseSession.layer().pipe(Layer.provide(targetLayer))
			).pipe(Layer.provideMerge(Layer.merge(storeLayer, targetLayer)))
		: Layer.merge(storeLayer, targetLayer)

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)

// ============================================================================
// The run
// ============================================================================

describe.skipIf(!enabled)(
	enabled ? `feed load (${path})` : `feed load (${path}) (skipped: needs GES_PG_URL and FEED_LOAD=1)`, () => {
	beforeAll(() => admin(`CREATE DATABASE ${database}`), 30_000)
	afterAll(() => admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`), 60_000)

	it.live(
		`${PROJECTORS} projectors × ${EVENTS} events, ${WRITERS} writers holding transactions open`,
		() =>
			Effect.flatMap(SqlClient.SqlClient, (sideSql) =>
				Effect.gen(function* () {
					const projectors = Arr.map(Arr.range(0, PROJECTORS - 1), projectorOf)
					const peakLive = yield* Ref.make(emptyPeak)
					const sampler = yield* Effect.forkChild(
						Effect.provideService(sample(peakLive), SqlClient.SqlClient, sideSql)
					)
					const heapBefore = process.memoryUsage().heapUsed

					// ---- live: projectors running while the writers append
					const fibers = yield* Effect.forEach(projectors, (p) => Effect.forkChild(p.execute))
					yield* Effect.sleep("3 seconds")
					const t0 = yield* Clock.currentTimeMillis
					yield* Effect.provideService(writeAll, SqlClient.SqlClient, sideSql)
					const tWritten = yield* Clock.currentTimeMillis
					const end = yield* Effect.provideService(head, SqlClient.SqlClient, sideSql)
					yield* waitAllAt(end)
					const tLive = yield* Clock.currentTimeMillis
					const liveLatency = yield* applyLatency
					const feedStats = Effect.flatMap(Effect.serviceOption(Feed.EventFeed), (feed) =>
						Option.match(feed, {
							onNone: () => Effect.succeed(Option.none<Feed.FeedStats>()),
							onSome: (f) => Effect.map(f.stats, Option.some),
						})
					)
					const feedStatsLive = yield* feedStats

					// idle connections once quiet
					yield* Effect.sleep("3 seconds")
					const idleRows = yield* Effect.provideService(activity, SqlClient.SqlClient, sideSql)
					const idle = Arr.reduce(idleRows, 0, (n, r) => n + r.n)
					yield* Fiber.interrupt(sampler)
					const live = yield* Ref.get(peakLive)

					// ---- cold catch-up: every checkpoint back to 0, every projector restarts
					yield* Effect.forEach(fibers, Fiber.interrupt, { discard: true })
					yield* Effect.forEach(
						projectorIds,
						(id) =>
							sideSql.unsafe(`UPDATE "${id}".projection_checkpoints SET last_sequence_number = 0`),
						{ discard: true }
					)
					const peakCold = yield* Ref.make(emptyPeak)
					const sampler2 = yield* Effect.forkChild(
						Effect.provideService(sample(peakCold), SqlClient.SqlClient, sideSql)
					)
					const t1 = yield* Clock.currentTimeMillis
					const fibers2 = yield* Effect.forEach(projectors, (p) => Effect.forkChild(p.execute))
					yield* waitAllAt(end)
					const tCold = yield* Clock.currentTimeMillis
					yield* Fiber.interrupt(sampler2)
					const cold = yield* Ref.get(peakCold)
					const feedStatsCold = yield* feedStats
					yield* Effect.forEach(fibers2, Fiber.interrupt, { discard: true })

					const handled =
						Arr.reduce(Arr.range(0, PROJECTORS - 1), 0, (n, i) => n + tagsOf(i).length) / 20
					const report = {
						path,
						batchReserved,
						events: end,
						projectors: PROJECTORS,
						live: {
							writeSeconds: (tWritten - t0) / 1000,
							catchUpAfterWritesSeconds: (tLive - tWritten) / 1000,
							eventsPerSecond: Math.round(end / ((tLive - t0) / 1000)),
							handledPerSecond: Math.round((end * handled) / ((tLive - t0) / 1000)),
							peakConnections: live.connections,
							peakActive: live.active,
							peakByApp: live.byApp,
							idleConnections: idle,
							idleByApp: Object.fromEntries(
								Arr.map(idleRows, (r) => [`${r.application_name}:${r.state}`, r.n])
							),
							heapPeakMB: mb(live.heapUsed),
							heapBeforeMB: mb(heapBefore),
							rssPeakMB: mb(live.rss),
							applyLatencySeconds: liveLatency,
							feed: Option.getOrNull(feedStatsLive),
						},
						cold: {
							catchUpSeconds: (tCold - t1) / 1000,
							eventsPerSecond: Math.round(end / ((tCold - t1) / 1000)),
							handledPerSecond: Math.round((end * handled) / ((tCold - t1) / 1000)),
							peakConnections: cold.connections,
							peakActive: cold.active,
							peakByApp: cold.byApp,
							heapPeakMB: mb(cold.heapUsed),
							rssPeakMB: mb(cold.rss),
							feed: Option.getOrNull(feedStatsCold),
						},
					}
					yield* Effect.logInfo(`FEED_LOAD_REPORT ${JSON.stringify(report)}`)
					expect(end).toBeGreaterThanOrEqual(EVENTS)
					// Every projector has every event of its tags, once.
					const counts = yield* Effect.forEach(Arr.range(0, PROJECTORS - 1), (i) =>
						sideSql
							.unsafe<{ seen: number; expected: number }>(
								`SELECT (SELECT count(*)::int FROM "${projectorIds[i]}".seen) AS seen,
							        (SELECT count(*)::int FROM events WHERE tag IN (${Arr.map(tagsOf(i), (t) => `'${t}'`).join(", ")})) AS expected`
							)
							.pipe(Effect.map((rows) => rows[0]!))
					)
					expect(Arr.filter(counts, (c) => c.seen !== c.expected)).toEqual([])
				}).pipe(Effect.provide(runtimeLayer))
			).pipe(Effect.provide(connection(database, "bench:side", 2))),
		20 * 60_000
	)
})
