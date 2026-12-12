/**
 * Identity modes per tag (ID03, `docs/spec/event-id.md` §4.1, §5, DR-05): each
 * tag declares `oneFactPer` in `Registry.define`; an `occurrence` tag's payload
 * gains a `$nonce` derived from the command run's seed and the event's place in
 * its chain; a key or `content-per-run` hashes as `content`. `oneFactPer`'s type
 * refuses `content` with no actor backlink (DR-66, which replaced the `seal()`
 * lint); `define` refuses a personal field under plain `content`.
 */
import { readFileSync } from "node:fs"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { resolveChain } from "../ChainResolution.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { PersonalCommitmentSchema, deriveOccurrenceNonce, hashEvent } from "../EventHash.js"
import { personalFieldsOf } from "../EventRegistry.js"
import * as Registry from "../Registry.js"
import { EventStore } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { storedFormOf } from "./storedForm.js"

const vectors = JSON.parse(readFileSync(new URL("../../test-vectors/event-id-v1.json", import.meta.url), "utf8")) as {
	readonly fixtures: Record<string, string>
	readonly cases: ReadonlyArray<any>
}
const vector = (name: string): any => {
	const c = vectors.cases.find((x) => x.name === name)
	if (c === undefined) throw new Error(`no vector ${name}`)
	return c
}
const utc = (input: DateTime.DateTime.Input): DateTime.Utc => DateTime.toUtc(DateTime.makeUnsafe(input))
const fromHex = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)))

describe("identity in Registry.define (oneFactPer)", () => {
	// `"content"` (or `"content-per-run"`) with no `actor` is refused by `oneFactPer`'s type, which replaced
	// the `seal()` lint (DR-66): `RegistryDefine.test.types.ts`.
	const Count = S.Struct({ count: S.Number })

	it("keeps occurrence and a key as the tag's mode, the key frozen", () => {
		const registry = Registry.define({
			Test: {
				MicrobusCounted: { payload: Count.fields, oneFactPer: "occurrence" },
				BucketClosed: { payload: { bucket: S.String }, oneFactPer: ["bucket"] },
			},
		})
		expect(registry.events.MicrobusCounted.identity).toBe("occurrence")
		expect(registry.events.BucketClosed.identity).toEqual({ key: ["bucket"] })
		expect(Object.isFrozen((registry.events.BucketClosed.identity as { key: ReadonlyArray<string> }).key)).toBe(true)
	})

	it("keeps content with an actor backlink", () => {
		const registry = Registry.define({
			Test: {
				AccountOpened: { payload: { email: S.String }, oneFactPer: ["email"] },
				CaseOpened: {
					payload: { title: S.String },
					backlinks: { openedBy: "AccountOpened" },
					actor: ["openedBy"],
					oneFactPer: "content",
				},
			},
		})
		expect(registry.events.CaseOpened.identity).toBe("content")
		expect(registry.events.CaseOpened.actorBacklinks).toEqual(["openedBy"])
	})

	describe("personal fields", () => {
		const Rider = S.Struct({ name: PersonalCommitmentSchema, seats: S.Number })
		const AccountOpened = { payload: { email: S.String }, oneFactPer: ["email"] } as const

		it("finds the commitments a payload declares, optional and in arrays", () => {
			expect(personalFieldsOf(Rider)).toEqual(["/name"])
			expect(
				personalFieldsOf(S.Struct({ phone: S.optionalKey(PersonalCommitmentSchema), riders: S.Array(S.Struct({ name: PersonalCommitmentSchema })) }))
			).toEqual(["/phone", "/riders/*/name"])
			expect(personalFieldsOf(Count)).toEqual([])
		})

		it("refuses a tag with a personal field and plain content, even with an actor backlink", () => {
			expect(() =>
				Registry.define({
					Test: {
						AccountOpened,
						RiderRegistered: {
							payload: Rider.fields,
							backlinks: { by: "AccountOpened" },
							actor: ["by"],
							oneFactPer: "content",
						},
					},
				})
			).toThrow(/"RiderRegistered" has a personal field \(\/name\).*"content-per-run"/)
		})

		it("refuses it after a revision that adds a personal field", () => {
			const registry = Registry.define({
				Test: {
					AccountOpened,
					RiderRegistered: { payload: { seats: S.Number }, backlinks: { by: "AccountOpened" }, actor: ["by"], oneFactPer: "content" },
				},
			})
			expect(() =>
				registry.revisePayload("RiderRegistered", { payload: Rider, upcast: (old) => ({ ...old, name: "" as never }) })
			).toThrow(/"RiderRegistered" has a personal field \(\/name\)/)
		})

		it("passes content-per-run, or a key over non-personal fields", () => {
			expect(() =>
				Registry.define({
					Test: {
						AccountOpened,
						RiderRegistered: {
							payload: Rider.fields,
							backlinks: { by: "AccountOpened" },
							actor: ["by"],
							oneFactPer: "content-per-run",
						},
						SeatsBooked: { payload: Rider.fields, oneFactPer: ["seats"] },
					},
				})
			).not.toThrow()
		})

		it("refuses a key naming a personal field", () => {
			expect(() =>
				Registry.define({
					Test: {
						RiderRegistered: { payload: Rider.fields, oneFactPer: ["name"] },
					},
				})
			).toThrow(/key names "name", a personal field/)
		})
	})

	// The type refuses the next two (`RegistryDefine.test.types.ts`); the casts stand for a caller it does not see.
	it("refuses a key naming neither a payload field nor a backlink", () => {
		expect(() =>
			Registry.define({
				Test: {
					Counted: { payload: Count.fields, oneFactPer: ["bucket"] as never },
				},
			})
		).toThrow(/key names "bucket", which is neither a payload field nor a backlink/)
	})

	it("refuses an actor backlink the tag does not declare", () => {
		expect(() =>
			Registry.define({
				Test: {
					Counted: { payload: Count.fields, actor: ["by"] as never, oneFactPer: "content" as never },
				},
			})
		).toThrow(/names "by" as an actor backlink, but declares no backlink "by"/)
	})
})

describe("ids by mode (the event id v1 vectors through the append's resolver)", () => {
	const registry = Registry.define({
		Test: {
			MicrobusCounted: { payload: { count: S.Number }, oneFactPer: "occurrence" },
			DispatcherNotified: {
				payload: { reason: S.String },
				backlinks: { trigger: "MicrobusCounted" },
				oneFactPer: "occurrence",
			},
			Recorded: { payload: { n: S.Number }, backlinks: { target: ["MicrobusCounted"] }, oneFactPer: ["n"] },
		},
	})

	const resolve = (c: any, seed?: Uint8Array) =>
		resolveChain(
			registry,
			{
				nodes: [
					{ name: "e", tag: c.input.tag, payload: c.input.payload, backlinks: c.input.backlinks, occurredAt: utc(c.input.occurredAt) },
				],
			},
			utc(0),
			seed
		)

	it("deriveOccurrenceNonce gives the vectors' nonces (spec §4.1)", () => {
		for (const name of ["occurrence/nonce", "occurrence/other-run", "reaction/derived-seed"]) {
			const c = vector(name)
			expect(deriveOccurrenceNonce(fromHex(c.input.seed), c.input.tag, c.input.indexInChain)).toBe(c.nonce)
		}
	})

	for (const name of ["occurrence/nonce", "occurrence/other-run", "reaction/derived-seed"]) {
		it.effect(`${name}: an occurrence tag gains the derived $nonce and the vector's id`, () =>
			Effect.gen(function* () {
				const c = vector(name)
				const { events } = yield* resolve(c, fromHex(c.input.seed))
				expect(events[0]!.encodedPayload).toEqual(c.stored.payload)
				expect(events[0]!.id).toBe(c.id)
				expect(
					hashEvent({ tag: c.input.tag, payload: events[0]!.encodedPayload, occurredAt: utc(c.input.occurredAt), backlinks: c.input.backlinks })
				).toBe(c.id)
			})
		)
	}

	it.effect("a key hashes as content: the backlinks/union vector's id", () =>
		Effect.gen(function* () {
			const c = vector("backlinks/union")
			const { events } = yield* resolve(c)
			expect(events[0]!.encodedPayload).toEqual(c.stored.payload)
			expect(events[0]!.id).toBe(c.id)
		})
	)

	it.effect("a nonce follows the event's index in its chain", () =>
		Effect.gen(function* () {
			const seed = fromHex(vectors.fixtures["seed"]!)
			const node = { name: null, tag: "MicrobusCounted", payload: { count: 1 }, backlinks: {}, occurredAt: utc(0) }
			const { events } = yield* resolveChain(registry, { nodes: [node, node] }, utc(0), seed)
			expect((events[0]!.encodedPayload as { $nonce: string }).$nonce).toBe(deriveOccurrenceNonce(seed, "MicrobusCounted", 0))
			expect((events[1]!.encodedPayload as { $nonce: string }).$nonce).toBe(deriveOccurrenceNonce(seed, "MicrobusCounted", 1))
			expect(events[0]!.id).not.toBe(events[1]!.id)
		})
	)
})

describe("occurrence events in a store", () => {
	const registry = Registry.define({
		Test: {
			MicrobusCounted: { payload: { count: S.Number }, oneFactPer: "occurrence" },
		},
	})
	const counted = () =>
		DraftEventChain.create(registry).add("c", {
			tag: "MicrobusCounted",
			payload: { count: 1 },
			backlinks: {},
			occurredAt: utc("2026-12-11T00:00:00Z"),
		})

	it.effect("equal content recorded twice is two events; a retry with the run's seed is one", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const first = yield* store.append(counted())
			const second = yield* store.append(counted())
			expect(first.namedIds.c).not.toBe(second.namedIds.c)

			const seed = new Uint8Array(32).fill(7)
			const once = yield* store.append(counted(), { seed })
			const retried = yield* store.append(counted(), { seed })
			expect(retried.namedIds.c).toBe(once.namedIds.c)
			expect(retried.insertedIds).toEqual([])

			// The stored payload keeps its nonce and decodes; the id re-hashes from it.
			const node = yield* store.getById(once.namedIds.c)
			expect((yield* storedFormOf(once.namedIds.c)).encodedPayload).toEqual({ count: 1, $nonce: deriveOccurrenceNonce(seed, "MicrobusCounted", 0) })
			expect(node.payload.count).toBe(1)
		}).pipe(Effect.provide(InMemoryStoreLayer(registry)))
	)
})
