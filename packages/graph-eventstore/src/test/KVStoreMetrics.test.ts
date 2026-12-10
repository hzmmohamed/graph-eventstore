/**
 * The KV store's metrics hook (docs/plans/2026-11-29-observer-device-performance-plan.md, T1):
 * label resolution, and `scanned`/`hits` against the tag index.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { KVStoreLayer, make as makeKVEventStore } from "../GraphEventStoreClientKV.js"
import { resolveCallLabel, UNLABELLED, withStoreCallLabel } from "../KVStoreMetrics.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { ListenableKVLayerFrom, makeMemoryListenableKV } from "../ListenableKeyValueStoreMemory.js"

import type { KVStoreMetric } from "../KVStoreMetrics.js"

const registry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("UserAccountCreated", {
		group: "Test",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("NoteAdded", {
		group: "Test",
		payload: S.Struct({ text: S.String }),
		backlinks: { author: "UserAccountCreated" },
	})
	.add("PingAdded", {
		group: "Test",
		payload: S.Struct({ n: S.Number }),
		backlinks: { author: "UserAccountCreated" },
	})
	.seal()

/** A store over a fresh memory KV, with every metric collected into `seen`. */
const withMetrics = (seen: Array<KVStoreMetric> | undefined) =>
	KVStoreLayer(registry, {
		kv: makeMemoryListenableKV(),
		warmIndex: true,
		...(seen === undefined ? {} : { onMetric: (m: KVStoreMetric) => void seen.push(m) }),
	})

/** One user, 3 notes (one says "keep") and 5 pings: three tag buckets. */
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const { namedIds } = yield* store.append(
		DraftEventChain.create(registry).addWithRef("user", {
			tag: "UserAccountCreated",
			payload: { name: "Alice" },
			backlinks: {},
		})
	)
	yield* Effect.forEach(["keep", "drop", "drop too"], (text) =>
		store.append(
			DraftEventChain.create(registry).add({
				tag: "NoteAdded",
				payload: { text },
				backlinks: { author: namedIds.user },
			})
		)
	)
	yield* Effect.forEach([1, 2, 3, 4, 5], (n) =>
		store.append(
			DraftEventChain.create(registry).add({
				tag: "PingAdded",
				payload: { n },
				backlinks: { author: namedIds.user },
			})
		)
	)
})

const notes = makeLineageEventFilter(registry, "NoteAdded")
const keptNotes = makeLineageEventFilter(registry, "NoteAdded", {
	payload: { "==": [{ var: "text" }, "keep"] },
})
const pings = makeLineageEventFilter(registry, "PingAdded")

describe("KVStoreMetrics", () => {
	it.effect("the explicit label beats the span name", () =>
		Effect.gen(function* () {
			const label = yield* resolveCallLabel.pipe(
				withStoreCallLabel("WORK_LIST_QUERY"),
				Effect.withSpan("myWorkAtom")
			)
			expect(label).toBe("WORK_LIST_QUERY")
		})
	)

	it.effect("the span name is used when no label is set", () =>
		Effect.gen(function* () {
			const label = yield* resolveCallLabel.pipe(Effect.withSpan("myWorkAtom"))
			expect(label).toBe("myWorkAtom")
		})
	)

	it.effect("UNLABELLED is the default", () =>
		Effect.gen(function* () {
			expect(yield* resolveCallLabel).toBe(UNLABELLED)
		})
	)

	it.effect("a tag-filtered query visits its bucket only and counts what it emitted", () => {
		const seen: Array<KVStoreMetric> = []
		return Effect.gen(function* () {
			yield* seed
			const store = yield* EventStore
			seen.length = 0

			const all = yield* Stream.runCollect(
				yield* store.queryStream([notes]).pipe(Effect.withSpan("notesAtom"))
			)
			expect(Array.from(all)).toHaveLength(3)
			const kept = yield* Stream.runCollect(
				yield* store.queryStream([keptNotes]).pipe(withStoreCallLabel("KEPT"))
			)
			expect(Array.from(kept)).toHaveLength(1)

			const queries = seen.filter((m) => m.op === "QUERY_STREAM")
			expect(queries.map(({ label, scanned, hits }) => ({ label, scanned, hits }))).toEqual([
				{ label: "notesAtom", scanned: 3, hits: 3 },
				{ label: "KEPT", scanned: 3, hits: 1 },
			])
			expect(queries.every((m) => m.ms >= 0)).toBe(true)
		}).pipe(Effect.provide(withMetrics(seen)))
	})

	it.effect("a count reports its bucket and its result", () => {
		const seen: Array<KVStoreMetric> = []
		return Effect.gen(function* () {
			yield* seed
			const store = yield* EventStore
			seen.length = 0

			expect(yield* store.queryCount([pings])).toBe(5)
			expect(yield* store.queryCount([keptNotes])).toBe(1)
			expect(seen.map(({ op, label, scanned, hits }) => ({ op, label, scanned, hits }))).toEqual([
				{ op: "QUERY_COUNT", label: UNLABELLED, scanned: 5, hits: 5 },
				{ op: "QUERY_COUNT", label: UNLABELLED, scanned: 3, hits: 1 },
			])
		}).pipe(Effect.provide(withMetrics(seen)))
	})

	it.effect("the index build, appends, a subscribe and its publishes are reported", () => {
		const seen: Array<KVStoreMetric> = []
		return Effect.gen(function* () {
			yield* seed
			const store = yield* EventStore
			// The warm build ran on an empty store: one key read (the store's
			// instance id, minted first), no entries.
			expect(seen[0]).toMatchObject({ op: "INDEX_BUILD", scanned: 1, hits: 0 })
			// 9 single-event appends, each writing its one event.
			const appends = seen.filter((m) => m.op === "APPEND")
			expect(appends).toHaveLength(9)
			expect(appends.every((m) => m.hits === 1)).toBe(true)
			// No subscriber yet: each append publishes its arrival to nobody.
			const publishes = seen.filter((m) => m.op === "PUBLISH")
			expect(publishes).toHaveLength(9)
			expect(publishes.every((m) => m.scanned === 0 && m.hits === 1)).toBe(true)

			const user = yield* Stream.runHead(
				yield* store.queryStream([makeLineageEventFilter(registry, "UserAccountCreated")])
			)
			yield* Effect.scoped(
				Effect.gen(function* () {
					seen.length = 0
					yield* store.subscribe([pings])
					// The replay copies all 9 entries; the backlog is the 5 pings.
					expect(seen).toEqual([expect.objectContaining({ op: "SUBSCRIBE", scanned: 9, hits: 5 })])
					seen.length = 0
					yield* store.append(
						DraftEventChain.create(registry).add({
							tag: "PingAdded",
							payload: { n: 6 },
							backlinks: { author: Option.getOrThrow(user).id },
						})
					)
					expect(seen.find((m) => m.op === "PUBLISH")).toMatchObject({ scanned: 1, hits: 1 })
				})
			)
		}).pipe(Effect.provide(withMetrics(seen)))
	})

	it.effect("onMetric is never called when it is absent", () => {
		const seen: Array<KVStoreMetric> = []
		const kv = makeMemoryListenableKV()
		const open = (onMetric?: (m: KVStoreMetric) => void) =>
			makeKVEventStore(registry, {
				warmIndex: true,
				...(onMetric === undefined ? {} : { onMetric }),
			}).pipe(Effect.provide(ListenableKVLayerFrom(kv)))
		return Effect.gen(function* () {
			// A metered store over the same KV sees every write through its
			// listener, but reports only its own calls.
			yield* open((m) => void seen.push(m))
			seen.length = 0
			const plain = yield* open()
			yield* seed.pipe(Effect.provideService(EventStore, plain))
			expect(yield* plain.queryCount([pings])).toBe(5)
			yield* Stream.runDrain(yield* plain.queryStream([notes]))
			yield* Effect.scoped(plain.subscribe([pings]))
			expect(seen).toEqual([])
		}).pipe(Effect.scoped)
	})
})
