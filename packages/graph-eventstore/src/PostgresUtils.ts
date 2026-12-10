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
import { isSqlError } from "effect/sql/SqlError"
import { Cause, Option, pipe, Predicate } from "effect"
import * as Arr from "effect/Array"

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

// ============================================================================
// A failure as log fields
// ============================================================================

/** Links of a cause chain followed at most (a cyclic chain stops here). */
const MAX_CHAIN = 8

/** A statement's text in a field: enough to recognise it, never a whole function body. */
const STATEMENT_CHARS = 200

/** Any other text in a field. */
const TEXT_CHARS = 1000

/**
 * The server's error fields a log line carries, by their log name: what
 * `@effect/sql-pg` (4.1) assigns onto the `Error` under a `SqlError`'s reason
 * (its `ErrorFields`), and node-postgres' `DatabaseError` alike. The failing
 * statement itself is not among them (sql-pg keeps it on the span,
 * `db.query.text`); `internalQuery` and `where` name the statement inside a
 * function, `position` the token in the statement.
 */
const PG_FIELDS: ReadonlyArray<readonly [key: string, field: string, chars: number]> = [
	["code", "pg_code", TEXT_CHARS],
	["severity", "pg_severity", TEXT_CHARS],
	["message", "pg_message", TEXT_CHARS],
	["detail", "pg_detail", TEXT_CHARS],
	["hint", "pg_hint", TEXT_CHARS],
	["position", "pg_position", TEXT_CHARS],
	["internalQuery", "pg_internal_query", STATEMENT_CHARS],
	["internalPosition", "pg_internal_position", TEXT_CHARS],
	["where", "pg_where", STATEMENT_CHARS],
	["schema", "pg_schema", TEXT_CHARS],
	["table", "pg_table", TEXT_CHARS],
	["column", "pg_column", TEXT_CHARS],
	["constraint", "pg_constraint", TEXT_CHARS],
	["routine", "pg_routine", TEXT_CHARS],
]

const SQLSTATE = /^[0-9A-Z]{5}$/

const truncate = (text: string, chars: number) =>
	text.length > chars ? `${text.slice(0, chars)}…` : text

const stringField = (u: object, key: string): Option.Option<string> =>
	Option.filter(Option.liftPredicate(Reflect.get(u, key), Predicate.isString), (s) => s !== "")

/** The error and what it wraps through `cause`, outermost first. */
const chainOf = (u: unknown, depth = 0): ReadonlyArray<object> =>
	depth >= MAX_CHAIN || !Predicate.isObject(u)
		? []
		: [u, ...chainOf(Reflect.get(u, "cause"), depth + 1)]

/** A link's name: its tag, else its error name. */
const nameOf = (link: object): string =>
	pipe(
		stringField(link, "_tag"),
		Option.orElse(() => stringField(link, "name")),
		Option.getOrElse(() => "Object")
	)

/** The cause's first failure, else its first defect: what a log line explains. */
const errorOf = (u: unknown): Option.Option<unknown> =>
	Cause.isCause(u)
		? pipe(
				Arr.findFirst(u.reasons, Cause.isFailReason),
				Option.map((reason): unknown => reason.error),
				Option.orElse(() =>
					Option.map(
						Arr.findFirst(u.reasons, Cause.isDieReason),
						(reason): unknown => reason.defect
					)
				)
			)
		: Option.some(u)

/**
 * A failure as flat log fields (`Effect.annotateLogs`), for a line that must
 * say why without the trace: a `Cause` (its first failure, else its first
 * defect) or the error itself, through its `cause` chain.
 *
 * - `error`, `error_chain`: the outermost name and every link's
 *   (`StepFailed > ApplyFailed > SqlError > UnknownError > Error`);
 * - `error_message`: the innermost message (the server's, under a `SqlError`);
 * - `sql_reason`, `sql_operation`: a `SqlError`'s classified reason;
 * - `pg_*`: the server's fields ({@link PG_FIELDS}), from the first link
 *   with a SQLSTATE `code`.
 *
 * An interruption alone is `error: "Interrupted"`. Never throws: it runs on
 * error paths.
 */
export const failureFields = (u: unknown): Readonly<Record<string, string>> =>
	Option.match(errorOf(u), {
		onNone: () => ({ error: "Interrupted" }),
		onSome: (error) => {
			const chain = chainOf(error)
			if (!Arr.isReadonlyArrayNonEmpty(chain)) return { error: truncate(String(error), TEXT_CHARS) }
			const message = Arr.findFirst(Arr.reverse(chain), (link) => stringField(link, "message"))
			const sql = pipe(
				Arr.findFirst(chain, isSqlError),
				Option.map((e) => ({
					sql_reason: e.reason._tag,
					...Option.match(Option.fromNullishOr(e.reason.operation), {
						onNone: () => ({}),
						onSome: (operation) => ({ sql_operation: operation }),
					}),
				}))
			)
			const server = pipe(
				Arr.findFirst(chain, (link) =>
					Option.exists(stringField(link, "code"), (c) => SQLSTATE.test(c))
				),
				Option.map((link) =>
					Object.fromEntries(
						Arr.flatMap(PG_FIELDS, ([key, field, chars]) =>
							Option.match(stringField(link, key), {
								onNone: () => [],
								onSome: (value) => [[field, truncate(value, chars)] as const],
							})
						)
					)
				)
			)
			return {
				error: nameOf(Arr.headNonEmpty(chain)),
				error_chain: Arr.join(Arr.map(chain, nameOf), " > "),
				...Option.match(message, {
					onNone: () => ({}),
					onSome: (m) => ({ error_message: truncate(m, TEXT_CHARS) }),
				}),
				...Option.getOrElse(sql, () => ({})),
				...Option.getOrElse(server, () => ({})),
			}
		},
	})

/**
 * A failure in one line, for a report's text (`UnitDrain.Failed`, a job's
 * outcome): the outermost message, then the server's where it differs, with
 * its SQLSTATE — `PgConnection: Query failed: permission denied for schema
 * monitoring (42501)` where `String(error)` said only the first part.
 */
export const failureMessage = (u: unknown): string => {
	const fields = failureFields(u)
	const outer = pipe(
		errorOf(u),
		Option.flatMap((e) => (Predicate.isObject(e) ? stringField(e, "message") : Option.none())),
		Option.getOrElse(() => fields["error"] ?? "unknown failure")
	)
	const inner = Option.filter(Option.fromNullishOr(fields["error_message"]), (m) => m !== outer)
	const code = Option.fromNullishOr(fields["pg_code"])
	return [
		outer,
		...Option.toArray(Option.map(inner, (m) => `: ${m}`)),
		...Option.toArray(Option.map(code, (c) => ` (${c})`)),
	].join("")
}
