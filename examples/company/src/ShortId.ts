/** The short form of an event id the demo prints; no dependencies, so any page can import it. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"

/**
 * Four hex characters of an id's digest. Character 0 of an id is the multibase `b`, 1–3 the constant multihash
 * header, and 4 holds the digest's first bits, so 5–8 hold 20 bits of it.
 */
export const shortId = (id: string): string => {
	let bits = 0
	for (const ch of id.slice(5, 9)) bits = (bits << 5) | Math.max(0, BASE32.indexOf(ch))
	return (bits >>> 4).toString(16).padStart(4, "0")
}

