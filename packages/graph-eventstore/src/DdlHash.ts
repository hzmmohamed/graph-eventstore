import { sha256 } from "@noble/hashes/sha2.js"

/**
 * Hex-encoded sha256 of a DDL script.
 *
 * Store init gates its (idempotent) migration statements on this hash rather
 * than a bare table-exists check: table-exists skips ALTER TABLE / CREATE OR
 * REPLACE statements forever once the table is created, freezing the schema at
 * whatever shape the first boot produced. Hashing the script keeps the cheap
 * fast path (one SELECT against a meta table) while re-running the migration
 * exactly when the DDL text changes.
 */
export const hashDdl = (statements: ReadonlyArray<string>): string =>
	Array.from(sha256(new TextEncoder().encode(statements.join("\n"))))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("")
