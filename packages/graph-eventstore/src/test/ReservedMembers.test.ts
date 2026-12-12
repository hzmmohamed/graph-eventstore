/**
 * The payload schema's reserved members and strict decoding (ID02,
 * `docs/spec/event-id.md` §2): a tag's own schema may not declare `$nonce` or
 * `$personal`; a stored payload with a member its schema does not declare is
 * refused on decode, never silently dropped.
 */
import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Schema as S } from "effect"

import { PersonalCommitmentSchema, OccurrenceNonceSchema, hashEvent, toWireEventId } from "../EventHash.js"
import * as Registry from "../Registry.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { SyncInbox } from "../SyncPorts.js"

describe("reserved payload members", () => {
	it("a tag's own payload schema may not declare $nonce or $personal", () => {
		expect(() =>
			Registry.define({
				Test: {
					Counted: { payload: { count: S.Number, $nonce: S.String }, oneFactPer: ["count", "$nonce"] },
				},
			})
		).toThrow(/"\$nonce", a payload member the id format reserves/)
		const registry = Registry.define({
			Test: {
				Person: { payload: { name: S.String }, oneFactPer: ["name"] },
			},
		})
		expect(() =>
			registry.revisePayload("Person", {
				payload: S.Struct({ name: S.String, $personal: S.String }),
				upcast: (old) => ({ ...old, $personal: "" }),
			})
		).toThrow(/"\$personal"/)
	})

	it("the reserved members' schemas accept the spec's forms only", () => {
		const commitment = `b${"a".repeat(52)}`
		expect(S.decodeUnknownSync(PersonalCommitmentSchema)({ $personal: commitment })).toEqual({ $personal: commitment })
		expect(() => S.decodeUnknownSync(PersonalCommitmentSchema)({ $personal: "bshort" })).toThrow()
		expect(S.decodeUnknownSync(OccurrenceNonceSchema)(`b${"a".repeat(26)}`)).toBe(`b${"a".repeat(26)}`)
		expect(() => S.decodeUnknownSync(OccurrenceNonceSchema)(`b${"a".repeat(27)}`)).toThrow()
	})
})

describe("strict payload decoding", () => {
	it.effect("a stored payload with a member its schema does not declare does not decode", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const inbox = yield* SyncInbox
			const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
			const payload = { name: "x", unknown: 1 }
			const id = toWireEventId(hashEvent({ tag: "Named", payload, occurredAt: at, backlinks: {} }))
			yield* inbox.insertReplicatedEvent({ id, tag: "Named", payload, backlinks: {}, occurredAt: at, persistedAt: at })
			const read = yield* Effect.exit(store.getById(id as never))
			expect(Exit.isFailure(read)).toBe(true)
		}).pipe(
			Effect.provide(
				InMemoryStoreLayer(
					Registry.define({
						Test: {
							Named: { payload: { name: S.String }, oneFactPer: ["name"] },
						},
					})
				)
			)
		)
	)
})
