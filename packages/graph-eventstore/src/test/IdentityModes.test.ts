/**
 * Identity modes per tag and the `seal()` lint (ID03, `docs/spec/event-id.md`
 * §4.1, §5, DR-05): each tag declares `identity`; an `occurrence` tag's payload
 * gains a `$nonce` derived from the command run's seed and the event's place in
 * its chain; a key or `content-per-run` hashes as `content`; and `seal()`
 * refuses a tag with no actor backlink that keeps `content` identity, and a tag
 * with a personal field that keeps plain `content`.
 */
import { readFileSync } from "node:fs"

import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Schema as S } from "effect"

import { resolveChain } from "../ChainResolution.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { PersonalCommitmentSchema, deriveOccurrenceNonce, hashEvent } from "../EventHash.js"
import { EventRegistry, personalFieldsOf } from "../EventRegistry.js"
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

describe("the seal() identity lint", () => {
	const Count = S.Struct({ count: S.Number })

	it("refuses a tag with no actor backlink and no mode, naming the tag and the fix", () => {
		const registry = new EventRegistry().add("MicrobusCounted", { payload: Count, backlinks: {} })
		expect(() => registry.seal()).toThrow(/"MicrobusCounted" has no actor backlink.*identity: "occurrence".*identity: \{ key: \[\.\.\.\] \}/)
	})

	it("refuses content-per-run too when there is no actor backlink", () => {
		const registry = new EventRegistry().add("Counted", { payload: Count, backlinks: {}, identity: "content-per-run" })
		expect(() => registry.seal()).toThrow(/"Counted" has no actor backlink/)
	})

	it("lists every refusal at once", () => {
		const registry = new EventRegistry()
			.add("A", { payload: Count, backlinks: {} })
			.add("B", { payload: Count, backlinks: { a: "A" } })
		expect(() => registry.seal()).toThrow(/"A" has no actor backlink[\s\S]*"B" has no actor backlink/)
	})

	it("passes a tag with no actor backlink that declares occurrence or a key", () => {
		const sealed = new EventRegistry()
			.add("MicrobusCounted", { payload: Count, backlinks: {}, identity: "occurrence" })
			.add("BucketClosed", { payload: S.Struct({ bucket: S.String }), backlinks: {}, identity: { key: ["bucket"] } })
			.seal()
		expect(sealed.events.MicrobusCounted.identity).toBe("occurrence")
		expect(sealed.events.BucketClosed.identity).toEqual({ key: ["bucket"] })
		expect(Object.isFrozen((sealed.events.BucketClosed.identity as { key: ReadonlyArray<string> }).key)).toBe(true)
	})

	it("passes a tag with an actor backlink on the default content mode", () => {
		const sealed = new EventRegistry()
			.add("AccountOpened", { payload: S.Struct({ email: S.String }), backlinks: {}, identity: { key: ["email"] } })
			.add("CaseOpened", { payload: S.Struct({ title: S.String }), backlinks: { openedBy: "AccountOpened" }, actorBacklinks: ["openedBy"] })
			.seal()
		expect(sealed.events.CaseOpened.identity).toBe("content")
		expect(sealed.events.CaseOpened.actorBacklinks).toEqual(["openedBy"])
	})

	it("skips a deprecated tag: nothing appends it", () => {
		expect(() =>
			new EventRegistry()
				.add("Old", { payload: Count, backlinks: {} })
				.deprecate("Old", { reason: "gone" })
				.seal()
		).not.toThrow()
	})

	describe("personal fields", () => {
		const Rider = S.Struct({ name: PersonalCommitmentSchema, seats: S.Number })
		const withActor = new EventRegistry().add("AccountOpened", { payload: S.Struct({ email: S.String }), backlinks: {}, identity: { key: ["email"] } })

		it("finds the commitments a payload declares, optional and in arrays", () => {
			expect(personalFieldsOf(Rider)).toEqual(["/name"])
			expect(
				personalFieldsOf(S.Struct({ phone: S.optionalKey(PersonalCommitmentSchema), riders: S.Array(S.Struct({ name: PersonalCommitmentSchema })) }))
			).toEqual(["/phone", "/riders/*/name"])
			expect(personalFieldsOf(Count)).toEqual([])
		})

		it("refuses a tag with a personal field and plain content, even with an actor backlink", () => {
			const registry = withActor.add("RiderRegistered", { payload: Rider, backlinks: { by: "AccountOpened" }, actorBacklinks: ["by"] })
			expect(() => registry.seal()).toThrow(/"RiderRegistered" has a personal field \(\/name\).*identity: "content-per-run"/)
		})

		it("passes content-per-run, or a key over non-personal fields", () => {
			expect(() =>
				withActor
					.add("RiderRegistered", { payload: Rider, backlinks: { by: "AccountOpened" }, actorBacklinks: ["by"], identity: "content-per-run" })
					.add("SeatsBooked", { payload: Rider, backlinks: {}, identity: { key: ["seats"] } })
					.seal()
			).not.toThrow()
		})

		it("refuses a key naming a personal field, at add", () => {
			expect(() => new EventRegistry().add("RiderRegistered", { payload: Rider, backlinks: {}, identity: { key: ["name"] } })).toThrow(
				/key names "name", a personal field/
			)
		})
	})

	it("refuses a key naming neither a payload field nor a backlink, at add", () => {
		expect(() => new EventRegistry().add("Counted", { payload: Count, backlinks: {}, identity: { key: ["bucket"] } })).toThrow(
			/key names "bucket", which is neither a payload field nor a backlink/
		)
	})

	it("refuses an actor backlink the tag does not declare, at add", () => {
		expect(() => new EventRegistry().add("Counted", { payload: Count, backlinks: {}, actorBacklinks: ["by" as never] })).toThrow(
			/names "by" as an actor backlink, but declares no backlink "by"/
		)
	})
})

describe("ids by mode (the event id v1 vectors through the append's resolver)", () => {
	const registry = new EventRegistry()
		.add("MicrobusCounted", { payload: S.Struct({ count: S.Number }), backlinks: {}, identity: "occurrence" })
		.add("DispatcherNotified", { payload: S.Struct({ reason: S.String }), backlinks: { trigger: "MicrobusCounted" }, identity: "occurrence" })
		.add("Recorded", { payload: S.Struct({ n: S.Number }), backlinks: { target: ["MicrobusCounted"] }, identity: { key: ["n"] } })
		.seal()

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
	const registry = new EventRegistry()
		.add("MicrobusCounted", { payload: S.Struct({ count: S.Number }), backlinks: {}, identity: "occurrence" })
		.seal()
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
