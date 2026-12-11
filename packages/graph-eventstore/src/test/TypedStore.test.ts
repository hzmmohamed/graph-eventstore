/**
 * A store typed by its registry once (T30, DR-03): `EventStore.for(registry)`
 * and its reader and writer views give the store's own instance, typed by
 * `registry`, so no method takes a type argument; a registry whose events the
 * store does not declare (with the same definitions) is a defect.
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import { Cause, Effect, Exit, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore, EventStoreReader, EventStoreWriter } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { StoreRegistryMismatch } from "../StoreErrors.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = new EventRegistry()
	.add("BookAdded", { payload: S.Struct({ title: S.String }), backlinks: {}, identity: { key: ["title"] } })
	.add("BookLoaned", { payload: S.Struct({ days: S.Number }), backlinks: { book: "BookAdded" }, identity: "occurrence" })

const other = new EventRegistry().add("BookAdded", { payload: S.Struct({ title: S.String }), backlinks: {} })

const seed = DraftEventChain.create(registry)
	.add("book", { tag: "BookAdded", payload: { title: "Seeing Like a State" }, backlinks: {} })
	.add("loan", (ctx) => ({ tag: "BookLoaned", payload: { days: 14 }, backlinks: { book: ctx.refs.book } }))

describe("EventStore.for(registry)", () => {
	it.effect("infers events, tags and filters from the store", () =>
		Effect.gen(function* () {
			const store = yield* EventStore.for(registry)
			const { namedIds } = yield* store.append(seed)
			expectTypeOf(namedIds.loan).toEqualTypeOf<EventIdBrand<"BookLoaned">>()

			const loan = yield* store.getById(namedIds.loan, "BookLoaned")
			expectTypeOf(loan.payload).toEqualTypeOf<{ readonly days: number }>()
			expect(loan.payload.days).toBe(14)

			const any = yield* store.getById(namedIds.book)
			expectTypeOf(any.tag).toEqualTypeOf<"BookAdded" | "BookLoaned">()

			const loans = makeLineageEventFilter(registry, "BookLoaned", { tracesTo: { BookAdded: [namedIds.book] } })
			const context = yield* store.captureContext({ loans })
			const read = yield* Stream.runCollect(context.streams.loans)
			expectTypeOf(read[0]!.payload).toEqualTypeOf<{ readonly days: number }>()
			expect(read.map((event) => event.id)).toEqual([namedIds.loan])
			expect(yield* store.count(loans)).toBe(1)

			// @ts-expect-error -- a tag the registry does not declare
			store.getById(namedIds.book, "MemberRegistered")
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("refuses a chain with an unfilled input slot at the argument", () =>
		Effect.gen(function* () {
			const store = yield* EventStore.for(registry)
			const open = DraftEventChain.create(registry).add("loan", (ctx) => ({
				tag: "BookLoaned",
				payload: { days: 7 },
				backlinks: { book: ctx.input("book", "BookAdded") },
			}))
			// @ts-expect-error -- `book` is not provided
			const refused = () => store.append(open)
			expect(refused).toBeTypeOf("function")
			const untyped = yield* EventStore
			// @ts-expect-error -- the untyped store refuses it too
			const refusedUntyped = () => untyped.append(open)
			expect(refusedUntyped).toBeTypeOf("function")
			const { namedIds } = yield* store.append(seed)
			const appended = yield* store.append(open.provide({ book: namedIds.book }))
			expect(appended.insertedIds).toHaveLength(1)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("is the instance the layer provides, and so are the typed views", () =>
		Effect.gen(function* () {
			const untyped = yield* EventStore
			const typed = yield* EventStore.for(registry)
			expect(typed).toBe(untyped)
			const reader = yield* EventStoreReader.for(registry)
			const writer = yield* EventStoreWriter.for(registry)
			const { namedIds } = yield* writer.append(seed)
			const book = yield* reader.getById(namedIds.book, "BookAdded")
			expectTypeOf(book.payload).toEqualTypeOf<{ readonly title: string }>()
			expect(book.payload.title).toBe("Seeing Like a State")
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("accepts the registry's `.seal()` and a store opened with the sealed one", () =>
		Effect.gen(function* () {
			const sealed = registry.seal()
			const a = yield* EventStore.for(sealed).pipe(Effect.provide(InMemoryStoreLayer(registry)))
			const b = yield* EventStore.for(registry).pipe(Effect.provide(InMemoryStoreLayer(sealed)))
			expect(a.registry).toBe(registry)
			expect(b.registry).toBe(sealed)
		})
	)

	it.effect("is a defect for a registry with an event the store does not declare the same way", () =>
		Effect.gen(function* () {
			// `other` declares `BookAdded` with its own definition.
			const exit = yield* Effect.exit(EventStore.for(other).pipe(Effect.provide(InMemoryStoreLayer(registry))))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				const defect = Cause.squash(exit.cause)
				expect(defect).toBeInstanceOf(StoreRegistryMismatch)
				expect((defect as StoreRegistryMismatch).service).toBe("EventStore")
			}
			const reader = yield* Effect.exit(
				EventStoreReader.for(registry).pipe(Effect.provide(InMemoryStoreLayer(other)))
			)
			expect(Exit.isFailure(reader)).toBe(true)
		})
	)
})
