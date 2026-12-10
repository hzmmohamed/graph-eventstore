/**
 * Chain and instance ids are UUIDv7s minted from Effect's `Clock` and
 * `Random`: well-formed, time-ordered across milliseconds, and reproducible
 * under a seeded `Random`.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Random } from "effect"
import { TestClock } from "effect/testing"

import { formatUuid7, makeUuid7, makeUuid7s } from "../Uuid7.js"

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe("Uuid7", () => {
	it.effect("mints a well-formed UUIDv7 (version nibble 7, variant bits 10)", () =>
		Effect.gen(function* () {
			const id = yield* makeUuid7
			expect(id).toMatch(UUID_V7)
		})
	)

	it.effect("embeds the clock's milliseconds in the first 48 bits", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(0x0123456789ab)
			const id = yield* makeUuid7
			expect(id.slice(0, 13)).toBe("01234567-89ab")
		})
	)

	it.effect("ids from successive milliseconds sort lexicographically", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(1_700_000_000_000)
			const first = yield* makeUuid7
			yield* TestClock.adjust("1 millis")
			const second = yield* makeUuid7
			yield* TestClock.adjust("1 millis")
			const third = yield* makeUuid7
			expect([third, first, second].sort()).toEqual([first, second, third])
		})
	)

	it.effect("is deterministic under a seeded Random", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(1_700_000_000_000)
			const a = yield* makeUuid7.pipe(Random.withSeed("uuid7"))
			const b = yield* makeUuid7.pipe(Random.withSeed("uuid7"))
			const c = yield* makeUuid7.pipe(Random.withSeed("other"))
			expect(a).toBe(b)
			expect(a).not.toBe(c)
		})
	)

	it.effect("mints a batch of distinct ids", () =>
		Effect.gen(function* () {
			const ids = yield* makeUuid7s(50)
			expect(ids).toHaveLength(50)
			expect(new Set(ids).size).toBe(50)
			ids.forEach((id) => expect(id).toMatch(UUID_V7))
		})
	)

	it("formatUuid7 masks the version and variant bits whatever the random bytes", () => {
		const allOnes = formatUuid7(
			0,
			Array.from({ length: 10 }, () => 0xff)
		)
		expect(allOnes).toBe("00000000-0000-7fff-bfff-ffffffffffff")
		const allZeros = formatUuid7(
			0,
			Array.from({ length: 10 }, () => 0)
		)
		expect(allZeros).toBe("00000000-0000-7000-8000-000000000000")
	})
})
