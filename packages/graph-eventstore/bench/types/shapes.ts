// Prototype types for the target API's features and the shapes that decide its form (T04 review rounds 1 and 2):
// a multi-tag filter leaf, a relation leg, a `PathRef` for requirement parameters, horizon-aware ghosts,
// a fold kit against a curried fold, and definitions from `Model.kit(registry)` against free functions.
// Every type is keyed by a registry's event map, as the real ones would be. Runtime halves are stubs.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Schema } from "effect"
import type { OptionalBacklink } from "../../src/EventRegistry.js"
import type { GetLineageRecord } from "../../src/LineageEventFilter.js"
import type { EventIdBrand } from "../../src/GraphNode.js"
import type { AnyReg as ChainedReg, EventsOf, U2I } from "./compose.js"

/** A registry of any style: the chain's `EventRegistry`, or what `Registry.define` returns (AE02). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyReg = ChainedReg | { readonly events: Record<string, any> }

type Events = Record<
	string,
	{ payload: Schema.Top; backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>> }
>
export type Id<T extends string> = EventIdBrand<T>
type Inc<N extends number> = [1, 2, 3, 4, 5, 6, 7, 8, 8][N]

/** One event of one tag, as a fold or a `where` sees it; distributes over a union of tags. */
export type EventOf<E extends Events, T> = T extends keyof E & string
	? { readonly _tag: T; readonly id: Id<T>; readonly payload: Schema.Schema.Type<E[T]["payload"]> }
	: never

type LineageTags<E extends Events, T extends string> = keyof GetLineageRecord<E, T> & string
/** The tags every listed tag traces to: what a multi-tag leaf can narrow by. */
// (Each tag's lineage is wrapped in a tuple so an empty lineage, `never`, does not vanish from the union.)
export type CommonLineage<E extends Events, Ts extends string> = (U2I<Ts extends string ? [LineageTags<E, Ts>] : never> extends [infer C] ? C : never) &
	string

// ---------------------------------------------------------------------------
// Filters: a leaf over several tags (any of them), narrowed by one ancestor for all of them.
// ---------------------------------------------------------------------------

export interface Leaf<E extends Events, Ts extends keyof E & string> {
	readonly _tags: ReadonlyArray<Ts>
	tracesTo<A extends CommonLineage<E, Ts>>(id: Id<A>, options?: { readonly anyRole?: true }): Leaf<E, Ts>
	where(predicate: (payload: EventOf<E, Ts>["payload"]) => boolean): Leaf<E, Ts>
}
export interface Or<E extends Events, Ts extends keyof E & string> {
	readonly _or: ReadonlyArray<Leaf<E, Ts>>
}
type AnyLeaf<E extends Events> = Leaf<E, any> | Or<E, any>
type TagsOf<F> = F extends Leaf<any, infer T> ? T : F extends Or<any, infer T> ? T : never

const leaf = (tags: ReadonlyArray<string>): any => {
	const self: any = { _tags: tags, tracesTo: () => self, where: () => self }
	return self
}

// ---------------------------------------------------------------------------
// Paths: a relation leg of several hops, and a `PathRef` for requirement parameters.
// ---------------------------------------------------------------------------

type LinkTarget<V> = V extends readonly string[] ? V[number] : V extends string ? V : never
/** Where a path of backlink keys from `T` ends; `never` if a key is not a backlink of the tag reached. */
export type Leg<E extends Events, T extends string, Keys extends readonly string[]> = Keys extends readonly [
	infer K extends string,
	...infer Rest extends readonly string[],
]
	? T extends keyof E
		? K extends keyof E[T]["backlinks"]
			? Leg<E, LinkTarget<E[T]["backlinks"][K]>, Rest>
			: never
		: never
	: T
export interface Relation<From extends string, To extends string> {
	readonly from: From
	readonly to: To
	readonly via: ReadonlyArray<string>
}

declare const PathRefTag: unique symbol
/** A lazy walk from an input id to an ancestor of tag `T`; only a requirement's params accept one. */
export interface PathRef<T extends string> {
	readonly [PathRefTag]: T
}
export type PathProxy<E extends Events, T extends string, D extends number = 0> = PathRef<T> &
	(D extends 8
		? {}
		: T extends keyof E
			? {
					readonly [K in keyof E[T]["backlinks"] & string]: E[T]["backlinks"][K] extends readonly string[]
						? PathRef<E[T]["backlinks"][K][number]>
						: PathProxy<E, LinkTarget<E[T]["backlinks"][K]>, Inc<D>>
				}
			: {})
/** A requirement's params as a command may fill them: an id or a path reference to one. */
type WithRefs<P> = { [K in keyof P]: P[K] extends EventIdBrand<infer T> ? Id<T> | PathRef<T> : P[K] }

const pathProxy = (): any => new Proxy({}, { get: () => pathProxy() })

// ---------------------------------------------------------------------------
// Ghosts that stop at horizon tags: past a horizon a copy holds a stub (id and tag), not the body.
// ---------------------------------------------------------------------------

export interface Stub<T extends string> {
	readonly _tag: T
	readonly id: Id<T>
	readonly stub: true
}
export type HorizonGhost<E extends Events, H extends string, T extends string, D extends number = 0> = T extends keyof E
	? {
			readonly _tag: T
			readonly id: Id<T>
			readonly payload: Schema.Schema.Type<E[T]["payload"]>
			readonly backlinks: D extends 8
				? {}
				: {
						readonly [K in keyof E[T]["backlinks"] & string]: LinkTarget<E[T]["backlinks"][K]> extends infer P extends string
							? P extends H
								? Stub<P>
								: HorizonGhost<E, H, P, Inc<D>>
							: never
					}
		}
	: never

// ---------------------------------------------------------------------------
// Queries: a fold kit (`fold: (f) => f.reduce(…)`) and the curried form (`Query.make(…).fold(…)`).
// ---------------------------------------------------------------------------

export interface Fold<A> {
	readonly _fold: (a: A) => A
}
export interface FoldKit<Ev> {
	reduce<S>(init: S, step: (state: S, event: Ev) => S): Fold<S>
	exists(): Fold<boolean>
	count(): Fold<number>
	list<A>(f: (event: Ev) => A): Fold<ReadonlyArray<A>>
}
export interface QueryDef<Name extends string, P, A> {
	readonly name: Name
	readonly _params: P
	readonly _answer: A
}
const foldKit: FoldKit<any> = {
	reduce: () => ({ _fold: (a) => a }),
	exists: () => ({ _fold: (a) => a }),
	count: () => ({ _fold: (a) => a }),
	list: () => ({ _fold: (a) => a }),
}

export interface Requirement<P, A> {
	readonly name: string
	with<I>(f: (input: I, path: <T extends string>(id: Id<T>) => any) => WithRefs<P>): { readonly _req: P; readonly _a: A }
}

// ---------------------------------------------------------------------------
// The kit: every definition typed by one registry's events.
// ---------------------------------------------------------------------------

export const kit = <R extends AnyReg>(_registry: R) => {
	type E = EventsOf<R>
	return {
		Id: <const T extends keyof E & string>(..._tags: ReadonlyArray<T>) =>
			Schema.String as unknown as Schema.Codec<Id<T>, string>,
		Filter: {
			tag: <const T extends keyof E & string>(...tags: ReadonlyArray<T>): Leaf<E, T> => leaf(tags),
			or: <const Ls extends ReadonlyArray<Leaf<E, any>>>(..._leaves: Ls): Or<E, TagsOf<Ls[number]>> => ({ _or: [] }) as any,
		},
		Relation: {
			make: <const From extends keyof E & string, const Via extends readonly string[]>(
				from: From,
				via: Via & (Leg<E, From, Via> extends never ? "not a backlink path" : Via)
			): Relation<From, Leg<E, From, Via>> => ({ from, to: undefined as any, via }),
		},
		path: <T extends keyof E & string>(_id: Id<T>): PathProxy<E, T> => pathProxy(),
		Query: {
			/** Kit form: the fold gets a kit typed by the sources' events. */
			make: <const Name extends string, P extends Schema.Top, F extends AnyLeaf<E>, A>(
				name: Name,
				def: {
					params: P
					sources: (params: Schema.Schema.Type<P>) => F
					fold: (f: FoldKit<EventOf<E, TagsOf<F>>>) => Fold<A>
				}
			): QueryDef<Name, Schema.Schema.Type<P>, A> => {
				def.fold(foldKit)
				return { name } as any
			},
			/** Curried form: `make(name, { params, sources })` then `.fold(init, step)`. */
			curried: <const Name extends string, P extends Schema.Top, F extends AnyLeaf<E>>(
				name: Name,
				_def: { params: P; sources: (params: Schema.Schema.Type<P>) => F }
			) => ({
				fold: <S>(_init: S, _step: (state: S, event: EventOf<E, TagsOf<F>>) => S): QueryDef<Name, Schema.Schema.Type<P>, S> =>
					({ name }) as any,
			}),
		},
		Requirement: {
			make: <P, A>(name: string, _def: { over: QueryDef<string, P, A>; holds: (answer: A) => boolean }): Requirement<P, A> => ({
				name,
				with: () => ({}) as any,
			}),
		},
	}
}

// ---------------------------------------------------------------------------
// Free functions: the same definitions without a kit, each taking the registry (what a kit replaces).
// ---------------------------------------------------------------------------

export const Free = {
	tag: <R extends AnyReg, const T extends keyof EventsOf<R> & string>(_r: R, ...tags: ReadonlyArray<T>): Leaf<EventsOf<R>, T> =>
		leaf(tags),
	id: <R extends AnyReg, const T extends keyof EventsOf<R> & string>(_r: R, ..._tags: ReadonlyArray<T>) =>
		Schema.String as unknown as Schema.Codec<Id<T>, string>,
	query: <R extends AnyReg, const Name extends string, P extends Schema.Top, F extends AnyLeaf<EventsOf<R>>, A>(
		_r: R,
		name: Name,
		def: {
			params: P
			sources: (params: Schema.Schema.Type<P>) => F
			fold: (f: FoldKit<EventOf<EventsOf<R>, TagsOf<F>>>) => Fold<A>
		}
	): QueryDef<Name, Schema.Schema.Type<P>, A> => {
		def.fold(foldKit)
		return { name } as any
	},
}
