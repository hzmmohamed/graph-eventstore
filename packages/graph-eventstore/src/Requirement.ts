/**
 * Requirements: the domain rules a command checks when it decides, whoever
 * the actor is (`.require`). `make` makes one typed by a command registry;
 * a command of another registry may `.require` it (R04). A command whose
 * requirements refuse it fails with `RequirementFailed`.
 *
 * A requirement is a condition on a query's answer (Q04, `queries.md` §5):
 *
 *     export const BookNotOnLoan = Requirement.make(commands, metadata, {
 *       over: OpenLoans,
 *       holds: (loans) => loans.length === 0,
 *     })
 *
 * Its input is the query's parameters, so `.require(key, BookNotOnLoan,
 * (payload) => params)`; its pinned read is the query's sources, so a
 * command's consistency boundary is exactly what its requirements read; and
 * the command answers the query from the context it captured, never the live
 * store. The same query runs on its own with `Queries.run`.
 *
 * Without a query argument `make` starts the builder
 * (`.input(…).filters(…).validate(…)`), for a check of the payload alone or
 * over filters that are not a query.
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
import type { Query } from "./Query.js"
import { Data, Effect, Stream } from "effect"

import { runInOrder } from "./Fold.js"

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
 * A requirement as a condition on a query's answer (Q04, `queries.md` §5).
 */
export interface Over<Name extends string, P, A, EReg extends SealedEventRegistry> {
	/** The query whose answer the condition is on; its parameters are the requirement's input. */
	readonly over: Query<Name, P, A, EReg>
	/** Whether the command may go ahead, given the answer as of the command's context. */
	readonly holds: (answer: A, params: P) => boolean
	/**
	 * The refusal when it does not hold: the subject it ran into, a message,
	 * or which declared error (`alsoRefusesWith`). Absent: the metadata's own.
	 */
	readonly fails?: (params: P, answer: A) => Refused
}

/** The one filter a requirement over query `Name` reads: the query's sources, keyed by its name. */
export type OverFilters<Name extends string, EReg extends SealedEventRegistry> = {
	readonly [K in Name]: FilterExpr<EReg>
}

const overQuery = <
	Name extends string,
	P,
	A,
	EReg extends SealedEventRegistry,
	M extends RequirementMetadata,
>(
	metadata: M,
	{ over: query, holds, fails }: Over<Name, P, A, EReg>
): RequirementDescription<P, EReg, OverFilters<Name, EReg>, M> => {
	const validate = (params: P, context: MaterializedContext<EReg, OverFilters<Name, EReg>>) =>
		Effect.map(Stream.runCollect(context[query.name]), (events): Outcome => {
			// The context's rows are the sources' events as of the captured
			// context; the answer folds them as `Queries.run` would.
			const answer = runInOrder(query.fold as never, events) as A
			return holds(answer, params) || (fails === undefined ? false : fails(params, answer))
		})
	return {
		_tag: "Global",
		metadata,
		inputSchema: query.params,
		over: query,
		definition: (params) =>
			Effect.succeed({
				filters: { [query.name]: query.sources(params) } as OverFilters<Name, EReg>,
				validate,
			}),
	}
}

/**
 * A requirement typed by `registry`'s event registry. With a query, the
 * condition on its answer (Q04):
 * `Requirement.make(commands, metadata, { over, holds, fails })`. Without
 * one, the builder: `Requirement.make(commands, metadata).input(schema).filters(…).validate(…)`.
 */
export function make<EReg extends SealedEventRegistry, const M extends RequirementMetadata>(
	registry: CommandRegistry<EReg, any>,
	metadata: M
): Builder<unknown, EReg, {}, M>
export function make<
	EReg extends SealedEventRegistry,
	const M extends RequirementMetadata,
	const Name extends string,
	P,
	A,
>(
	registry: CommandRegistry<EReg, any>,
	metadata: M,
	condition: Over<Name, P, A, EReg>
): RequirementDescription<P, EReg, OverFilters<Name, EReg>, M>
export function make<EReg extends SealedEventRegistry, M extends RequirementMetadata>(
	_registry: CommandRegistry<EReg, any>,
	metadata: M,
	condition?: Over<string, unknown, unknown, EReg>
): Builder<unknown, EReg, {}, M> | RequirementDescription<unknown, EReg, OverFilters<string, EReg>, M> {
	return condition === undefined
		? new Builder<unknown, EReg, {}, M>(metadata)
		: overQuery(metadata, condition)
}
