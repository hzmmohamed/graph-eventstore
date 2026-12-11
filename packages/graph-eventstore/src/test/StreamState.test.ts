/**
 * The durable stream state.
 *
 * What is tested here is the part persistence actually buys: a watermark that
 * survives a restart, so a scope whose seeds converged before can still report
 * itself converged while offline instead of failing. Everything else about
 * this store is a cache whose loss costs one probe.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option } from "effect"

import {
	deriveSeedKey,
	deriveStreamKey,
	ReplicationStreamDescriptor,
} from "../ReplicationStream.js"
import {
	isCold,
	isFresh,
	makeKVStreamStateStore,
	oldestSeedConvergedAt,
	recordedCounts,
	RUN_HISTORY_LIMIT,
	scopeConvergedAt,
	unconfirmedSeeds,
} from "../StreamState.js"

import type { StreamStateKV } from "../StreamState.js"
import type { StreamSeed } from "../ReplicationStream.js"
import type { RunStats } from "../Replicator.js"

const seed = (eventTag: string): StreamSeed => ({
	eventTag,
	payloadPredicate: true,
	tracesTo: {},
})

const scope = (name: string, seeds: ReadonlyArray<StreamSeed>) =>
	new ReplicationStreamDescriptor({
		name,
		seeds,
		key: deriveStreamKey(name, seeds),
	})

const A = seed("A")
const B = seed("B")
const C = seed("C")
const SCOPE = scope("scope", [A, B])

const AT = DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 14, 32))

const runStats = (over: Partial<RunStats> = {}): RunStats => ({
	streamKey: SCOPE.key,
	seedsSeen: 3,
	ancestorsSeen: 7,
	fetched: 5,
	alreadyLocal: 1,
	durationMs: 120,
	remoteCounts: { [deriveSeedKey(A)]: 42, [deriveSeedKey(B)]: 7 },
	convergedAt: AT,
	...over,
})

/** A Map-backed {@link StreamStateKV}. */
const makeMemoryKV = (): StreamStateKV => {
	const data = new Map<string, string>()
	return {
		getString: (key) => Option.fromNullishOr(data.get(key)),
		set: (key, value) => void data.set(key, value),
		remove: (key) => data.delete(key),
		getAllKeys: () => [...data.keys()],
	}
}

describe("makeKVStreamStateStore", () => {
	it.effect("a watermark survives the store being rebuilt", () =>
		Effect.gen(function* () {
			const kv: StreamStateKV = makeMemoryKV()

			const first = yield* makeKVStreamStateStore(kv)
			yield* first.recordRun(runStats())

			// A new store over the same key-value store — what an app restart looks
			// like. Without this, an offline restart turns every converged scope
			// back into a hard failure: blocked because the process died, not
			// because anything changed.
			const second = yield* makeKVStreamStateStore(kv)
			const state = yield* second.get(SCOPE)

			expect(recordedCounts(state)).toEqual({
				[deriveSeedKey(A)]: 42,
				[deriveSeedKey(B)]: 7,
			})
			expect(isFresh(state, DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 14, 32, 30)), 60_000)).toBe(
				true
			)
		})
	)

	it.effect("a seed added to a converged scope leaves the others converged", () =>
		Effect.gen(function* () {
			const store = yield* makeKVStreamStateStore(makeMemoryKV())
			yield* store.recordRun(runStats())

			// The same scope with one more seed — a new key, as any definition
			// change is. Keyed by scope, this read as never converged and an
			// offline device failed outright while holding everything A and B had
			// ever pulled.
			const widened = scope("scope", [A, B, C])
			const state = yield* store.get(widened)

			expect(isCold(state)).toBe(false)
			expect(unconfirmedSeeds(state)).toEqual([deriveSeedKey(C)])
			// But the scope as a whole has not converged, so it must not skip the
			// probe on the strength of A and B alone.
			expect(Option.isNone(scopeConvergedAt(state))).toBe(true)
			expect(isFresh(state, AT, 60_000)).toBe(false)
			expect(oldestSeedConvergedAt(state)).toStrictEqual(Option.some(AT))
		})
	)

	it.effect("an unknown scope reads as cold, with nothing to probe against", () =>
		Effect.gen(function* () {
			const store = yield* makeKVStreamStateStore(makeMemoryKV())
			const state = yield* store.get(SCOPE)
			// Cold has to stay distinguishable from "converged with no counts": the
			// probe treats no recorded counts as stale, so a store that
			// materialised empty watermarks on read would claim a convergence that
			// never happened.
			expect(isCold(state)).toBe(true)
			expect(recordedCounts(state)).toBeUndefined()
		})
	)

	it.effect("a record it cannot parse is treated as absent, not as fatal", () =>
		Effect.gen(function* () {
			const kv = makeMemoryKV()
			kv.set(`ges:sw:${deriveSeedKey(A)}`, "{ not json at all")

			const store = yield* makeKVStreamStateStore(kv)
			// Refusing to start because a cache entry changed shape would be a
			// self-inflicted outage; the only real cost of ignoring it is a probe.
			expect(isCold(yield* store.get(SCOPE))).toBe(true)
		})
	)

	it.effect("carries a scope-keyed watermark over to its seeds", () =>
		Effect.gen(function* () {
			const kv = makeMemoryKV()
			// What a device holds from before watermarks moved per seed.
			kv.set(
				"ges:ss:legacy",
				JSON.stringify({
					key: "legacy",
					lastConvergedAt: "2026-09-21T14:32:00.000Z",
					remoteCounts: { [deriveSeedKey(A)]: 42 },
					runs: [],
				})
			)

			const store = yield* makeKVStreamStateStore(kv)
			const state = yield* store.get(scope("renamed", [A, C]))

			// A converged under the old scope, so the new one is stale rather than
			// cold — which is what lets a device that upgraded offline keep working.
			expect(recordedCounts(state)).toEqual({ [deriveSeedKey(A)]: 42 })
			expect(unconfirmedSeeds(state)).toEqual([deriveSeedKey(C)])

			// Rewritten without the legacy fields, so the migration runs once.
			const rewritten = JSON.parse(Option.getOrThrow(kv.getString("ges:ss:legacy")))
			expect(rewritten.remoteCounts).toBeUndefined()
			expect(rewritten.lastConvergedAt).toBeUndefined()
		})
	)

	it.effect("the run ring is capped and newest-first", () =>
		Effect.gen(function* () {
			const store = yield* makeKVStreamStateStore(makeMemoryKV())

			for (let i = 0; i < RUN_HISTORY_LIMIT + 5; i++) {
				yield* store.recordRun(
					runStats({
						convergedAt: DateTime.makeUnsafe(Date.UTC(2026, 8, 21, 10, i)),
						fetched: i + 1,
					})
				)
			}

			const runs = (yield* store.get(SCOPE)).runs
			expect(runs.length).toBe(RUN_HISTORY_LIMIT)
			expect(runs[0]?.fetched).toBe(RUN_HISTORY_LIMIT + 5)
		})
	)

	it.effect("a run that moved nothing leaves no ring entry", () =>
		Effect.gen(function* () {
			const store = yield* makeKVStreamStateStore(makeMemoryKV())
			yield* store.recordRun(runStats({ fetched: 0 }))

			const state = yield* store.get(SCOPE)
			// Convergence advancing already says "we looked and agreed"; a ring
			// full of no-ops would bury the runs that actually moved data, which is
			// the only reason the ring exists on a phone with no remote logs.
			expect(state.runs).toEqual([])
			expect(Option.isSome(scopeConvergedAt(state))).toBe(true)
		})
	)

	it.effect("clear drops stream state and nothing else", () =>
		Effect.gen(function* () {
			const kv = makeMemoryKV()
			kv.set("ges:m:some-event", '{"tag":"X"}')

			const store = yield* makeKVStreamStateStore(kv)
			yield* store.recordRun(runStats())
			expect((yield* store.all).length).toBe(1)

			yield* store.clear
			expect((yield* store.all).length).toBe(0)
			expect(isCold(yield* store.get(SCOPE))).toBe(true)
			// The events share the key space, so a clear that reached them would
			// destroy the data it exists to describe.
			expect(Option.isSome(kv.getString("ges:m:some-event"))).toBe(true)
		})
	)
})
