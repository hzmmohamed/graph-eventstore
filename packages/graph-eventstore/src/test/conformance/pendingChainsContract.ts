/**
 * Pending chains (T19): `getPendingChains` groups the outbound queue the same
 * way on every store, through `buildPendingChains` (`src/PendingChains.ts`).
 * A chain starts at a pending event none of whose parents is pending, holds
 * what is reachable from it through pending children, parents first; chains
 * come in queue order; replicated, synced and local-only events are never in
 * one; the window and the budget apply to whole chains.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { hashEvent, toWireEventId } from "../../EventHash.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../EventStore.js"
import { SyncInbox, SyncQueue } from "../../SyncPorts.js"

import type { EventId } from "../../EventHash.js"
import type { EventChain } from "../../EventChain.js"
import type { EventIdBrand } from "../../GraphNode.js"
import type { FetchEventResponse } from "../../SyncPorts.js"
import type { ConformanceStore } from "./store.js"
import type { Capability } from "./capabilities.js"

const Named = S.Struct({ name: S.String })

const registry = new EventRegistry()
	.add("Root", { domain: "Test", payload: Named, backlinks: {} })
	.add("Child", { domain: "Test", payload: Named, backlinks: { root: "Root" } })
	.add("Grand", { domain: "Test", payload: Named, backlinks: { child: "Child" } })

const at = (iso: string) => DateTime.makeUnsafe(iso)
const T0 = at("2026-01-01T00:00:00Z")

const appendRoot = (name: string, occurredAt = T0) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry).add("root", {
				tag: "Root",
				payload: { name },
				backlinks: {},
				occurredAt,
			})
		)
	).pipe(Effect.map((r) => String(r.namedIds.root)))

const appendChild = (root: string, name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry)
				.add("child", (ctx) => ({
					tag: "Child",
					payload: { name },
					backlinks: { root: ctx.input("root", "Root") },
					occurredAt: T0,
				}))
				.provide({ root: root as EventIdBrand<"Root"> })
		)
	).pipe(Effect.map((r) => String(r.namedIds.child)))

const appendGrand = (child: string, name: string) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(registry)
				.add("grand", (ctx) => ({
					tag: "Grand",
					payload: { name },
					backlinks: { child: ctx.input("child", "Child") },
					occurredAt: T0,
				}))
				.provide({ child: child as EventIdBrand<"Child"> })
		)
	).pipe(Effect.map((r) => String(r.namedIds.grand)))

const chains = (options?: Parameters<SyncQueue["Service"]["getPendingChains"]>[1]) =>
	Effect.flatMap(SyncQueue, (queue) => queue.getPendingChains("device-1", options))

const idsOf = (found: ReadonlyArray<EventChain>) =>
	found.map((chain) => chain.events.map((e) => String(e.id)))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const describePendingChainsContract = (subject: ConformanceStore) =>
	describe.skipIf(!subject.capabilities.syncQueue)(`${subject.name}: pending chains`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore | Capability>) =>
			self.pipe(Effect.provide(subject.layer(registry)))

		it.effect("an empty queue has no chains", () =>
			run(Effect.gen(function* () {
				expect(yield* chains()).toEqual([])
			}))
		)

		it.effect("each chain carries its events as stored, a fresh id and the device", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					const child = yield* appendChild(root, "c")
					const found = yield* chains()
					expect(found).toHaveLength(1)
					const [chain] = found
					expect(chain.deviceId).toBe("device-1")
					expect(chain.chainId).toMatch(UUID)
					expect(chain.events).toEqual([
						{
							id: root,
							tag: "Root",
							payload: { name: "r" },
							backlinks: {},
							occurredAt: T0,
							rev: 0,
						},
						{
							id: child,
							tag: "Child",
							payload: { name: "c" },
							backlinks: { root },
							occurredAt: T0,
							rev: 0,
						},
					])
					const again = yield* chains()
					expect(again[0].chainId).not.toBe(chain.chainId)
					// Still pending until marked: the same events chain again.
					expect(idsOf(again)).toEqual(idsOf(found))
					yield* queue.recordSyncOutcome([root, child], { _tag: "Synced" })
					expect(yield* chains()).toEqual([])
				})
			)
		)

		it.effect("independent events are separate chains, in queue order", () =>
			run(
				Effect.gen(function* () {
					const a = yield* appendRoot("a")
					const b = yield* appendRoot("b")
					const c = yield* appendRoot("c")
					expect(idsOf(yield* chains())).toEqual([[a], [b], [c]])
				})
			)
		)

		it.effect("a chain holds what descends from its root, parents first, breadth first", () =>
			run(
				Effect.gen(function* () {
					const root = yield* appendRoot("r")
					const other = yield* appendRoot("o")
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					const g = yield* appendGrand(c1, "g")
					const c3 = yield* appendChild(other, "c3")
					expect(idsOf(yield* chains())).toEqual([
						[root, c1, c2, g],
						[other, c3],
					])
				})
			)
		)

		it.effect("a pending event under a synced parent roots its own chain", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const queue = yield* SyncQueue
					const root = yield* appendRoot("r")
					yield* queue.recordSyncOutcome([root], { _tag: "Synced" })
					const c1 = yield* appendChild(root, "c1")
					const c2 = yield* appendChild(root, "c2")
					const g = yield* appendGrand(c2, "g")
					expect(idsOf(yield* chains())).toEqual([[c1], [c2, g]])
				})
			)
		)

		it.effect.skipIf(!subject.capabilities.syncInbox)(
			"a replicated event is never in a chain; its local child is",
			() =>
				run(
					Effect.gen(function* () {
						const store = yield* EventStore
						const inbox = yield* SyncInbox
						const content = { tag: "Root", payload: { name: "remote" }, occurredAt: T0, backlinks: {} }
						const id = toWireEventId(hashEvent(content))
						const remote: FetchEventResponse = {
							...content,
							id: id as EventId,
							persistedAt: T0,
						}
						yield* inbox.insertReplicatedEvent(remote)
						const child = yield* appendChild(id, "local")
						expect(idsOf(yield* chains())).toEqual([[child]])
					})
				)
		)

		it.effect("the budget takes whole chains in order; the first is always taken", () =>
			run(
				Effect.gen(function* () {
					const a = yield* appendRoot("a")
					const a1 = yield* appendChild(a, "a1")
					const a2 = yield* appendChild(a, "a2")
					const b = yield* appendRoot("b")
					const c = yield* appendRoot("c")
					expect(idsOf(yield* chains({ maxChains: 2 }))).toEqual([[a, a1, a2], [b]])
					expect(idsOf(yield* chains({ maxEvents: 4 }))).toEqual([[a, a1, a2], [b]])
					expect(idsOf(yield* chains({ maxEvents: 1 }))).toEqual([[a, a1, a2]])
					expect(idsOf(yield* chains({ maxEvents: 5 }))).toEqual([[a, a1, a2], [b], [c]])
				})
			)
		)

		it.effect("the window admits chains by event time before the budget", () =>
			run(
				Effect.gen(function* () {
					yield* appendRoot("early", at("2026-01-01T00:00:00Z"))
					const mid = yield* appendRoot("mid", at("2026-01-02T00:00:00Z"))
					const late = yield* appendRoot("late", at("2026-01-03T00:00:00Z"))
					const from = DateTime.toEpochMillis(at("2026-01-02T00:00:00Z"))
					const admit = ({ first }: { readonly first: number }) => first >= from
					expect(idsOf(yield* chains({ admit }))).toEqual([[mid], [late]])
					expect(idsOf(yield* chains({ admit, maxChains: 1 }))).toEqual([[mid]])
				})
			)
		)
	})
