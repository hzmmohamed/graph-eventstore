/**
 * Requirements: the domain rules a command checks when it decides, whoever
 * the actor is (`.require`). `make` starts one typed by a command registry;
 * a command of another registry may `.require` it (R04). A command whose
 * requirements refuse it fails with `RequirementFailed`.
 *
 * @module
 */
import type {
	CommandRegistry,
	FactReader,
	MaterializedContext,
	RequirementDescription,
	RequirementMetadata,
} from "./CommandRegistry.js"
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { FilterExpr } from "./LineageEventFilter.js"
import { Data, Effect } from "effect"

import type { Schema as S } from "effect"

/**
 * A rejection that names the entity the rule ran into (e.g. the existing route
 * a new one would duplicate), so a client can offer it instead. Returned from
 * `validate` in place of `false`; surfaces as `subjectId` on the error.
 */
export class Refused extends Data.TaggedClass("RequirementRefused")<{
	readonly subjectId?: string
	readonly message?: string
	/** Which of the requirement's declared errors (`errorTypeName`, `alsoRefusesWith`); absent, its own. */
	readonly errorTypeName?: string
}> {}

/** `true` passes; `false` or a `Refused` rejects. */
export type Outcome = boolean | Refused

export class Builder<
	I = unknown,
	EReg extends SealedEventRegistry = SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>> = Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata = RequirementMetadata,
> {
	constructor(
		private readonly metadata: M,
		private readonly _input?: S.Codec<I, unknown, unknown, unknown>,
		private readonly _filtersFn?: (input: I, facts: FactReader<EReg>) => Effect.Effect<F>
	) {}

	/**
	 * Step 1: Attach the input schema and capture type 'I'. Always the first
	 * call in the chain (before `.filters()`), so there is never an existing
	 * `_filtersFn` of the old `I` to carry over.
	 */
	input<NewI>(
		schema: S.Codec<NewI, unknown, unknown, unknown>
	): Builder<NewI, EReg, F, M> {
		return new Builder(this.metadata, schema)
	}

	/**
	 * Step 2: Define the filters and capture the exact shape of 'F'
	 * The 'const' modifier on F ensures property literal types (Tags) are preserved.
	 */
	filters<const NewF extends Record<string, FilterExpr<EReg>>>(
		fn: (input: I) => NewF
	): Builder<I, EReg, NewF, M> {
		return new Builder(this.metadata, this._input, (input) =>
			Effect.succeed(fn(input))
		)
	}

	/**
	 * Step 2, in place of `.filters()`: filters scoped by facts `resolve` reads
	 * first (e.g. the network a direction is in, to scope its folds by). The
	 * read runs before the context is captured, so it is not pinned: `facts`
	 * reads only what no later event can change, events by id and their
	 * backlinks (B-14). The resolves of a command's requirements run
	 * concurrently, so a batching resolver shares one read between them.
	 */
	resolvedFilters<R, const NewF extends Record<string, FilterExpr<EReg>>>(
		resolve: (input: I, facts: FactReader<EReg>) => Effect.Effect<R>,
		fn: (input: I, resolved: R) => NewF
	): Builder<I, EReg, NewF, M> {
		return new Builder(this.metadata, this._input, (input, facts) =>
			Effect.map(resolve(input, facts), (resolved) => fn(input, resolved))
		)
	}

	/**
	 * Step 3: Finalize with the validation logic and return the RequirementDescription
	 */
	validate(
		fn: (
			input: I,
			context: MaterializedContext<EReg, F>
		) => Effect.Effect<Outcome, never, never>
	): RequirementDescription<I, EReg, F, M> {
		// A requirement may omit `.filters()` entirely (payload-only checks that
		// validate purely from `input`). In that case there are no lineage filters
		// to materialize — default to an empty filter set instead of crashing.
		const filtersFn = this._filtersFn ?? (() => Effect.succeed({} as F))
		const definition = (input: I, facts: FactReader<EReg>) =>
			Effect.map(filtersFn(input, facts), (filters) => ({ filters, validate: fn }))
		const inputSchema = this._input
		if (inputSchema === undefined)
			throw new Error(
				`Requirement "${this.metadata.name}": .input() must be called before .validate()`
			)

		return {
			_tag: "Global",
			metadata: this.metadata,
			inputSchema,
			definition,
		}
	}
}

/**
 * Starts a requirement typed by `registry`'s event registry:
 * `Requirement.make(commands, metadata).input(schema).filters(…).validate(…)`.
 */
export const make = <EReg extends SealedEventRegistry, const M extends RequirementMetadata>(
	_registry: CommandRegistry<EReg, any>,
	metadata: M
): Builder<unknown, EReg, {}, M> => new Builder<unknown, EReg, {}, M>(metadata)
