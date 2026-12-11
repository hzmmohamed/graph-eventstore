/**
 * Folds: how a query turns its sources' events into an answer
 * (`docs/architecture/queries.md` §1). A query's `fold` takes a {@link FoldKit}
 * typed by the sources' events and returns one of these:
 *
 *     fold: (f) => f.reduce(Loans.empty, Loans.apply)
 *
 * Every fold sees the events in `(occurredAt, id)` order, a total order every
 * store can produce, so a `reduce` gives the same answer on every store.
 * `exists`, `count` and `list` are order-independent by construction; a
 * `reduce` is checked by `Verify.orderIndependent` (V04). `rows` (the intent
 * algebra) comes with T36a.
 */
import { DateTime } from "effect"

/** Which fold a {@link Fold} is: faster paths (fold caches, SQL) key on it. */
export type FoldKind = "exists" | "count" | "list" | "reduce"

/**
 * A fold over events of type `Ev` giving an answer of type `A`. `run` takes
 * the events already in `(occurredAt, id)` order; the reference engine
 * (`Queries.run`) sorts them.
 */
export interface Fold<A, Ev = never> {
	readonly _tag: "Fold"
	readonly kind: FoldKind
	readonly run: (events: ReadonlyArray<Ev>) => A
}

/**
 * The folds a query's `fold` can build, typed by the events its sources
 * select. A kit rather than free functions because TypeScript does not carry
 * the event type from `sources` into a lambda nested in a separate generic
 * call (finding R2B-10): with `fold: (f) => f.reduce(…)` the step's event is
 * typed.
 */
export interface FoldKit<Ev> {
	/** Whether any event matches. */
	readonly exists: () => Fold<boolean, Ev>
	/** How many events match. */
	readonly count: () => Fold<number, Ev>
	/** One value per event, in `(occurredAt, id)` order. */
	readonly list: <A>(f: (event: Ev) => A) => Fold<ReadonlyArray<A>, Ev>
	/** `init` folded with `step` over the events in `(occurredAt, id)` order. */
	readonly reduce: <S>(init: S, step: (state: S, event: Ev) => S) => Fold<S, Ev>
}

const exists = <Ev>(): Fold<boolean, Ev> => ({
	_tag: "Fold",
	kind: "exists",
	run: (events) => events.length > 0,
})

const count = <Ev>(): Fold<number, Ev> => ({
	_tag: "Fold",
	kind: "count",
	run: (events) => events.length,
})

const list = <Ev, A>(f: (event: Ev) => A): Fold<ReadonlyArray<A>, Ev> => ({
	_tag: "Fold",
	kind: "list",
	run: (events) => events.map((event) => f(event)),
})

const reduce = <Ev, S>(init: S, step: (state: S, event: Ev) => S): Fold<S, Ev> => ({
	_tag: "Fold",
	kind: "reduce",
	run: (events) => events.reduce(step, init),
})

const byOccurredAtThenId = (
	a: { readonly occurredAt: DateTime.Utc; readonly id: string },
	b: { readonly occurredAt: DateTime.Utc; readonly id: string }
): number => {
	const at = DateTime.toEpochMillis(a.occurredAt) - DateTime.toEpochMillis(b.occurredAt)
	return at !== 0 ? at : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * `fold` over `events` in any order: they are put in `(occurredAt, id)` order
 * first. The reference engine (`Queries.run`) and a requirement over a query
 * (`Requirement.make`, Q04) answer with it.
 */
export const runInOrder = <A, Ev extends { readonly occurredAt: DateTime.Utc; readonly id: string }>(
	fold: Fold<A, Ev>,
	events: Iterable<Ev>
): A => fold.run(Array.from(events).sort(byOccurredAtThenId))

/** The fold kit, at any event type: a query's `fold` is called with it. */
export const foldKit = <Ev>(): FoldKit<Ev> => ({ exists, count, list, reduce })
