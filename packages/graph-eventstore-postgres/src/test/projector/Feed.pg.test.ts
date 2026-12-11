/** @effect-diagnostics missingEffectContext:skip-file */
/**
 * The shared feed against Postgres (shared feed plan §4.4, §6, T3/T4/T6).
 * Runs with `GES_PG_URL` set, in a THROWAWAY database (`zz_feed_it_<random>`)
 * created on the dev server for the file and dropped after it, so nothing
 * touches the dev store's events.
 *
 * - ordering, and a late join under concurrent appends: a projector starting
 *   at 0 catches up from the database and switches to the window while writers
 *   (some holding their transactions open) append; every event of its tags
 *   is handled exactly once, in sequence order;
 * - slow-lane isolation: a slow projector does not hold a fast one back;
 * - lease loss mid-batch on the shared lease session: the fenced batch rolls
 *   back and the next tenure handles it once;
 * - the lease session: two keys on one connection, a killed backend loses both;
 * - the old builders on the feed, without a gap filler;
 * - the window's byte estimate against the heap (`FEED_BYTES_FACTOR`).
 */
import { sequenceOf } from "../../../../graph-eventstore/src/Position.js"
import { Sequenced } from "../../../../graph-eventstore/src/StoreCapabilities.js"
import { randomBytes } from "node:crypto"
import { SqlClient } from "effect/sql"
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	Deferred,
	Duration,
	Effect,
	Fiber,
	HashMap,
	Layer,
	Metric,
	Option,
	Ref,
	Schedule,
	Schema as S,
	Stream,
} from "effect"
import * as Arr from "effect/Array"

import type { Scope } from "effect"

import { describePg, pgLayer } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { hashEvent } from "../../../../graph-eventstore/src/EventHash.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore, EventStoreReader } from "../../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../../Layers.js"
import * as LeaseSession from "../../../../graph-eventstore/src/LeaseSession.js"
import { FreeRelationalProjector, RelationalProjector } from "../../../../graph-eventstore/src/RelationalProjector.js"
import { readCheckpoint } from "../../../../graph-eventstore/src/projector/Checkpoint.js"
import * as Consumer from "../../../../graph-eventstore/src/projector/Consumer.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import * as Declaration from "../../../../graph-eventstore/src/projector/Declaration.js"
import * as Feed from "../../../../graph-eventstore/src/projector/Feed.js"
import { Freshness } from "../../../../graph-eventstore/src/projector/Freshness.js"
import { insert, stamp } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { Intent } from "../../../../graph-eventstore/src/projector/Intent.js"
import type { AnyEvent } from "../../../../graph-eventstore/src/projector/Lookup.js"
import * as Runtime from "../../../../graph-eventstore/src/projector/Runtime.js"
import type { HandlerSpec } from "../../../../graph-eventstore/src/projector/Runtime.js"


const database = `zz_feed_it_${randomBytes(4).toString("hex")}`

const connection = (db: string | undefined, app: string, maxConnections = 20) =>
	pgLayer({ database: db, maxConnections, applicationName: app })

const admin = (statement: string) =>
	Effect.runPromise(
		Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)).pipe(
			Effect.provide(connection(undefined, "feed-it:admin", 1)),
			Effect.asVoid
		)
	)

// ============================================================================
// Registry and writers
// ============================================================================

const registry = new EventRegistry()
	.add("User", { domain: "T", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Ping", {
		domain: "T",
		payload: S.Struct({ n: S.Number, lat: S.Number, lng: S.Number, accuracy: S.Number }),
		backlinks: { user: "User" },
	})
	.add("Note", { domain: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("Other", { domain: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("Fenced", { domain: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })

const base = DateTime.makeUnsafe("2026-10-15T00:00:00Z")
const counter = { n: 0 }
const next = () => ++counter.n
const at = (n: number) => DateTime.add(base, { milliseconds: n })

const storeLayer = PostgresStoreLayer(registry, {
	livePollInterval: "200 millis",
	gapTimeout: "10 seconds",
}).pipe(Layer.provideMerge(connection(database, "feed-it:store", 24)))

const feedLayer = (options: Feed.FeedOptions) =>
	Feed.layer({ pollInterval: "200 millis", ...options }).pipe(Layer.provideMerge(storeLayer))

/** A chain of `count` events through the store (advisory lock, NOTIFY), cycling Ping/Note/Other. */
const appendThroughStore = (count: number, user: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.concat(
				Arr.map(Arr.range(1, count), (): DraftEventChain<typeof registry, {}, {}, any> => {
					const n = next()
					return n % 3 === 0
						? DraftEventChain.create(registry).add({
								tag: "Ping",
								payload: { n, lat: 30 + n / 1e6, lng: 31 + n / 1e6, accuracy: 5 },
								backlinks: { user: user as never },
								occurredAt: at(n),
							})
						: DraftEventChain.create(registry).add({
								tag: n % 3 === 1 ? "Note" : "Other",
								payload: { n },
								backlinks: {},
								occurredAt: at(n),
							})
				})
			)
		)
	)

const createUser = Effect.flatMap(EventStore, (store) =>
	store.append(
		DraftEventChain.create(registry).add("user", {
			tag: "User",
			payload: { name: `u${next()}` },
			backlinks: {},
			occurredAt: at(counter.n),
		})
	)
).pipe(Effect.map((r) => r.namedIds.user as string))

/**
 * `count` Notes and Others inserted with raw SQL in ONE transaction held open
 * for `holdMillis`: their numbers are taken at insert time and become visible
 * at commit, so the frontier meets holes with an open writer.
 */
const appendRawHeld = (count: number, holdMillis: number) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.withTransaction(
			Effect.gen(function* () {
				const rows = Arr.map(Arr.range(1, count), () => {
					const n = next()
					const tag = n % 2 === 0 ? "Note" : "Other"
					const occurredAt = at(n)
					return {
						id: hashEvent({ tag, payload: { n }, occurredAt, backlinks: {} }),
						tag,
						payload: JSON.stringify({ n }),
						ms: DateTime.toEpochMillis(occurredAt),
					}
				})
				yield* Effect.forEach(
					rows,
					(r) => sql`
						INSERT INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
						VALUES (${r.id}, ${r.tag}, ${r.payload}::jsonb, '{}'::jsonb, '[]'::jsonb,
						        to_timestamp(${r.ms} / 1000.0), now(), now())
					`,
					{ discard: true }
				)
				yield* sql`SELECT pg_sleep(${holdMillis / 1000})`
			})
		)
	)

const head = Effect.flatMap(SqlClient.SqlClient, (sql) =>
	sql<{ max: string | number | null }>`SELECT max(sequence_number) AS max FROM events`.pipe(
		Effect.map((rows) => Number(rows[0]?.max ?? 0))
	)
)

const idsOf = (tags: ReadonlyArray<string>) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ id: string }>`SELECT id FROM events WHERE tag IN ${sql.in(tags)}`.pipe(
			Effect.map((rows) => Arr.map(rows, (r) => r.id))
		)
	)

const waitFor = <E, R>(
	what: string,
	check: Effect.Effect<boolean, E, R>,
	timeout: Duration.Input = "60 seconds"
) =>
	check.pipe(
		Effect.repeat({ schedule: Schedule.spaced("100 millis"), until: (ok) => ok }),
		Effect.timeoutOrElse({
			duration: timeout,
			orElse: () => Effect.fail(new Error(`timed out waiting for ${what}`)),
		})
	)

/** False until the projector's setup created its checkpoint table. */
const checkpointReaches = (schema: string, id: string, seq: number) =>
	Effect.map(readCheckpoint(schema, id), (cp) => cp >= seq).pipe(Effect.orElseSucceed(() => false))

// ============================================================================
// A recording declared projector
// ============================================================================

interface Recording {
	readonly invocations: Ref.Ref<HashMap.HashMap<string, number>>
	readonly order: Ref.Ref<{ readonly last: number; readonly violations: number }>
}

const makeRecording = Effect.all({
	invocations: Ref.make(HashMap.empty<string, number>()),
	order: Ref.make({ last: 0, violations: 0 }),
})

const recorder = (
	rec: Recording,
	options: {
		readonly delay?: Duration.Input
		readonly gate?: (e: AnyEvent) => Effect.Effect<void>
	} = {}
): HandlerSpec => ({
	run: (e) =>
		Effect.gen(function* () {
			yield* Ref.update(
				rec.invocations,
				HashMap.modifyAt(String(e.id), (n) => Option.some(Option.getOrElse(n, () => 0) + 1))
			)
			yield* Ref.update(rec.order, (o) => ({
				last: sequenceOf(e),
				violations: o.violations + (sequenceOf(e) <= o.last ? 1 : 0),
			}))
			if (options.gate !== undefined) yield* options.gate(e)
			if (options.delay !== undefined) yield* Effect.sleep(options.delay)
			return [
				insert("seen", { id: e.id }, { seq: sequenceOf(e), tag: e.tag }, stamp(e)),
			] as ReadonlyArray<Intent>
		}),
})

const seenDeclaration = [
	Declaration.table(
		"seen",
		ddl`CREATE TABLE seen (id TEXT PRIMARY KEY, seq BIGINT NOT NULL, tag TEXT NOT NULL)`,
		{ lww: ["row"] }
	),
]

const declared = (
	id: string,
	tags: ReadonlyArray<string>,
	rec: Recording,
	options: {
		readonly batchSize?: number
		readonly delay?: Duration.Input
		readonly gate?: (e: AnyEvent) => Effect.Effect<void>
		readonly freshness?: Freshness
		readonly bulk?: boolean
	} = {}
) =>
	Runtime.make({
		id,
		name: `feed it ${id}`,
		schema: `zz_feed_${id}`,
		registry,
		declaration: seenDeclaration,
		handlers: Object.fromEntries(
			Arr.map(tags, (t) => [
				t,
				{ ...recorder(rec, options), ...(options.bulk === true ? { bulk: true } : {}) },
			])
		),
		batchSize: options.batchSize ?? 200,
		idleTick: "100 millis",
		...(options.freshness === undefined ? {} : { freshness: options.freshness }),
	})

const seenCount = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM "${schema}".seen`)
			.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

const runForked = <A, E>(
	execute: Effect.Effect<A, E, EventStoreReader | Sequenced | SqlClient.SqlClient>
): Effect.Effect<
	Fiber.Fiber<A, E>,
	never,
	EventStoreReader | Sequenced | SqlClient.SqlClient | Scope.Scope
> =>
	Effect.forkScoped(execute)

// ============================================================================
// Tests
// ============================================================================

describePg("shared feed: Postgres", () => {
	beforeAll(() => admin(`CREATE DATABASE ${database}`), 30_000)
	afterAll(() => admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`), 30_000)

	it.live(
		"late join under concurrent appends: database catch-up, then the window; exactly once, in order",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				yield* Effect.forEach(Arr.range(1, 60), () => appendThroughStore(50, user), {
					discard: true,
				})
				const feed = yield* Feed.EventFeed
				const rec = yield* makeRecording
				const projector = declared("late", ["Ping", "Note"], rec)
				const fiber = yield* runForked(projector.execute)

				// Writers while the projector catches up: two hold transactions open,
				// one appends through the store.
				yield* Effect.all(
					[
						Effect.forEach(Arr.range(1, 20), () => appendRawHeld(50, 120), { discard: true }),
						Effect.forEach(Arr.range(1, 20), () => appendRawHeld(50, 60), { discard: true }),
						Effect.forEach(Arr.range(1, 20), () => appendThroughStore(50, user), { discard: true }),
					],
					{ concurrency: "unbounded", discard: true }
				)
				const end = yield* head
				yield* waitFor(
					"the late projector at the head",
					checkpointReaches("zz_feed_late", "late", end)
				)
				const afterCatchUp = yield* feed.stats

				// At the head, new events come from the window.
				yield* appendThroughStore(90, user)
				const end2 = yield* head
				yield* waitFor(
					"the late projector at the new head",
					checkpointReaches("zz_feed_late", "late", end2)
				)
				const final = yield* feed.stats

				const expected = yield* idsOf(["Ping", "Note"])
				const invocations = yield* Ref.get(rec.invocations)
				expect(HashMap.size(invocations)).toBe(expected.length)
				expect(
					Arr.filter(
						expected,
						(id) => Option.getOrElse(HashMap.get(invocations, id), () => 0) !== 1
					)
				).toEqual([])
				expect((yield* Ref.get(rec.order)).violations).toBe(0)
				expect(yield* seenCount("zz_feed_late")).toBe(expected.length)
				expect(afterCatchUp.servedFromDatabase).toBeGreaterThan(0)
				expect(final.servedFromWindow).toBeGreaterThan(afterCatchUp.servedFromWindow)
				yield* Effect.logInfo(`late join: ${JSON.stringify(final)}`)
				yield* Fiber.interrupt(fiber)
			}).pipe(
				Effect.scoped,
				Effect.provide(feedLayer({ windowEvents: 500, fillBatch: 200, catchUpConcurrency: 2 })),
				Effect.provide(Consumer.batchPermitsLayer(4))
			),
		180_000
	)

	it.live(
		"a slow lane does not hold a fast one back",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				const fastRec = yield* makeRecording
				const slowRec = yield* makeRecording
				const start = yield* head
				const fast = yield* runForked(declared("fast", ["Ping", "Note"], fastRec).execute)
				const slow = yield* runForked(
					declared("slow", ["Ping", "Note"], slowRec, { batchSize: 10, delay: "20 millis" }).execute
				)
				// Both catch up on the history first (the slow one handles nothing
				// it has not yet seen at 20 ms per event, so give it the head first).
				yield* waitFor("fast at the start", checkpointReaches("zz_feed_fast", "fast", start))
				yield* Effect.forEach(Arr.range(1, 8), () => appendThroughStore(50, user), {
					discard: true,
				})
				const end = yield* head
				yield* waitFor(
					"fast at the head",
					checkpointReaches("zz_feed_fast", "fast", end),
					"20 seconds"
				)
				const slowCp = yield* readCheckpoint("zz_feed_slow", "slow")
				expect(slowCp).toBeLessThan(end)
				yield* Effect.logInfo(`slow lane: fast at ${end}, slow at ${slowCp}`)
				yield* Fiber.interrupt(fast)
				yield* Fiber.interrupt(slow)
			}).pipe(
				Effect.scoped,
				Effect.provide(feedLayer({ windowEvents: 5_000 })),
				Effect.provide(Consumer.batchPermitsLayer(4))
			),
		180_000
	)

	it.live(
		"lease loss mid-batch on the shared session: the fenced batch rolls back, the next tenure handles it once",
		() =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const rec = yield* makeRecording
				const entered = yield* Deferred.make<void>()
				const release = yield* Deferred.make<void>()
				const gated = yield* Ref.make(false)
				const gate = (e: AnyEvent) =>
					e.tag !== "Fenced"
						? Effect.void
						: Effect.flatMap(Ref.getAndSet(gated, true), (was) =>
								was
									? Effect.void
									: Deferred.succeed(entered, undefined).pipe(
											Effect.andThen(Deferred.await(release))
										)
							)
				const projector = declared("fenced", ["Fenced"], rec, { gate })
				const fiber = yield* runForked(projector.execute)
				const start = yield* head
				yield* waitFor("fenced at the head", checkpointReaches("zz_feed_fenced", "fenced", start))

				const appended = yield* Effect.flatMap(EventStore, (store) =>
					store.append(
						DraftEventChain.concat(
							Arr.map(Arr.range(1, 30), () => {
								const n = next()
								return DraftEventChain.create(registry).add({
									tag: "Fenced",
									payload: { n },
									backlinks: {},
									occurredAt: at(n),
								})
							})
						)
					)
				)
				expect(appended.ids.length).toBe(30)
				yield* Deferred.await(entered)
				// Another instance claims the projector: its epoch moves on.
				yield* sql.unsafe(
					`UPDATE "zz_feed_fenced".projection_checkpoints SET owner_epoch = owner_epoch + 1 WHERE projection_id = 'fenced'`
				)
				yield* Deferred.succeed(release, undefined)
				const end = yield* head
				yield* waitFor(
					"fenced at the head after the hand-off",
					checkpointReaches("zz_feed_fenced", "fenced", end)
				)
				const invocations = yield* Ref.get(rec.invocations)
				// Every event of the fenced batch ran twice (rolled back, then committed once).
				expect(
					Arr.map(appended.ids as ReadonlyArray<string>, (id) => HashMap.get(invocations, id))
				).toEqual(Arr.map(appended.ids as ReadonlyArray<string>, () => Option.some(2)))
				expect(yield* seenCount("zz_feed_fenced")).toBe(30)
				yield* Fiber.interrupt(fiber)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					LeaseSession.layer({ heartbeatInterval: "200 millis" }).pipe(
						Layer.provide(connection(database, "feed-it:lease", 2))
					)
				),
				Effect.provide(feedLayer({}))
			),
		120_000
	)

	it.live(
		"the lease session: two keys on one connection; a killed backend loses both; the next acquire reconnects",
		() =>
			Effect.gen(function* () {
				const session = yield* LeaseSession.LeaseSession
				const a = yield* session.tryAcquire("projector:it.a")
				const b = yield* session.tryAcquire("projector:it.b")
				expect([Option.isSome(a), Option.isSome(b)]).toEqual([true, true])
				// A key held in the process is not granted twice (locks nest within a session).
				expect(Option.isSome(yield* session.tryAcquire("projector:it.a"))).toBe(false)
				const sql = yield* SqlClient.SqlClient
				const holders = yield* sql<{ n: number }>`
					SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity s ON s.pid = l.pid
					WHERE l.locktype = 'advisory' AND s.application_name = 'feed-it:lease2' AND s.datname = ${database}
				`
				expect(holders[0]?.n).toBe(2)
				yield* Option.getOrThrow(b).release
				yield* Effect.sleep("500 millis")
				expect([...(yield* session.held)]).toEqual(["projector:it.a"])
				yield* sql`
					SELECT pg_terminate_backend(pid) FROM pg_stat_activity
					WHERE application_name = 'feed-it:lease2' AND datname = ${database}
				`
				const reason = yield* Option.getOrThrow(a).lost.pipe(Effect.timeout("5 seconds"))
				expect(reason).toMatch(/heartbeat/)
				yield* Effect.sleep("200 millis")
				expect(yield* session.up).toBe(false)
				expect(Option.isSome(yield* session.tryAcquire("projector:it.a"))).toBe(true)
			}).pipe(
				Effect.provide(
					LeaseSession.layer({
						heartbeatInterval: "200 millis",
						heartbeatTimeout: "1 second",
					}).pipe(Layer.provide(connection(database, "feed-it:lease2", 2)))
				),
				Effect.provide(connection(database, "feed-it:admin2", 2))
			),
		60_000
	)

	it.live(
		"old builders on the feed: no gap filler; ignored tags advance the checkpoint",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				const invocations = yield* Ref.make(0)
				const old = RelationalProjector.for(registry)
					.withId("old_on_feed")
					.withName("old on feed")
					.withSchema("zz_feed_old")
					.description("")
					.events(["Ping"])
					.setup((_sql, schemaSql) =>
						Effect.asVoid(
							schemaSql`CREATE TABLE IF NOT EXISTS pings (id TEXT PRIMARY KEY, seq BIGINT NOT NULL)`
						)
					)
					.handle("Ping", (event, _sql, schemaSql) =>
						Ref.update(invocations, (n) => n + 1).pipe(
							Effect.andThen(
								schemaSql`INSERT INTO pings (id, seq) VALUES (${event.id}, ${sequenceOf(event)}) ON CONFLICT (id) DO NOTHING`
							),
							Effect.asVoid
						)
					)
					.build()
				const free = FreeRelationalProjector.for(registry)
					.withId("free_on_feed")
					.withName("free on feed")
					.withSchema("zz_feed_free")
					.description("")
					.events(["Note"])
					.setup((_sql, schemaSql) =>
						Effect.asVoid(
							schemaSql`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, seq BIGINT NOT NULL)`
						)
					)
					.withHandler(({ stream, commitCheckpoint, schemaSql, withSchemaTransaction }) =>
						stream.pipe(
							Stream.groupedWithin(50, "100 millis"),
							Stream.mapEffect((chunk) =>
								withSchemaTransaction(
									Effect.forEach(
										chunk,
										(event) =>
											schemaSql`INSERT INTO notes (id, seq) VALUES (${event.id}, ${sequenceOf(event)}) ON CONFLICT (id) DO NOTHING`,
										{ discard: true }
									)
								).pipe(
									Effect.andThen(
										Option.match(Arr.last([...chunk]), {
											onNone: () => Effect.void,
											onSome: commitCheckpoint,
										})
									)
								)
							),
							Stream.runDrain
						)
					)
					.build()
				const oldFiber = yield* runForked(old.execute)
				const freeFiber = yield* runForked(free.execute)
				yield* Effect.forEach(Arr.range(1, 10), () => appendThroughStore(50, user), {
					discard: true,
				})
				// The newest events are not Pings, nor Notes: only the idle advance reaches them.
				yield* Effect.flatMap(EventStore, (store) =>
					store.append(
						DraftEventChain.create(registry).add({
							tag: "Other",
							payload: { n: next() },
							backlinks: {},
							occurredAt: at(counter.n),
						})
					)
				)
				const end = yield* head
				yield* waitFor(
					"the old builder at the head",
					checkpointReaches("zz_feed_old", "old_on_feed", end)
				)
				yield* waitFor(
					"the free builder at the head",
					checkpointReaches("zz_feed_free", "free_on_feed", end)
				)
				const sql = yield* SqlClient.SqlClient
				const pings = yield* sql.unsafe<{ n: number }>(
					`SELECT count(*)::int AS n FROM zz_feed_old.pings`
				)
				const notes = yield* sql.unsafe<{ n: number }>(
					`SELECT count(*)::int AS n FROM zz_feed_free.notes`
				)
				expect(pings[0]?.n).toBe((yield* idsOf(["Ping"])).length)
				expect(notes[0]?.n).toBe((yield* idsOf(["Note"])).length)
				expect(yield* Ref.get(invocations)).toBe((yield* idsOf(["Ping"])).length)
				yield* Fiber.interrupt(oldFiber)
				yield* Fiber.interrupt(freeFiber)
			}).pipe(
				Effect.scoped,
				Effect.provide(feedLayer({ windowEvents: 300 })),
				Effect.provide(Consumer.batchPermitsLayer(2))
			),
		120_000
	)

	it.live(
		"the window's byte estimate against the heap: decoded size per stored byte",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				yield* Effect.forEach(Arr.range(1, 40), () => appendThroughStore(250, user), {
					discard: true,
				})
				const sequenced = yield* Sequenced
				const top = yield* head
				const readAll = (
					after: number,
					acc: ReadonlyArray<ReadonlyArray<unknown>>,
					bytes: number
				): Effect.Effect<
					{ readonly pages: ReadonlyArray<ReadonlyArray<unknown>>; readonly bytes: number },
					unknown
				> =>
					after >= top
						? Effect.succeed({ pages: acc, bytes })
						: Effect.flatMap(sequenced.readRange!({ after, upTo: top, limit: 1_000 }), (read) =>
								readAll(
									read.complete,
									[...acc, read.items],
									bytes + Arr.reduce(read.items, 0, (n, i) => n + i.storedBytes)
								)
							)
				// Accurate only with a forced collection on both sides (NODE_OPTIONS=--expose-gc).
				const gc = (globalThis as { readonly gc?: () => void }).gc
				gc?.()
				const before = process.memoryUsage().heapUsed
				const held = yield* readAll(Math.max(0, top - 10_000), [], 0)
				gc?.()
				const after = process.memoryUsage().heapUsed
				const items = Arr.reduce(held.pages, 0, (n, p) => n + p.length)
				const factor = (after - before) / held.bytes
				yield* Effect.logInfo(
					`byte estimate: ${items} decoded events, stored ${held.bytes} B (${Math.round(held.bytes / items)} B/event), heap +${after - before} B (${Math.round((after - before) / items)} B/event): factor ${factor.toFixed(2)}`
				)
				expect(items).toBeGreaterThanOrEqual(9_000)
				// The estimate the window uses (FEED_EVENT_OVERHEAD_BYTES 2,048 + 3 × stored)
				// must not under-count the heap by more than half.
				if (gc !== undefined) {
					expect(items * 2_048 + 3 * held.bytes).toBeGreaterThan((after - before) / 2)
				}
			}).pipe(Effect.provide(storeLayer)),
		120_000
	)

	it.live(
		"freshness on the checkpoint row: advanced_at on the database clock, nothing pending at the head, the requirement",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				const sql = yield* SqlClient.SqlClient
				const rec = yield* makeRecording
				const fiber = yield* runForked(
					declared("fresh_row", ["Ping", "Note"], rec, { freshness: Freshness.NEAR }).execute
				)
				yield* Effect.forEach(Arr.range(1, 4), () => appendThroughStore(50, user), {
					discard: true,
				})
				const end = yield* head
				yield* waitFor(
					"fresh_row at the head",
					checkpointReaches("zz_feed_fresh_row", "fresh_row", end)
				)
				// The idle advance follows within idleTick; give it a beat to write the row.
				yield* Effect.sleep("500 millis")
				const [row] = yield* sql<{
					advanced_age_s: number
					oldest_pending: string | null
					requirement_ms: number
					paused: boolean
				}>`
					SELECT extract(epoch FROM now() - advanced_at)::float8 AS advanced_age_s,
					       oldest_pending_persisted_at::text AS oldest_pending, requirement_ms, paused
					FROM zz_feed_fresh_row.projection_checkpoints WHERE projection_id = 'fresh_row'
				`
				expect(row!.advanced_age_s).toBeLessThan(30)
				expect(row!.oldest_pending).toBeNull()
				expect(row!.requirement_ms).toBe(5_000)
				expect(row!.paused).toBe(false)
				const total = yield* Metric.value(
					Metric.withAttributes(Feed.metrics.applyLatency, { projector: "fresh_row" })
				)
				expect(total.count).toBeGreaterThan(0)
				yield* Fiber.interrupt(fiber)
			}).pipe(
				Effect.scoped,
				Effect.provide(feedLayer({})),
				Effect.provide(Consumer.batchPermitsLayer(8))
			),
		120_000
	)

	it.live(
		"a bulk burst on ten ANALYTIC lanes holding their permits leaves an INTERACTIVE projector under its 1 s",
		() =>
			Effect.gen(function* () {
				const user = yield* createUser
				const sql = yield* SqlClient.SqlClient
				const analytic = yield* Effect.forEach(Arr.range(1, 10), (i) =>
					Effect.flatMap(makeRecording, (rec) =>
						runForked(
							declared(`bulk_${i}`, ["Ping"], rec, {
								freshness: Freshness.of("1 minute", { maxBatch: 100 }),
								bulk: true,
								gate: (e) =>
									sequenceOf(e) % 50 === 0 ? Effect.sleep("2 seconds") : Effect.void,
							}).execute
						)
					)
				)
				const rec = yield* makeRecording
				const interactive = yield* runForked(
					declared("interactive", ["Note"], rec, { freshness: Freshness.INTERACTIVE }).execute
				)
				const start = yield* head
				yield* waitFor(
					"interactive at the start",
					checkpointReaches("zz_feed_interactive", "interactive", start)
				)
				yield* Effect.sleep("500 millis")
				// The burst: 5,000 pings in one transaction (a sync), then notes while
				// the analytic lanes are busy.
				const pings = Arr.map(Arr.range(1, 5_000), () => {
					const n = next()
					const p = { n, lat: 30, lng: 31, accuracy: 5 }
					const occurredAt = at(n)
					return {
						id: hashEvent({ tag: "Ping", payload: p, occurredAt, backlinks: { user } }),
						payload: JSON.stringify(p),
						ms: DateTime.toEpochMillis(occurredAt),
					}
				})
				yield* sql`
					INSERT INTO events (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
					SELECT r.id, 'Ping', r.payload::jsonb, ${JSON.stringify({ user })}::jsonb, ${JSON.stringify([user])}::jsonb,
					       to_timestamp(r.ms / 1000.0), now(), now()
					FROM json_to_recordset(${JSON.stringify(pings)}::json) AS r(id text, payload text, ms float8)
				`
				yield* Effect.sleep("1 second")
				yield* Effect.forEach(
					Arr.range(1, 20),
					() =>
						Effect.flatMap(EventStore, (store) =>
							store.append(
								DraftEventChain.create(registry).add({
									tag: "Note",
									payload: { n: next() },
									backlinks: {},
									occurredAt: at(counter.n),
								})
							)
						).pipe(Effect.andThen(Effect.sleep("100 millis"))),
					{ discard: true }
				)
				const end = yield* head
				yield* waitFor(
					"interactive at the head",
					checkpointReaches("zz_feed_interactive", "interactive", end),
					"30 seconds"
				)
				const label = { projector: "interactive" }
				const total = (yield* Metric.value(Metric.withAttributes(Feed.metrics.applyTotal, label)))
					.count
				const within = (yield* Metric.value(Metric.withAttributes(Feed.metrics.applyWithin, label)))
					.count
				const histogram = yield* Metric.value(
					Metric.withAttributes(Feed.metrics.applyLatency, label)
				)
				yield* Effect.logInfo(
					`burst isolation: interactive ${within}/${total} within 1 s, max ${histogram.max.toFixed(3)} s`
				)
				expect(total).toBeGreaterThanOrEqual(20)
				expect(within).toBe(total)
				yield* Fiber.interrupt(interactive)
				yield* Effect.forEach(analytic, Fiber.interrupt, { discard: true })
			}).pipe(
				Effect.scoped,
				Effect.provide(feedLayer({})),
				Effect.provide(Consumer.batchPermitsLayer(8))
			),
		180_000
	)
})
