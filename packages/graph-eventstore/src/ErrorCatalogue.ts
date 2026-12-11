/**
 * The error catalogue (ER01, `docs/architecture/operations.md` §3): every error
 * the library can return, keyed by its tag, with its layer, whether it is an
 * expected error or a defect, whether repeating the request can succeed,
 * whether the tag is stable API, and its wire mapping (HTTP status, MCP
 * result, sync verdict). The surfaces (U01, U02) map refusals from this data.
 *
 * `scripts/error-catalogue.ts` writes `api/errors.md` from it and fails CI when
 * an exported error class has no entry here, or an entry names no exported
 * error. This module imports nothing, so plain Node can read it.
 *
 * Mapping defaults (§3): a requirement's refusal → 409; forbidden → 403; not
 * found → 404; a decode failure of the input → 400; a conflict → 409,
 * retryable; storage and transport failures → 503, retryable; defects → 500
 * with no detail.
 */

/** Where in the library the error arises. */
export type ErrorLayer =
	| "definition"
	| "append"
	| "read"
	| "command"
	| "query"
	| "sync"
	| "projection"
	| "surface"

/** One error's row in the catalogue. */
export interface ErrorCatalogueEntry {
	readonly layer: ErrorLayer
	/** An expected error is part of the API (typed, documented); a defect is a bug. */
	readonly kind: "expected" | "defect"
	/** Whether repeating the same request can succeed. */
	readonly retryable: boolean
	/** Stable API: renaming or removing a public tag is a breaking change. */
	readonly public: boolean
	/** Sync, the replicator, leases and projectors leave the published entries in T43 (DR-15). */
	readonly legacy: boolean
	readonly http: number
	/**
	 * `tool-error`: a tool result with `isError: true` carrying the tagged JSON;
	 * `internal-error`: a JSON-RPC internal error with no detail (defects).
	 */
	readonly mcp: "tool-error" | "internal-error"
	/** The sync verdict a chain gets when this error refuses it; `null` when sync never returns it. */
	readonly sync: "accepted" | "retry" | "refused" | null
	readonly meaning: string
}

const expected = (
	layer: ErrorLayer,
	http: number,
	meaning: string,
	more: Partial<Pick<ErrorCatalogueEntry, "retryable" | "public" | "legacy" | "sync">> = {},
): ErrorCatalogueEntry => ({
	layer,
	kind: "expected",
	retryable: more.retryable ?? false,
	public: more.public ?? true,
	legacy: more.legacy ?? false,
	http,
	mcp: "tool-error",
	sync: more.sync ?? null,
	meaning,
})

const defect = (
	layer: ErrorLayer,
	meaning: string,
	more: Partial<Pick<ErrorCatalogueEntry, "retryable" | "public" | "legacy" | "sync">> = {},
): ErrorCatalogueEntry => ({
	layer,
	kind: "defect",
	retryable: more.retryable ?? false,
	public: more.public ?? true,
	legacy: more.legacy ?? false,
	http: 500,
	mcp: "internal-error",
	sync: more.sync ?? null,
	meaning,
})

const legacy = { legacy: true } as const

/** Every error the library can return, keyed by its tag (the class name). */
export const ErrorCatalogue = {
	// definition
	StoreLayoutTooNew: defect("definition", "The store's recorded layout is newer than this build knows: a newer build migrated it."),
	GateFailed: defect(
		"definition",
		"The deploy gate (`graph-eventstore-alchemy`'s `Graph.gate`) refused a deploy: a locked rule deleted, weakened or downgraded, a domain-lint finding the baseline does not accept, or a registry that cannot read what the deployed one wrote.",
	),
	DifferentialMismatch: defect(
		"definition",
		"A store under the differential test (`graph-eventstore-testing`) refused a history the memory store took, held other events than the memory store, or read an event before its parent.",
	),
	JsonLogicError: expected(
		"definition",
		400,
		"A payload predicate uses an operator or a shape outside the SQL compilers' set, or a field its payload schema does not declare (`json-logic-effect`; raised when the filter is built or compiled).",
	),
	EventStoreSchemaPendingError: expected(
		"definition",
		503,
		"A store opened with `migrate: false` found its layout missing or older than its code's, and no owner migrated it in time.",
		{ retryable: true },
	),

	// append
	MissingCausalParent: expected("append", 409, "A backlink names an event that is neither stored nor earlier in the same chain (rule 1); from `append` it names the event's `tag` and the `backlink` key.", {
		sync: "refused",
	}),
	InvalidBacklinkTag: expected("append", 400, "A backlink names an event of a tag the registry does not declare for that key.", {
		sync: "refused",
	}),
	CommutativityViolationError: defect("append", "An event's commutativity rule resolved two paths to different events."),
	DeprecatedEventEmitted: defect("append", "A chain emits an event tag the registry has deprecated (runtime backstop to the type check)."),
	EventDeletionRefused: expected("append", 409, "`deleteEvents` refused the call and deleted nothing; lists every refused id with its reason."),
	OptimisticLockError: expected(
		"append",
		409,
		"The events read by a context changed before the append (internal; a command surfaces a conflict that outlived its retries as `ConflictRetryExhausted`).",
		{ retryable: true, public: false },
	),
	PersistedStorageError: expected("append", 503, "The underlying storage failed (connection, SQL, or a stored row that cannot be read).", {
		retryable: true,
	}),
	ContentAddressMismatch: expected("append", 400, "An event's content does not hash to the id it claims.", { sync: "refused" }),
	PayloadNotCanonical: expected(
		"append",
		400,
		"A payload has no canonical form (U+0000, a lone surrogate, a non-finite number), or a replicated event breaks the canonical-form rules (`docs/spec/event-id.md` §3, §6).",
		{ sync: "refused" },
	),
	UnregisteredEventTag: expected("append", 400, "A replicated event's tag is not declared by this store's registry (`insertReplicatedEvent`, `replicateFromRemote`).", {
		sync: "refused",
	}),

	// read
	EventNotFoundError: expected("read", 404, "No event with the requested id (or the target is masked)."),
	EventTagMismatchError: expected("read", 404, "The event with the requested id has a different tag than the caller expected."),
	PositionFromAnotherInstance: expected(
		"read",
		409,
		"A read or a context's append named a position another store instance issued (or one no store issued); positions compare only within the instance that issued them, and a restore from backup is another instance.",
	),
	PositionAhead: expected(
		"query",
		409,
		"A read-your-writes token (`Queries.run(…, { after })`) names a position past the store's head: not one this store issued, so it is refused at once rather than waited on.",
	),
	PredicateEvaluationError: defect("read", "A payload predicate threw while it was evaluated: a failure of the read, never \"no match\"."),
	StoredPayloadUndecodable: defect("read", "A stored payload no longer decodes with its tag's schema (an in-place edit where a revision was needed)."),
	StoreRegistryMismatch: defect("read", "`EventStore.for(registry)` was given a registry with an event the store's registry does not declare with the same definition (a wiring bug: the typed store's reads would not match its types)."),
	BacklinkMigrationError: defect("read", "A backlink migration failed on a stored event (surfaces as the cause of a `PersistedStorageError`)."),

	// command
	RequirementFailed: expected("command", 409, "The command's requirements refused it; `violations` lists each failed requirement."),
	UndeclaredEventEmitted: defect("command", "A handler's chain holds a tag its command does not declare in `.emits([...])`."),
	ChainExecutionError: expected("command", 400, "A chain node's payload failed to decode or encode, so the chain could not be executed."),
	ConflictRetryExhausted: expected(
		"command",
		409,
		"A command's append conflicted with a concurrent one more often than its retries allow (the public name of `OptimisticLockError`).",
		{ retryable: true },
	),

	// surface
	InvalidInput: expected("surface", 400, "The input of an exposed command did not decode with its schema; nothing was read or appended."),
	// sync (legacy: no published entry exports sync after T43)
	AuthorizationError: expected("sync", 403, "The sync gatekeeper refused the request.", { ...legacy, sync: "refused" }),
	SyncAuthDenied: expected("sync", 401, "The sync RPC caller presented no valid token (deliberately without detail).", {
		...legacy,
		sync: "refused",
	}),
	BacklinkTagMismatchError: expected("sync", 400, "A submitted chain's backlink names an event of the wrong tag.", {
		...legacy,
		sync: "refused",
	}),
	BatchTooLargeError: expected("sync", 413, "A submitted batch is over the server's byte limit; nothing was persisted (split and resend).", {
		...legacy,
		retryable: true,
		sync: "retry",
	}),
	ChainTooLargeError: expected("sync", 413, "One chain is larger than any batch may be; the client parks it.", {
		...legacy,
		sync: "refused",
	}),
	ChainValidationError: expected("sync", 400, "A submitted chain is structurally invalid (e.g. a backlink to a later event in the chain).", {
		...legacy,
		sync: "refused",
	}),
	DuplicateChainError: expected("sync", 409, "The chain was already accepted; the client treats it as success.", {
		...legacy,
		sync: "accepted",
	}),
	EventNotFoundInRemoteError: expected("sync", 404, "The requested event does not exist in the remote store.", legacy),
	MissingParentError: expected("sync", 409, "A root event's backlink names an event the server does not hold yet; sync the dependency first.", {
		...legacy,
		retryable: true,
		sync: "retry",
	}),
	PendingDependencyError: expected("sync", 409, "A chain depends on another chain of the batch that is not acknowledged yet.", {
		...legacy,
		retryable: true,
		sync: "retry",
	}),
	SyncPersistenceError: expected("sync", 503, "Persisting a submitted chain failed; its own `retryable` flag says whether to retry.", {
		...legacy,
		retryable: true,
		sync: "retry",
	}),
	SubmitTransportError: expected("sync", 503, "No verdict: the submit request did not reach the server or its answer was lost.", {
		...legacy,
		retryable: true,
		sync: "retry",
	}),
	ReplicationDenied: expected("sync", 403, "The remote refused replication of a stream (a session to act on, never \"offline\").", legacy),
	ReplicationIntegrityError: expected("sync", 502, "The remote served events that fail verification against their addresses.", legacy),
	ReplicationStorageError: expected("sync", 503, "The local store rejected a replicated write.", { ...legacy, retryable: true }),
	ReplicationUnavailable: expected("sync", 503, "The remote could not be reached (\"offline\").", { ...legacy, retryable: true }),
	ReplicationUnsupported: expected("sync", 422, "The stream descriptor needs something the RPC surface does not offer.", legacy),

	// projection (legacy: no published entry exports projectors or leases after T43)
	ApplyFailed: expected("projection", 500, "A projector's handlers failed on a run of events (the cause of a `StepFailed`).", {
		...legacy,
		retryable: true,
	}),
	StepFailed: expected("projection", 500, "A projector step failed and rolled back (a handler, a SQL error, a read).", {
		...legacy,
		retryable: true,
	}),
	ProjectorPoisonError: expected("projection", 500, "Bisection isolated one event whose handler or writes fail on their own.", legacy),
	ProjectorLeaseLostError: expected("projection", 503, "Another instance claimed the projector's lease; go back to standby.", {
		...legacy,
		retryable: true,
	}),
	DdlParseError: defect("projection", "A projector declaration's DDL statement does not parse or is not a CREATE.", legacy),
	DeclarationDriftError: defect("projection", "The database schema differs from the projector's declaration.", legacy),
	DeclarationError: defect("projection", "A projector declaration has statements that cannot be read.", legacy),
	EmitError: defect("projection", "A projector emitted a row its declaration does not allow (undeclared table or column, bad value).", legacy),
} as const satisfies Record<string, ErrorCatalogueEntry>
