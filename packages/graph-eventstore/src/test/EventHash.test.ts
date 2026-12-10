/**
 * Event identity has to survive a wire.
 *
 * The case below is not hypothetical: a `RouteDocumented` event was minted with
 * an absent optional field present as `undefined`, hashed with that key emitted
 * as null, and then serialized — at which point `JSON.stringify` dropped the
 * key. The stored content no longer re-hashed to its own id, so the event could
 * never be verified again by anyone but the process that created it.
 *
 * A content address must be a function of the fact, not of how a JavaScript
 * object happened to be constructed.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"

import { canonicalStringify, hashEvent } from "../EventHash.js"

const at = DateTime.makeUnsafe(Date.UTC(2026, 8, 21))

const hashOf = (payload: unknown) =>
	hashEvent({ tag: "RouteDocumented", payload, occurredAt: at, backlinks: {} })

/** What the payload looks like after crossing a wire. */
const transported = (value: unknown) => JSON.parse(JSON.stringify(value))

describe("canonicalStringify", () => {
	it.effect("omits keys whose value is undefined", () =>
		Effect.sync(() => {
			expect(canonicalStringify({ a: undefined, b: 1 })).toBe('{"b":1}')
		})
	)

	it.effect("keeps null, which survives JSON intact", () =>
		Effect.sync(() => {
			// null is real content: a round trip preserves it, so dropping it would
			// make two genuinely different facts share an id.
			expect(canonicalStringify({ a: null, b: 1 })).toBe('{"a":null,"b":1}')
			expect(canonicalStringify({ a: null })).not.toBe(canonicalStringify({}))
		})
	)

	it.effect("is insensitive to key order", () =>
		Effect.sync(() => {
			expect(canonicalStringify({ b: 1, a: 2 })).toBe(canonicalStringify({ a: 2, b: 1 }))
		})
	)
})

describe("hashEvent survives serialization", () => {
	it.effect("an absent optional hashes the same before and after transport", () =>
		Effect.sync(() => {
			// The exact shape that broke: a command handler assigning an optional
			// straight from its params.
			const built = {
				routeNumber: undefined,
				confirmationStatus: "CONFIRMED",
			}
			expect(hashOf(built)).toBe(hashOf(transported(built)))
			// …and the same as never mentioning the field at all, because those are
			// the same fact.
			expect(hashOf(built)).toBe(hashOf({ confirmationStatus: "CONFIRMED" }))
		})
	)

	it.effect("nested undefined is handled too, at any depth", () =>
		Effect.sync(() => {
			const built = {
				evidence: { note: undefined, kind: "OBSERVED" },
				confirmationStatus: "CONFIRMED",
			}
			expect(hashOf(built)).toBe(hashOf(transported(built)))
		})
	)

	it.effect("undefined inside an array matches what transport does", () =>
		Effect.sync(() => {
			// JSON turns a hole into null rather than dropping it, so the canonical
			// form must too — omitting it would shift every later index.
			const built = { stops: ["a", undefined, "b"] }
			expect(hashOf(built)).toBe(hashOf(transported(built)))
			expect(canonicalStringify(built)).toBe('{"stops":["a",null,"b"]}')
		})
	)

	it.effect("a sub-millisecond occurredAt hashes as the whole ms a wire keeps", () =>
		Effect.sync(() => {
			// Also not hypothetical. `DateTime.now` keeps whatever the Clock returns,
			// and the observer's event clock returned `Date.now() + ntpOffset` — an
			// offset that is `((T2-T1)+(T3-T4))/2`, so typically x.5 ms. Twenty
			// production events were hashed at `…824.5`, stored and pushed, and
			// arrived as `…824`: the ISO wire form carries milliseconds only. Every
			// replica that pulled one rejected it.
			const base = Date.UTC(2026, 9, 5, 9, 24, 42, 824)
			const make = (ms: number) =>
				hashEvent({
					tag: "VehicleContinuedEnRoute",
					payload: {},
					// `DateTime.unsafeMake(number)` goes through `Date` and truncates, so
					// build the fractional instant the way `DateTime.now` does.
					occurredAt: DateTime.addDuration(DateTime.makeUnsafe(base), `${ms - base} millis`),
					backlinks: {},
				})
			const transportedAt = DateTime.makeUnsafe(
				DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(base), "0.5 millis"))
			)
			expect(make(base + 0.5)).toBe(make(base))
			expect(make(base + 0.5)).toBe(
				hashEvent({
					tag: "VehicleContinuedEnRoute",
					payload: {},
					occurredAt: transportedAt,
					backlinks: {},
				})
			)
			// A whole millisecond is still part of the fact.
			expect(make(base + 1)).not.toBe(make(base))
		})
	)

	it.effect("a present value still changes the hash", () =>
		Effect.sync(() => {
			// The guard against over-correcting: dropping undefined must not make
			// the hash blind to the field actually having a value.
			expect(hashOf({ routeNumber: "12" })).not.toBe(hashOf({}))
		})
	)
})
