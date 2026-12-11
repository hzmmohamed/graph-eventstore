/**
 * Postgres-side helpers that are about *reporting* rather than storage.
 *
 * Kept apart from the store client because the store's job is to run
 * statements, and explaining a failed one is a different concern with its own
 * trajectory: the obvious next step is to parse the offending statement — with
 * a real Postgres parser — and point at the token the server rejected, using
 * the `position` the driver already hands back. That belongs here, behind
 * {@link describeSqlError}, not threaded through the query paths.
 */
import { PersistedStorageError } from "../StoreErrors.js"

/**
 * What actually went wrong, as text.
 *
 * `String(sqlError)` is the constant "SqlError: Failed to execute statement" —
 * the driver's message, its SQLSTATE, and the position in the statement all
 * live in `cause` and are dropped. That turned a one-line diagnosis (`syntax
 * error at or near ")"`) into an investigation, and left `errorMessage:` blank
 * on every wide-event built from it.
 *
 * Defensive about the shape because `cause` is whatever the driver threw, and
 * falls back to `String(error)` — this is used on error paths, where throwing
 * would replace the real failure with a worse one.
 */
export const describeSqlError = (error: unknown): string => {
	const reason = (error as { readonly cause?: unknown } | null)?.cause
	// v4's SqlError wraps a classified reason whose own `cause` is the driver
	// error (message, SQLSTATE, position); v3 held the driver error directly.
	const inner = (reason as { readonly cause?: unknown } | null)?.cause
	const cause =
		inner !== undefined && inner !== null && typeof (inner as { code?: unknown }).code === "string"
			? inner
			: reason
	if (cause === undefined || cause === null) return String(error)

	const detail = cause as {
		readonly message?: unknown
		readonly code?: unknown
		readonly position?: unknown
	}
	const parts = [
		typeof detail.message === "string" ? detail.message : String(cause),
		typeof detail.code === "string" ? `code=${detail.code}` : null,
		detail.position !== undefined && detail.position !== null
			? `position=${String(detail.position)}`
			: null,
	].filter((part): part is string => part !== null)

	return `${String(error)}: ${parts.join(" ")}`
}

/** A failed statement as the store's storage error, with {@link describeSqlError}'s text. */
export const storageError = (e: unknown) =>
	new PersistedStorageError({
		message: describeSqlError(e),
		cause: e,
	})
