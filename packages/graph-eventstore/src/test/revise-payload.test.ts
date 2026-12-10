/**
 * `revisePayload` keeps payloads stored in an older shape readable: the event's
 * read schema is `Union(current, previous → upcast)`, while current-shape
 * payloads decode and encode unchanged.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Layer, Schema as S } from "effect"

import { hashEvent, toWireEventId } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { SyncServer, SyncServerLive } from "../SyncServer.js"

const registry = new EventRegistry()
	.defineGroups({ Things: { label: "Things", description: "Things" } })
	.add("ThingCreated", {
		group: "Things",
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

	it.effect("sync serves an old-shape event with the bytes its id hashes", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const old = {
				tag: "ThingCreated",
				payload: { name: "Cairo survey", city: "Cairo" },
				occurredAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
				backlinks: {},
			}
			const id = toWireEventId(hashEvent(old))
			yield* store.insertReplicatedEvent({
				...old,
				id,
				persistedAt: old.occurredAt,
			})

			const served = yield* (yield* SyncServer).fetchEvent({ eventId: id })
			expect(served.payload).toEqual(old.payload)
			expect(hashEvent(served)).toBe(id)
		}).pipe(Effect.provide(SyncServerLive.pipe(Layer.provideMerge(InMemoryStoreLayer(registry)))))
	)
})
