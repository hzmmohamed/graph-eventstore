/**
 * Old-builder handlers interpolating `DateTime.Utc` values into `sql`/
 * `schemaSql` (RouteLab projector plan, 2026-11-01). Runs with `GES_PG_URL` set.
 *
 * `StoredEvent.occurredAt` and decoded `S.DateTimeUtc` payload fields are
 * Effect `DateTime.Utc` (`GraphNode.ts`). `@effect/sql-pg` 4.0.6 can infer a
 * parameter's Postgres type for a native `Date` but not for a `DateTime.Utc`
 * (`PgConnection.ts` only checks `instanceof Date`), so a handler that
 * interpolates one straight into a tagged-template call used to raise
 * `PgTypesCodecError: Cannot infer a PostgreSQL type for DateTime.Utc(...)`
 * the moment the old `RelationalProjector` runtime (`RelationalProjector.ts`)
 * handed it a live event to replay — exactly what happened in dev after an
 * event store reset: Dispatch, Network Model, Project Memberships,
 * Questionnaire and Traffic Count Planning all stopped on it.
 *
 * `makeDateTimeSafeSql` now converts every `DateTime.Utc` (recursively one
 * level into an array) to a native `Date` before the value reaches the
 * underlying `SqlClient`, so handlers can interpolate `event.occurredAt` and
 * DateTime payload fields exactly as written.
 */
import { describe, expect, it } from "@effect/vitest"
import { SqlClient } from "effect/sql"
import { DateTime, Effect, Schema as S } from "effect"

import { describePg } from "../postgresFixtures.js"
import { DraftEventChain } from "../../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../../graph-eventstore/src/EventRegistry.js"
import { EventStore } from "../../../../graph-eventstore/src/EventStore.js"
import { quoteIdent } from "../../../../graph-eventstore/src/projector/Emit.js"
import { RelationalProjector } from "../../../../graph-eventstore/src/RelationalProjector.js"
import * as ProjectorTesting from "../../../../graph-eventstore/src/projector/testing.js"

const registry = new EventRegistry()
	.add("Stamped", {
		domain: "T",
		payload: S.Struct({ at: S.DateTimeUtc }),
		backlinks: {},
	})
	.add("Measured", {
		domain: "T",
		payload: S.Struct({ values: S.Array(S.NullOr(S.Number)) }),
		backlinks: {},
	})

const occurredAt = DateTime.makeUnsafe("2026-10-29T07:00:00.000Z")
const payloadAt = DateTime.makeUnsafe("2026-10-29T08:30:00.000Z")

const history = DraftEventChain.create(registry).add("stamped", {
	tag: "Stamped",
	payload: { at: payloadAt },
	backlinks: {},
	occurredAt,
})

const buildOld = (schema: string) =>
	RelationalProjector.for(registry)
		.withId("stamp_old")
		.withName("Stamp (old)")
		.withSchema(schema)
		.events(["Stamped"])
		.setup((_sql, schemaSql) =>
			Effect.asVoid(
				schemaSql`CREATE TABLE IF NOT EXISTS stamps (
					id TEXT PRIMARY KEY,
					occurred_at TIMESTAMPTZ NOT NULL,
					payload_at TIMESTAMPTZ NOT NULL
				)`
			)
		)
		// Interpolates `event.occurredAt` (DateTime.Utc) and a decoded
		// DateTime.Utc payload field directly — the exact shape that crashed
		// the five old-builder projectors in dev.
		.handle(
			"Stamped",
			(e, _sql, schemaSql) => schemaSql`
				INSERT INTO stamps (id, occurred_at, payload_at)
				VALUES (${e.id}, ${e.occurredAt}, ${e.payload.at})
				ON CONFLICT (id) DO NOTHING
			`
		)
		.build()

// sql-pg 4.1.1 infers an array parameter's element OID per element: 31 is
// int4, 31.25 float8, 5e9 int8, and a mix failed with "Array parameter
// elements must have the same inferred OID" (production's backfill,
// 2026-11-06); `makeDateTimeSafeSql` binds those as literals. Only nulls
// failed with "Cannot infer the type of an array containing only null
// values" until sql-pg 4.2.0, which binds them itself.
const measured = [
	[31, 31.25, 5_000_000_000, null, -0.5],
	[null, null],
] as const

const buildMeasured = (schema: string) =>
	RelationalProjector.for(registry)
		.withId("measured_old")
		.withName("Measured (old)")
		.withSchema(schema)
		.events(["Measured"])
		.setup((_sql, schemaSql) =>
			Effect.asVoid(
				schemaSql`CREATE TABLE IF NOT EXISTS measures (
					event_id TEXT NOT NULL,
					i BIGINT NOT NULL,
					v DOUBLE PRECISION,
					PRIMARY KEY (event_id, i)
				)`
			)
		)
		.handle(
			"Measured",
			(e, _sql, schemaSql) => schemaSql`
				INSERT INTO measures (event_id, i, v)
				SELECT ${e.id}, u.i, u.v FROM unnest(${e.payload.values}::float8[]) WITH ORDINALITY AS u(v, i)
				ON CONFLICT DO NOTHING
			`
		)
		.build()

describePg("old RelationalProjector: array binding", () => {
	it.live("a handler binding number arrays mixing int4, int8, float8 and nulls catches up", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const store = yield* ProjectorTesting.memoryStore(registry)
				yield* Effect.provide(
					Effect.flatMap(EventStore, (s) =>
						s.append(
							DraftEventChain.concat(
								measured.map((values) =>
									DraftEventChain.create(registry).add({
										tag: "Measured",
										payload: { values },
										backlinks: {},
									})
								)
							)
						)
					),
					store
				)
				const rows = yield* ProjectorTesting.withOldProjector(
					"measured",
					buildMeasured,
					store,
					(o) =>
						Effect.gen(function* () {
							expect(yield* o.run).toBe(2)
							return yield* Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql.unsafe<{ v: number | null }>(
										`SELECT v FROM ${quoteIdent(o.schema)}.measures ORDER BY v IS NULL, v`
									).withoutTransform
							)
						})
				)
				expect(rows.map((r) => r.v)).toEqual([-0.5, 31, 31.25, 5_000_000_000, null, null, null])
			})
		).pipe(Effect.provide(ProjectorTesting.layer))
	)
})

describePg("old RelationalProjector: DateTime.Utc binding", () => {
	it.live(
		"a handler interpolating event.occurredAt and a DateTime payload field catches up and binds the right timestamps",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const store = yield* ProjectorTesting.memoryStore(registry)
					yield* Effect.provide(
						Effect.flatMap(EventStore, (s) => s.append(history)),
						store
					)
					const row = yield* ProjectorTesting.withOldProjector("stamp", buildOld, store, (o) =>
						Effect.gen(function* () {
							const checkpoint = yield* o.run
							expect(checkpoint).toBe(1)
							// Queried typed (not via to_jsonb) so timestamptz decodes to
							// a `Date` (PgTypes.ts), compared by epoch millis — avoids
							// pinning Postgres's own ISO text rendering of the offset.
							const rows = yield* Effect.flatMap(
								SqlClient.SqlClient,
								(sql) =>
									sql.unsafe<{
										occurred_at: Date
										payload_at: Date
									}>(`SELECT occurred_at, payload_at FROM ${quoteIdent(o.schema)}.stamps`)
										.withoutTransform
							)
							return rows[0]
						})
					)
					expect(row?.occurred_at.getTime()).toBe(DateTime.toEpochMillis(occurredAt))
					expect(row?.payload_at.getTime()).toBe(DateTime.toEpochMillis(payloadAt))
				})
			).pipe(Effect.provide(ProjectorTesting.layer)),
		30_000
	)
})
