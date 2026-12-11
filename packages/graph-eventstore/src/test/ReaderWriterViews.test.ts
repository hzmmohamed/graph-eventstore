/**
 * The reader and writer services are picks of the store's, and the views a
 * store layer provides are its one instance's own functions (T20, B9).
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import {
	EventStore,
	EventStoreReader,
	EventStoreWriter,
	readerOf,
	writerOf,
} from "../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"

type Store = EventStore["Service"]

type ReaderMembers =
	| "registry"
	| "getLatestSequenceNumber"
	| "safeFrontier"
	| "unregisteredTagsBetween"
	| "safeFrontierChanges"
	| "readRange"
	| "subscribe"
	| "getById"
	| "captureContext"
	| "queryStream"
	| "queryEncodedStream"
	| "queryCount"
	| "subscribeToLatestSequence"
	| "getPendingLocalEvents"
	| "getPendingChains"

type WriterMembers =
	| "registry"
	| "append"
	| "replicateFromRemote"
	| "insertReplicatedEvent"
	| "markEventsSynced"

const registry = new EventRegistry().add("Ping", {
	domain: "Test",
	payload: S.Struct({ n: S.Number }),
	backlinks: {},
})

describe("reader and writer views", () => {
	it("EventStoreReader's members equal the pick of EventStore's", () => {
		expectTypeOf<EventStoreReader["Service"]>().toEqualTypeOf<Pick<Store, ReaderMembers>>()
		// One signature for getPendingChains, scope and options included.
		expectTypeOf<EventStoreReader["Service"]["getPendingChains"]>().toEqualTypeOf<
			Store["getPendingChains"]
		>()
	})

	it("EventStoreWriter's members equal the pick of EventStore's", () => {
		expectTypeOf<EventStoreWriter["Service"]>().toEqualTypeOf<Pick<Store, WriterMembers>>()
	})

	it.effect("a store layer's reader and writer are views of its one instance", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const reader = yield* EventStoreReader
			const writer = yield* EventStoreWriter
			expect(reader).toEqual(readerOf(store))
			expect(writer).toEqual(writerOf(store))
			expect(reader.subscribe).toBe(store.subscribe)
			expect(writer.append).toBe(store.append)
			// Memory has no safe frontier: the optional member stays out.
			expect("safeFrontier" in reader).toBe(false)
			expect(Object.keys(writer).sort()).toEqual(
				["append", "insertReplicatedEvent", "markEventsSynced", "registry", "replicateFromRemote"]
			)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})
