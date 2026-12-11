import { describe, expect, it } from "vitest"
import { Option, Result } from "effect"

import {
	Position,
	PositionFromAnotherInstance,
	decodePosition,
	encodePosition,
	positionSequence,
	sequenceBounds,
	sequencePosition,
	sequenceStart,
} from "../Position.js"

describe("Position", () => {
	it("round-trips a sequence envelope", () => {
		const env = { v: 1, kind: "seq", instance: "i1", seq: 42 } as const
		expect(decodePosition(encodePosition(env))).toEqual(Option.some(env))
	})

	it("decodes anything unreadable to None", () => {
		expect(decodePosition(Position.make("not json"))).toEqual(Option.none())
		expect(decodePosition(Position.make('{"v":99,"kind":"seq","seq":1}'))).toEqual(Option.none())
		// The key-value store's envelope left with it (KV00).
		expect(
			decodePosition(Position.make('{"v":1,"kind":"kv","instance":"i1","heads":{}}'))
		).toEqual(Option.none())
	})

	it("sequencePosition carries no instance: trusted, store-specific construction", () => {
		expect(decodePosition(sequencePosition(7))).toEqual(Option.some({ v: 1, kind: "seq", seq: 7 }))
	})

	it("positionSequence reads this instance's positions and refuses another's", () => {
		expect(positionSequence(encodePosition({ v: 1, kind: "seq", instance: "i1", seq: 9 }), "i1")).toEqual(
			Result.succeed(9)
		)
		expect(positionSequence(sequencePosition(4), "i1")).toEqual(Result.succeed(4))
		expect(
			positionSequence(encodePosition({ v: 1, kind: "seq", instance: "other", seq: 9 }), "i1")
		).toEqual(
			Result.fail(new PositionFromAnotherInstance({ storeInstance: "i1", positionInstance: "other" }))
		)
		expect(positionSequence(Position.make("garbage"), "i1")).toEqual(
			Result.fail(new PositionFromAnotherInstance({ storeInstance: "i1" }))
		)
	})

	it("sequenceBounds: `from` is exclusive, `upTo` inclusive; the numbers pass through", () => {
		const at = (seq: number) => encodePosition({ v: 1, kind: "seq", instance: "i1", seq })
		expect(sequenceBounds({ from: at(3), upTo: at(8) }, undefined, "i1")).toEqual(
			Result.succeed({ from: 4, to: 8 })
		)
		expect(sequenceBounds({}, undefined, "i1")).toEqual(
			Result.succeed({ from: undefined, to: undefined })
		)
		expect(sequenceBounds(8, 4, "i1")).toEqual(Result.succeed({ from: 4, to: 8 }))
		expect(Result.isFailure(sequenceBounds({ upTo: sequencePosition(1), from: Position.make("x") }, undefined, "i1"))).toBe(true)
	})

	it("sequenceStart resolves every kind of `from`", () => {
		expect(sequenceStart(undefined, "i1", 50)).toBe(0)
		expect(sequenceStart("beginning", "i1", 50)).toBe(0)
		expect(sequenceStart("now", "i1", 50)).toBe(50)
		expect(sequenceStart(sequencePosition(7), "i1", 50)).toBe(7)
		expect(
			sequenceStart(encodePosition({ v: 1, kind: "seq", instance: "i1", seq: 9 }), "i1", 50)
		).toBe(9)
		// Another instance, or garbage: a subscription replays from the beginning.
		expect(
			sequenceStart(encodePosition({ v: 1, kind: "seq", instance: "other", seq: 9 }), "i1", 50)
		).toBe(0)
		expect(sequenceStart(Position.make("garbage"), "i1", 50)).toBe(0)
	})
})
