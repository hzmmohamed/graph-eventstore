import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../../DraftEventChain.js"
import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../EventStore.js"
import { makeLineageEventFilter } from "../../LineageEventFilter.js"
import { decodePosition, encodePosition } from "../../Position.js"

import type { PersistedStorageError } from "../../StoreErrors.js"
import type { EventIdBrand } from "../../GraphNode.js"
import type { Position } from "../../Position.js"
import type { ConformanceStore } from "./store.js"

/**
 * Positions (`docs/architecture/queries.md` §4, T27): the store issues an
 * opaque position on every context (`at`) and append (`position`); reads take
 * them as bounds (`from` exclusive, `upTo` inclusive); `append({
 * validatedAgainst })` conflicts by `at`; and a position another store
 * instance issued is refused (`PositionFromAnotherInstance`), never compared.
 * Every store reads position bounds (the callers read by positions since
 * PR67); Postgres and SQLite check conflicts by `at` and refuse another
 * instance's context since T27b (PR69) and T27c (PR72).
 */
export const positionRegistry = new EventRegistry()
	.add("Ledger", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("Entry", {
		domain: "Test",
		payload: S.Struct({ amount: S.Number }),
		backlinks: { ledger: "Ledger" },
	})

type Reg = typeof positionRegistry

/** The same position as `position`, as if another store instance had issued it. */
const fromAnotherInstance = (position: Position): Position =>
	Option.match(decodePosition(position), {
		onNone: () => position,
		onSome: (env) => encodePosition({ ...env, instance: "another-store-instance" }),
	})

export const describePositionContract = (subject: ConformanceStore) =>
	describe(`${subject.name}: positions`, () => {

		const ledger = Effect.gen(function* () {
			const store = yield* EventStore
			const { namedIds } = yield* store.append(
				DraftEventChain.create(positionRegistry).add("ledger", {
					tag: "Ledger",
					payload: { name: "main" },
					backlinks: {},
				})
			)
			return namedIds.ledger
		})

		const entry = (ledgerId: EventIdBrand<"Ledger">, amount: number) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				return yield* store.append(
					DraftEventChain.create(positionRegistry).add({
						tag: "Entry",
						payload: { amount },
						backlinks: { ledger: ledgerId },
					})
				)
			})

		const entries = (ledgerId: EventIdBrand<"Ledger">) =>
			makeLineageEventFilter(positionRegistry, "Entry", { tracesTo: { Ledger: [ledgerId] } })

		const amounts = (
			stream: Stream.Stream<{ readonly payload: unknown }, PersistedStorageError>
		) =>
			Stream.runCollect(stream).pipe(
				Effect.map((all) => Array.from(all).map((e) => (e.payload as { amount: number }).amount))
			)

		it.effect("a context's `at` and an append's `position` bound reads", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ledgerId = yield* ledger
				const first = yield* entry(ledgerId, 1)
				yield* entry(ledgerId, 2)
				const filters = { entries: entries(ledgerId) }
				const context = yield* store.captureContext<Reg, typeof filters>(filters)
				yield* entry(ledgerId, 3)

				// `upTo` is inclusive: the snapshot; `from` is exclusive: what came after.
				const upTo = { upTo: context.at }
				const after = { from: context.at }
				const between = { from: first.position, upTo: context.at }
				expect(yield* amounts(yield* store.query(entries(ledgerId), upTo))).toEqual([1, 2])
				expect(yield* amounts(yield* store.query(entries(ledgerId), after))).toEqual([3])
				expect(yield* amounts(yield* store.query(entries(ledgerId), between))).toEqual([2])
				expect(yield* store.count(entries(ledgerId), upTo)).toBe(2)
				expect(yield* store.count(entries(ledgerId), after)).toBe(1)
				const encoded = yield* Stream.runCollect(
					yield* store.query(entries(ledgerId), { ...between, decode: false })
				)
				expect(Array.from(encoded).map((e) => e.encodedPayload)).toEqual([{ amount: 2 }])
			}).pipe(Effect.provide(subject.layer(positionRegistry)))
		)

		it.effect("a read event's `stored.position` bounds reads, and `stored.persistedAt` is set", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ledgerId = yield* ledger
				const first = yield* entry(ledgerId, 1)
				const second = yield* entry(ledgerId, 2)
				yield* entry(ledgerId, 3)
				const read = Array.from(yield* Stream.runCollect(yield* store.query(entries(ledgerId))))
				const byId = yield* store.getById(String(second.ids[0]))
				// The same event, read two ways, at the same place in the store.
				expect(byId.stored.position).toBe(read[1]!.stored.position)
				// The position of the event an append wrote is the append's position.
				expect(read[0]!.stored.position).toBe(first.position)
				const between = { from: read[0]!.stored.position, upTo: read[1]!.stored.position }
				expect(yield* amounts(yield* store.query(entries(ledgerId), between))).toEqual([2])
				expect(yield* amounts(yield* store.query(entries(ledgerId), { from: read[1]!.stored.position }))).toEqual([3])
				const encoded = Array.from(
					yield* Stream.runCollect(yield* store.query(entries(ledgerId), { decode: false }))
				)
				expect(encoded.map((e) => e.stored)).toEqual(read.map((e) => e.stored))
				for (const event of read) expect(DateTime.isDateTime(event.stored.persistedAt)).toBe(true)
			}).pipe(Effect.provide(subject.layer(positionRegistry)))
		)

		it.effect("the conflict check reads `at`", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ledgerId = yield* ledger
				const filters = { entries: entries(ledgerId) }
				const context = yield* store.captureContext<Reg, typeof filters>(filters)
				yield* entry(ledgerId, 1)
				// An entry the pinned read matches landed after `at`.
				const stale = context
				const result = yield* store
					.append(
						DraftEventChain.create(positionRegistry).add({
							tag: "Entry",
							payload: { amount: 2 },
							backlinks: { ledger: ledgerId },
						}),
						{ validatedAgainst: stale }
					)
					.pipe(Effect.result)
				expect(result._tag === "Failure" ? result.failure._tag : "Success").toBe("OptimisticLockError")
			}).pipe(Effect.provide(subject.layer(positionRegistry)))
		)

		it.effect("a context from another store instance is refused and stores nothing", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ledgerId = yield* ledger
				const filters = { entries: entries(ledgerId) }
				const context = yield* store.captureContext<Reg, typeof filters>(filters)
				const foreign: typeof context = { ...context, at: fromAnotherInstance(context.at) }
				const result = yield* store
					.append(
						DraftEventChain.create(positionRegistry).add({
							tag: "Entry",
							payload: { amount: 1 },
							backlinks: { ledger: ledgerId },
						}),
						{ validatedAgainst: foreign }
					)
					.pipe(Effect.result)
				expect(result._tag === "Failure" ? result.failure._tag : "Success").toBe(
					"PositionFromAnotherInstance"
				)
				expect(yield* store.count(entries(ledgerId))).toBe(0)
			}).pipe(Effect.provide(subject.layer(positionRegistry)))
		)

		it.effect("a read bounded by another instance's position is refused", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const ledgerId = yield* ledger
				const appended = yield* entry(ledgerId, 1)
				const foreign = { upTo: fromAnotherInstance(appended.position) }
				const tags = [
					yield* store.query(entries(ledgerId), foreign).pipe(Effect.flip),
					yield* store.query(entries(ledgerId), { ...foreign, decode: false }).pipe(Effect.flip),
					yield* store.count(entries(ledgerId), foreign).pipe(Effect.flip),
				].map((e) => e._tag)
				expect(tags).toEqual([
					"PositionFromAnotherInstance",
					"PositionFromAnotherInstance",
					"PositionFromAnotherInstance",
				])
			}).pipe(Effect.provide(subject.layer(positionRegistry)))
		)
	})
