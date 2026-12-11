/**
 * Per-key combining of a batch's intents (projector runtime plan P0.3;
 * findings F§8.2).
 *
 * Postgres rejects a multi-row `INSERT … ON CONFLICT DO UPDATE` that hits one
 * row twice, and an `UPDATE … FROM unnest(…)` with two source rows for one
 * target applies one of them arbitrarily, so every data intent is combined per
 * `(table, key)` before emission. The rules, each equal to applying the intents
 * one by one (`internal/ModelTable.ts` is that sequential reference, and the
 * property tests check the equality):
 *
 * - upsert: per stamp group, the write with the greater stamp; the insert-only
 *   columns from the first upsert that carries them (the defining event).
 * - delta: the `add` vectors are kept per event; the same event twice counts
 *   once.
 * - delete vs upsert: the greater stamp wins. A delete drops every upsert part
 *   (group write, insert part) stamped at or below it; it is emitted before
 *   the surviving upserts.
 * - undo: drops the delta of the event it undoes (whether that delta came
 *   before or after it in the batch) and stands, so the emission records the
 *   event as undone and subtracts a contribution an earlier batch logged.
 * - restate: deduped by `(table, key)`, ordered by the first requester.
 * - raw, and handlers marked `sequential`: never combined; they split the
 *   batch into segments.
 *
 * The conditions, stated once: stamps are a total order; groups own disjoint
 * columns; an upsert carrying `insert` reaches its key before any other intent
 * on that key (the defining event comes first, causally), and a delete is
 * stamped after it.
 *
 * `combine` is a fold of `merge` over singletons, and `merge` is associative,
 * so `merge(combine(a), combine(b))` equals `combine(a ++ b)`.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Chunk, HashMap, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import { keyString, stampLessThanOrEqualTo, stampMax, StampOrder } from "./Intent.js"
import type {
	AddVector,
	DataIntent,
	EventId,
	Intent,
	Key,
	KeyString,
	Raw,
	Restate,
	Stamp,
	TableName,
	Values,
} from "./Intent.js"

// ============================================================================
// Combined shapes
// ============================================================================

export interface GroupWrite {
	readonly stamp: Stamp
	readonly set: Values
}

export interface InsertPart {
	readonly stamp: Stamp
	readonly values: Values
}

export interface CombinedUpsert {
	readonly key: Key
	readonly groups: HashMap.HashMap<string, GroupWrite>
	readonly insert: Option.Option<InsertPart>
}

export interface CombinedDelta {
	readonly key: Key
	/** One `add` vector per contributing event, none of them undone in the batch. */
	readonly contributions: HashMap.HashMap<EventId, AddVector>
	/** Events whose contribution to this key is undone. */
	readonly undos: HashSet.HashSet<EventId>
}

export interface CombinedDelete {
	readonly key: Key
	readonly stamp: Stamp
}

export interface TableIntents {
	readonly upserts: HashMap.HashMap<KeyString, CombinedUpsert>
	readonly deltas: HashMap.HashMap<KeyString, CombinedDelta>
	readonly deletes: HashMap.HashMap<KeyString, CombinedDelete>
}

/** Marks a handler run as its own segment (`.on(tag, handler, { sequential: true })`). */
export interface Sequential {
	readonly kind: "sequential"
	readonly ref: unknown
}

export const sequential = (ref: unknown): Sequential => ({ kind: "sequential", ref })

export type BatchItem = Intent | Sequential

export type Segment =
	| {
			readonly _tag: "Data"
			readonly tables: HashMap.HashMap<TableName, TableIntents>
			readonly restates: Chunk.Chunk<Restate>
	  }
	| { readonly _tag: "Raw"; readonly raw: Raw }
	| { readonly _tag: "Sequential"; readonly ref: unknown }

export type Batch = ReadonlyArray<Segment>

// ============================================================================
// Table-level merge
// ============================================================================

const emptyTable: TableIntents = {
	upserts: HashMap.empty(),
	deltas: HashMap.empty(),
	deletes: HashMap.empty(),
}

/** Drops the parts a delete stamped `at` dominates; `None` when nothing is left. */
const pruneUpsert = (upsert: CombinedUpsert, at: Stamp): Option.Option<CombinedUpsert> => {
	const groups = HashMap.filter(upsert.groups, (g) => !stampLessThanOrEqualTo(g.stamp, at))
	const insert = Option.filter(upsert.insert, (i) => !stampLessThanOrEqualTo(i.stamp, at))
	return HashMap.isEmpty(groups) && Option.isNone(insert)
		? Option.none()
		: Option.some({ key: upsert.key, groups, insert })
}

const laterGroupWrite = (a: GroupWrite, b: GroupWrite): GroupWrite =>
	Order.isGreaterThan(StampOrder)(b.stamp, a.stamp) ? b : a

const mergeUpsert = (a: CombinedUpsert, b: CombinedUpsert): CombinedUpsert => ({
	key: a.key,
	groups: HashMap.reduce(b.groups, a.groups, (acc, write, group) =>
		HashMap.modifyAt(acc, group, (existing) =>
			Option.some(
				Option.match(existing, {
					onNone: () => write,
					onSome: (current) => laterGroupWrite(current, write),
				})
			)
		)
	),
	insert: Option.orElse(a.insert, () => b.insert),
})

const mergeDelta = (a: CombinedDelta, b: CombinedDelta): CombinedDelta => {
	const undos = HashSet.union(a.undos, b.undos)
	const added = HashMap.reduce(b.contributions, a.contributions, (acc, add, event) =>
		HashMap.has(acc, event) || HashSet.has(a.undos, event) ? acc : HashMap.set(acc, event, add)
	)
	return {
		key: a.key,
		contributions: HashSet.reduce(b.undos, added, (acc, event) => HashMap.remove(acc, event)),
		undos,
	}
}

const upsertOrElse =
	(next: Option.Option<CombinedUpsert>) =>
	(existing: Option.Option<CombinedUpsert>): Option.Option<CombinedUpsert> =>
		Option.match(existing, {
			onNone: () => next,
			onSome: (current) =>
				Option.some(
					Option.match(next, {
						onNone: () => current,
						onSome: (n) => mergeUpsert(current, n),
					})
				),
		})

/**
 * `a` then `b`. Visits only `b`'s keys, so folding singletons is linear in the
 * batch. Stamp-based pruning is order-independent: `a`'s upserts are pruned by
 * `b`'s deletes and `b`'s upserts by `a`'s.
 */
export const mergeTable = (a: TableIntents, b: TableIntents): TableIntents => {
	const deletes = HashMap.reduce(b.deletes, a.deletes, (acc, d, k) =>
		HashMap.modifyAt(acc, k, (existing) =>
			Option.some(
				Option.match(existing, {
					onNone: () => d,
					onSome: (current) => ({ key: current.key, stamp: stampMax(current.stamp, d.stamp) }),
				})
			)
		)
	)
	const prunedA = HashMap.reduce(b.deletes, a.upserts, (acc, d, k) =>
		HashMap.modifyAt(
			acc,
			k,
			Option.flatMap((upsert) => pruneUpsert(upsert, d.stamp))
		)
	)
	const upserts = HashMap.reduce(b.upserts, prunedA, (acc, upsert, k) =>
		HashMap.modifyAt(
			acc,
			k,
			upsertOrElse(
				Option.match(HashMap.get(a.deletes, k), {
					onNone: () => Option.some(upsert),
					onSome: (d) => pruneUpsert(upsert, d.stamp),
				})
			)
		)
	)
	const deltas = HashMap.reduce(b.deltas, a.deltas, (acc, d, k) =>
		HashMap.modifyAt(acc, k, (existing) =>
			Option.some(
				Option.match(existing, {
					onNone: () => d,
					onSome: (current) => mergeDelta(current, d),
				})
			)
		)
	)
	return { upserts, deltas, deletes }
}

const singletonTable = (intent: DataIntent): TableIntents =>
	pipe(
		Match.value(intent),
		Match.discriminatorsExhaustive("kind")({
			upsert: (u): TableIntents => ({
				...emptyTable,
				upserts: HashMap.make([
					keyString(u.key),
					{
						key: u.key,
						groups: HashMap.make([u.group, { stamp: u.stamp, set: u.set }]),
						insert: Option.map(Option.fromNullishOr(u.insert), (values) => ({
							stamp: u.stamp,
							values,
						})),
					},
				]),
			}),
			delta: (d): TableIntents => ({
				...emptyTable,
				deltas: HashMap.make([
					keyString(d.key),
					{ key: d.key, contributions: HashMap.make([d.event, d.add]), undos: HashSet.empty() },
				]),
			}),
			delete: (d): TableIntents => ({
				...emptyTable,
				deletes: HashMap.make([keyString(d.key), { key: d.key, stamp: d.stamp }]),
			}),
			undo: (u): TableIntents => ({
				...emptyTable,
				deltas: HashMap.make([
					keyString(u.key),
					{ key: u.key, contributions: HashMap.empty(), undos: HashSet.make(u.of) },
				]),
			}),
		})
	)

// ============================================================================
// Segments and batches
// ============================================================================

const restateId = (r: Restate): string => `${r.table}\u0000${keyString(r.key)}`

const mergeData = (
	a: Extract<Segment, { _tag: "Data" }>,
	b: Extract<Segment, { _tag: "Data" }>
): Segment => ({
	_tag: "Data",
	tables: HashMap.reduce(b.tables, a.tables, (acc, intents, table) =>
		HashMap.modifyAt(acc, table, (existing) =>
			Option.some(
				Option.match(existing, {
					onNone: () => intents,
					onSome: (current) => mergeTable(current, intents),
				})
			)
		)
	),
	restates: Chunk.reduce(b.restates, a.restates, (acc, r) =>
		Chunk.some(acc, (x) => restateId(x) === restateId(r)) ? acc : Chunk.append(acc, r)
	),
})

const single = (item: BatchItem): Segment =>
	pipe(
		Match.value(item),
		Match.discriminatorsExhaustive("kind")({
			raw: (raw): Segment => ({ _tag: "Raw", raw }),
			sequential: (s): Segment => ({ _tag: "Sequential", ref: s.ref }),
			restate: (r): Segment => ({ _tag: "Data", tables: HashMap.empty(), restates: Chunk.of(r) }),
			upsert: (i): Segment => dataOf(i),
			delta: (i): Segment => dataOf(i),
			delete: (i): Segment => dataOf(i),
			undo: (i): Segment => dataOf(i),
		})
	)

const dataOf = (intent: DataIntent): Segment => ({
	_tag: "Data",
	tables: HashMap.make([intent.table, singletonTable(intent)]),
	restates: Chunk.empty(),
})

/** `a` then `b`: the last segment of `a` and the first of `b` fuse when both are data. */
export const merge = (a: Batch, b: Batch): Batch =>
	Option.match(Option.all([Arr.last(a), Arr.head(b)]), {
		onNone: () => Arr.appendAll(a, b),
		onSome: ([last, first]) =>
			last._tag === "Data" && first._tag === "Data"
				? Arr.appendAll(Arr.append(Arr.dropRight(a, 1), mergeData(last, first)), Arr.drop(b, 1))
				: Arr.appendAll(a, b),
	})

/** Combines a batch's intents, in arrival order, into segments. */
export const combine = (items: ReadonlyArray<BatchItem>): Batch =>
	Arr.reduce(items, emptyBatch, (acc, item) => merge(acc, [single(item)]))

const emptyBatch: Batch = []

/** The column sums a combined delta adds. */
const noSums: Readonly<Record<string, number>> = {}

export const sumContributions = (d: CombinedDelta): AddVector =>
	HashMap.reduce(d.contributions, noSums, (acc, add) =>
		Arr.reduce(Object.entries(add), acc, (sums, [column, n]) => ({
			...sums,
			[column]: (sums[column] ?? 0) + n,
		}))
	)

// ============================================================================
// A plain, ordered view of a batch (tests, logs, the metadata endpoint)
// ============================================================================

const sortedEntries = <V, R>(map: HashMap.HashMap<string, V>, f: (v: V) => R) =>
	Arr.sort(
		Arr.map(Arr.fromIterable(map), ([k, v]): readonly [string, R] => [k, f(v)]),
		Order.mapInput(Order.String, (entry: readonly [string, R]) => entry[0])
	)

const stampJson = (s: Stamp) => ({ at: s.at.epochMilliseconds, event: s.event })

export const describe = (batch: Batch): unknown =>
	Arr.map(batch, (segment) =>
		pipe(
			Match.value(segment),
			Match.tagsExhaustive({
				Raw: (s) => ({ raw: s.raw.writes }),
				Sequential: () => ({ sequential: true }),
				Data: (s) => ({
					tables: sortedEntries(s.tables, (t) => ({
						upserts: sortedEntries(t.upserts, (u) => ({
							groups: sortedEntries(u.groups, (g) => ({ stamp: stampJson(g.stamp), set: g.set })),
							insert: Option.getOrNull(
								Option.map(u.insert, (i) => ({ stamp: stampJson(i.stamp), values: i.values }))
							),
						})),
						deltas: sortedEntries(t.deltas, (d) => ({
							contributions: sortedEntries(d.contributions, (add) => add),
							undos: Arr.sort(Arr.fromIterable(d.undos), Order.String),
						})),
						deletes: sortedEntries(t.deletes, (d) => stampJson(d.stamp)),
					})),
					restates: Arr.map(Chunk.toReadonlyArray(s.restates), restateId),
				}),
			})
		)
	)
