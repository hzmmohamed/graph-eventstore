/**
 * The registry of queries (`docs/architecture/queries.md` §10, Q05): an
 * immutable set of queries typed by one event registry, as `CommandRegistry`
 * is for commands. A model and an API enumerate it with each query's
 * parameter and answer types (`ParamsOf`, `AnswerOf` with a name).
 *
 * Imported as a namespace, like `Requirement` and `Registry`:
 *
 *     const queries = QueryRegistry.make(libraryRegistry).add(OpenLoans).add(Titles)
 *     type P = QueryRegistry.ParamsOf<typeof queries, "OpenLoans">
 *
 * A typed registry only in 0.1; merging with modules is R07, later.
 *
 * The duplicate-name check repeats `CommandRegistry`'s pattern rather than
 * sharing it: the shared part is one conditional type and one `hasOwn`, and
 * its compile error names the kind ("query name already registered").
 */
import type { SealedEventRegistry } from "./EventRegistry.js"
import type { Query } from "./Query.js"

export type { AnswerOf, ParamsOf } from "./Query.js"

/** A query of any name, parameters, answer or registry. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameters and answer vary per query
export type AnyQuery = Query<string, any, any, any>

/**
 * `unknown` when `Name` is a literal not yet in `Taken`; otherwise an object
 * type the query lacks, so `add` fails to compile naming the problem.
 */
export type NewQueryName<Name extends string, Taken> = string extends Name
	? { readonly "query name must be a string literal": Name }
	: [Extract<Name, Taken>] extends [never]
		? unknown
		: { readonly "query name already registered": Name }

/**
 * An immutable set of queries typed by one event registry. `add` returns a
 * new registry whose type records the query under its name; the registry it
 * was called on is unchanged.
 */
export class QueryRegistry<
	EReg extends SealedEventRegistry,
	Queries extends Record<string, AnyQuery> = {},
> {
	readonly _tag = "QueryRegistry" as const
	/** The queries by name (frozen). */
	readonly queries: Queries

	constructor(
		readonly eventRegistry: EReg,
		queries: Queries = {} as Queries
	) {
		this.queries = Object.freeze({ ...queries })
	}

	/**
	 * A new registry with `query` added under its name. A query of another
	 * event registry, a name already in this registry, or one that is not a
	 * literal, does not compile; an existing name also fails here, when the
	 * registry is constructed.
	 */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parameters and answer vary per query
	add<Q extends Query<string, any, any, EReg>>(
		query: Q & NewQueryName<Q["name"], keyof Queries>
	): QueryRegistry<EReg, Queries & { readonly [K in Q["name"]]: Q }> {
		const { name } = query
		if (Object.hasOwn(this.queries, name))
			throw new Error(`Query "${name}" is already in this query registry.`)
		return new QueryRegistry(this.eventRegistry, {
			...this.queries,
			[name]: query,
		} as Queries & { readonly [K in Q["name"]]: Q })
	}
}

/** An empty query registry typed by `eventRegistry`; `add` queries to it. */
export const make = <EReg extends SealedEventRegistry>(eventRegistry: EReg): QueryRegistry<EReg> =>
	new QueryRegistry(eventRegistry)

/** The queries of a query registry, by name. */
export type QueriesOf<R> = R extends QueryRegistry<infer _EReg, infer Qs> ? Qs : never

/** The names of a query registry's queries. */
export type QueryName<R> = keyof QueriesOf<R> & string

/** Query `N` of registry `R`. */
export type QueryOf<R, N extends QueryName<R>> = QueriesOf<R>[N]
