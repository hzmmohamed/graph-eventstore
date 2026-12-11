import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Option, Record as Rec, Ref, Schema as S, Stream } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Requirement from "../Requirement.js"
import {
	contextReadKey,
	dedupeContextFilters,
	memoizeContextStream,
	readContext,
} from "../ContextReads.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../EventStore.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"

import type { SealedEventRegistry } from "../EventRegistry.js"
import type { CaptureOptions, ReadContext } from "../ReadContext.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { FilterExpr, LineageEventFilter } from "../LineageEventFilter.js"

type Reg = typeof stressRegistry
type AnyFilter = LineageEventFilter<Reg>

const REASON = { reason: "test" }
const at = (iso: string) => DateTime.makeUnsafe(iso)

/** What a capture asked the store: the filters it was given, and the runs of their streams. */
interface Captured {
	filters: number
	runs: number
}

/**
 * The store, its `captureContext` counting the filters it captures and each
 * run of a captured stream (one store query).
 */
const countingStore = (captured: Captured) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const counted: typeof store = {
			...store,
			captureContext: <const F extends Record<string, FilterExpr<SealedEventRegistry>>>(filters: F) =>
				Effect.map(store.captureContext(filters), (context) => {
					captured.filters += Object.keys(filters).length
					return {
						...context,
						// TS limitation (as in the commands' dispatch tests): `streams` is a
						// mapped type over the generic filters, which `Rec.map` can't carry.
						streams: Rec.map(context.streams, (stream: Stream.Stream<unknown>) =>
							Stream.unwrap(
								Effect.sync(() => {
									captured.runs += 1
									return stream
								})
							)
						) as typeof context.streams,
					}
				}),
		}
		return counted
	})

/** `countingStore`'s capture, typed by the registry, for `readContext`. */
const countingCapture = (captured: Captured) =>
	Effect.gen(function* () {
		const counted = yield* countingStore(captured)
		const store = yield* EventStore.for(stressRegistry).pipe(Effect.provideService(EventStore, counted))
		return (filters: Record<string, FilterExpr<Reg>>, options: CaptureOptions<Record<string, FilterExpr<Reg>>>) =>
			store.captureContext(filters, options)
	})

/** An organization with `posts` posts. */
const seedPosts = (posts: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const { namedIds } = yield* store.append(
			DraftEventChain.create(stressRegistry).add("org", {
				tag: "Organization",
				payload: {},
				backlinks: {},
			})
		)
		yield* Effect.forEach(
			Array.from({ length: posts }, (_, n) => n),
			(n) =>
				store.append(
					DraftEventChain.create(stressRegistry).add({
						tag: "Post",
						payload: { title: `post ${n}` },
						backlinks: { org: namedIds.org },
					})
				)
		)
		return namedIds.org
	})

const posts = (org: EventIdBrand<"Organization">) =>
	makeLineageEventFilter(stressRegistry, "Post", { tracesTo: { Organization: [org] } })

describe("contextReadKey", () => {
	const org = "org-1" as EventIdBrand<"Organization">
	const other = "org-2" as EventIdBrand<"Organization">
	const key = (filter: Parameters<typeof contextReadKey>[0]) => contextReadKey(filter)
	const base = {
		_tag: "LineageEventFilter" as const,
		eventTag: "Comment",
		payloadPredicate: { and: [{ "==": [{ var: "text" }, "a"] }] } as unknown,
		tracesTo: { Organization: [org, other] } as Record<string, ReadonlyArray<string>>,
	}

	it("ignores the ancestors' order, grouping and repeats, and the predicate's key order", () => {
		expect(key({ ...base, tracesTo: { Organization: [other, org, org] } })).toBe(key(base))
		expect(key({ ...base, tracesTo: { Post: [other], Organization: [org] } })).toBe(key(base))
		expect(
			key({
				...base,
				payloadPredicate: { and: [{ "==": [{ var: "text" }, "a"] }] },
			})
		).toBe(key(base))
		expect(key({ ...base, payloadPredicate: { b: 1, a: 2 } })).toBe(
			key({ ...base, payloadPredicate: { a: 2, b: 1 } })
		)
		// An absent predicate reads as `true`, as in every store.
		expect(key({ ...base, payloadPredicate: undefined })).toBe(
			key({ ...base, payloadPredicate: true })
		)
		const window = { from: at("2026-11-01T00:00:00Z") }
		expect(key({ ...base, occurredAt: window })).toBe(
			key({ ...base, occurredAt: { from: at("2026-11-01T02:00:00+02:00") } })
		)
	})

	it("tells apart the tag, the predicate, the ancestors and the window", () => {
		expect(key({ ...base, eventTag: "Post" })).not.toBe(key(base))
		expect(key({ ...base, payloadPredicate: { "==": [{ var: "text" }, "b"] } })).not.toBe(key(base))
		expect(key({ ...base, tracesTo: { Organization: [org] } })).not.toBe(key(base))
		const from = at("2026-11-01T00:00:00Z")
		expect(key({ ...base, occurredAt: { from } })).not.toBe(key(base))
		expect(key({ ...base, occurredAt: { from } })).not.toBe(
			key({ ...base, occurredAt: { to: from } })
		)
	})

	it("keys ids as a set; absent (any id) and empty (none) are different reads", () => {
		expect(key({ ...base, ids: ["b", "a", "a"] })).toBe(key({ ...base, ids: ["a", "b"] }))
		expect(key({ ...base, ids: ["a"] })).not.toBe(key({ ...base, ids: ["a", "b"] }))
		expect(key({ ...base, ids: [] })).not.toBe(key(base))
		expect(key({ ...base, ids: ["a"] })).not.toBe(key(base))
	})
})

describe("dedupeContextFilters", () => {
	const org = "org-1" as EventIdBrand<"Organization">

	it("reads equal filters once, under the first key, and maps every key to it", () => {
		const { distinct, readOf } = dedupeContextFilters<AnyFilter>({
			a: posts(org),
			b: posts(org),
			c: makeLineageEventFilter(stressRegistry, "Video", { tracesTo: { Organization: [org] } }),
		})
		expect(Object.keys(distinct)).toEqual(["a", "c"])
		expect(readOf).toEqual({ a: "a", b: "a", c: "c" })
	})

	it("pins a read any declarer pins; reads it advisory only when every declarer does", () => {
		const mixed = dedupeContextFilters<AnyFilter>(
			{ advisory: posts(org), pinned: posts(org) },
			{ advisory: REASON }
		)
		expect(Object.keys(mixed.distinct)).toEqual(["advisory"])
		expect(mixed.advisory).toEqual({})

		const allAdvisory = dedupeContextFilters<AnyFilter>(
			{ a: posts(org), b: posts(org) },
			{ a: REASON, b: REASON }
		)
		expect(allAdvisory.advisory).toEqual({ a: REASON })
	})
})

describe("memoizeContextStream", () => {
	it.effect("runs the stream once, however often and concurrently it is consumed", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			const source = Stream.unwrap(
				Effect.as(
					Ref.update(runs, (n) => n + 1),
					Stream.make(1, 2, 3)
				)
			)
			const memo = yield* memoizeContextStream(source, yield* Ref.make(10), "Test")

			expect(yield* Ref.get(runs)).toBe(0)
			const results = yield* Effect.all(
				[Stream.runCollect(memo), Stream.runCollect(memo), Stream.runHead(memo)],
				{ concurrency: "unbounded" }
			)
			expect(yield* Stream.runCollect(memo)).toEqual([1, 2, 3])
			expect(results).toEqual([[1, 2, 3], [1, 2, 3], Option.some(1)])
			expect(yield* Ref.get(runs)).toBe(1)
		})
	)

	it.effect("past the budget, streams every run and gives its rows back", () =>
		Effect.gen(function* () {
			const runs = yield* Ref.make(0)
			const counted = <A>(stream: Stream.Stream<A>) =>
				Stream.unwrap(
					Effect.as(
						Ref.update(runs, (n) => n + 1),
						stream
					)
				)
			const budget = yield* Ref.make(3)

			const large = yield* memoizeContextStream(counted(Stream.range(1, 5)), budget, "Large")
			expect(yield* Stream.runCollect(large)).toEqual([1, 2, 3, 4, 5])
			expect(yield* Stream.runCollect(large)).toEqual([1, 2, 3, 4, 5])
			// The memo's attempt, then one run per consumption.
			expect(yield* Ref.get(runs)).toBe(3)
			expect(yield* Ref.get(budget)).toBe(3)

			// The budget it gave back memoizes a read that fits.
			const small = yield* memoizeContextStream(counted(Stream.make("a", "b")), budget, "Small")
			expect(yield* Stream.runCollect(small)).toEqual(["a", "b"])
			expect(yield* Stream.runCollect(small)).toEqual(["a", "b"])
			expect(yield* Ref.get(runs)).toBe(4)
			expect(yield* Ref.get(budget)).toBe(1)
		})
	)
})

describe("readContext", () => {
	it.layer(MemoryTestLayer())("dedupe and memo over the memory store", (it) => {
		it.effect("captures each distinct filter once and runs it at most once", () =>
			Effect.gen(function* () {
				const org = yield* seedPosts(3)
				const captured: Captured = { filters: 0, runs: 0 }
				const { streams, distinctReads, context } = yield* readContext(
					yield* countingCapture(captured),
					{
						a_posts: posts(org),
						b_posts: posts(org),
						query: posts(org),
						videos: makeLineageEventFilter(stressRegistry, "Video", {
							tracesTo: { Organization: [org] },
						}),
					},
					{ advisory: { query: REASON } }
				)
				expect(distinctReads).toBe(2)
				expect(captured.filters).toBe(2)
				expect(Object.keys(context.filters)).toEqual(["a_posts", "videos"])

				const titles = (key: string) =>
					Effect.map(Stream.runCollect(streams[key]!), (rows) =>
						rows.map((row) => (row as { payload: { title: string } }).payload.title)
					)
				const expected = ["post 0", "post 1", "post 2"]
				expect(yield* titles("a_posts")).toEqual(expected)
				expect(yield* titles("b_posts")).toEqual(expected)
				expect(yield* titles("query")).toEqual(expected)
				expect(yield* titles("a_posts")).toEqual(expected)
				// One run of the posts; nobody read the videos.
				expect(captured.runs).toBe(1)
			})
		)
	})

	it.layer(MemoryTestLayer())("row budget", (it) => {
		it.effect("takes the budget as an option: past it, every run reads again", () =>
			Effect.gen(function* () {
				const org = yield* seedPosts(2)
				const captured: Captured = { filters: 0, runs: 0 }
				const { streams } = yield* readContext(
					yield* countingCapture(captured),
					{ posts: posts(org) },
					{ rowBudget: 1 }
				)
				expect((yield* Stream.runCollect(streams.posts!)).length).toBe(2)
				expect((yield* Stream.runCollect(streams.posts!)).length).toBe(2)
				// The memo's attempt, then one run per consumption.
				expect(captured.runs).toBe(3)
			})
		)
	})

	// The conflict check stays exact: a read one declarer pins and another
	// reads advisory is pinned; one only advisory declarers read is not.
	it.layer(MemoryTestLayer())("conflicts", (it) => {
		const appendAfter = (pinned: boolean) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const org = yield* seedPosts(1)
				const { context } = yield* readContext(
					yield* countingCapture({ filters: 0, runs: 0 }),
					{
						advisory: posts(org),
						other: posts(org),
						unrelated: makeLineageEventFilter(stressRegistry, "Video", {
							tracesTo: { Organization: [org] },
						}),
					},
					{ advisory: pinned ? { advisory: REASON } : { advisory: REASON, other: REASON } }
				)
				// A post lands between the snapshot and the append.
				yield* store.append(
					DraftEventChain.create(stressRegistry).add({
						tag: "Post",
						payload: { title: "concurrent" },
						backlinks: { org },
					})
				)
				return yield* Effect.exit(
					store.append(
						DraftEventChain.create(stressRegistry).add({
							tag: "Video",
							payload: { url: "v" },
							backlinks: { org },
						}),
						{ validatedAgainst: context }
					)
				)
			})

		it.effect("an equal filter pinned by one declarer conflicts", () =>
			Effect.gen(function* () {
				const exit = yield* appendAfter(true)
				expect(Exit.isFailure(exit)).toBe(true)
				expect(JSON.stringify(exit)).toContain("OptimisticLockError")
			})
		)

		it.effect("an equal filter every declarer reads advisory doesn't", () =>
			Effect.gen(function* () {
				expect(Exit.isSuccess(yield* appendAfter(false))).toBe(true)
			})
		)
	})
})

// The builder: a `.query()` and two requirements declaring the same filter
// read it once, and the handler and both validations see the same rows.
const cmdRegistry = new CommandRegistry(stressRegistry)

const PostsCounted = (label: string, seen: Array<string>) =>
	Requirement.make(cmdRegistry, {
			name: `Posts counted ${label}`,
			description: "Reads the organization's posts twice.",
			errorTypeName: "NoPostsError",
			defaultMessage: "No posts.",
		})
		.input(S.Struct({ org: S.String }))
		.filters(({ org }) => ({ posts: posts(org as EventIdBrand<"Organization">) }))
		.validate((_input, context) =>
			Effect.gen(function* () {
				const first = yield* Stream.runCollect(context.posts)
				const again = yield* Stream.runCollect(context.posts)
				seen.push(`${label}:${first.length}:${again.length}`)
				return first.length > 0
			})
		)

describe("CommandBuilder context reads", () => {
	it.layer(MemoryTestLayer())("dedupe across requirements and queries", (it) => {
		it.effect("reads an equal filter once for the whole command", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const org = yield* seedPosts(2)
				const seen: Array<string> = []
				const command = cmdRegistry
					.defineCommand("CountPosts", { version: "1.0.0" })
					.withInput(S.Struct({ org: S.String }))
					.emits(["Video"])
					.require("first", PostsCounted("first", seen), (p) => ({ org: p.org }))
					.require("second", PostsCounted("second", seen), (p) => ({ org: p.org }))
					.query((p) => ({ posts: posts(p.org as EventIdBrand<"Organization">) }))
					.handlerEffect(({ payload, filterResults }, chain) =>
						Effect.map(Stream.runCollect(filterResults.queries.posts), (rows) => {
							seen.push(`handler:${rows.length}`)
							return chain.add({
								tag: "Video",
								payload: { url: "v" },
								backlinks: { org: payload.org as EventIdBrand<"Organization"> },
							})
						})
					)
					.build()

				const captured: Captured = { filters: 0, runs: 0 }
				const counted = yield* countingStore(captured)
				yield* command.execute({ org }).pipe(Effect.provideService(EventStore, counted))

				expect([...seen].sort()).toEqual(["first:2:2", "handler:2", "second:2:2"])
				expect(captured).toEqual({ filters: 1, runs: 1 })
			})
		)
	})
})
