import type {
	MaterializedContext,
	PreconditionDescription,
	PreconditionMetadata,
	UserScopedPreconditionDescription,
} from "./CmdRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { EventStoreReader } from "./GraphEventStoreClient.js"
import type { LineageEventFilter } from "./LineageEventFilter.js"
import { Data, Effect } from "effect"

import type { Schema as S } from "effect"

/**
 * A rejection that names the entity the rule ran into (e.g. the existing route
 * a new one would duplicate), so a client can offer it instead. Returned from
 * `validate` in place of `false`; surfaces as `subjectId` on the error.
 */
export class PreconditionViolated extends Data.TaggedClass("PreconditionViolated")<{
	readonly subjectId?: string
	readonly message?: string
	/** Which of the precondition's declared errors (`errorTypeName`, `alsoRefusesWith`); absent, its own. */
	readonly errorTypeName?: string
}> {}

/** `true` passes; `false` or a `PreconditionViolated` rejects. */
export type PreconditionOutcome = boolean | PreconditionViolated

export class PreconditionBuilder<
	I = unknown,
	EReg extends SealedEventRegistry = SealedEventRegistry,
	F extends Record<string, LineageEventFilter<EReg>> = Record<string, LineageEventFilter<EReg>>,
> {
	constructor(
		private readonly metadata: PreconditionMetadata,
		private readonly reg: EReg,
		private readonly _input?: S.Codec<I, unknown, unknown, unknown>,
		private readonly _filtersFn?: (input: I) => Effect.Effect<F, never, EventStoreReader>
	) {}

	/**
	 * Step 1: Attach the input schema and capture type 'I'. Always the first
	 * call in the chain (before `.filters()`), so there is never an existing
	 * `_filtersFn` of the old `I` to carry over.
	 */
	input<NewI>(
		schema: S.Codec<NewI, unknown, unknown, unknown>
	): PreconditionBuilder<NewI, EReg, F> {
		return new PreconditionBuilder(this.metadata, this.reg, schema)
	}

	/**
	 * Step 2: Define the filters and capture the exact shape of 'F'
	 * The 'const' modifier on F ensures property literal types (Tags) are preserved.
	 */
	filters<const NewF extends Record<string, LineageEventFilter<EReg>>>(
		fn: (input: I) => NewF
	): PreconditionBuilder<I, EReg, NewF> {
		return new PreconditionBuilder(this.metadata, this.reg, this._input, (input) =>
			Effect.succeed(fn(input))
		)
	}

	/**
	 * Step 2, in place of `.filters()`: filters scoped by facts `resolve` reads
	 * first (e.g. the network a direction is in, to scope its folds by). The
	 * read runs before the context is captured, so it is not pinned: only for
	 * facts no later event can change, as an event's own backlinks. The
	 * resolves of a command's preconditions run concurrently, so a batching
	 * resolver shares one read between them.
	 */
	resolvedFilters<R, const NewF extends Record<string, LineageEventFilter<EReg>>>(
		resolve: (input: I) => Effect.Effect<R, never, EventStoreReader>,
		fn: (input: I, resolved: R) => NewF
	): PreconditionBuilder<I, EReg, NewF> {
		return new PreconditionBuilder(this.metadata, this.reg, this._input, (input) =>
			Effect.map(resolve(input), (resolved) => fn(input, resolved))
		)
	}

	/**
	 * Step 3: Finalize with the validation logic and return the PreconditionDescription
	 */
	validate(
		fn: (
			input: I,
			context: MaterializedContext<EReg, F>
		) => Effect.Effect<PreconditionOutcome, never, never>
	): PreconditionDescription<I, EReg, F> {
		// A precondition may omit `.filters()` entirely (payload-only checks that
		// validate purely from `input`). In that case there are no lineage filters
		// to materialize — default to an empty filter set instead of crashing.
		const filtersFn = this._filtersFn ?? (() => Effect.succeed({} as F))
		const definition = (input: I) =>
			Effect.map(filtersFn(input), (filters) => ({ filters, validate: fn }))
		const inputSchema = this._input
		if (inputSchema === undefined)
			throw new Error(
				`Precondition "${this.metadata.name}": .input() must be called before .validate()`
			)

		const description: PreconditionDescription<I, EReg, F> = {
			_tag: "Global",
			metadata: this.metadata,
			inputSchema,
			definition,
			bindToCommand: (map) => ({ description, map }),
		}
		return description
	}
}

export class UserScopedPreconditionBuilder<
	I = unknown,
	U = unknown,
	EReg extends SealedEventRegistry = SealedEventRegistry,
	F extends Record<string, LineageEventFilter<EReg>> = Record<string, LineageEventFilter<EReg>>,
> {
	constructor(
		private readonly metadata: PreconditionMetadata,
		private readonly reg: EReg,
		private readonly _input?: S.Codec<I, unknown, unknown, unknown>,
		private readonly _userDataSchema?: S.Codec<U, unknown, unknown, unknown>,
		private readonly _filtersFn?: (input: I, userData: U) => F
	) {}

	/** Always first in the chain (before `.userData()`/`.userFilters()`): no existing state to carry over. */
	input<NewI>(
		schema: S.Codec<NewI, unknown, unknown, unknown>
	): UserScopedPreconditionBuilder<NewI, U, EReg, F> {
		return new UserScopedPreconditionBuilder(this.metadata, this.reg, schema)
	}

	/** Always before `.userFilters()`: no existing `_filtersFn` of the old `U` to carry over. */
	userData<NewU>(
		schema: S.Codec<NewU, unknown, unknown, unknown>
	): UserScopedPreconditionBuilder<I, NewU, EReg, F> {
		return new UserScopedPreconditionBuilder(this.metadata, this.reg, this._input, schema)
	}

	userFilters<const NewF extends Record<string, LineageEventFilter<EReg>>>(
		fn: (input: I, userData: U) => NewF
	): UserScopedPreconditionBuilder<I, U, EReg, NewF> {
		return new UserScopedPreconditionBuilder(
			this.metadata,
			this.reg,
			this._input,
			this._userDataSchema,
			fn
		)
	}

	validate(
		fn: (
			input: I,
			context: MaterializedContext<EReg, F>
		) => Effect.Effect<PreconditionOutcome, never, never>
	): UserScopedPreconditionDescription<I, U, EReg, F> {
		// See the Global builder: `.userFilters()` is optional for payload-only
		// preconditions — default to an empty filter set instead of crashing.
		const filtersFn = this._filtersFn ?? (() => ({}) as F)
		const definition = (input: I, userData: U) =>
			Effect.succeed({
				filters: filtersFn(input, userData),
				validate: fn,
			})
		const inputSchema = this._input
		if (inputSchema === undefined)
			throw new Error(
				`Precondition "${this.metadata.name}": .input() must be called before .validate()`
			)

		const description: UserScopedPreconditionDescription<I, U, EReg, F> = {
			_tag: "UserScoped",
			metadata: this.metadata,
			inputSchema,
			definition,
			bindToCommand: (map) => ({ description, map }),
		}
		return description
	}
}
