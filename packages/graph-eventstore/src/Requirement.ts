/**
 * Requirements: the domain rules a command checks when it decides, whoever
 * the actor is (`.require`). `make` makes one typed by a command registry
 * (from a kit, `Model.kit(registry).Requirement.make`, without the registry
 * argument); a command of another registry may `.require` it (R04). A
 * command whose requirements refuse it fails with `RequirementFailed`.
 *
 * A requirement is named once and is a condition on a query's answer (Q04,
 * `queries.md` §5), with the refusal it gives when the condition does not
 * hold:
 *
 *     export const BookNotOnLoan = Requirement.make("BookNotOnLoan", {
 *       over: OpenLoans,
 *       holds: (loans) => loans.length === 0,
 *       otherwise: refuse("BookOnLoan", "The book is on loan."),
 *     })
 *
 * It reads: BookNotOnLoan, over OpenLoans, holds when there are no loans;
 * otherwise refuse with BookOnLoan. **Required:** `over`, `holds`,
 * `otherwise`. **Optional:** `description` (default: the name). The error
 * name `refuse` is given stays a literal in the type, so it reaches the
 * command's error union.
 *
 * Its input is the query's parameters: `BookNotOnLoan.for({ book })` is the
 * requirement bound to these parameters (a {@link Bound}), what a command's
 * `requires` lists (AE05); `.require(key, BookNotOnLoan, (payload) => params)`
 * binds it from a command's payload until then. Its pinned read is the
 * query's sources, so a command's consistency boundary is exactly what its
 * requirements read; and the command answers the query from the context it
 * captured, never the live store. The same query runs on its own with
 * `Queries.run`.
 *
 * Without `over`, `make` starts the builder (`.input(…).filters(…).validate(…)`),
 * for a check of the payload alone or over filters that are not a query:
 * `Requirement.make("Name", { otherwise: refuse(…) }).input(schema)…`.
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

/**
 * The refusal a requirement gives when it does not hold: the error name a
 * client matches on (a literal in the type, so it reaches the command's error
 * union) and the message it is told.
 */
export interface Refusal<E extends string = string> {
	readonly error: E
	readonly message: string
}

/** A refusal: `otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned.")`. */
export const refuse = <const E extends string>(error: E, message: string): Refusal<E> => ({
	error,
	message,
})

/**
 * What every requirement is given beside its condition: the refusal, and an
 * optional description (default: the name).
 */
export interface Refuses<E extends string, Also extends string = never> {
	/** Required: what the caller is told when the requirement does not hold. */
	readonly otherwise: Refusal<E>
	/** Optional: one sentence on the rule; default, the requirement's name. */
	readonly description?: string
	/**
	 * Optional: more refusals, for a requirement that checks several rules over
	 * one read. A `Refused` names one by its error (`errorTypeName`); unnamed,
	 * the refusal is `otherwise`.
	 */
	readonly alsoRefusesWith?: ReadonlyArray<Refusal<Also>>
}

/** The metadata `make` records for a requirement named `Name` refusing with `E` (and `Also`). */
export type MetadataOf<Name extends string, E extends string, Also extends string = never> = {
	readonly name: Name
	readonly description: string
	readonly errorTypeName: E
	readonly defaultMessage: string
} & ([Also] extends [never]
	? {}
	: {
			readonly alsoRefusesWith: ReadonlyArray<{
				readonly errorTypeName: Also
				readonly defaultMessage: string
			}>
		})

const metadataOf = (name: string, refuses: Refuses<string, string>): RequirementMetadata => ({
	name,
	description: refuses.description ?? name,
	errorTypeName: refuses.otherwise.error,
	defaultMessage: refuses.otherwise.message,
	...(refuses.alsoRefusesWith === undefined
		? {}
		: {
				alsoRefusesWith: refuses.alsoRefusesWith.map((refusal) => ({
					errorTypeName: refusal.error,
					defaultMessage: refusal.message,
				})),
			}),
})

/**
 * A requirement: its description for the layer below (what `.require`
 * takes), its name, and `.for(params)`. `A` is the answer of the query it is
 * over (`unknown` for one made with the builder).
 */
export interface Definition<
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> extends RequirementDescription<I, EReg, F, M> {
	readonly name: M["name"]
	readonly over?: Query<string, I, A, EReg>
	/**
	 * The requirement for these parameters (its query's, for a requirement
	 * over one): what a command's `requires` lists. A parameter of the wrong
	 * type, such as an id of another tag, does not compile.
	 */
	for(params: I): Bound<I, EReg, F, M, A>
}

/** A requirement with its parameters filled in: `Requirement.for(params)`. */
export interface Bound<
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A = unknown,
> {
	readonly _tag: "BoundRequirement"
	readonly requirement: Definition<I, EReg, F, M, A>
	readonly params: I
}

/** A bound requirement of any requirement. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parameters, registry and answer vary per requirement
export type AnyBound = Bound<any, any, any, RequirementMetadata, any>

const named = <
	I,
	EReg extends SealedEventRegistry,
	F extends Record<string, FilterExpr<EReg>>,
	M extends RequirementMetadata,
	A,
>(
	description: RequirementDescription<I, EReg, F, M>
): Definition<I, EReg, F, M, A> => {
	const definition: Definition<I, EReg, F, M, A> = {
		...description,
		name: description.metadata.name,
		for: (params) => ({ _tag: "BoundRequirement", requirement: definition, params }),
	}
	return definition
}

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
	): Definition<I, EReg, F, M> {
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

		return named({
			_tag: "Global",
			metadata: this.metadata,
			inputSchema,
			definition,
		})
	}
}

/**
 * A requirement as a condition on a query's answer (Q04, `queries.md` §5).
 */
export interface Over<
	Name extends string,
	P,
	A,
	EReg extends SealedEventRegistry,
	E extends string = string,
	Also extends string = never,
> extends Refuses<E, Also> {
	/** Required: the query whose answer the condition is on; its parameters are the requirement's input. */
	readonly over: Query<Name, P, A, EReg>
	/** Required: whether the command may go ahead, given the answer as of the command's context. */
	readonly holds: (answer: A, params: P) => boolean
	/**
	 * Optional: the refusal's detail when it does not hold: the subject it ran
	 * into, a message, or which of `alsoRefusesWith`. Absent: `otherwise`.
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
	{ over: query, holds, fails }: Over<Name, P, A, EReg, string, string>
): Definition<P, EReg, OverFilters<Name, EReg>, M, A> => {
	const validate = (params: P, context: MaterializedContext<EReg, OverFilters<Name, EReg>>) =>
		Effect.map(Stream.runCollect(context[query.name]), (events): Outcome => {
			// The context's rows are the sources' events as of the captured
			// context; the answer folds them as `Queries.run` would.
			const answer = runInOrder(query.fold as never, events) as A
			return holds(answer, params) || (fails === undefined ? false : fails(params, answer))
		})
	return named({
		_tag: "Global",
		metadata,
		inputSchema: query.params,
		over: query,
		definition: (params: P) =>
			Effect.succeed({
				filters: { [query.name]: query.sources(params) } as OverFilters<Name, EReg>,
				validate,
			}),
	})
}

/**
 * A requirement named `name`, typed by `registry`'s event registry. With a
 * query, the condition on its answer (Q04):
 * `Requirement.make(commands, "Name", { over, holds, otherwise })`. Without
 * one, the builder:
 * `Requirement.make(commands, "Name", { otherwise }).input(schema).filters(…).validate(…)`.
 */
export function make<
	EReg extends SealedEventRegistry,
	const Name extends string,
	const QueryName extends string,
	P,
	A,
	const E extends string,
	const Also extends string = never,
>(
	registry: CommandRegistry<EReg, any>,
	name: Name,
	condition: Over<QueryName, P, A, EReg, E, Also>
): Definition<P, EReg, OverFilters<QueryName, EReg>, MetadataOf<Name, E, Also>, A>
export function make<
	EReg extends SealedEventRegistry,
	const Name extends string,
	const E extends string,
	const Also extends string = never,
>(
	registry: CommandRegistry<EReg, any>,
	name: Name,
	refuses: Refuses<E, Also>
): Builder<unknown, EReg, {}, MetadataOf<Name, E, Also>>
export function make<EReg extends SealedEventRegistry>(
	_registry: CommandRegistry<EReg, any>,
	name: string,
	definition: Refuses<string, string> & { readonly over?: unknown }
): Builder<unknown, EReg, {}, RequirementMetadata> | Definition<unknown, EReg, OverFilters<string, EReg>, RequirementMetadata> {
	const metadata = metadataOf(name, definition)
	return definition.over === undefined
		? new Builder<unknown, EReg, {}, RequirementMetadata>(metadata)
		: overQuery(metadata, definition as Over<string, unknown, unknown, EReg, string, string>)
}
