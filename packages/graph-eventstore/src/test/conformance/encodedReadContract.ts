import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S, SchemaTransformation, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { or } from "../../Filter.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"

import { sequenceRange } from "../../Position.js"
import type { EventIdBrand } from "../../GraphNode.js"
import type { QueryBounds } from "../../Position.js"
import type { LineageEventFilter } from "../../LineageEventFilter.js"
import type { ConformanceStore } from "./store.js"

/**
 * `queryEncodedStream`, the same in every store: for the same filters and
 * bounds it returns the same events in the same order as `queryStream`, each
 * with the payload exactly as stored (the encoded form) and the same metadata,
 * and it never runs the payload's decode.
 */

/** Payload decodes run so far; the encoded read must not add any. */
const decodes = { count: 0 }

/** A number stored as a string, counting its decodes. */
const CountedNumber = S.String.pipe(
	S.decodeTo(
		S.Number,
		SchemaTransformation.transform({
			decode: (s: string) => {
				decodes.count += 1
				return Number(s)
			},
			encode: (n: number) => String(n),
		})
	)
)

export const encodedRegistry = new EventRegistry()
	.add("Network", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Item", {
		domain: "Test",
		payload: S.Struct({ name: S.String, count: CountedNumber }),
		backlinks: { network: "Network" },
	})
	.add("Note", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })

type Reg = typeof encodedRegistry

const T0 = 1_700_000_000_000

const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const networks = yield* Effect.forEach(["n1", "n2"], (name) =>
		Effect.map(
			store.append(
				DraftEventChain.create(encodedRegistry).add("network", {
					tag: "Network",
					payload: { name },
					backlinks: {},
				})
			),
			(r) => r.namedIds.network
		)
	)
	const [n1, n2] = [networks[0]!, networks[1]!]
	const placed: ReadonlyArray<readonly [EventIdBrand<"Network">, string, number]> = [
		[n1, "a", 1],
		[n2, "b", 2],
		[n1, "c", 3],
		[n1, "d", 4],
	]
	const items = yield* Effect.forEach(placed, ([network, name, n]) =>
		Effect.map(
			store.append(
				DraftEventChain.create(encodedRegistry).add("item", {
					tag: "Item",
					payload: { name, count: String(n) },
					backlinks: { network },
					occurredAt: DateTime.makeUnsafe(T0 + n * 1_000),
				})
			),
			(r) => r.namedIds.item
		)
	)
	yield* store.append(
		DraftEventChain.create(encodedRegistry).add({
			tag: "Note",
			payload: { name: "x" },
			backlinks: {},
			occurredAt: DateTime.makeUnsafe(T0 + 2_500),
		})
	)
	return { n1, n2, items }
})

/** Both reads of the same filters and bounds. */
const bothReads = (
	filters: ReadonlyArray<LineageEventFilter<Reg>>,
	bounds?: QueryBounds
) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const live = Array.from(
			yield* store
				.queryStream(or(...filters), bounds as QueryBounds)
				.pipe(Effect.flatMap(Stream.runCollect))
		)
		const before = decodes.count
		const encoded = Array.from(
			yield* store
				.queryEncodedStream(or(...filters), bounds as QueryBounds)
				.pipe(Effect.flatMap(Stream.runCollect))
		)
		return { live, encoded, decodesDuringEncodedRead: decodes.count - before }
	})

export const describeEncodedReadContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: encoded read`, () => {
		it.effect("returns queryStream's events, in its order, for the same filters", () =>
			Effect.gen(function* () {
				const { n1, items } = yield* seed
				const cases: ReadonlyArray<ReadonlyArray<LineageEventFilter<Reg>>> = [
					[makeLineageEventFilter(encodedRegistry, "Item")],
					[makeLineageEventFilter(encodedRegistry, "Item", { tracesTo: { Network: [n1] } })],
					[
						makeLineageEventFilter(encodedRegistry, "Item", {
							payload: { "==": [{ var: "name" }, "c"] },
						}),
					],
					[makeLineageEventFilter(encodedRegistry, "Item", { ids: [items[3]!, items[0]!] })],
					[
						makeLineageEventFilter(encodedRegistry, "Item", {
							occurredAt: {
								from: DateTime.makeUnsafe(T0 + 2_000),
								to: DateTime.makeUnsafe(T0 + 4_000),
							},
						}),
					],
					[
						makeLineageEventFilter(encodedRegistry, "Item"),
						makeLineageEventFilter(encodedRegistry, "Note"),
					],
					[makeLineageEventFilter(encodedRegistry, "Item", { ids: [] })],
				]
				const reads = yield* Effect.forEach(cases, (filters) => bothReads(filters))
				expect(reads.map((r) => r.encoded.map((e) => e.id))).toEqual(
					reads.map((r) => r.live.map((e) => e.id))
				)
				// The cases are not vacuous.
				expect(reads.map((r) => r.live.length)).toEqual([4, 3, 1, 2, 2, 5, 0])
			}).pipe(Effect.provide(subject.layer(encodedRegistry)))
		)

		it.effect("returns each payload as stored, with queryStream's metadata, decoding none", () =>
			Effect.gen(function* () {
				const { n1 } = yield* seed
				const { live, encoded, decodesDuringEncodedRead } = yield* bothReads([
					makeLineageEventFilter(encodedRegistry, "Item", { tracesTo: { Network: [n1] } }),
				])
				expect(decodesDuringEncodedRead).toBe(0)
				expect(encoded.map((e) => e.encodedPayload)).toEqual([
					{ name: "a", count: "1" },
					{ name: "c", count: "3" },
					{ name: "d", count: "4" },
				])
				expect(
					encoded.map((e) => ({
						id: e.id,
						tag: e.tag,
						encodedPayload: e.encodedPayload,
						encodedBacklinks: e.encodedBacklinks,
						sequenceNumber: e.sequenceNumber,
						occurredAt: DateTime.toEpochMillis(e.occurredAt),
						persistedAt: DateTime.toEpochMillis(e.persistedAt),
						syncedAt: DateTime.toEpochMillis(e.syncedAt),
					}))
				).toEqual(
					live.map((e) => ({
						id: e.id,
						tag: e.tag,
						encodedPayload: e.encodedPayload,
						encodedBacklinks: e.encodedBacklinks,
						sequenceNumber: e.sequenceNumber,
						occurredAt: DateTime.toEpochMillis(e.occurredAt),
						persistedAt: DateTime.toEpochMillis(e.persistedAt),
						syncedAt: DateTime.toEpochMillis(e.syncedAt),
					}))
				)
				// What a reader does with it: decode only the part it needs.
				const names = encoded.map(
					(e) => S.decodeUnknownSync(S.Struct({ name: S.String }))(e.encodedPayload).name
				)
				expect(names).toEqual(["a", "c", "d"])
			}).pipe(Effect.provide(subject.layer(encodedRegistry)))
		)

		it.effect.skipIf(!subject.capabilities.sequenced)("honours queryStream's sequence bounds", () =>
			Effect.gen(function* () {
				yield* seed
				const all = [makeLineageEventFilter(encodedRegistry, "Item")]
				const { live: everything } = yield* bothReads(all)
				const second = everything[1]!.sequenceNumber
				const third = everything[2]!.sequenceNumber
				const bounded = yield* Effect.forEach(
					[
						[third, undefined],
						[undefined, second],
						[third, second],
					] as const,
					([max, from]) =>
						bothReads(all, sequenceRange({ upTo: max, ...(from === undefined ? {} : { after: from - 1 }) }))
				)
				expect(bounded.map((r) => r.encoded.map((e) => e.id))).toEqual(
					bounded.map((r) => r.live.map((e) => e.id))
				)
				expect(bounded.map((r) => r.live.length)).toEqual([3, 3, 2])
			}).pipe(Effect.provide(subject.layer(encodedRegistry)))
		)
	})
