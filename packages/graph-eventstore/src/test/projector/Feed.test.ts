/**
 * The shared feed's window (shared feed plan §4.2–4.4, T2): the invariant
 * under random fills, trims and restarts, `take` on each branch, and the feed
 * over the memory store. The Postgres behaviour (late join under concurrent
 * appends, slow lanes, lease loss) is in Feed.pg.test.ts.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Schema as S, SubscriptionRef } from "effect"
import * as fc from "fast-check"
import * as Arr from "effect/Array"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { InMemoryStoreLayer } from "../../GraphEventStoreClientMemory.js"
import * as Feed from "../../projector/Feed.js"
import type { Entry, FeedItem, WindowState } from "../../projector/Feed.js"

// ============================================================================
// The window, as a model
// ============================================================================

interface Row {
	readonly seq: number
	readonly tag: string
	readonly bytes: number
}

const entryOf = (r: Row): Entry => ({
	seq: r.seq,
	tag: r.tag,
	// The window only reads `sequenceNumber` and `tag` of an item.
	item: { sequenceNumber: r.seq, tag: r.tag } as unknown as FeedItem,
	bytes: r.bytes,
})

/** Rows with gaps (burned numbers) and three tags. */
const rowsArb = fc
	.array(
		fc.record({
			gap: fc.integer({ min: 1, max: 4 }),
			tag: fc.constantFrom("A", "B", "C"),
			bytes: fc.integer({ min: 1, max: 5_000 }),
		}),
		{ minLength: 0, maxLength: 300 }
	)
	.map((specs) =>
		Arr.reduce(specs, [] as ReadonlyArray<Row>, (rows, s) => [
			...rows,
			{ seq: (rows.at(-1)?.seq ?? 0) + s.gap, tag: s.tag, bytes: s.bytes },
		])
	)

type Op =
	| { readonly _tag: "Fill"; readonly by: number; readonly page: number }
	| { readonly _tag: "Restart"; readonly below: number }

const opArb: fc.Arbitrary<Op> = fc.oneof(
	{
		weight: 8,
		arbitrary: fc.record({
			_tag: fc.constant("Fill" as const),
			by: fc.integer({ min: 0, max: 60 }),
			page: fc.integer({ min: 1, max: 40 }),
		}),
	},
	{
		weight: 1,
		arbitrary: fc.record({
			_tag: fc.constant("Restart" as const),
			below: fc.integer({ min: 0, max: 30 }),
		}),
	}
)

const capsArb = fc.record({
	events: fc.integer({ min: 0, max: 50 }),
	bytes: fc.integer({ min: 1, max: 60_000 }),
})

/** What the reader does: read `(hi, target]` a page at a time; a restart jumps to an empty window. */
const apply = (
	rows: ReadonlyArray<Row>,
	caps: Feed.WindowCaps,
	w: WindowState,
	op: Op
): WindowState => {
	const head = rows.at(-1)?.seq ?? 0
	if (op._tag === "Restart") return Feed.emptyWindow(Math.max(w.hi, Math.max(0, head - op.below)))
	const target = Math.min(head + 2, w.hi + op.by)
	const range = Arr.filter(rows, (r) => r.seq > w.hi && r.seq <= target)
	const page = Arr.take(range, op.page)
	const complete = range.length > op.page ? page.at(-1)!.seq : target
	return Feed.fill(w, Arr.map(page, entryOf), complete, caps)
}

const checkInvariant = (
	rows: ReadonlyArray<Row>,
	caps: Feed.WindowCaps,
	before: WindowState,
	w: WindowState
) => {
	// hi is monotone; lo never above hi
	expect(w.hi).toBeGreaterThanOrEqual(before.hi)
	expect(w.lo).toBeLessThanOrEqual(w.hi)
	// every stored row in (lo, hi] is present, in order, and nothing else
	expect(Arr.map(w.entries, (e) => e.seq)).toEqual(
		Arr.map(
			Arr.filter(rows, (r) => r.seq > w.lo && r.seq <= w.hi),
			(r) => r.seq
		)
	)
	// caps
	expect(w.entries.length).toBeLessThanOrEqual(Math.max(0, caps.events))
	expect(w.bytes).toBe(Arr.reduce(w.entries, 0, (n, e) => n + e.bytes))
	expect(w.bytes <= caps.bytes || w.entries.length <= 1).toBe(true)
}

describe("feed window", () => {
	// fast-check arbitraries, asserted directly: v4's `it.prop` takes effect
	// Arbitraries or Schemas.
	it("fills, trims and restarts keep (lo, hi] complete, hi monotone, caps respected", () =>
		fc.assert(
			fc.property(rowsArb, capsArb, fc.array(opArb, { maxLength: 40 }), (rows, caps, ops) => {
				Arr.reduce(ops, Feed.emptyWindow(0), (w, op) => {
					const next = apply(rows, caps, w, op)
					checkInvariant(rows, caps, w, next)
					return next
				})
			}),
			{ numRuns: 300 }
		))

	it("takeFromWindow gives the tag's rows of (cursor, upTo] up to the limit, and a sound upTo", () =>
		fc.assert(
			fc.property(
				rowsArb,
				fc.array(opArb, { maxLength: 20 }),
				fc.integer({ min: 0, max: 100 }),
				fc.integer({ min: 0, max: 100 }),
				fc.subarray(["A", "B", "C"]),
				fc.integer({ min: 1, max: 30 }),
				(rows, ops, c, u, tags, limit) => {
					const caps = { events: 1_000, bytes: Number.MAX_SAFE_INTEGER }
					const w = Arr.reduce(ops, Feed.emptyWindow(0), (acc, op) => apply(rows, caps, acc, op))
					if (w.hi === w.lo) return
					const cursor = w.lo + (c % (w.hi - w.lo + 1))
					const upTo = cursor + (u % (w.hi - cursor + 1))
					const wanted = new Set(tags)
					const taken = Feed.takeFromWindow(w, cursor, upTo, wanted, limit)
					const expected = Arr.filter(
						rows,
						(r) => r.seq > cursor && r.seq <= upTo && wanted.has(r.tag)
					)
					expect(Arr.map(taken.items, (i) => i.sequenceNumber)).toEqual(
						Arr.map(Arr.take(expected, limit), (r) => r.seq)
					)
					// Nothing of the tags lies in (cursor, upTo] beyond what was taken.
					expect(Arr.filter(expected, (r) => r.seq <= taken.upTo).length).toBe(taken.items.length)
					expect(taken.upTo).toBeLessThanOrEqual(upTo)
					// The cursor moves whenever the range is not empty.
					expect(taken.upTo > cursor || upTo === cursor).toBe(true)
				}
			),
			{ numRuns: 300 }
		))

	it("a single row larger than the byte cap stays; events = 0 empties the window", () => {
		const big = [
			entryOf({ seq: 1, tag: "A", bytes: 10 }),
			entryOf({ seq: 2, tag: "A", bytes: 999 }),
		]
		const kept = Feed.fill(Feed.emptyWindow(0), big, 2, { events: 10, bytes: 100 })
		expect([kept.lo, kept.hi, kept.entries.length]).toEqual([1, 2, 1])
		const none = Feed.fill(Feed.emptyWindow(0), big, 3, { events: 0, bytes: 100 })
		expect([none.lo, none.hi, none.entries.length]).toEqual([2, 3, 0])
	})
})

// ============================================================================
// The feed over the memory store
// ============================================================================

const registry = new EventRegistry()
	.defineGroups({ T: { label: "T", description: "" } })
	.add("A", { group: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })
	.add("B", { group: "T", payload: S.Struct({ n: S.Number }), backlinks: {} })

const base = DateTime.makeUnsafe("2026-10-15T00:00:00Z")

const appendMany = (from: number, count: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.concatAll(
				registry,
				Arr.map(Arr.range(from, from + count - 1), (i) =>
					DraftEventChain.create(registry).add({
						tag: i % 2 === 0 ? "A" : "B",
						payload: { n: i },
						backlinks: {},
						occurredAt: DateTime.add(base, { seconds: i }),
					})
				)
			)
		)
	)

const seqs = (items: ReadonlyArray<FeedItem>) => Arr.map(items, (i) => i.sequenceNumber)

describe("feed over the memory store", () => {
	it.effect(
		"takes from the window inside it, from the database behind it, nothing at the head",
		() =>
			Effect.gen(function* () {
				yield* appendMany(1, 20)
				const feed = yield* Feed.make({ windowEvents: 10, pollInterval: "20 millis" })
				const start = yield* SubscriptionRef.get(feed.position)
				yield* appendMany(21, 8)
				const head = yield* feed.awaitAbove(start + 7)
				expect(head).toBe(start + 8)
				const w = yield* feed.window
				expect([w.lo, w.hi, w.entries.length]).toEqual([start, head, 8])

				const inside = yield* feed.take("t", start + 2, new Set(["A"]), head, 100)
				expect(inside.source).toBe("window")
				expect(inside.upTo).toBe(head)
				expect(Arr.every(inside.items, (i) => i.tag === "A")).toBe(true)
				expect(seqs(inside.items)).toEqual(
					Arr.map(
						Arr.filter(w.entries, (e) => e.seq > start + 2 && e.tag === "A"),
						(e) => e.seq
					)
				)

				const behind = yield* feed.take("t", 3, new Set(["A", "B"]), head, 5)
				expect(behind.source).toBe("database")
				expect(seqs(behind.items)).toEqual([4, 5, 6, 7, 8])
				expect(behind.upTo).toBe(8)

				const atHead = yield* feed.take("t", head, new Set(["A"]), head, 5)
				expect(atHead.source).toBe("empty")
				expect(atHead.upTo).toBe(head)

				const stats = yield* feed.stats
				expect(stats.takes).toEqual({ window: 1, database: 1, empty: 1 })
			}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect(
		"FEED_WINDOW_EVENTS=0: the position follows the frontier, every take reads the database",
		() =>
			Effect.gen(function* () {
				const feed = yield* Feed.make({ windowEvents: 0, pollInterval: "20 millis" })
				yield* appendMany(1, 6)
				const head = yield* feed.awaitAbove(5)
				const w = yield* feed.window
				expect(w.entries.length).toBe(0)
				const taken = yield* feed.take("t", 0, new Set(["B"]), head, 100)
				expect(taken.source).toBe("database")
				expect(seqs(taken.items)).toEqual([1, 3, 5])
			}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)

	it.effect("startAt within the window: a restart near the head is served from memory", () =>
		Effect.gen(function* () {
			yield* appendMany(1, 20)
			const feed = yield* Feed.make({
				windowEvents: 10,
				pollInterval: "20 millis",
				startAt: Effect.succeed(Option.some(15)),
			})
			yield* feed.awaitAbove(19)
			const taken = yield* feed.take("t", 15, new Set(["A", "B"]), 20, 100)
			expect(taken.source).toBe("window")
			expect(seqs(taken.items)).toEqual([16, 17, 18, 19, 20])
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})
