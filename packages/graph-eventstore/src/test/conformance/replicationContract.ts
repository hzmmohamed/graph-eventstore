/**
 * Replication (T19): `replicateFromRemote` and `insertReplicatedEvent` behave
 * the same on every store, through `src/Replication.ts`. A replicated event is
 * re-hashed, its tag must be registered and its parents stored with declared
 * tags, all before the "already held" shortcut; `replicateFromRemote` fetches
 * parents first and derives each closure locally.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Ref, Schema as S } from "effect"

import { hashEvent, toWireEventId } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore, EventStoreReader } from "../../EventStore.js"
import { EventNotFoundInRemoteError, Fetcher } from "../../SyncPorts.js"
import { SyncInbox } from "../../SyncPorts.js"

import type { EventId } from "../../EventHash.js"
import type { FetchEventResponse } from "../../SyncPorts.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

const Named = S.Struct({ name: S.String })

const registry = new EventRegistry()
	.add("Root", { identity: { key: ["name"] }, payload: Named, backlinks: {} })
	.add("Child", { identity: { key: ["root"] }, payload: Named, backlinks: { root: "Root" } })
	.add("Grand", { identity: { key: ["child"] }, payload: Named, backlinks: { child: "Child" } })
	.seal()

const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")

const remoteEvent = (
	tag: string,
	payload: unknown,
	backlinks: Record<string, EventId>
): FetchEventResponse => {
	const id = toWireEventId(hashEvent({ tag, payload, occurredAt: at, backlinks }))
	return { id, tag, payload, backlinks, occurredAt: at, persistedAt: at }
}

const root = remoteEvent("Root", { name: "r" }, {})
const child = remoteEvent("Child", { name: "c" }, { root: root.id })
const grand = remoteEvent("Grand", { name: "g" }, { child: child.id })

/** A remote holding `events`; counts every fetch it answers. */
const remote = (events: ReadonlyArray<FetchEventResponse>) =>
	Effect.gen(function* () {
		const fetched = yield* Ref.make<ReadonlyArray<string>>([])
		const byId = new Map(events.map((event) => [event.id as string, event]))
		const fetcher = Fetcher.of({
			fetchEvent: (eventId) =>
				Ref.update(fetched, (ids) => [...ids, eventId]).pipe(
					Effect.andThen(() => {
						const event = byId.get(eventId)
						return event === undefined
							? Effect.fail(new EventNotFoundInRemoteError({ eventId: eventId as EventId }))
							: Effect.succeed(event)
					})
				),
		})
		return { fetcher, fetched: Ref.get(fetched) }
	})

export const describeReplicationContract = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncInbox)(`${subject.name}: replication`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | EventStoreReader | Capability>) =>
			self.pipe(
				Effect.provideServiceEffect(EventStoreReader, EventStore),
				Effect.provide(subject.layer(registry))
			)

		const isHeld = (store: EventStore["Service"], id: string) =>
			store.getById(id as never).pipe(
				Effect.map(() => true),
				Effect.catchTag("EventNotFoundError", () => Effect.succeed(false))
			)

		describe("insertReplicatedEvent", () => {
			it.effect("refuses an event whose content does not hash to its id, and stores nothing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const tampered = { ...root, payload: { name: "tampered" } }
						const error = yield* inbox.insertReplicatedEvent(tampered).pipe(Effect.flip)
						expect(error._tag).toBe("ContentAddressMismatch")
						if (error._tag === "ContentAddressMismatch") {
							expect(error.requested).toBe(root.id)
							expect(error.computed).not.toBe(root.id)
						}
						expect(yield* isHeld(store, root.id)).toBe(false)
					})
				)
			)

			it.effect("re-hashes before the already-held shortcut", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						yield* inbox.insertReplicatedEvent(root)
						const error = yield* (yield* SyncInbox)
							.insertReplicatedEvent({ ...root, payload: { name: "tampered" } })
							.pipe(Effect.flip)
						expect(error._tag).toBe("ContentAddressMismatch")
						// A held event re-sent intact is still a no-op.
						yield* inbox.insertReplicatedEvent(root)
					})
				)
			)

			it.effect("refuses an event whose tag the registry does not declare", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const unknown = remoteEvent("Unknown", { name: "u" }, {})
						const error = yield* inbox.insertReplicatedEvent(unknown).pipe(Effect.flip)
						expect(error._tag).toBe("UnregisteredEventTag")
						if (error._tag === "UnregisteredEventTag") {
							expect(error).toMatchObject({ id: unknown.id, tag: "Unknown" })
						}
					})
				)
			)

			it.effect("refuses an absent parent with MissingCausalParent, and stores nothing", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const error = yield* inbox.insertReplicatedEvent(child).pipe(Effect.flip)
						expect(error).toMatchObject({ _tag: "MissingCausalParent", id: root.id })
						expect(yield* isHeld(store, child.id)).toBe(false)
					})
				)
			)
		})

		describe("replicateFromRemote", () => {
			it.effect("fetches parents first, derives each closure, then reports the event as held", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const { fetcher, fetched } = yield* remote([root, child, grand])
						const first = yield* (yield* SyncInbox)
							.replicateFromRemote(grand.id)
							.pipe(Effect.provideService(Fetcher, fetcher))
						expect(first._tag).toBe("Fetched")
						expect(first.event.id).toBe(grand.id)
						expect(yield* fetched).toEqual([grand.id, child.id, root.id])

						const held = yield* store.getById(grand.id as never)
						expect([...held.ancestorClosure].sort()).toEqual([child.id, root.id].sort())
						// Parents landed first: lower sequence numbers.
						const seq = (id: string) =>
							store.getById(id as never).pipe(Effect.map((node) => node.sequenceNumber))
						expect(yield* seq(root.id)).toBeLessThan(yield* seq(child.id))
						expect(yield* seq(child.id)).toBeLessThan(yield* seq(grand.id))

						const again = yield* (yield* SyncInbox)
							.replicateFromRemote(grand.id)
							.pipe(Effect.provideService(Fetcher, fetcher))
						expect(again._tag).toBe("AlreadyExists")
						expect(again.event).toMatchObject({
							id: grand.id,
							tag: "Grand",
							payload: grand.payload,
							backlinks: grand.backlinks,
						})
						expect(DateTime.toEpochMillis(again.event.occurredAt)).toBe(DateTime.toEpochMillis(at))
						expect(yield* fetched).toHaveLength(3)
					})
				)
			)

			it.effect("fetches only what the store does not hold", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						yield* inbox.insertReplicatedEvent(root)
						const { fetcher, fetched } = yield* remote([root, child])
						const result = yield* (yield* SyncInbox)
							.replicateFromRemote(child.id)
							.pipe(Effect.provideService(Fetcher, fetcher))
						expect(result._tag).toBe("Fetched")
						expect(yield* fetched).toEqual([child.id])
					})
				)
			)

			it.effect("refuses a remote event that does not hash to the requested id, fetching no parent", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const forged = { ...child, payload: { name: "forged" } }
						const { fetcher, fetched } = yield* remote([root, forged])
						const error = yield* (yield* SyncInbox)
							.replicateFromRemote(child.id)
							.pipe(Effect.provideService(Fetcher, fetcher), Effect.flip)
						expect(error._tag).toBe("ContentAddressMismatch")
						expect(yield* fetched).toEqual([child.id])
						expect(yield* isHeld(store, child.id)).toBe(false)
						expect(yield* isHeld(store, root.id)).toBe(false)
					})
				)
			)

			it.effect("reports a failed fetch as PersistedStorageError with the remote's error as cause", () =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const { fetcher } = yield* remote([])
						const error = yield* (yield* SyncInbox)
							.replicateFromRemote(root.id)
							.pipe(Effect.provideService(Fetcher, fetcher), Effect.flip)
						expect(error._tag).toBe("PersistedStorageError")
						if (error._tag === "PersistedStorageError") {
							expect(error.cause).toBeInstanceOf(EventNotFoundInRemoteError)
						}
					})
				)
			)
		})
	})
