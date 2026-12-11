import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Layer, Schema as S } from "effect"

import { EventStoreReader } from "../EventStore.js"
import { PersistedStorageError } from "../StoreErrors.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { eventIdSchema, liveEventNodeSchema } from "../StoreSchemas.js"
import { libraryRegistry, seedLibrary } from "./conformance/libraryRegistry.js"

const memory = InMemoryStoreLayer(libraryRegistry)

/** A reader whose every lookup fails with a storage error. */
const storageError = new PersistedStorageError({ message: "disk on fire" })
const failingReader = Layer.effect(
	EventStoreReader,
	Effect.map(EventStoreReader, (reader) => ({
		...reader,
		getById: () => Effect.fail(storageError),
	}))
).pipe(Layer.provide(memory))

const bookId = eventIdSchema(libraryRegistry, "BookAdded")
const bookNode = liveEventNodeSchema(libraryRegistry, "BookAdded")
const missing = "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

/** The issue's message, or a failure if the decode succeeded or died. */
const issueOf = <A, R>(decoded: Effect.Effect<A, S.SchemaError, R>) =>
	Effect.flip(decoded).pipe(Effect.map((error) => String(error)))

describe("eventIdSchema", () => {
	it.effect("decodes an existing id of the tag", () =>
		Effect.gen(function* () {
			const ids = yield* seedLibrary
			expect(yield* S.decodeUnknownEffect(bookId)(ids.book)).toBe(ids.book)
		}).pipe(Effect.provide(memory))
	)

	it.effect("refuses a missing id as not found", () =>
		Effect.gen(function* () {
			yield* seedLibrary
			const message = yield* issueOf(S.decodeUnknownEffect(bookId)(missing))
			expect(message).toContain("does not exist")
		}).pipe(Effect.provide(memory))
	)

	it.effect("refuses an id of another tag, naming its tag", () =>
		Effect.gen(function* () {
			const ids = yield* seedLibrary
			const message = yield* issueOf(S.decodeUnknownEffect(bookId)(ids.member))
			expect(message).toContain("has tag MemberRegistered, expected BookAdded")
		}).pipe(Effect.provide(memory))
	)

	it.effect("fails with the storage error when the store fails, never `false`", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(S.decodeUnknownEffect(bookId)(missing))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.squash(exit.cause)).toBe(storageError)
				expect(Cause.hasDies(exit.cause)).toBe(true)
			}
		}).pipe(Effect.provide(failingReader))
	)
})

describe("liveEventNodeSchema", () => {
	it.effect("decodes an existing id to its event", () =>
		Effect.gen(function* () {
			const ids = yield* seedLibrary
			const node = yield* S.decodeUnknownEffect(bookNode)(ids.book)
			expect(node.id).toBe(ids.book)
			expect(node.tag).toBe("BookAdded")
		}).pipe(Effect.provide(memory))
	)

	it.effect("refuses a missing id as not found", () =>
		Effect.gen(function* () {
			yield* seedLibrary
			const message = yield* issueOf(S.decodeUnknownEffect(bookNode)(missing))
			expect(message).toContain("not found")
		}).pipe(Effect.provide(memory))
	)

	it.effect("refuses an id of another tag with the mismatch, not re-wrapped", () =>
		Effect.gen(function* () {
			const ids = yield* seedLibrary
			const message = yield* issueOf(S.decodeUnknownEffect(bookNode)(ids.member))
			expect(message).toContain("has tag MemberRegistered, expected BookAdded")
			expect(message).not.toContain("Failed to fetch")
		}).pipe(Effect.provide(memory))
	)

	it.effect("fails with the storage error when the store fails", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(S.decodeUnknownEffect(bookNode)(missing))
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.squash(exit.cause)).toBe(storageError)
				expect(Cause.hasDies(exit.cause)).toBe(true)
			}
		}).pipe(Effect.provide(failingReader))
	)
})
