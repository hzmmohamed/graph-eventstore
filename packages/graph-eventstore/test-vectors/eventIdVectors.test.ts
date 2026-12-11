/**
 * The event id v1 test vectors (`docs/spec/event-id.md` §8, todo ID01).
 *
 * Checks that `event-id-v1.json` is exactly what the reference implementation generates from `cases.ts`, that
 * every case holds when read from the file alone (what a second implementation does), that the library's
 * `EventHash` reproduces every vector (ID02: its canonical form, payload normalisation, refusals, receiver checks
 * and commitments), that hashing a raw input without the encode step gives version 0's id exactly where §7 says
 * the versions agree, and that Effect still encodes every recommended schema as the vectors pin it.
 */
import { readFileSync } from "node:fs"

import { describe, expect, it } from "@effect/vitest"
import { BigDecimal, DateTime, Duration, Schema as S } from "effect"

import {
	PayloadNotCanonical as LibraryPayloadNotCanonical,
	canonicalStringify,
	checkCanonical,
	derivePersonalSalt,
	hashEvent,
	normalizePayload,
	personalCommitment,
} from "../src/EventHash.ts"
import { ENCODINGS, fromJsonInput, renderVectors } from "./cases.ts"
import {
	PayloadNotCanonical,
	type Preimage,
	canonicalize,
	commitment,
	deriveNonce,
	deriveSalt,
	eventId,
	fromHex,
	nonceValue,
	reactionSeed,
	receive,
	toHex,
	utf8,
	write,
	type WriterInput,
} from "./reference.ts"

const text = readFileSync(new URL("./event-id-v1.json", import.meta.url), "utf8")
const file = JSON.parse(text) as { readonly fixtures: Record<string, string>; readonly cases: ReadonlyArray<any> }
const byName = new Map(file.cases.map((c) => [c.name as string, c]))
const get = (name: string): any => {
	const c = byName.get(name)
	if (c === undefined) throw new Error(`no case ${name}`)
	return c
}
const ofKind = (kind: string) => file.cases.filter((c) => c.kind === kind)

const inputFromJson = (json: any): WriterInput => ({
	tag: json.tag,
	payload: fromJsonInput(json.payload),
	occurredAt: json.occurredAt,
	backlinks: fromJsonInput(json.backlinks) as Record<string, string | undefined>,
	...(json.rev === undefined ? {} : { rev: json.rev }),
	...(json.personal === undefined ? {} : { personal: json.personal }),
	...(json.identity === undefined ? {} : { identity: json.identity }),
	...(json.seed === undefined ? {} : { seed: fromHex(json.seed) }),
	...(json.indexInChain === undefined ? {} : { indexInChain: json.indexInChain }),
})

/** A case's id, canonical text and bytes, recomputed from its preimage alone. */
const expectHolds = (c: { preimage: Preimage; canonical: string; canonicalHex: string; id: string }) => {
	expect(canonicalize(c.preimage)).toBe(c.canonical)
	expect(toHex(utf8(c.canonical))).toBe(c.canonicalHex)
	expect(eventId(c.preimage)).toBe(c.id)
	expect(c.id).toMatch(/^b[a-z2-7]{55}$/)
	expect(receive({ id: c.id, event: c.preimage })).toBe(c.id)
}

const v0Id = (input: WriterInput): string =>
	hashEvent({
		tag: input.tag,
		payload: input.payload,
		occurredAt: DateTime.makeUnsafe(input.occurredAt),
		backlinks: input.backlinks as Record<string, string>,
	})

describe("event id v1 vectors", () => {
	it("the file is what the generator writes (regenerating gives no diff)", () => {
		expect(text).toBe(renderVectors())
	})

	it("covers every bullet of spec §8", () => {
		const covers = new Set(file.cases.map((c) => c.covers as string))
		for (const bullet of [
			"every scalar kind",
			"key ordering with non-ASCII keys",
			"null against an absent member",
			"numbers at the edges of Number::toString",
			"an NFD input and its NFC form",
			"optional and union backlinks",
			"a personal field with a salt derived from a fixed test seed",
			"a personal array element with its index in the path",
			"an absent optional personal field",
			"an occurrence tag whose nonce is derived from a fixed seed, round-tripped through decode and encode",
			"a reaction's derived seed",
			"two revisions of one tag, showing rev outside the preimage",
			"the encoded form of each recommended schema",
			"the refused inputs",
		]) {
			expect(covers, bullet).toContain(bullet)
		}
		for (const n of ["number/1e21", "number/1e-7", "number/minus-zero", "refused/nul", "refused/lone-high-surrogate", "refused/nan", "refused/nfd-at-receiver"]) {
			expect(byName.has(n), n).toBe(true)
		}
	})

	it.each(ofKind("event").map((c) => [c.name, c]))("%s: holds from the file alone", (_, c) => {
		expectHolds(c)
		expect(write(inputFromJson(c.input)).id).toBe(c.id)
		expect(c.stored).toEqual({ ...c.preimage, rev: c.input.rev ?? 0 })
	})

	it.each(ofKind("event").map((c) => [c.name, c]))("%s: hashEvent over the raw input (no encode step: version 0's bytes) agrees exactly where §7 says", (_, c) => {
		const v0 = v0Id(inputFromJson(c.input))
		if (c.v0Agrees) expect(v0).toBe(c.id)
		else expect(v0).not.toBe(c.id)
	})

	describe("EventHash reproduces the vectors (ID02)", () => {
		const libraryId = (p: Preimage): string =>
			hashEvent({ tag: p.tag, payload: p.payload, occurredAt: DateTime.makeUnsafe(p.occurredAt), backlinks: p.backlinks })

		const preimageCases = [
			...ofKind("event"),
			...ofKind("encoding"),
			...get("rev/two-revisions").revisions.map((r: any, i: number) => ({ ...r, name: `rev/two-revisions/${i}` })),
		]

		it.each(preimageCases.map((c) => [c.name, c]))("%s: canonicalStringify and hashEvent give the vector's bytes and id", (_, c) => {
			expect(canonicalStringify(c.preimage)).toBe(c.canonical)
			expect(libraryId(c.preimage)).toBe(c.id)
			// The receiver's checks accept every vector, `rev` included.
			expect(() => checkCanonical({ ...c.preimage, rev: c.stored?.rev })).not.toThrow()
		})

		it.each(
			ofKind("event")
				.filter((c) => c.input.personal === undefined && c.input.identity !== "occurrence")
				.map((c) => [c.name, c])
		)("%s: the payload encode step (normalizePayload) then hashEvent gives the id", (_, c) => {
			const input = inputFromJson(c.input)
			const backlinks = Object.fromEntries(Object.entries(input.backlinks).filter(([, id]) => id !== undefined)) as Record<string, string>
			const payload = normalizePayload(input.payload)
			expect(canonicalStringify(payload)).toBe(canonicalStringify(c.preimage.payload))
			expect(
				hashEvent({ tag: input.tag, payload, occurredAt: DateTime.makeUnsafe(input.occurredAt), backlinks })
			).toBe(c.id)
		})

		it("personal fields: derivePersonalSalt and personalCommitment give the vector's salts and commitments", () => {
			const seed = fromHex(file.fixtures["seed"]!)
			for (const name of ["personal/field", "personal/array-element", "personal/absent-optional"]) {
				const c = get(name)
				for (const entry of c.sidecar) {
					const salt = derivePersonalSalt(seed, c.input.tag, entry.fieldPath, c.input.indexInChain)
					expect(toHex(salt)).toBe(entry.salt)
					let at: any = c.preimage.payload
					for (const s of entry.fieldPath.split("/").slice(1)) at = at[s]
					expect(personalCommitment(salt, entry.value)).toEqual(at)
				}
			}
		})

		const refusalOf = (run: () => unknown) => {
			try {
				run()
			} catch (e) {
				return e
			}
			return undefined
		}

		it.each(ofKind("refusal").map((c) => [c.name, c]))("%s: refused with PayloadNotCanonical, same reason and path", (_, c) => {
			const error =
				c.at === "writer"
					? refusalOf(() => normalizePayload(inputFromJson(c.input).payload))
					: refusalOf(() => checkCanonical(c.sent.event))
			expect(error).toBeInstanceOf(LibraryPayloadNotCanonical)
			const refusal = error as LibraryPayloadNotCanonical
			expect({ code: refusal._tag, reason: refusal.reason, path: refusal.path }).toEqual(c.refusal)
			if (c.at === "receiver") {
				// Stored content is hashed as given, never re-normalised: the sent id still verifies.
				expect(libraryId(c.sent.event)).toBe(c.sent.id)
			} else {
				// The canonical form itself refuses what has none, whatever reached it.
				const payload = inputFromJson(c.input).payload
				if (c.refusal.reason !== "keys collide after NFC") {
					expect(refusalOf(() => canonicalStringify(payload))).toBeInstanceOf(LibraryPayloadNotCanonical)
				}
			}
		})

		it("a receiver refuses a fractional occurredAt, a malformed commitment and a rev that is not a revision", () => {
			const event = get("scalar/string").preimage
			const reasonOf = (e: unknown) => (e as LibraryPayloadNotCanonical).reason
			expect(reasonOf(refusalOf(() => checkCanonical({ ...event, occurredAt: event.occurredAt + 0.5 })))).toBe(
				"occurredAt not an integer"
			)
			expect(reasonOf(refusalOf(() => checkCanonical({ ...event, payload: { name: { $personal: "bnope" } } })))).toBe(
				"malformed $personal commitment"
			)
			expect(reasonOf(refusalOf(() => checkCanonical({ ...event, rev: -1 })))).toBe("rev not a revision")
			expect(reasonOf(refusalOf(() => checkCanonical({ ...event, rev: 1.5 })))).toBe("rev not a revision")
			expect(() => checkCanonical({ ...event, rev: 7 })).not.toThrow()
		})
	})

	it("the Number::toString edges", () => {
		expect(get("number/1e21").canonical).toContain('"n":1e+21')
		expect(get("number/1e20").canonical).toContain('"n":100000000000000000000')
		expect(get("number/1e-7").canonical).toContain('"n":1e-7')
		expect(get("number/1e-6").canonical).toContain('"n":0.000001')
		expect(get("number/minus-zero").input.payload.n).toEqual({ $special: "-0" })
		expect(get("number/minus-zero").canonical).toContain('"n":0}')
	})

	it("keys sort by UTF-16 code units, not code points", () => {
		const keys = Object.keys(JSON.parse(get("keys/non-ascii-order").canonical).payload)
		expect(keys).toEqual(["", "Z", "a", "aa", "nested", "é", "€", "😀", "Ａ"])
	})

	it("null is content; an undefined member is absent", () => {
		expect(get("absent/null-member").id).not.toBe(get("absent/missing-member").id)
		expect(get("absent/undefined-member-omitted").id).toBe(get("absent/missing-member").id)
		expect(get("absent/undefined-array-element-is-null").preimage.payload.a).toEqual([null, 1])
	})

	it("an NFD input hashes as its NFC form", () => {
		expect(get("nfc/nfd-input").input.payload.name).toBe("René")
		expect(get("nfc/nfd-input").preimage).toEqual(get("nfc/nfc-input").preimage)
		expect(get("nfc/nfd-input").id).toBe(get("nfc/nfc-input").id)
	})

	it("an absent optional backlink is omitted; a union backlink holds one id", () => {
		expect(get("backlinks/optional-absent").input.backlinks.previous).toEqual({ $special: "undefined" })
		expect(get("backlinks/optional-absent").preimage.backlinks).toEqual({ parent: get("scalar/string").id })
		expect(get("backlinks/optional-absent").id).toBe(get("backlinks/required").id)
		expect(get("backlinks/union").preimage.backlinks).toEqual({ target: get("backlinks/parent-b").id })
	})

	it("personal fields: derived salts, commitments in place of values, array indexes in the path", () => {
		for (const name of ["personal/field", "personal/array-element", "personal/absent-optional"]) {
			const c = get(name)
			const seed = fromHex(file.fixtures["seed"]!)
			for (const entry of c.sidecar) {
				expect(entry.salt).toBe(toHex(deriveSalt(seed, c.input.tag, entry.fieldPath, c.input.indexInChain)))
				let at: any = c.preimage.payload
				for (const s of entry.fieldPath.split("/").slice(1)) at = at[s]
				expect(at).toEqual(commitment(fromHex(entry.salt), entry.value))
				expect(JSON.stringify(c.preimage)).not.toContain(entry.value)
			}
		}
		expect(get("personal/array-element").sidecar.map((e: any) => e.fieldPath)).toEqual(["/riders/0/name", "/riders/1/name"])
		const absent = get("personal/absent-optional")
		expect(absent.sidecar.map((e: any) => e.fieldPath)).toEqual(["/name"])
		expect(absent.preimage.payload).not.toHaveProperty("phone")
	})

	it("an occurrence nonce is derived from the seed and survives decode and encode", () => {
		const c = get("occurrence/nonce")
		expect(c.nonce).toBe(nonceValue(deriveNonce(fromHex(file.fixtures["seed"]!), c.input.tag, 0)))
		expect(c.preimage.payload.$nonce).toBe(c.nonce)
		expect(get("occurrence/other-run").id).not.toBe(c.id)

		// The registry declares `$nonce` as a schema member (spec §2); excess properties are refused.
		const Payload = S.Struct({ count: S.Number, $nonce: S.String })
		const wire = JSON.parse(JSON.stringify(c.stored.payload))
		const decoded = S.decodeUnknownSync(Payload)(wire, { onExcessProperty: "error" })
		const reencoded = S.encodeSync(Payload)(decoded)
		expect(eventId({ ...c.preimage, payload: reencoded })).toBe(c.id)
		expect(() => S.decodeUnknownSync(S.Struct({ count: S.Number }))(wire, { onExcessProperty: "error" })).toThrow()
	})

	it("a reaction's seed derives from the trigger, so every delivery appends the same id", () => {
		const c = get("reaction/derived-seed")
		const seed = reactionSeed(fromHex(c.reaction.reactionKey), c.reaction.triggeringEventId, c.reaction.reactionName)
		expect(toHex(seed)).toBe(c.reaction.seed)
		expect(c.input.seed).toBe(c.reaction.seed)
		expect(c.reaction.triggeringEventId).toBe(get("occurrence/nonce").id)
		expect(c.preimage.backlinks.trigger).toBe(get("occurrence/nonce").id)
	})

	it("rev is stored but outside the preimage", () => {
		const [r0, r1] = get("rev/two-revisions").revisions
		expectHolds(r0)
		expectHolds(r1)
		expect(r0.stored.rev).toBe(0)
		expect(r1.stored.rev).toBe(1)
		expect(r0.preimage).not.toHaveProperty("rev")
		expect(r0.id).toBe(r1.id)
	})

	describe("recommended schema encodings", () => {
		const build = (e: (typeof ENCODINGS)[number]): { schema: S.Top; value: unknown } => {
			const v: any = e.value
			switch (e.schema) {
				case "Schema.DateTimeUtc":
					return { schema: S.DateTimeUtc, value: DateTime.makeUnsafe(v.epochMillis) }
				case "Schema.DateTimeUtcFromString":
					return { schema: S.DateTimeUtcFromString, value: DateTime.makeUnsafe(v.epochMillis) }
				case "Schema.DateTimeZoned":
					return { schema: S.DateTimeZoned, value: DateTime.makeZonedUnsafe(v.epochMillis, { timeZone: v.timeZone }) }
				case "Schema.DateTimeZonedFromString":
					return { schema: S.DateTimeZonedFromString, value: DateTime.makeZonedUnsafe(v.epochMillis, { timeZone: v.timeZone }) }
				case "Schema.DurationFromMillis":
					return { schema: S.DurationFromMillis, value: Duration.millis(v.millis) }
				case "Schema.BigDecimalFromString":
					return { schema: S.BigDecimalFromString, value: BigDecimal.fromStringUnsafe(v.decimal) }
				case "Schema.BigIntFromString":
					return { schema: S.BigIntFromString, value: BigInt(v.bigint) }
				case "Geo.Point":
					// Stand-in until the library's `Geo.Point` exists: a GeoJSON Point, [lon, lat].
					return {
						schema: S.Struct({ type: S.Literal("Point"), coordinates: S.Tuple([S.Number, S.Number]) }),
						value: { type: "Point", coordinates: [v.lon, v.lat] },
					}
			}
		}

		it.each(ENCODINGS.map((e) => [e.name, e]))("%s: Effect encodes it as pinned", (name, e) => {
			const c = get(name)
			expect(c.encoded).toEqual(e.encoded)
			const { schema, value } = build(e)
			// The JSON codec: what the payload is on the wire and in the preimage.
			expect(S.encodeUnknownSync(S.toCodecJson(schema) as any)(value)).toEqual(c.encoded)
			expect(c.preimage.payload).toEqual({ v: c.encoded })
			expectHolds(c)
		})
	})

	describe("refused inputs", () => {
		it.each(ofKind("refusal").map((c) => [c.name, c]))("%s", (_, c) => {
			const run =
				c.at === "writer" ? () => write(inputFromJson(c.input)) : () => receive({ id: c.sent.id, event: c.sent.event })
			let error: unknown
			try {
				run()
			} catch (e) {
				error = e
			}
			expect(error).toBeInstanceOf(PayloadNotCanonical)
			const refusal = error as PayloadNotCanonical
			expect({ code: refusal.code, reason: refusal.reason, path: refusal.path }).toEqual(c.refusal)
			if (c.at === "receiver") {
				// The sent id matches the content: only the canonical-form check (§6) refuses it.
				expect(eventId(c.sent.event)).toBe(c.sent.id)
				expect(toHex(utf8(c.canonical))).toBe(c.canonicalHex)
			}
		})

		it("lone surrogates and U+0000 survive the JSON file as escapes", () => {
			expect(text).toContain("\\ud800")
			expect(text).toContain("\\u0000")
			expect(get("refused/lone-high-surrogate").input.payload.s).toBe("a\ud800b")
			expect(get("refused/nan").input.payload.n).toEqual({ $special: "NaN" })
		})
	})
})
