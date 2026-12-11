/**
 * UUIDv7 minting from Effect's own `Clock` and `Random`.
 *
 * Used for chain ids (the sync wire envelope) and per-store instance ids,
 * never for event identity, which is a content hash. Neither is
 * security-sensitive, so the fiber's `Random` service is enough: it needs no
 * `crypto` global (some JavaScript engines lack one), and is deterministic under `Random.withSeed`.
 *
 * Layout (RFC 9562): 48-bit unix millisecond timestamp, 4-bit version `7`,
 * 12 random bits, 2-bit variant `10`, 62 random bits.
 */
import { Clock, Effect, Random } from "effect"

const hex = (byte: number) => byte.toString(16).padStart(2, "0")

const randomByte = Random.nextIntBetween(0, 255)

/** Builds one UUIDv7 string from a millisecond timestamp and 10 random bytes. */
export const formatUuid7 = (timestampMillis: number, random: ReadonlyArray<number>): string => {
	const ts = BigInt(Math.floor(timestampMillis)) & 0xffffffffffffn
	const bytes = new Uint8Array(16)
	bytes[0] = Number((ts >> 40n) & 0xffn)
	bytes[1] = Number((ts >> 32n) & 0xffn)
	bytes[2] = Number((ts >> 24n) & 0xffn)
	bytes[3] = Number((ts >> 16n) & 0xffn)
	bytes[4] = Number((ts >> 8n) & 0xffn)
	bytes[5] = Number(ts & 0xffn)
	random.forEach((byte, i) => {
		bytes[6 + i] = byte & 0xff
	})
	bytes[6] = (bytes[6] & 0x0f) | 0x70 // version 7
	bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10
	const h = Array.from(bytes, hex).join("")
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Mints one UUIDv7 from the current `Clock` time and the fiber's `Random`. */
export const makeUuid7: Effect.Effect<string> = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis
	const random = yield* Effect.replicateEffect(randomByte, 10)
	return formatUuid7(now, random)
})

/** Mints `count` UUIDv7s in sequence. */
export const makeUuid7s = (count: number): Effect.Effect<Array<string>> =>
	Effect.replicateEffect(makeUuid7, count)
