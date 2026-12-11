/**
 * Short, user-facing aliases for content-addressed event ids.
 *
 * Identity stays the full 256-bit hash. An alias is a DISPLAY handle derived
 * from it, so every store and every offline device computes the same one.
 *
 * Alphabet: Jujutsu's "reverse hex" (hex 0 → z … f → k). Each letter is 4
 * bits, so a shorter alias is always a prefix of a longer one, and an alias can
 * grow one letter at a time without breaking the ones already shown. It never
 * contains `b`, so it can't be mistaken for a full id.
 *
 * Source bits: id characters 5–16 (12 base32 characters = 60 bits). Character
 * 0 is the multibase `b`; characters 1–3 encode the constant multihash header;
 * character 4 carries only 4 digest bits, and its top bit is always 0.
 *
 * Uniqueness is per SCOPE and decided by the hub (the display aliases
 * projector). This function gives the candidate alias at a given length;
 * `allocateAlias` picks the length.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"
const ALPHABET = "zyxwvutsrqponmlk"

export const ALIAS_MAX_LENGTH = 15
export const ALIAS_DEFAULT_LENGTH = 7

const sourceBits = (eventId: string): bigint =>
	[...eventId.slice(5, 17)].reduce((acc, ch) => {
		const value = BASE32.indexOf(ch)
		if (value < 0) throw new Error(`not a content-addressed event id: ${eventId}`)
		return (acc << 5n) | BigInt(value)
	}, 0n)

export const displayAlias = (eventId: string, length: number): string => {
	if (!Number.isInteger(length) || length < 1 || length > ALIAS_MAX_LENGTH) {
		throw new Error(`alias length must be 1..${ALIAS_MAX_LENGTH}, got ${length}`)
	}
	const bits = sourceBits(eventId)
	return Array.from({ length }, (_, i) =>
		ALPHABET.charAt(Number((bits >> BigInt(60 - 4 * (i + 1))) & 15n))
	).join("")
}

const ALIAS_PATTERN = new RegExp(`^[${ALPHABET}]{${ALIAS_DEFAULT_LENGTH},${ALIAS_MAX_LENGTH}}$`)

/** Whether a string is shaped like an alias. A full id starts with `b`, so it never matches. */
export const isDisplayAlias = (value: string): boolean => ALIAS_PATTERN.test(value)

/**
 * The alias this entity gets in its scope: the shortest prefix of at least
 * `minLength` letters that no earlier entity holds. Aliases already handed out
 * never change, so an alias, once shown, keeps naming the same entity.
 *
 * `isHeld` must reflect everything assigned EARLIER in the same scope, in one
 * total order (the hub's sequence order). That is what makes the result
 * deterministic.
 */
export const allocateAlias = (
	eventId: string,
	isHeld: (alias: string) => boolean,
	minLength: number = ALIAS_DEFAULT_LENGTH
): string => {
	const free = Array.from({ length: ALIAS_MAX_LENGTH - minLength + 1 }, (_, i) =>
		displayAlias(eventId, minLength + i)
	).find((candidate) => !isHeld(candidate))
	if (free === undefined)
		throw new Error(`no free alias for ${eventId}: all 60 source bits collide`)
	return free
}
