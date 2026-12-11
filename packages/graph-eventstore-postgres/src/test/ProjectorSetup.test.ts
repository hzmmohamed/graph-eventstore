import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Effect, Exit, Ref } from "effect"

import { projectorSetupHash, runGatedSetup } from "../../../graph-eventstore/src/ProjectorSetup.js"
import { isTransientCause } from "../../../graph-eventstore/src/TransientError.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

const schema = `test_projector_setup_${process.pid}`

const hash = (setupSource: string) =>
	projectorSetupHash({ schema, projectorId: "p", setupSource, builderDdl: "" })

const dropSchema = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
})

const withFreshSchema = <A, E, R>(test: Effect.Effect<A, E, R>) =>
	dropSchema.pipe(
		Effect.andThen(test),
		Effect.ensuring(Effect.orDie(dropSchema)),
		Effect.provide(TestSqlLayer)
	)

describePg("runGatedSetup", () => {
	it.effect("runs the DDL once per setup text, and again when it changes", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const runs = yield* Ref.make(0)
				const apply = Ref.update(runs, (n) => n + 1).pipe(
					Effect.andThen(sql`CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)`)
				)
				const setup = (source: string) =>
					runGatedSetup({ schema, projectorId: "p", setupHash: hash(source), apply }).pipe(
						Effect.map((o) => o.ran)
					)

				expect(yield* setup("v1")).toBe(true)
				expect(yield* setup("v1")).toBe(false)
				expect(yield* setup("v2")).toBe(true)
				expect(yield* setup("v2")).toBe(false)
				expect(yield* Ref.get(runs)).toBe(2)

				// search_path was the projector's schema while it ran
				const [row] = yield* sql<{ present: boolean }>`
					SELECT to_regclass(format('%I.things', ${schema}::text)) IS NOT NULL AS present`
				expect(row?.present).toBe(true)

				// Dropping the schema forgets the record: the next start rebuilds
				yield* dropSchema
				expect(yield* setup("v2")).toBe(true)
			})
		)
	)

	it.effect("rolls back and records nothing when the DDL fails", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const failing = runGatedSetup({
					schema,
					projectorId: "p",
					setupHash: hash("bad"),
					apply: sql`CREATE TABLE things (id TEXT PRIMARY KEY, id TEXT)`.pipe(Effect.asVoid),
				})
				expect(Exit.isFailure(yield* Effect.exit(failing))).toBe(true)
				const [row] = yield* sql<{ present: boolean }>`
					SELECT to_regclass(format('%I.projection_setup', ${schema}::text)) IS NOT NULL AS present`
				expect(row?.present).toBe(false)
			})
		)
	)

	it.effect("gives up a blocked lock wait with a transient lock timeout", () =>
		withFreshSchema(
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const table = (source: string, ddl: string) =>
					runGatedSetup({
						schema,
						projectorId: "p",
						setupHash: hash(source),
						apply: sql.unsafe(ddl).pipe(Effect.asVoid),
						lockTimeout: "300 millis",
					}).pipe(Effect.map((o) => o.ran))
				yield* table("v1", "CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY)")

				// A reader holding ACCESS SHARE in an open transaction, as a
				// long read-API query or another projector's restate would
				const exit = yield* Effect.scoped(
					Effect.gen(function* () {
						const reader = yield* sql.reserve
						yield* reader.executeRaw("BEGIN", [])
						yield* reader.executeRaw(`LOCK TABLE "${schema}".things IN ACCESS SHARE MODE`, [])
						yield* Effect.addFinalizer(() => Effect.ignore(reader.executeRaw("ROLLBACK", [])))
						return yield* Effect.exit(
							table("v2", "ALTER TABLE things ADD COLUMN IF NOT EXISTS name TEXT")
						)
					})
				)
				expect(Exit.isFailure(exit) && isTransientCause(exit.cause)).toBe(true)

				// Once the reader is gone, the same setup goes through
				expect(yield* table("v2", "ALTER TABLE things ADD COLUMN IF NOT EXISTS name TEXT")).toBe(
					true
				)
			})
		)
	)
})
