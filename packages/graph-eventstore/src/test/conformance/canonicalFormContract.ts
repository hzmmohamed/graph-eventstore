/**
 * The canonical form, version 1 (ID02, `docs/spec/event-id.md` §2, §3, §6), the
 * same on every store: an append NFC-normalises its payload strings and refuses
 * U+0000 and lone surrogates; it records the payload revision as `rev`, outside
 * the id; a replicated insert refuses a non-canonical event with
 * `PayloadNotCanonical` before anything is stored, even when its id matches.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Result, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore, EventStoreReader } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { Fetcher } from "../../SyncPorts.js"
import { SyncInbox } from "../../SyncPorts.js"

import type { FetchEventResponse } from "../../SyncPorts.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

const registry = new EventRegistry()
	.add("Named", { identity: { key: ["name"] }, payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Revised", { identity: { key: ["name"] }, payload: S.Struct({ name: S.String }), backlinks: {} })
	.revisePayload("Revised", {
		payload: S.Struct({ name: S.String, city: S.String }),
		upcast: (old) => ({ ...old, city: "" }),
	})
	.seal()

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
const NFD = "René"
const NFC = "René"

/** A sent event whose id matches its content as given (hashed, never normalised). */
const sent = (payload: unknown, extra: Partial<FetchEventResponse> = {}): FetchEventResponse => ({
	id: toWireEventId(hashEvent({ tag: "Named", payload, occurredAt: at, backlinks: {} })),
	tag: "Named",
	payload,
	backlinks: {},
	occurredAt: at,
	persistedAt: at,
	...extra,
})

export const describeCanonicalFormContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: canonical form v1`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | EventStoreReader | Capability>) =>
			self.pipe(Effect.provideServiceEffect(EventStoreReader, EventStore), Effect.provide(subject.layer(registry)))

		const count = (tag: "Named" | "Revised") =>
			Effect.flatMap(EventStore, (store) => store.count(makeLineageEventFilter(registry, tag)))

		describe("append", () => {
			it.effect("NFC-normalises payload strings before hashing and storing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const { namedIds } = yield* store.append(
							DraftEventChain.create(registry).add("e", {
								tag: "Named",
								payload: { name: NFD },
								backlinks: {},
								occurredAt: at,
							})
						)
						const id = namedIds["e"]!
						expect(id).toBe(hashEvent({ tag: "Named", payload: { name: NFC }, occurredAt: at, backlinks: {} }))
						const node = yield* store.getById(id as never)
						expect(node.encodedPayload).toEqual({ name: NFC })
					})
				)
			)

			it.effect("refuses a payload holding U+0000 or a lone surrogate, and stores nothing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						for (const name of ["a\u0000b", "a\ud800b"]) {
							const result = yield* store
								.append(DraftEventChain.create(registry).add("e", { tag: "Named", payload: { name }, backlinks: {} }))
								.pipe(Effect.result)
							expect(Result.isFailure(result)).toBe(true)
							if (Result.isFailure(result)) {
								expect(result.failure._tag).toBe("ChainExecutionError")
								expect(result.failure.message).toContain("Payload not canonical")
							}
						}
						expect(yield* count("Named")).toBe(0)
					})
				)
			)

			it.effect("records the payload revision as rev, outside the id", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const { namedIds } = yield* store.append(
							DraftEventChain.create(registry)
								.add("named", { tag: "Named", payload: { name: "n" }, backlinks: {}, occurredAt: at })
								.add("revised", { tag: "Revised", payload: { name: "r", city: "Giza" }, backlinks: {}, occurredAt: at })
						)
						const named = yield* store.getById(namedIds["named"]! as never)
						const revised = yield* store.getById(namedIds["revised"]! as never)
						expect(named.rev).toBe(0)
						expect(revised.rev).toBe(1)
						expect(revised.id).toBe(
							hashEvent({ tag: "Revised", payload: { name: "r", city: "Giza" }, occurredAt: at, backlinks: {} })
						)
					})
				)
			)
		})

		describe.skipIf(!subject.capabilities.syncInbox)("replicated insert", () => {
			it.effect("refuses an NFD string with PayloadNotCanonical although its id matches, and stores nothing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const event = sent({ name: NFD })
						const error = yield* inbox.insertReplicatedEvent(event).pipe(Effect.flip)
						expect(error).toMatchObject({ _tag: "PayloadNotCanonical", reason: "not NFC", path: "/payload/name" })
						expect(yield* count("Named")).toBe(0)
					})
				)
			)

			it.effect("refuses U+0000, a lone surrogate and a rev that is not a revision, before hashing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const intact = sent({ name: "x" })
						const cases: ReadonlyArray<readonly [FetchEventResponse, string, string]> = [
							[{ ...intact, payload: { name: "a\u0000b" } }, "U+0000", "/payload/name"],
							[{ ...intact, payload: { name: "a\udc00b" } }, "lone surrogate", "/payload/name"],
							[{ ...intact, rev: -1 }, "rev not a revision", "/rev"],
						]
						for (const [event, reason, path] of cases) {
							const error = yield* inbox.insertReplicatedEvent(event).pipe(Effect.flip)
							expect(error).toMatchObject({ _tag: "PayloadNotCanonical", reason, path })
						}
						expect(yield* count("Named")).toBe(0)
					})
				)
			)

			it.effect("stores a sent rev and reads it back; rev does not enter the id", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const event = sent({ name: "x" }, { rev: 3 })
						yield* inbox.insertReplicatedEvent(event)
						// Read back as stored: rev 3 is newer than this registry
						// knows, so a decoding read reports it (NEWER_REVISION).
						const [node] = yield* store
							.query(makeLineageEventFilter(registry, "Named"), { decode: false })
							.pipe(Effect.flatMap(Stream.runCollect))
						expect(node?.rev).toBe(3)
					})
				)
			)

			it.effect("replicateFromRemote refuses a remote's non-canonical event", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const event = sent({ name: NFD })
						const error = yield* inbox.replicateFromRemote(event.id).pipe(
							Effect.provideService(Fetcher, Fetcher.of({ fetchEvent: () => Effect.succeed(event) })),
							Effect.flip
						)
						expect(error).toMatchObject({ _tag: "PayloadNotCanonical", reason: "not NFC" })
						expect(yield* count("Named")).toBe(0)
					})
				)
			)
		})
	})
