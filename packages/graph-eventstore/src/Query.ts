/**
 * Queries, the one read concept (`docs/architecture/queries.md` §1): a name,
 * parameters, sources (a filter expression computed from the parameters) and
 * a fold. Definitions come from a kit typed by the registry they hang off,
 * never from free functions that would need one global registry:
 *
 *     const { Query, Filter, Id } = queryKit(libraryRegistry)
 *
 *     export const OpenLoans = Query.make("OpenLoans", {
 *       params: S.Struct({ book: Id("BookAdded") }),
 *       sources: ({ book }) => Filter.tag(["BookLoaned", "BookReturned"], { tracesTo: { BookAdded: [book] } }),
 *       fold: (f) => f.reduce(Loans.empty, Loans.apply),
 *     })
 *
 * `Queries.run` answers one. `Model.kit` (MD01) assembles this kit with the
 * command and requirement kits.
 */
import { Schema as S } from "effect"

import { EventIdString } from "./EventHash.js"
import * as FilterFns from "./Filter.js"
import { foldKit } from "./Fold.js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { Fold, FoldKit } from "./Fold.js"
import type { EventIdBrand } from "./GraphNode.js"
import type { StoredEvent } from "./Event.js"
import type {
	FilterAnd,
	FilterExpr,
	FilterOr,
	TagsOfFilter,
} from "./LineageEventFilter.js"
import type { makeLineageEventFilter } from "./LineageEventFilter.js"

/** The events a query over sources `F` folds, typed by the registry. */
export type SourceEvent<Reg extends SealedEventRegistry, F> = StoredEvent<
	Reg,
	TagsOfFilter<F> & keyof Reg["events"] & string
>

/**
 * A query: from parameters of type `P`, sources (a filter expression) folded
 * to an answer of type `A`.
 */
export interface Query<
	Name extends string = string,
	P = unknown,
	A = unknown,
	Reg extends SealedEventRegistry = SealedEventRegistry,
> {
	readonly _tag: "Query"
	readonly name: Name
	readonly registry: Reg
	/** The parameters' schema. */
	readonly params: S.Top
	/** The filter expression the parameters select. */
	readonly sources: (params: P) => FilterExpr<Reg, keyof Reg["events"] & string>
	/** How the sources' events, in `(occurredAt, id)` order, become the answer. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the event type is the sources', erased here
	readonly fold: Fold<A, any>
	/**
	 * The most events the query may fold (`queries.md` §6), if it declares one.
	 * Declared only in 0.1: `Model.make` warns about a query without one;
	 * `run` does not yet refuse beyond it.
	 */
	readonly bound?: QueryBound
}

/** A query's bound (`queries.md` §6): the most source events it folds. */
export interface QueryBound {
	readonly events: number
}

/**
 * The query names of a query registry (`QueryRegistry`), read structurally so
 * this module need not import it; `never` for anything else.
 */
type QueryNamesIn<R> = R extends { readonly _tag: "QueryRegistry"; readonly queries: infer Qs }
	? keyof Qs & string
	: never

/** Query `N` of registry `R`, or `R` itself when `N` is `never` (a query). */
type QueryAt<R, N> = [N] extends [never]
	? R
	: R extends { readonly _tag: "QueryRegistry"; readonly queries: infer Qs }
		? Qs[N & keyof Qs]
		: never

/**
 * A query's parameters: `ParamsOf<typeof q>`, or `ParamsOf<typeof queries, "Name">`
 * for query `Name` of a query registry (Q05).
 */
export type ParamsOf<Q, N extends QueryNamesIn<Q> = never> =
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the registry varies per query
	QueryAt<Q, N> extends Query<string, infer P, unknown, any> ? P : never

/**
 * A query's answer value: `AnswerOf<typeof q>`, or `AnswerOf<typeof queries, "Name">`
 * for query `Name` of a query registry (Q05).
 */
export type AnswerOf<Q, N extends QueryNamesIn<Q> = never> =
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `sources` takes the parameters, so `unknown` would not match
	QueryAt<Q, N> extends Query<string, any, infer A, any> ? A : never

type Tags<Reg extends SealedEventRegistry> = keyof Reg["events"] & string

/** The query kit of one registry: `Query`, `Filter` and `Id` typed by it. */
export interface QueryKit<Reg extends SealedEventRegistry> {
	readonly registry: Reg
	/** The schema of an id of a tag (a branded event id; no store lookup). */
	readonly Id: <const T extends Tags<Reg>>(tag: T) => S.Codec<EventIdBrand<T>, string>
	readonly Filter: {
		/** One leaf per tag, all narrowed the same way (`Filter.tag`). */
		readonly tag: <const T extends Tags<Reg>>(
			tags: T | ReadonlyArray<T>,
			options?: Parameters<typeof makeLineageEventFilter<Reg, T>>[2]
		) => FilterExpr<Reg, T>
		/** Any of the parts (`Filter.or`). */
		readonly or: <const Fs extends ReadonlyArray<FilterExpr<Reg, Tags<Reg>>>>(
			...filters: Fs
		) => FilterOr<Reg, TagsOfFilter<Fs[number]> & Tags<Reg>>
		/** Every part at once (`Filter.and`). */
		readonly and: <const Fs extends ReadonlyArray<FilterExpr<Reg, Tags<Reg>>>>(
			...filters: Fs
		) => FilterAnd<Reg, TagsOfFilter<Fs[number]> & Tags<Reg>>
	}
	readonly Query: {
		/**
		 * A query. The fold takes a kit typed by the events `sources` selects
		 * (finding R2B-10): `fold: (f) => f.reduce(init, (s, e) => …)`.
		 */
		readonly make: <
			const Name extends string,
			P extends S.Top,
			F extends FilterExpr<Reg, Tags<Reg>>,
			A,
		>(
			name: Name,
			definition: {
				readonly params: P
				readonly sources: (params: P["Type"]) => F
				readonly fold: (f: FoldKit<SourceEvent<Reg, F>>) => Fold<A, SourceEvent<Reg, F>>
				/** The most events it may fold (`queries.md` §6); `Model.make` warns without one. */
				readonly bound?: QueryBound
			}
		) => Query<Name, P["Type"], A, Reg>
	}
}

/** The query kit of `registry` (DR-03): definitions typed by it. */
export const queryKit = <Reg extends SealedEventRegistry>(registry: Reg): QueryKit<Reg> => ({
	registry,
	Id: (tag) => EventIdString.pipe(S.brand(tag as never)) as never,
	Filter: {
		tag: (tags, options) => FilterFns.tag(registry, tags, options as never) as never,
		or: (...filters) => FilterFns.or(...filters) as never,
		and: (...filters) => FilterFns.and(...filters) as never,
	},
	Query: {
		make: (name, definition) => ({
			_tag: "Query",
			name,
			registry,
			params: definition.params,
			sources: definition.sources,
			fold: definition.fold(foldKit()),
			...(definition.bound === undefined ? {} : { bound: definition.bound }),
		}),
	},
})
