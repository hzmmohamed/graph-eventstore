import { describe, expect, it } from "vitest"
import { Option } from "effect"

import {
	CursorToken,
	decodeCursor,
	encodeCursor,
	sequenceCursor,
	sequenceStart,
} from "../Cursor.js"

describe("CursorToken", () => {
	it("round-trips a sequence envelope", () => {
		const env = { v: 1, kind: "seq", instance: "i1", seq: 42 } as const
		expect(decodeCursor(encodeCursor(env))).toEqual(Option.some(env))
	})

	it("round-trips a KV envelope", () => {
		const env = {
			v: 1,
			kind: "kv",
			instance: "i1",
			heads: { main: 3, headless: 9 },
		} as const
		expect(decodeCursor(encodeCursor(env))).toEqual(Option.some(env))
	})

	it("decodes anything unreadable to None, so the store replays instead of failing", () => {
		expect(decodeCursor(CursorToken.make("not json"))).toEqual(Option.none())
		expect(decodeCursor(CursorToken.make('{"v":99,"kind":"seq","seq":1}'))).toEqual(Option.none())
	})

	it("sequenceCursor carries no instance: trusted, store-specific construction", () => {
		expect(decodeCursor(sequenceCursor(7))).toEqual(Option.some({ v: 1, kind: "seq", seq: 7 }))
	})

	it("sequenceStart resolves every kind of `from`", () => {
		expect(sequenceStart(undefined, "i1", 50)).toBe(0)
		expect(sequenceStart("beginning", "i1", 50)).toBe(0)
		expect(sequenceStart("now", "i1", 50)).toBe(50)
		expect(sequenceStart(sequenceCursor(7), "i1", 50)).toBe(7)
		expect(
			sequenceStart(encodeCursor({ v: 1, kind: "seq", instance: "i1", seq: 9 }), "i1", 50)
		).toBe(9)
		// Another instance, a KV token, or garbage: replay from the beginning.
		expect(
			sequenceStart(encodeCursor({ v: 1, kind: "seq", instance: "other", seq: 9 }), "i1", 50)
		).toBe(0)
		expect(
			sequenceStart(encodeCursor({ v: 1, kind: "kv", instance: "i1", heads: {} }), "i1", 50)
		).toBe(0)
		expect(sequenceStart(CursorToken.make("garbage"), "i1", 50)).toBe(0)
	})
})
