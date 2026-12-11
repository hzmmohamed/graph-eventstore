import { sha256 } from "@noble/hashes/sha2.js"

/**
 * Hex-encoded sha256 of a DDL script.
 *
 * The event stores no longer gate their DDL on it: they run numbered steps
 * over a layout record (`Migrations.ts`, MG01). Their baseline step (layout 1)
 * uses it once, to recognise a table a hash-gated build left at the baseline
 * DDL's hash, which then needs no statement. The projector setup tables still
 * gate their idempotent DDL on it (`ProjectorSetup.ts`, `projector/Setup.ts`).
 */
export const hashDdl = (statements: ReadonlyArray<string>): string =>
	Array.from(sha256(new TextEncoder().encode(statements.join("\n"))))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")
