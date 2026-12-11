/**
 * The cases of `event-id-v1.json`, one or more per bullet of `docs/spec/event-id.md` §8, and the function that
 * builds the file from them with the reference implementation. `generate.ts` writes the file;
 * `eventIdVectors.test.ts` checks it is current and that every case holds.
 */
import {
	PayloadNotCanonical,
	type Preimage,
	canonicalize,
	eventId,
	reactionSeed,
	receive,
	toHex,
	utf8,
	write,
	type WriterInput,
	type Written,
} from "./reference.ts"

// ---------------------------------------------------------------------------
// Fixed test inputs
// ---------------------------------------------------------------------------

/** The fixed test seed: bytes 0x00 … 0x1f. */
export const TEST_SEED = Uint8Array.from({ length: 32 }, (_, i) => i)
/** A second command run's seed: bytes 0x20 … 0x3f. */
export const OTHER_SEED = Uint8Array.from({ length: 32 }, (_, i) => 0x20 + i)
/** The fixed test reaction key: bytes 0x40 … 0x5f. */
export const TEST_REACTION_KEY = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i)

/** 2026-12-11T10:20:30.123Z. */
const T = 1796984430123

// ---------------------------------------------------------------------------
// JSON form of inputs that JSON cannot hold
// ---------------------------------------------------------------------------

/**
 * Inputs may hold values JSON has no literal for. In the file they are `{ "$special": "<name>" }`; lone
 * surrogates and U+0000 need no marker, since JSON escapes them (`"\ud800"`, `"\u0000"`).
 */
export const toJsonInput = (value: unknown): unknown => {
	if (value === undefined) return { $special: "undefined" }
	if (typeof value === "number") {
		if (Number.isNaN(value)) return { $special: "NaN" }
		if (value === Infinity) return { $special: "Infinity" }
		if (value === -Infinity) return { $special: "-Infinity" }
		if (Object.is(value, -0)) return { $special: "-0" }
		return value
	}
	if (Array.isArray(value)) return value.map(toJsonInput)
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonInput(v)]))
	}
	return value
}

const SPECIALS: Record<string, unknown> = { undefined, NaN, Infinity, "-Infinity": -Infinity, "-0": -0 }

export const fromJsonInput = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(fromJsonInput)
	if (typeof value === "object" && value !== null) {
		const keys = Object.keys(value)
		if (keys.length === 1 && keys[0] === "$special") return SPECIALS[(value as { $special: string }).$special]
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromJsonInput(v)]))
	}
	return value
}

/** A writer input as the file holds it: seeds in hex, special values marked. */
export const inputToJson = (input: WriterInput): Record<string, unknown> => ({
	tag: input.tag,
	payload: toJsonInput(input.payload),
	occurredAt: input.occurredAt,
	backlinks: toJsonInput(input.backlinks),
	...(input.rev === undefined ? {} : { rev: input.rev }),
	...(input.personal === undefined ? {} : { personal: input.personal }),
	...(input.identity === undefined ? {} : { identity: input.identity }),
	...(input.seed === undefined ? {} : { seed: toHex(input.seed) }),
	...(input.indexInChain === undefined ? {} : { indexInChain: input.indexInChain }),
})

// ---------------------------------------------------------------------------
// Case builders
// ---------------------------------------------------------------------------

const hasNonNfc = (value: unknown): boolean => {
	if (typeof value === "string") return value.normalize("NFC") !== value
	if (Array.isArray(value)) return value.some(hasNonNfc)
	if (typeof value === "object" && value !== null) {
		return Object.entries(value).some(([k, v]) => hasNonNfc(k) || hasNonNfc(v))
	}
	return false
}

/**
 * Spec §7: v0 (`hashEvent` today) and v1 agree on every event without NFD strings, U+0000, lone surrogates,
 * personal fields or occurrence nonces. The test checks this flag against `hashEvent` both ways.
 */
const v0Agrees = (input: WriterInput): boolean =>
	(input.personal ?? []).length === 0 && input.identity !== "occurrence" && !hasNonNfc(input.payload)

const writtenToJson = (w: Written) => ({
	preimage: w.preimage,
	canonical: w.canonical,
	canonicalHex: toHex(utf8(w.canonical)),
	id: w.id,
})

const event = (name: string, covers: string, input: WriterInput, extra: Record<string, unknown> = {}) => {
	const w = write(input)
	const sidecar = w.sidecar.length === 0 ? {} : { sidecar: w.sidecar }
	const nonce = w.nonce === undefined ? {} : { nonce: w.nonce }
	return {
		case: { kind: "event", name, covers, ...extra, input: inputToJson(input), ...writtenToJson(w), ...sidecar, ...nonce, stored: w.stored, v0Agrees: v0Agrees(input) },
		written: w,
	}
}

const refusedAtWriter = (name: string, covers: string, input: WriterInput) => {
	try {
		write(input)
	} catch (e) {
		if (e instanceof PayloadNotCanonical) {
			return { kind: "refusal", name, covers, at: "writer", input: inputToJson(input), refusal: { code: e.code, reason: e.reason, path: e.path } }
		}
		throw e
	}
	throw new Error(`case ${name}: the writer accepted it`)
}

/** A sent event whose id matches its content but which breaks a §3 rule; §6 refuses it. */
const refusedAtReceiver = (name: string, covers: string, event: Preimage) => {
	const sentId = eventId(event)
	try {
		receive({ id: sentId, event })
	} catch (e) {
		if (e instanceof PayloadNotCanonical) {
			return {
				kind: "refusal",
				name,
				covers,
				at: "receiver",
				sent: { id: sentId, event },
				canonical: canonicalize(event),
				canonicalHex: toHex(utf8(canonicalize(event))),
				refusal: { code: e.code, reason: e.reason, path: e.path },
			}
		}
		throw e
	}
	throw new Error(`case ${name}: the receiver accepted it`)
}

// ---------------------------------------------------------------------------
// Recommended schema encodings (§3 rule 6)
// ---------------------------------------------------------------------------

/**
 * The encoded form of each schema the library recommends for payloads, as Effect 4.2.1's JSON codec
 * (`Schema.toCodecJson`) produces it. `value`
 * describes the decoded value the test builds with Effect; `encoded` is the pin. `Geo.Point` has no schema in the
 * library yet; its pin is the GeoJSON (RFC 7946) position its wrapper must produce (spec §8 note).
 */
export const ENCODINGS = [
	{ name: "encoding/DateTimeUtc", schema: "Schema.DateTimeUtc", value: { epochMillis: T }, encoded: "2026-12-11T10:20:30.123Z" },
	{
		name: "encoding/DateTimeUtc-whole-second",
		schema: "Schema.DateTimeUtc",
		value: { epochMillis: 1767225600000 },
		encoded: "2026-01-01T00:00:00.000Z",
	},
	{
		name: "encoding/DateTimeUtcFromString",
		schema: "Schema.DateTimeUtcFromString",
		value: { epochMillis: T },
		encoded: "2026-12-11T10:20:30.123Z",
	},
	{
		name: "encoding/DateTimeZonedFromString",
		schema: "Schema.DateTimeZonedFromString",
		value: { epochMillis: T, timeZone: "Africa/Cairo" },
		encoded: "2026-12-11T12:20:30.123+02:00[Africa/Cairo]",
	},
	{
		name: "encoding/DateTimeZoned",
		schema: "Schema.DateTimeZoned",
		value: { epochMillis: T, timeZone: "Africa/Cairo" },
		encoded: "2026-12-11T12:20:30.123+02:00[Africa/Cairo]",
	},
	{ name: "encoding/DurationFromMillis", schema: "Schema.DurationFromMillis", value: { millis: 1500 }, encoded: 1500 },
	{ name: "encoding/BigDecimalFromString", schema: "Schema.BigDecimalFromString", value: { decimal: "12.3400" }, encoded: "12.34" },
	{
		name: "encoding/BigDecimalFromString-small-negative",
		schema: "Schema.BigDecimalFromString",
		value: { decimal: "-0.000001" },
		encoded: "-0.000001",
	},
	{
		name: "encoding/BigDecimalFromString-beyond-double",
		schema: "Schema.BigDecimalFromString",
		value: { decimal: "12345678901234567890.5" },
		encoded: "12345678901234567890.5",
	},
	{ name: "encoding/BigIntFromString", schema: "Schema.BigIntFromString", value: { bigint: "9007199254740993" }, encoded: "9007199254740993" },
	{
		name: "encoding/Geo.Point",
		schema: "Geo.Point",
		value: { lon: 31.235712, lat: 30.04442 },
		encoded: { type: "Point", coordinates: [31.235712, 30.04442] },
	},
] as const

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

const hex = toHex

export const buildVectors = () => {
	const cases: Array<unknown> = []
	const add = <C extends { case: unknown }>(c: C): C => {
		cases.push(c.case)
		return c
	}
	const plain = (name: string, covers: string, payload: unknown, backlinks: Record<string, string | undefined> = {}) =>
		add(event(name, covers, { tag: "Recorded", payload, occurredAt: T, backlinks }))

	// --- every scalar kind -----------------------------------------------------
	const scalars = "every scalar kind"
	const root = plain("scalar/string", scalars, { s: "hello, world" })
	plain("scalar/string-escapes", scalars, { s: 'quote " backslash \\ tab \t newline \n bell \u0007 del \u007f' })
	plain("scalar/string-non-ascii", scalars, { s: "القاهرة € 😀" })
	plain("scalar/integer", scalars, { n: 42 })
	plain("scalar/negative-fraction", scalars, { n: -3.25 })
	plain("scalar/true", scalars, { b: true })
	plain("scalar/false", scalars, { b: false })
	plain("scalar/null", scalars, { v: null })
	plain("scalar/array", scalars, { a: [1, "two", false, null, [], {}] })
	plain("scalar/nested-object", scalars, { o: { z: 1, a: { y: [2], b: "c" } } })
	plain("scalar/empty-payload", scalars, {})

	// --- key ordering with non-ASCII keys -----------------------------------------
	plain("keys/non-ascii-order", "key ordering with non-ASCII keys", {
		"😀": "U+1F600, code units D83D DE00: before U+FF21 by UTF-16, after it by code point",
		Ａ: "U+FF21",
		é: "U+00E9",
		"€": "U+20AC",
		aa: "a then a",
		a: "U+0061",
		Z: "U+005A",
		"": "the empty key",
		nested: { ä: 1, b: 2, A: 3 },
	})

	// --- null against an absent member -------------------------------------------
	const absent = "null against an absent member"
	plain("absent/null-member", absent, { note: null, count: 1 })
	plain("absent/undefined-member-omitted", absent, { note: undefined, count: 1 })
	plain("absent/missing-member", absent, { count: 1 })
	plain("absent/undefined-array-element-is-null", absent, { a: [undefined, 1] })

	// --- numbers at the edges of Number::toString ---------------------------------
	const numbers = "numbers at the edges of Number::toString"
	plain("number/1e21", numbers, { n: 1e21 })
	plain("number/1e20", numbers, { n: 1e20 })
	plain("number/1e-7", numbers, { n: 1e-7 })
	plain("number/1e-6", numbers, { n: 1e-6 })
	plain("number/minus-zero", numbers, { n: -0 })
	plain("number/max-safe-integer", numbers, { n: Number.MAX_SAFE_INTEGER })
	plain("number/min-value", numbers, { n: Number.MIN_VALUE })
	plain("number/max-value", numbers, { n: Number.MAX_VALUE })
	plain("number/one-third", numbers, { n: 1 / 3 })

	// --- an NFD input and its NFC form ---------------------------------------------
	const nfc = "an NFD input and its NFC form"
	plain("nfc/nfd-input", nfc, { name: "René", byName: { "José": 1 } })
	plain("nfc/nfc-input", nfc, { name: "René", byName: { "José": 1 } })

	// --- whole milliseconds (§2) ---------------------------------------------------
	add(event("time/occurredAt-truncated", "occurredAt truncated, not rounded (§2)", { tag: "Recorded", payload: {}, occurredAt: T + 0.9, backlinks: {} }))

	// --- optional and union backlinks ----------------------------------------------
	const backlinks = "optional and union backlinks"
	const other = plain("backlinks/parent-b", backlinks, { s: "a second parent" })
	plain("backlinks/required", backlinks, { n: 1 }, { parent: root.written.id })
	plain("backlinks/optional-absent", backlinks, { n: 1 }, { parent: root.written.id, previous: undefined })
	plain("backlinks/optional-present", backlinks, { n: 1 }, { parent: root.written.id, previous: other.written.id })
	add(
		event(
			"backlinks/union",
			backlinks,
			{ tag: "Recorded", payload: { n: 1 }, occurredAt: T, backlinks: { target: other.written.id } },
			{ union: { backlink: "target", declared: ["Recorded", "Removed"], pointsAt: "Recorded" } }
		)
	)

	// --- personal fields -----------------------------------------------------------
	add(
		event("personal/field", "a personal field with a salt derived from a fixed test seed", {
			tag: "RiderRegistered",
			payload: { name: "Amira Hassan", seats: 2 },
			occurredAt: T,
			backlinks: {},
			personal: ["/name"],
			identity: "content-per-run",
			seed: TEST_SEED,
			indexInChain: 0,
		})
	)
	add(
		event("personal/array-element", "a personal array element with its index in the path", {
			tag: "TripBooked",
			payload: {
				riders: [
					{ name: "Amira Hassan", seat: 1 },
					{ name: "Omar Fathy", seat: 2 },
				],
			},
			occurredAt: T,
			backlinks: {},
			personal: ["/riders/0/name", "/riders/1/name"],
			identity: "content-per-run",
			seed: TEST_SEED,
			indexInChain: 2,
		})
	)
	add(
		event("personal/absent-optional", "an absent optional personal field", {
			tag: "RiderRegistered",
			payload: { name: "Amira Hassan", phone: undefined, seats: 2 },
			occurredAt: T,
			backlinks: {},
			personal: ["/name", "/phone"],
			identity: "content-per-run",
			seed: TEST_SEED,
			indexInChain: 0,
		})
	)

	// --- occurrence nonces -----------------------------------------------------------
	const occurrence = "an occurrence tag whose nonce is derived from a fixed seed, round-tripped through decode and encode"
	const ticked = add(
		event("occurrence/nonce", occurrence, {
			tag: "MicrobusCounted",
			payload: { count: 1 },
			occurredAt: T,
			backlinks: {},
			identity: "occurrence",
			seed: TEST_SEED,
			indexInChain: 0,
		})
	)
	add(
		event("occurrence/other-run", occurrence + " (a second recording of equal content is a second event)", {
			tag: "MicrobusCounted",
			payload: { count: 1 },
			occurredAt: T,
			backlinks: {},
			identity: "occurrence",
			seed: OTHER_SEED,
			indexInChain: 0,
		})
	)

	// --- a reaction's derived seed -----------------------------------------------------
	const reactionName = "notifyDispatcher"
	const derived = reactionSeed(TEST_REACTION_KEY, ticked.written.id, reactionName)
	add(
		event(
			"reaction/derived-seed",
			"a reaction's derived seed",
			{
				tag: "DispatcherNotified",
				payload: { reason: "count" },
				occurredAt: T,
				backlinks: { trigger: ticked.written.id },
				identity: "occurrence",
				seed: derived,
				indexInChain: 0,
			},
			{ reaction: { reactionKey: hex(TEST_REACTION_KEY), triggeringEventId: ticked.written.id, reactionName, seed: hex(derived) } }
		)
	)

	// --- two revisions of one tag --------------------------------------------------------
	{
		const base = { tag: "TripTimed", payload: { duration: 5 }, occurredAt: T, backlinks: {} }
		const r0 = write({ ...base, rev: 0 })
		const r1 = write({ ...base, rev: 1 })
		cases.push({
			kind: "revisions",
			name: "rev/two-revisions",
			covers: "two revisions of one tag, showing rev outside the preimage",
			revisions: [
				{ rev: 0, meaning: "duration in minutes", input: inputToJson({ ...base, rev: 0 }), stored: r0.stored, ...writtenToJson(r0) },
				{ rev: 1, meaning: "duration in seconds", input: inputToJson({ ...base, rev: 1 }), stored: r1.stored, ...writtenToJson(r1) },
			],
		})
	}

	// --- recommended schema encodings ------------------------------------------------------
	for (const e of ENCODINGS) {
		const w = write({ tag: "Encoded", payload: { v: e.encoded }, occurredAt: T, backlinks: {} })
		cases.push({ kind: "encoding", name: e.name, covers: "the encoded form of each recommended schema", schema: e.schema, value: e.value, encoded: e.encoded, ...writtenToJson(w) })
	}

	// --- refused inputs ---------------------------------------------------------------------
	const refused = "the refused inputs"
	const at = (payload: unknown): WriterInput => ({ tag: "Recorded", payload, occurredAt: T, backlinks: {} })
	cases.push(refusedAtWriter("refused/nul", refused, at({ s: "a\u0000b" })))
	cases.push(refusedAtWriter("refused/nul-in-key", refused, at({ "a\u0000": 1 })))
	cases.push(refusedAtWriter("refused/lone-high-surrogate", refused, at({ s: "a\ud800b" })))
	cases.push(refusedAtWriter("refused/lone-low-surrogate", refused, at({ s: "\udc00" })))
	cases.push(refusedAtWriter("refused/nan", refused, at({ n: NaN })))
	cases.push(refusedAtWriter("refused/infinity", refused, at({ n: Infinity })))
	cases.push(refusedAtWriter("refused/keys-collide-after-nfc", refused, at({ "José": 1, "José": 2 })))
	cases.push(refusedAtReceiver("refused/nfd-at-receiver", refused, { tag: "Recorded", payload: { name: "René" }, occurredAt: T, backlinks: {} }))
	cases.push(refusedAtReceiver("refused/nfd-key-at-receiver", refused, { tag: "Recorded", payload: { "José": 1 }, occurredAt: T, backlinks: {} }))

	return {
		description:
			"Test vectors of the graph-eventstore event id format, version 1. Generated by test-vectors/generate.ts from test-vectors/cases.ts with the reference implementation test-vectors/reference.ts; do not edit by hand.",
		spec: "docs/spec/event-id.md",
		idFormat: 1,
		fixtures: { seed: hex(TEST_SEED), otherSeed: hex(OTHER_SEED), reactionKey: hex(TEST_REACTION_KEY) },
		specialValues: "An input value JSON cannot hold is written { \"$special\": \"undefined\" | \"NaN\" | \"Infinity\" | \"-Infinity\" | \"-0\" }.",
		cases,
	}
}

/** The file's exact text: tab-indented JSON and a final newline. */
export const renderVectors = (): string => JSON.stringify(buildVectors(), null, "\t") + "\n"
