/**
 * Reference implementation of the event id format, version 1 (`docs/spec/event-id.md`).
 *
 * It exists only to generate and check `event-id-v1.json`; the library's own `EventHash.ts` moves to this format
 * in ID02. It is written to be read next to the spec, section by section, and to run unchanged under plain Node
 * (type stripping) and later Hermes: no Effect, no Node built-ins, only `@noble/hashes`.
 */
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"

/** RFC 4648 base32, lowercase, no padding. */
export const base32LowerNoPad = (bytes: Uint8Array): string => {
	let bits = 0
	let value = 0
	let output = ""
	for (const byte of bytes) {
		value = ((value << 8) | byte) & 0xffff
		bits += 8
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
			bits -= 5
		}
	}
	if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
	return output
}

/** Multibase `b`: the prefix and base32 lowercase without padding. */
export const multibase = (bytes: Uint8Array): string => "b" + base32LowerNoPad(bytes)

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")

export const fromHex = (hex: string): Uint8Array => {
	const out = new Uint8Array(hex.length / 2)
	for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
	return out
}

export const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let offset = 0
	for (const p of parts) {
		out.set(p, offset)
		offset += p.length
	}
	return out
}

// ---------------------------------------------------------------------------
// Refusals (§3 rules 3–5, §6)
// ---------------------------------------------------------------------------

export type RefusalReason =
	| "U+0000"
	| "lone surrogate"
	| "non-finite number"
	| "not NFC"
	| "keys collide after NFC"
	| "occurredAt not an integer"
	| "malformed $personal commitment"

/** `PayloadNotCanonical`: the only error the canonical form raises. */
export class PayloadNotCanonical extends Error {
	readonly code = "PayloadNotCanonical"
	readonly reason: RefusalReason
	readonly path: string
	constructor(reason: RefusalReason, path: string) {
		super(`PayloadNotCanonical: ${reason} at ${path === "" ? "/" : path}`)
		this.reason = reason
		this.path = path
	}
}

/** JSON Pointer (RFC 6901) segment escaping; `fieldPath` in §4.1 is written as a JSON Pointer (spec §8 note). */
const pointerSegment = (key: string | number): string => String(key).replaceAll("~", "~0").replaceAll("/", "~1")

const hasLoneSurrogate = (s: string): boolean => {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i)
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = s.charCodeAt(i + 1)
			if (next >= 0xdc00 && next <= 0xdfff) {
				i++
				continue
			}
			return true
		}
		if (c >= 0xdc00 && c <= 0xdfff) return true
	}
	return false
}

const checkString = (s: string, path: string, requireNfc: boolean): void => {
	if (s.includes("\u0000")) throw new PayloadNotCanonical("U+0000", path)
	if (hasLoneSurrogate(s)) throw new PayloadNotCanonical("lone surrogate", path)
	if (requireNfc && s.normalize("NFC") !== s) throw new PayloadNotCanonical("not NFC", path)
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v)

// ---------------------------------------------------------------------------
// §3: the writer's normalisation (the payload encode step)
// ---------------------------------------------------------------------------

/**
 * What the payload encode step does to an already schema-encoded value (§3 rules 1, 3, 4, 5): drops `undefined`
 * members, turns `undefined` array elements into `null`, refuses non-finite numbers, U+0000 and lone surrogates,
 * and NFC-normalises every string, object keys included. Two keys that become equal under NFC are refused.
 */
export const writerNormalize = (value: unknown, path = ""): unknown => {
	if (value === null || typeof value === "boolean") return value
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical("non-finite number", path)
		return value
	}
	if (typeof value === "string") {
		checkString(value, path, false)
		return value.normalize("NFC")
	}
	if (Array.isArray(value)) {
		return value.map((v, i) => (v === undefined ? null : writerNormalize(v, `${path}/${i}`)))
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {}
		for (const [key, v] of Object.entries(value)) {
			if (v === undefined) continue
			const keyPath = `${path}/${pointerSegment(key)}`
			checkString(key, keyPath, false)
			const nfcKey = key.normalize("NFC")
			if (Object.hasOwn(out, nfcKey)) throw new PayloadNotCanonical("keys collide after NFC", keyPath)
			out[nfcKey] = writerNormalize(v, keyPath)
		}
		return out
	}
	throw new TypeError(`not an encoded JSON value at ${path === "" ? "/" : path}: ${typeof value}`)
}

// ---------------------------------------------------------------------------
// §3: JCS (RFC 8785)
// ---------------------------------------------------------------------------

/**
 * The canonical form: RFC 8785. Members sorted by UTF-16 code units (JavaScript's default sort), numbers as
 * ECMAScript `Number::toString` (`-0` as `0`), strings escaped as `JSON.stringify` escapes them (RFC 8785 §3.2.2.2
 * defers to it). `undefined` members are omitted and `undefined` array elements are `null` (§3 rule 1). Refuses
 * what the canonical form cannot hold: non-finite numbers, U+0000 and lone surrogates.
 */
export const canonicalize = (value: unknown, path = ""): string => {
	if (value === null) return "null"
	if (typeof value === "boolean") return value ? "true" : "false"
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical("non-finite number", path)
		return Object.is(value, -0) ? "0" : String(value)
	}
	if (typeof value === "string") {
		checkString(value, path, false)
		return JSON.stringify(value)
	}
	if (Array.isArray(value)) {
		return `[${value.map((v, i) => (v === undefined ? "null" : canonicalize(v, `${path}/${i}`))).join(",")}]`
	}
	if (isPlainObject(value)) {
		const keys = Object.keys(value)
			.filter((k) => value[k] !== undefined)
			.sort()
		return `{${keys
			.map((k) => {
				const keyPath = `${path}/${pointerSegment(k)}`
				checkString(k, keyPath, false)
				return `${JSON.stringify(k)}:${canonicalize(value[k], keyPath)}`
			})
			.join(",")}}`
	}
	throw new TypeError(`not a JSON value at ${path === "" ? "/" : path}: ${typeof value}`)
}

// ---------------------------------------------------------------------------
// §1–2: the preimage and the id
// ---------------------------------------------------------------------------

export interface Preimage {
	readonly tag: string
	readonly payload: unknown
	readonly occurredAt: number
	readonly backlinks: Readonly<Record<string, string>>
}

/** `0x12 0x20`: the multihash header of SHA2-256 with a 32-byte digest. */
const MULTIHASH_SHA2_256 = new Uint8Array([0x12, 0x20])

export const canonicalBytes = (preimage: Preimage): Uint8Array => utf8(canonicalize(preimage))

/** §1: `"b" ‖ base32lower_nopad(0x12 ‖ 0x20 ‖ SHA-256(UTF-8(canonical(preimage))))`. */
export const eventId = (preimage: Preimage): string =>
	multibase(concatBytes(MULTIHASH_SHA2_256, sha256(canonicalBytes(preimage))))

// ---------------------------------------------------------------------------
// §4.1: derived salts, nonces and seeds
// ---------------------------------------------------------------------------

const ZERO = new Uint8Array([0])

/** `HMAC-SHA256(seed, "ges/salt/v1" ‖ tag ‖ 0x00 ‖ fieldPath ‖ 0x00 ‖ indexInChain)[0..16]`. */
export const deriveSalt = (seed: Uint8Array, tag: string, fieldPath: string, indexInChain: number): Uint8Array =>
	hmac(sha256, seed, concatBytes(utf8("ges/salt/v1"), utf8(tag), ZERO, utf8(fieldPath), ZERO, utf8(String(indexInChain)))).slice(
		0,
		16
	)

/** `HMAC-SHA256(seed, "ges/nonce/v1" ‖ tag ‖ 0x00 ‖ indexInChain)[0..16]`. */
export const deriveNonce = (seed: Uint8Array, tag: string, indexInChain: number): Uint8Array =>
	hmac(sha256, seed, concatBytes(utf8("ges/nonce/v1"), utf8(tag), ZERO, utf8(String(indexInChain)))).slice(0, 16)

/** A reaction's seed: `HMAC-SHA256(reactionKey, triggeringEventId ‖ reactionName)`. */
export const reactionSeed = (reactionKey: Uint8Array, triggeringEventId: string, reactionName: string): Uint8Array =>
	hmac(sha256, reactionKey, concatBytes(utf8(triggeringEventId), utf8(reactionName)))

// ---------------------------------------------------------------------------
// §4: personal fields as commitments; §5: the occurrence nonce
// ---------------------------------------------------------------------------

/** `{ "$personal": "b" ‖ base32lower_nopad(SHA-256(salt ‖ UTF-8(canonical(value)))) }`. */
export const commitment = (salt: Uint8Array, encodedValue: unknown): { readonly $personal: string } => ({
	$personal: multibase(sha256(concatBytes(salt, utf8(canonicalize(encodedValue))))),
})

/** A well-formed commitment: `b` and the 52 base32 characters of a 32-byte digest. */
const COMMITMENT = /^b[a-z2-7]{52}$/

/** The `$nonce` member's value: the 16 nonce bytes in multibase `b` (spec §8 note). */
export const nonceValue = (nonce: Uint8Array): string => multibase(nonce)

const parsePointer = (pointer: string): ReadonlyArray<string> =>
	pointer
		.split("/")
		.slice(1)
		.map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))

// ---------------------------------------------------------------------------
// The writer: from an encoded payload to the stored event and its id
// ---------------------------------------------------------------------------

export interface WriterInput {
	readonly tag: string
	/** The payload as the writer's registry encodes it (strings not yet NFC; may hold `undefined`). */
	readonly payload: unknown
	/** Milliseconds since the epoch as the clock gave them; truncated, not rounded. */
	readonly occurredAt: number
	/** Resolved parent ids; an absent optional backlink is `undefined` or missing. */
	readonly backlinks: Readonly<Record<string, string | undefined>>
	/** The payload revision the writer encoded with; stored as `rev`, outside the preimage. */
	readonly rev?: number
	/** JSON Pointers of the payload's personal fields; a pointer to an absent member yields no commitment. */
	readonly personal?: ReadonlyArray<string>
	readonly identity?: "content" | "content-per-run" | "occurrence" | { readonly key: ReadonlyArray<string> }
	/** The command's 32-byte seed; required with personal fields or `occurrence`. */
	readonly seed?: Uint8Array
	readonly indexInChain?: number
}

export interface SidecarEntry {
	readonly fieldPath: string
	readonly salt: string
	readonly value: unknown
}

export interface Written {
	readonly preimage: Preimage
	readonly canonical: string
	readonly id: string
	/** The stored and sent form: the preimage's members plus `rev`. */
	readonly stored: Preimage & { readonly rev: number }
	readonly sidecar: ReadonlyArray<SidecarEntry>
	readonly nonce?: string
}

export const write = (input: WriterInput): Written => {
	let payload = writerNormalize(input.payload)
	const indexInChain = input.indexInChain ?? 0
	const sidecar: Array<SidecarEntry> = []

	for (const fieldPath of input.personal ?? []) {
		if (input.seed === undefined) throw new TypeError("a personal field needs a seed")
		const segments = parsePointer(fieldPath)
		const last = segments[segments.length - 1]!
		let parent: unknown = payload
		for (const s of segments.slice(0, -1)) parent = isPlainObject(parent) || Array.isArray(parent) ? (parent as any)[s] : undefined
		if (!(isPlainObject(parent) || Array.isArray(parent)) || (parent as any)[last] === undefined) continue // §4: absent, no commitment
		const value = (parent as any)[last]
		const salt = deriveSalt(input.seed, input.tag, fieldPath, indexInChain)
		;(parent as any)[last] = commitment(salt, value)
		sidecar.push({ fieldPath, salt: toHex(salt), value })
	}

	let nonce: string | undefined
	if (input.identity === "occurrence") {
		if (input.seed === undefined) throw new TypeError("an occurrence tag needs a seed")
		if (!isPlainObject(payload)) throw new TypeError("an occurrence payload is an object")
		nonce = nonceValue(deriveNonce(input.seed, input.tag, indexInChain))
		payload = { ...payload, $nonce: nonce }
	}

	const backlinks: Record<string, string> = {}
	for (const [name, id] of Object.entries(input.backlinks)) if (id !== undefined) backlinks[name] = id

	const preimage: Preimage = { tag: input.tag, payload, occurredAt: Math.trunc(input.occurredAt), backlinks }
	const canonical = canonicalize(preimage)
	return {
		preimage,
		canonical,
		id: eventId(preimage),
		stored: { ...preimage, rev: input.rev ?? 0 },
		sidecar,
		...(nonce === undefined ? {} : { nonce }),
	}
}

// ---------------------------------------------------------------------------
// §6: the receiver
// ---------------------------------------------------------------------------

const checkReceived = (value: unknown, path: string): void => {
	if (value === null || typeof value === "boolean") return
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new PayloadNotCanonical("non-finite number", path)
		return
	}
	if (typeof value === "string") return checkString(value, path, true)
	if (Array.isArray(value)) return value.forEach((v, i) => checkReceived(v, `${path}/${i}`))
	if (isPlainObject(value)) {
		if (Object.hasOwn(value, "$personal")) {
			const keys = Object.keys(value)
			if (keys.length !== 1 || typeof value["$personal"] !== "string" || !COMMITMENT.test(value["$personal"])) {
				throw new PayloadNotCanonical("malformed $personal commitment", path)
			}
			return
		}
		for (const [key, v] of Object.entries(value)) {
			const keyPath = `${path}/${pointerSegment(key)}`
			checkString(key, keyPath, true)
			checkReceived(v, keyPath)
		}
		return
	}
	throw new TypeError(`not a JSON value at ${path === "" ? "/" : path}: ${typeof value}`)
}

/**
 * What a receiver does with a sent event newer than its store's id-format activation: checks the canonical-form
 * rules on the stored payload as given (never re-encoding it), then re-hashes and compares with the sent id.
 * Returns the id; throws `PayloadNotCanonical` on a rule, `Error` on a mismatch.
 */
export const receive = (sent: { readonly id: string; readonly event: Preimage }): string => {
	const { event } = sent
	if (!Number.isInteger(event.occurredAt)) throw new PayloadNotCanonical("occurredAt not an integer", "/occurredAt")
	checkString(event.tag, "/tag", true)
	checkReceived(event.payload, "/payload")
	const id = eventId(event)
	if (id !== sent.id) throw new Error(`id mismatch: sent ${sent.id}, computed ${id}`)
	return id
}
