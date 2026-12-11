/**
 * The projector step (inline projections design §5.2, `projector/CatchUp.ts`)
 * against Postgres, for both builders. Runs with `GES_PG_URL` set.
 *
 * - a step applies the events of its tags past the checkpoint and advances it;
 * - an empty step (no events of its tags) only advances: the idle advance, on demand;
 * - the bound: `maxEvents` ends a step early, the next one finishes;
 * - Busy while another transaction holds the projector's lock, and while a live
 *   runner holds its session lease (the session lock and the step's
 *   transaction lock on one key conflict: design §13, verified here);
 * - `GREATEST`: the checkpoint never moves backwards;
 * - two concurrent steps never apply an event twice (the handlers insert
 *   under a primary key: a second application fails the step);
 * - Paused and SetupMismatch do nothing;
 * - a slow store never leaves the target session idle in transaction;
 * - a unit whose step dies is Failed, and the drain goes on.
 */
import { Sequenced } from "../../../../graph-eventstore/src/StoreCapabilities.js"
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import {
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Fiber,
	HashMap,
	Option,
	Schedule,
	Schema as S,
} from "effect"
import * as Arr from "effect/Array"

import { describePg, pgLayer } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore, EventStoreReader } from "../../../../graph-eventstore/src/EventStore.js"
import { RelationalProjector } from "../../../../graph-eventstore/src/RelationalProjector.js"
import { Projector } from "../../../../graph-eventstore/src/projector/Builder.js"
import * as CatchUp from "../../../../graph-eventstore/src/projector/CatchUp.js"
import type { CatchUpUnit } from "../../../../graph-eventstore/src/projector/CatchUp.js"
import * as Checkpoint from "../../../../graph-eventstore/src/projector/Checkpoint.js"
import { advanceCheckpointStep, leaseKey } from "../../../../graph-eventstore/src/projector/Checkpoint.js"
import * as Drain from "../../../../graph-eventstore/src/projector/Drain.js"
import { ddl } from "../../../../graph-eventstore/src/projector/Ddl.js"
import { quoteIdent } from "../../../../graph-eventstore/src/projector/Emit.js"
import { Freshness } from "../../../../graph-eventstore/src/projector/Freshness.js"
import { raw } from "../../../../graph-eventstore/src/projector/Intent.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const registry = new EventRegistry()
	.add("Counted", { domain: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("Other", { domain: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })

type StoreContext = Effect.Success<ReturnType<typeof ProjectorTesting.memoryStore>>

/** Appends one event per item, in order. */
const append = (
	store: StoreContext,
	items: ReadonlyArray<{ readonly tag: "Counted" | "Other"; readonly n: number }>
) =>
	Effect.provide(
		Effect.flatMap(EventStore, (s) =>
			s.append(
				DraftEventChain.concat(
					Arr.map(items, (item) =>
						DraftEventChain.create(registry).add({
							tag: item.tag,
							payload: { n: item.n },
							backlinks: {},
						})
					)
				)
			)
		),
		store
	)

const head = (store: StoreContext) =>
	Effect.provide(
		Effect.flatMap(Sequenced, (s) => s.head.current),
		store
	)

const counted = (from: number, count: number) =>
	Arr.map(Arr.range(from, from + count - 1), (n) => ({ tag: "Counted" as const, n }))

const others = (from: number, count: number) =>
	Arr.map(Arr.range(from, from + count - 1), (n) => ({ tag: "Other" as const, n }))

/** The old builder: one row per applied event, under a primary key; each handler sleeps a little. */
const buildOld = (schema: string) =>
	RelationalProjector.for(registry)
		.withId("counted_old")
		.withName("Counted (old)")
		.withSchema(schema)
		.events(["Counted"])
		.setup((_sql, schemaSql) =>
			Effect.asVoid(
				schemaSql`CREATE TABLE IF NOT EXISTS applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`
			)
		)
		.handle("Counted", (e, _sql, schemaSql) =>
			Effect.asVoid(
				Effect.andThen(
					schemaSql`SELECT pg_sleep(0.01)`,
					schemaSql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`
				)
			)
		)
		.build()

/** The same, under another id (two units of one drain). */
const buildOldB = (schema: string) =>
	RelationalProjector.for(registry)
		.withId("counted_old_b")
		.withName("Counted (old, b)")
		.withSchema(schema)
		.events(["Counted"])
		.setup((_sql, schemaSql) =>
			Effect.asVoid(
				schemaSql`CREATE TABLE IF NOT EXISTS applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`
			)
		)
		.handle("Counted", (e, _sql, schemaSql) =>
			Effect.asVoid(schemaSql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`)
		)
		.build()

/** The declared runtime: a raw insert per event under a primary key (an upsert would hide a double). */
const declared = Projector.for(registry)
	.withId("counted_new")
	.withName("Counted (declared)")
	.withSchema("counted_new")
	.freshness(Freshness.INTERACTIVE)
	.table("applied", ddl`CREATE TABLE applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`)
	.events(["Counted"])
	.on("Counted", (e, ctx) =>
		Effect.succeed([
			raw(
				ctx.sql`INSERT INTO applied (event_id, n) SELECT ${e.id}, ${e.payload.n} FROM pg_sleep(0.01)`,
				{ writes: ["applied"] }
			),
		])
	)
	.build()

/**
 * The harness's database with RDS's guard, shortened: a session idle in a
 * transaction for a second is terminated (production: 60 s, infra/stack
 * Database.ts).
 */
const idleGuardLayer = pgLayer({
	maxConnections: 4,
	startupParameters: { idle_in_transaction_session_timeout: "1000" },
})

/** The store with a `Sequenced` that takes `delay` to answer for its head. */
const slowHead = (store: StoreContext, delay: Duration.Duration): StoreContext => {
	const sequenced = Context.get(store, Sequenced)
	return Context.add(store, Sequenced, {
		...sequenced,
		head: { ...sequenced.head, current: Effect.delay(sequenced.head.current, delay) },
	})
}

const stepOf =
	(unit: CatchUpUnit<string>, store: StoreContext) =>
	(to: number, maxEvents = 1000) =>
		Effect.provide(unit.step({ to, maxEvents }), store)

const checkpointRow = (schema: string, id: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ checkpoint: number; owner_epoch: number }>`
			SELECT last_sequence_number::float8 AS checkpoint, owner_epoch::float8 AS owner_epoch
			FROM ${sql(schema)}.projection_checkpoints WHERE projection_id = ${id}
		`.withoutTransform.pipe(Effect.map((rows) => rows[0]))
	)

const appliedCount = (schema: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql
			.unsafe<{ n: number }>(`SELECT count(*)::int AS n FROM ${quoteIdent(schema)}.applied`)
			.withoutTransform.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

/** Holds the projector's lock in another transaction while `body` runs. */
const whileLockedInTransaction = <A, E, R>(key: string, body: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const held = yield* Deferred.make<void>()
		const release = yield* Deferred.make<void>()
		const holder = yield* Effect.forkChild(
			sql.withTransaction(
				sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.pipe(
					Effect.andThen(Deferred.succeed(held, undefined)),
					Effect.andThen(Deferred.await(release))
				)
			)
		)
		yield* Deferred.await(held)
		const result = yield* body
		yield* Deferred.succeed(release, undefined)
		yield* Fiber.join(holder)
		return result
	})

/** The common checks, for a unit whose schema is set up and whose checkpoint is at `start`. */
const behaviours = (unit: CatchUpUnit<string>, schema: string, store: StoreContext) =>
	Effect.gen(function* () {
		const step = stepOf(unit, store)
		const start = (yield* checkpointRow(schema, unit.id))?.checkpoint ?? 0
		const before = yield* appliedCount(schema)

		// Applies and advances (the other tag is passed over).
		yield* append(store, [...counted(100, 3), ...others(100, 2)])
		const first = yield* step(yield* head(store))
		expect(first._tag).toBe("Advanced")
		expect(first).toMatchObject({ from: start, to: yield* head(store), applied: 3, skipped: 0 })
		expect(yield* appliedCount(schema)).toBe(before + 3)
		const row = yield* checkpointRow(schema, unit.id)
		expect(row?.checkpoint).toBe(yield* head(store))

		// Up to date: nothing to do.
		expect((yield* step(yield* head(store)))._tag).toBe("UpToDate")

		// Empty step: no events of its tags, the checkpoint still advances.
		yield* append(store, others(200, 3))
		const empty = yield* step(yield* head(store))
		expect(empty).toMatchObject({ _tag: "Advanced", applied: 0, to: yield* head(store) })

		// A token above the head is read to the head, and says so.
		const ahead = yield* step((yield* head(store)) + 50)
		expect(ahead).toMatchObject({ _tag: "UpToDate", checkpoint: yield* head(store) })

		// The bound: two steps of at most 2 events for 3.
		yield* append(store, counted(300, 3))
		const bounded = yield* step(yield* head(store), 2)
		expect(bounded).toMatchObject({ _tag: "Advanced", applied: 2 })
		expect(CatchUp.reachedOf(bounded).pipe(Option.getOrThrow)).toBeLessThan(yield* head(store))
		const rest = yield* step(yield* head(store), 2)
		expect(rest).toMatchObject({ _tag: "Advanced", applied: 1, to: yield* head(store) })
		expect(yield* appliedCount(schema)).toBe(before + 6)

		// Busy while another transaction holds the lock; nothing applied.
		yield* append(store, counted(400, 1))
		const busy = yield* whileLockedInTransaction(
			leaseKey(schema, unit.id),
			step(yield* head(store))
		)
		expect(busy._tag).toBe("Busy")
		expect(yield* appliedCount(schema)).toBe(before + 6)

		// Two concurrent steps: each event applied once (a double would violate the key).
		yield* append(store, counted(500, 20))
		const target = yield* head(store)
		const outcomes = yield* Effect.all([step(target), step(target)], { concurrency: 2 })
		const tags = Arr.map(outcomes, (o) => o._tag).sort()
		expect(tags).toEqual(expect.arrayContaining(["Advanced"]))
		expect(Arr.every(tags, (t) => t === "Advanced" || t === "Busy" || t === "UpToDate")).toBe(true)
		const appliedTotal = Arr.reduce(outcomes, 0, (n, o) =>
			o._tag === "Advanced" ? n + o.applied : n
		)
		expect(appliedTotal).toBe(21)
		expect(yield* appliedCount(schema)).toBe(before + 27)
		expect((yield* checkpointRow(schema, unit.id))?.checkpoint).toBe(target)

		// GREATEST: a lower write never moves it back; a row ahead is UpToDate.
		const lower = yield* advanceCheckpointStep({
			schema,
			projectorId: unit.id,
			sequenceNumber: 1,
			oldestPendingPersistedAtMs: null,
		})
		expect(lower.checkpoint).toBe(target)
		expect(yield* step(1)).toMatchObject({ _tag: "UpToDate", checkpoint: target })

		// Paused: nothing done.
		yield* append(store, counted(600, 1))
		yield* Effect.flatMap(
			SqlClient.SqlClient,
			(sql) =>
				sql`UPDATE ${sql(schema)}.projection_checkpoints SET paused = true WHERE projection_id = ${unit.id}`
		)
		expect((yield* step(yield* head(store)))._tag).toBe("Paused")
		yield* Effect.flatMap(
			SqlClient.SqlClient,
			(sql) =>
				sql`UPDATE ${sql(schema)}.projection_checkpoints SET paused = false WHERE projection_id = ${unit.id}`
		)
		expect(yield* step(yield* head(store))).toMatchObject({ _tag: "Advanced", applied: 1 })
		return row
	})

describePg("the projector step", () => {
	it.live(
		"old builder: applies, advances, bounds, Busy, GREATEST, no double application, Paused",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					yield* ProjectorTesting.withOldProjector("counted", buildOld, store, (o) =>
						Effect.gen(function* () {
							// The runner's tenure ran the setup and claimed epoch 1.
							expect(yield* o.run).toBe(2)
							const row = yield* behaviours(buildOld(o.schema).catchUp, o.schema, store)
							// The step never touches the epoch.
							expect(row?.owner_epoch).toBe(1)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"declared runtime: applies, advances, bounds, Busy, GREATEST, no double application, Paused",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					yield* ProjectorTesting.withBuilt(declared, store, (h) =>
						Effect.gen(function* () {
							expect(yield* h.run).toBe(2)
							const row = yield* behaviours(h.projector.catchUp, h.schema, store)
							expect(row?.owner_epoch).toBe(1)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"Busy while a live runner holds the session lease (session vs transaction advisory locks conflict)",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					yield* ProjectorTesting.withOldProjector("counted_lease", buildOld, store, (o) =>
						Effect.gen(function* () {
							expect(yield* o.run).toBe(2)
							const unit = buildOld(o.schema).catchUp
							yield* append(store, counted(10, 1))
							// The runner: its tenure holds the session lease for as long as it runs.
							const runner = yield* Effect.forkChild(Effect.provide(o.projector.execute, store))
							// Wait until it holds the lease (it then applies the new event itself).
							yield* Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql<{ held: boolean }>`
									SELECT EXISTS (
										SELECT 1 FROM pg_locks
										WHERE locktype = 'advisory' AND granted
										  AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${leaseKey(o.schema, unit.id)}, 0)
									) AS held
								`.withoutTransform
							).pipe(
								Effect.flatMap((rows) =>
									rows[0]?.held === true ? Effect.void : Effect.fail("not yet" as const)
								),
								Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 100 })
							)
							expect((yield* stepOf(unit, store)(yield* head(store)))._tag).toBe("Busy")
							yield* Fiber.interrupt(runner)
							// Released with the session: the step runs (up to date or advancing).
							const after = yield* stepOf(unit, store)(yield* head(store))
							expect(["UpToDate", "Advanced"]).toContain(after._tag)
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"SetupMismatch: the declared model or version differs from the recorded setup; no setup at all",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 1))
					yield* ProjectorTesting.withBuilt(declared, store, (h) =>
						Effect.gen(function* () {
							yield* h.run
							yield* Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql`UPDATE ${sql(h.schema)}.projection_setup SET model_hash = 'other' WHERE projection_id = ${declared.id}`
							)
							yield* append(store, counted(2, 1))
							const mismatch = yield* stepOf(h.projector.catchUp, store)(yield* head(store))
							expect(mismatch._tag).toBe("SetupMismatch")
							expect(yield* appliedCount(h.schema)).toBe(1)
						})
					)
					// A schema with no setup recorded: refused, nothing created.
					yield* ProjectorTesting.withScratchSchema("counted_none", (schema) =>
						Effect.gen(function* () {
							const unit = buildOld(schema).catchUp
							const none = yield* stepOf(unit, store)(yield* head(store))
							expect(none._tag).toBe("SetupMismatch")
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"old builder with a setup identity: setup through the unit, the step compares the hash in every bundle",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					yield* ProjectorTesting.withScratchSchema("counted_identity", (schema) =>
						Effect.gen(function* () {
							const identified = (revision: number, padding: string) =>
								RelationalProjector.for(registry)
									.withId("counted_identity")
									.withName("Counted (identity)")
									.withSchema(schema)
									.events(["Counted"])
									.withSetupIdentity({ revision, tables: ["applied"] })
									// A different source text per "bundle" (esbuild renames identifiers).
									.setup((_sql, schemaSql) =>
										Effect.asVoid(
											schemaSql.unsafe(
												`CREATE TABLE IF NOT EXISTS applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)${padding}`
											)
										)
									)
									.handle("Counted", (e, _sql, schemaSql) =>
										Effect.asVoid(
											schemaSql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`
										)
									)
									.build().catchUp
							const runnerBundle = identified(1, "")
							const otherBundle = identified(1, " ")
							// Not set up yet: refused.
							expect((yield* stepOf(otherBundle, store)(yield* head(store)))._tag).toBe(
								"SetupMismatch"
							)
							// The DDL owner sets it up through the unit; the other bundle's step agrees.
							expect(yield* Effect.provide(runnerBundle.setup, store)).toEqual({
								ran: true,
								replay: false,
							})
							expect(yield* Effect.provide(otherBundle.setup, store)).toEqual({
								ran: false,
								replay: false,
							})
							expect(yield* stepOf(otherBundle, store)(yield* head(store))).toMatchObject({
								_tag: "Advanced",
								applied: 2,
							})
							// A new revision is a setup change: refused until its setup ran.
							const next = identified(2, "")
							yield* append(store, counted(3, 1))
							expect((yield* stepOf(next, store)(yield* head(store)))._tag).toBe("SetupMismatch")
							expect((yield* Effect.provide(next.setup, store)).ran).toBe(true)
							expect(yield* stepOf(next, store)(yield* head(store))).toMatchObject({
								_tag: "Advanced",
								applied: 1,
							})
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"old builder with a replay generation: raised over a recorded setup, the setup truncates and resets the checkpoint and reports a replay; a fresh schema does not replay",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					const identified = (schema: string, replay: number | undefined) =>
						RelationalProjector.for(registry)
							.withId("counted_replay")
							.withName("Counted (replay)")
							.withSchema(schema)
							.events(["Counted"])
							.withSetupIdentity({
								revision: 1,
								tables: ["applied"],
								...(replay === undefined ? {} : { replay }),
							})
							.setup((_sql, schemaSql) =>
								Effect.asVoid(
									schemaSql`CREATE TABLE IF NOT EXISTS applied (event_id TEXT PRIMARY KEY, n INTEGER NOT NULL)`
								)
							)
							// No ON CONFLICT: a replay over rows still there would fail.
							.handle("Counted", (e, _sql, schemaSql) =>
								Effect.asVoid(
									schemaSql`INSERT INTO applied (event_id, n) VALUES (${e.id}, ${e.payload.n})`
								)
							)
							.build().catchUp
					yield* ProjectorTesting.withScratchSchema("counted_replay", (schema) =>
						Effect.gen(function* () {
							const before = identified(schema, undefined)
							expect(yield* Effect.provide(before.setup, store)).toEqual({
								ran: true,
								replay: false,
							})
							expect(yield* stepOf(before, store)(yield* head(store))).toMatchObject({
								_tag: "Advanced",
								applied: 2,
							})
							// The generation raised: a setup change that truncates and resets.
							const raised = identified(schema, 1)
							expect((yield* stepOf(raised, store)(yield* head(store)))._tag).toBe("SetupMismatch")
							// A step (or a runner's lease) holding the unit's lock: the replay
							// waits for it, gives up under lock_timeout, and changes nothing.
							const held = yield* Effect.scoped(
								Effect.gen(function* () {
									const sql = yield* SqlClient.SqlClient
									const other = yield* sql.reserve
									yield* other.executeRaw("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
										leaseKey(schema, raised.id),
									])
									yield* Effect.addFinalizer(() =>
										Effect.ignore(
											other.executeRaw("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [
												leaseKey(schema, raised.id),
											])
										)
									)
									return yield* Effect.exit(Effect.provide(raised.setup, store))
								})
							)
							expect(Exit.isFailure(held)).toBe(true)
							expect(yield* appliedCount(schema)).toBe(2)
							expect(yield* Effect.provide(raised.setup, store)).toEqual({
								ran: true,
								replay: true,
							})
							expect(yield* appliedCount(schema)).toBe(0)
							const [recorded] = yield* Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql<{
										version: number
									}>`SELECT version FROM ${sql(schema)}.projection_setup WHERE projection_id = ${raised.id}`
							)
							expect(recorded?.version).toBe(1)
							expect((yield* checkpointRow(schema, raised.id))?.checkpoint).toBe(0)
							expect(yield* stepOf(raised, store)(yield* head(store))).toMatchObject({
								_tag: "Advanced",
								applied: 2,
							})
							expect(yield* appliedCount(schema)).toBe(2)
							// Recorded: the next setup (every later backfill) replays nothing.
							expect(yield* Effect.provide(raised.setup, store)).toEqual({
								ran: false,
								replay: false,
							})
						})
					)
					// A fresh schema has nothing to redo: set up at the generation, no replay.
					yield* ProjectorTesting.withScratchSchema("counted_replay_fresh", (schema) =>
						Effect.gen(function* () {
							const fresh = identified(schema, 1)
							expect(yield* Effect.provide(fresh.setup, store)).toEqual({
								ran: true,
								replay: false,
							})
							expect(yield* stepOf(fresh, store)(yield* head(store))).toMatchObject({
								_tag: "Advanced",
								applied: 2,
							})
						})
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	it.live(
		"the drain: every unit to the head within the budget; AtHead after; Busy under another holder; the owner applies a paused row",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, [...counted(1, 5), ...others(1, 5)])
					yield* ProjectorTesting.withScratchSchema("drain_a", (a) =>
						ProjectorTesting.withScratchSchema("drain_b", (b) =>
							Effect.gen(function* () {
								const units = [buildOld(a).catchUp, buildOldB(b).catchUp]
								yield* Effect.forEach(units, (u) => Effect.provide(u.setup, store), {
									discard: true,
								})
								const drain = (options?: { readonly owner?: boolean }) =>
									Effect.provide(
										Drain.run({
											units,
											budget: Duration.seconds(30),
											concurrency: 2,
											maxEvents: 2,
											...options,
										}),
										store
									)
								const first = yield* drain()
								expect(first.head).toBe(yield* head(store))
								expect(HashMap.size(first.byUnit)).toBe(2)
								expect(Drain.appliedOf(first)).toBe(10)
								expect(yield* appliedCount(a)).toBe(5)
								expect(yield* appliedCount(b)).toBe(5)
								// Caught up: one read per unit, no step.
								const second = yield* drain()
								expect(
									Arr.every(HashMap.toValues(second.byUnit), Drain.UnitDrain.$is("AtHead"))
								).toBe(true)
								// Another holder (the runner, a read): Busy, nothing applied twice.
								yield* append(store, counted(10, 1))
								const busy = yield* whileLockedInTransaction(
									leaseKey(a, "counted_old"),
									Effect.provide(
										Drain.run({ units: [units[0]], budget: Duration.seconds(30), concurrency: 1 }),
										store
									)
								)
								expect(HashMap.get(busy.byUnit, "counted_old")).toEqual(
									Option.some(Drain.UnitDrain.Busy({ steps: 0, applied: 0, skipped: 0 }))
								)
								// Paused: the drain leaves it; the DDL owner's run applies it.
								yield* Checkpoint.setPaused(a, "counted_old", true)
								const paused = yield* Effect.provide(
									Drain.run({ units: [units[0]], budget: Duration.seconds(30), concurrency: 1 }),
									store
								)
								expect(
									Option.map(HashMap.get(paused.byUnit, "counted_old"), (o) => o._tag)
								).toEqual(Option.some("Paused"))
								const owned = yield* drain({ owner: true })
								expect(Drain.appliedOf(owned)).toBe(2)
								expect(yield* appliedCount(a)).toBe(6)
								// Out of time: a zero budget starts no step.
								yield* append(store, counted(20, 1))
								const late = yield* Effect.provide(
									Drain.run({ units: [units[1]], budget: Duration.zero, concurrency: 1 }),
									store
								)
								expect(
									Option.map(HashMap.get(late.byUnit, "counted_old_b"), (o) => o._tag)
								).toEqual(Option.some("OutOfTime"))
							})
						)
					)
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		60_000
	)

	// Production's backfill (2026-11-06): the step read the store inside its
	// transaction, so a slow read (large payloads, a store pool shared by the
	// units) left the target session idle in transaction past RDS's 60 s,
	// and the server terminated it.
	it.live(
		"a slow store never leaves the target session idle in transaction",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* append(store, counted(1, 2))
					yield* ProjectorTesting.withBuilt(declared, store, (h) =>
						Effect.gen(function* () {
							expect(yield* h.run).toBe(2)
							yield* append(store, counted(10, 3))
							const to = yield* head(store)
							const outcome = yield* Effect.provide(
								h.projector.catchUp.step({ to, maxEvents: 1000 }),
								slowHead(store, Duration.millis(1500))
							)
							expect(outcome).toMatchObject({ _tag: "Advanced", applied: 3, to })
							expect(yield* appliedCount(h.schema)).toBe(5)
						})
					)
				})
			).pipe(Effect.provide(idleGuardLayer)),
		30_000
	)

	it.live("the drain: a unit whose step dies is Failed; the others go on", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* ProjectorTesting.memoryStore(registry)
				yield* append(store, counted(1, 3))
				yield* ProjectorTesting.withScratchSchema("drain_dies", (schema) =>
					Effect.gen(function* () {
						const unit = buildOld(schema).catchUp
						yield* Effect.provide(unit.setup, store)
						const dies: CatchUpUnit<string> = {
							...unit,
							id: "dies",
							step: () => Effect.die(new Error("ROLLBACK on a terminated session")),
						}
						const report = yield* Effect.provide(
							Drain.run({ units: [dies, unit], budget: Duration.seconds(30), concurrency: 1 }),
							store
						)
						expect(Option.map(HashMap.get(report.byUnit, "dies"), (o) => o._tag)).toEqual(
							Option.some("Failed")
						)
						expect(Option.map(HashMap.get(report.byUnit, unit.id), (o) => o._tag)).toEqual(
							Option.some("CaughtUp")
						)
						expect(yield* appliedCount(schema)).toBe(3)
					})
				)
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)

	it.live("the drain: a step that overruns its slice is retried smaller, down to one row", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* ProjectorTesting.memoryStore(registry)
				yield* append(store, counted(1, 3))
				yield* ProjectorTesting.withScratchSchema("drain_slice", (schema) =>
					Effect.gen(function* () {
						const unit = buildOld(schema).catchUp
						yield* Effect.provide(unit.setup, store)
						// A range whose steps of more than one row never end (production's
						// dispatch over a run of terminal events, 2026-11-06).
						const wedged: CatchUpUnit<string> = {
							...unit,
							step: (bound) => (bound.maxEvents > 1 ? Effect.never : unit.step(bound)),
						}
						const report = yield* Effect.provide(
							Drain.run({
								units: [wedged],
								budget: Duration.seconds(30),
								concurrency: 1,
								stepSlice: Duration.millis(200),
							}),
							store
						)
						expect(Option.map(HashMap.get(report.byUnit, unit.id), (o) => o._tag)).toEqual(
							Option.some("CaughtUp")
						)
						expect(yield* appliedCount(schema)).toBe(3)
					})
				)
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)
})

// Typed placement (inline projections design §7): the builders keep literal ids, checked at compile time.
export const _ids: readonly ["counted_new"] = [declared.catchUp.id]
export type _OldId = ReturnType<typeof buildOld>["catchUp"]["id"]
export const _oldId: _OldId = "counted_old"
