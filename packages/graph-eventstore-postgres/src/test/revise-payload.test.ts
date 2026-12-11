/**
 * `revisePayload` keeps payloads stored in an older shape readable: the event's
 * read schema is `Union(current, previous → upcast)`, while current-shape
 * payloads decode and encode unchanged. Every store reads through it (contract
 * rule 4): memory, SQLite and, with `GES_PG_URL`, Postgres.
 */
import { SqliteClient } from "@effect/sql-sqlite-node"
import { SqlClient } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Result, Schema as S, Stream } from "effect"

import { hashEvent, toWireEventId } from "../../../graph-eventstore/src/EventHash.js"
import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { Sequenced } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { PostgresStoreLayer } from "../Layers.js"
import { SqliteStoreLayerWith } from "graph-eventstore-sqlite"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { decodeStoredPayload } from "../../../graph-eventstore/src/Event.js"
import { SyncServer, SyncServerLive } from "../../../graph-eventstore/src/SyncServer.js"
import { pgEnabled, pgSkipReason, TestSqlLayer } from "./postgresFixtures.js"
import { SyncInbox } from "../../../graph-eventstore/src/SyncPorts.js"

import type { SealedEventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"

const registry = new EventRegistry()
	.add("ThingCreated", {
		domain: "Things",
		payload: S.Struct({ name: S.String, city: S.String }),
		backlinks: {},
	})
	.revisePayload("ThingCreated", {
		payload: S.Struct({
			name: S.String,
			city: S.String,
			area: S.Union([
				S.TaggedStruct("Defined", { name: S.NonEmptyString }),
				S.TaggedStruct("LegacyCity", { city: S.String }),
			]),
		}),
		upcast: (old) => ({
			...old,
			area: { _tag: "LegacyCity" as const, city: old.city },
		}),
	})

const thing = registry.events.ThingCreated

describe("revisePayload", () => {
	it.effect("decodes a current-shape payload as is", () =>
		Effect.gen(function* () {
			const current = {
				name: "Cairo survey",
				city: "Cairo",
				area: { _tag: "Defined", name: "Giza" },
			}
			expect(yield* S.decodeUnknownEffect(thing.payload)(current)).toEqual(current)
		})
	)

	it.effect("decodes a previous-shape payload through the upcast", () =>
		Effect.gen(function* () {
			const decoded = yield* S.decodeUnknownEffect(thing.payload)({
				name: "Cairo survey",
				city: "Cairo",
			})
			expect(decoded).toEqual({
				name: "Cairo survey",
				city: "Cairo",
				area: { _tag: "LegacyCity", city: "Cairo" },
			})
		})
	)

	it.effect("rejects an invalid current-shape payload instead of upcasting", () =>
		Effect.gen(function* () {
			const result = yield* S.decodeUnknownEffect(thing.payload)({
				name: "Cairo survey",
				city: "Cairo",
				area: { _tag: "Defined", name: "" },
			}).pipe(Effect.result)
			expect(result._tag).toBe("Failure")
		})
	)

	it.effect("encodes a current value to the current shape", () =>
		Effect.gen(function* () {
			const value = {
				name: "Cairo survey",
				city: "Cairo",
				area: { _tag: "LegacyCity" as const, city: "Cairo" },
			}
			expect(yield* S.encodeEffect(thing.payload)(value)).toEqual(value)
		})
	)

	it.effect("exposes the plain current schema as currentPayload", () =>
		Effect.sync(() => {
			expect(Object.keys(thing.currentPayload.fields)).toEqual(["name", "city", "area"])
		})
	)
})

/** The three stores of 0.1, each fresh per layer build. */
const stores: ReadonlyArray<{
	readonly name: string
	readonly skip: boolean
	readonly layer: (registry: SealedEventRegistry) => Layer.Layer<EventStore | Sequenced | SyncInbox, unknown>
}> = [
	{ name: "in-memory store", skip: false, layer: (r) => InMemoryStoreLayer(r) },
	{
		name: "SQLite store",
		skip: false,
		layer: (r) =>
			SqliteStoreLayerWith(r).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" }))),
	},
	{
		name: pgEnabled ? "Postgres store" : `Postgres store (${pgSkipReason})`,
		skip: !pgEnabled,
		layer: (r) => {
			// Bound before returning: a contextually typed return narrows the
			// tap's context to EventStore, and SqlClient then looks unprovided.
			const layer = PostgresStoreLayer(r, { tableName: "revise_payload_events" }).pipe(
				Layer.provideMerge(TestSqlLayer),
				Layer.tap((context) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						yield* sql`DELETE FROM ${sql("revise_payload_events")}`
					}).pipe(Effect.provide(context), Effect.orDie)
				)
			)
			return layer
		},
	},
]

const old = {
	tag: "ThingCreated",
	payload: { name: "Cairo survey", city: "Cairo" },
	occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
	backlinks: {},
}
const oldId = toWireEventId(hashEvent(old))
const insertOld = Effect.gen(function* () {
	const store = yield* EventStore
	const inbox = yield* SyncInbox
	yield* inbox.insertReplicatedEvent({ ...old, id: oldId, persistedAt: old.occurredAt })
	return store
})

for (const subject of stores) {
	describe.skipIf(subject.skip)(`revisePayload: ${subject.name}`, () => {
		it.effect("reads an old-shape event upcast, keeping the stored bytes", () =>
			Effect.gen(function* () {
				const store = yield* insertOld
				const [read] = yield* store
					.query(makeLineageEventFilter(registry, "ThingCreated"))
					.pipe(Effect.flatMap(Stream.runCollect))
				const byId = yield* store.getById(oldId)
				const upcast = { ...old.payload, area: { _tag: "LegacyCity", city: "Cairo" } }
				const [stored] = yield* store
					.query(makeLineageEventFilter(registry, "ThingCreated"), { decode: false })
					.pipe(Effect.flatMap(Stream.runCollect))
				expect([read?.payload, byId.payload, stored?.encodedPayload]).toEqual([
					upcast,
					upcast,
					old.payload,
				])
			}).pipe(Effect.provide(subject.layer(registry)))
		)

		it.effect("sync serves an old-shape event with the bytes its id hashes", () =>
			Effect.gen(function* () {
				yield* insertOld
				const served = yield* (yield* SyncServer).fetchEvent({ eventId: oldId })
				expect(served.payload).toEqual(old.payload)
				expect(hashEvent(served)).toBe(oldId)
			}).pipe(Effect.provide(SyncServerLive.pipe(Layer.provideMerge(subject.layer(registry)))))
		)
	})
}

/** Why a stored row is unreadable, the same on every store (`evolution.md` §2 rule 2). */
describe("decodeStoredPayload", () => {
	const row = (tag: string, payload: unknown, rev?: number) => ({
		id: "e1",
		tag,
		sequenceNumber: 7,
		payload,
		rev,
	})
	const reasonOf = (result: Result.Result<unknown, { readonly reason: string }>) =>
		Result.isFailure(result) ? result.failure.reason : "decoded"

	it("decodes a previous-shape row through the upcast", () => {
		expect(
			Result.getOrThrow(decodeStoredPayload(registry, row("ThingCreated", old.payload)))
		).toEqual({ ...old.payload, area: { _tag: "LegacyCity", city: "Cairo" } })
	})

	it("names each reason a row cannot be read", () => {
		expect([
			reasonOf(decodeStoredPayload(registry, row("Gone", {}))),
			reasonOf(decodeStoredPayload(registry, row("ThingCreated", old.payload, 2))),
			reasonOf(decodeStoredPayload(registry, row("ThingCreated", { name: 1 }))),
			reasonOf(decodeStoredPayload(registry, row("ThingCreated", old.payload, 1))),
		]).toEqual(["UNKNOWN_TAG", "NEWER_REVISION", "PAYLOAD", "decoded"])
	})
})
