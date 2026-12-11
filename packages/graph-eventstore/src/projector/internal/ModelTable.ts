/**
 * The in-memory reference model of the intent algebra (projector runtime plan
 * P0.3): the sequential semantics every combined batch must equal. Used by the
 * property tests and, in P1.5, by `ctx.pending`.
 *
 * Per key, a row has an LWW part (stamped groups plus insert-only columns) and
 * a delta part (the contribution of each event, and the events undone):
 *
 * - upsert: on a missing row, creates it only when the intent carries
 *   `insert` (otherwise a miss, as the emitter's `UPDATE` form); on an existing
 *   row, writes its group when its stamp is greater than the group's.
 * - delete: removes the LWW part (a causal `DELETE`).
 * - delta: adds the event's vector once; an event already applied or undone
 *   is ignored (the checkpoint and the contribution log make it exactly once).
 * - undo: removes the event's contribution and records it as undone; an undo
 *   that arrives first records it, so the late delta is ignored.
 * - restate and raw need a database and are not modelled.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { HashMap, HashSet, Match, Option, pipe } from "effect"
import * as Arr from "effect/Array"
import * as Order from "effect/Order"

import type { Batch, BatchItem, CombinedUpsert, GroupWrite } from "../Combine.js"
import { keyString, StampOrder } from "../Intent.js"
import type { AddVector, EventId, Key, KeyString, TableName, Values } from "../Intent.js"

export interface LwwPart {
	readonly groups: HashMap.HashMap<string, GroupWrite>
	readonly insert: Values
}

export interface ModelRow {
	readonly key: Key
	readonly lww: Option.Option<LwwPart>
	readonly contributions: HashMap.HashMap<EventId, AddVector>
	readonly undone: HashSet.HashSet<EventId>
}

export type Model = HashMap.HashMap<TableName, HashMap.HashMap<KeyString, ModelRow>>

export const empty: Model = HashMap.empty()

const emptyRow = (key: Key): ModelRow => ({
	key,
	lww: Option.none(),
	contributions: HashMap.empty(),
	undone: HashSet.empty(),
})

const modifyRow = (
	model: Model,
	table: TableName,
	key: Key,
	f: (row: ModelRow) => ModelRow
): Model =>
	HashMap.set(
		model,
		table,
		pipe(
			HashMap.get(model, table),
			Option.getOrElse(() => HashMap.empty<KeyString, ModelRow>()),
			(rows) =>
				HashMap.set(
					rows,
					keyString(key),
					f(Option.getOrElse(HashMap.get(rows, keyString(key)), () => emptyRow(key)))
				)
		)
	)

const writeGroup = (
	groups: HashMap.HashMap<string, GroupWrite>,
	group: string,
	write: GroupWrite
) =>
	HashMap.modifyAt(groups, group, (existing) =>
		Option.some(
			Option.match(existing, {
				onNone: () => write,
				onSome: (current) =>
					Order.isGreaterThan(StampOrder)(write.stamp, current.stamp) ? write : current,
			})
		)
	)

/** A combined upsert on one row: creates it from the insert part, else writes each group by stamp. */
const upsertRow = (row: ModelRow, upsert: CombinedUpsert): ModelRow => ({
	...row,
	lww: Option.match(row.lww, {
		onNone: () =>
			Option.map(upsert.insert, (insert) => ({ groups: upsert.groups, insert: insert.values })),
		onSome: (lww) =>
			Option.some({
				insert: lww.insert,
				groups: HashMap.reduce(upsert.groups, lww.groups, (acc, write, group) =>
					writeGroup(acc, group, write)
				),
			}),
	}),
})

const deltaRow = (row: ModelRow, event: EventId, add: AddVector): ModelRow =>
	HashMap.has(row.contributions, event) || HashSet.has(row.undone, event)
		? row
		: { ...row, contributions: HashMap.set(row.contributions, event, add) }

const undoRow = (row: ModelRow, event: EventId): ModelRow => ({
	...row,
	contributions: HashMap.remove(row.contributions, event),
	undone: HashSet.add(row.undone, event),
})

const deleteRow = (row: ModelRow): ModelRow => ({ ...row, lww: Option.none() })

/** Applies one intent: the sequential semantics. */
export const apply = (model: Model, intent: BatchItem): Model =>
	pipe(
		Match.value(intent),
		Match.discriminatorsExhaustive("kind")({
			upsert: (u) =>
				modifyRow(model, u.table, u.key, (row) =>
					upsertRow(row, {
						key: u.key,
						groups: HashMap.make([u.group, { stamp: u.stamp, set: u.set }]),
						insert: Option.map(Option.fromNullishOr(u.insert), (values) => ({
							stamp: u.stamp,
							values,
						})),
					})
				),
			delete: (d) => modifyRow(model, d.table, d.key, deleteRow),
			delta: (d) => modifyRow(model, d.table, d.key, (row) => deltaRow(row, d.event, d.add)),
			undo: (u) => modifyRow(model, u.table, u.key, (row) => undoRow(row, u.of)),
			restate: () => model,
			raw: () => model,
			sequential: () => model,
		})
	)

/** Applies a combined batch in emission order: per segment, deletes, upserts, then deltas (undos first). */
export const applyBatch = (model: Model, batch: Batch): Model =>
	Arr.reduce(batch, model, (acc, segment) =>
		segment._tag === "Data"
			? HashMap.reduce(segment.tables, acc, (m, intents, table) =>
					pipe(
						HashMap.reduce(intents.deletes, m, (x, d) => modifyRow(x, table, d.key, deleteRow)),
						(x) =>
							HashMap.reduce(intents.upserts, x, (y, u) =>
								modifyRow(y, table, u.key, (row) => upsertRow(row, u))
							),
						(x) =>
							HashMap.reduce(intents.deltas, x, (y, d) =>
								modifyRow(y, table, d.key, (row) =>
									HashMap.reduce(
										d.contributions,
										HashSet.reduce(d.undos, row, undoRow),
										(r, add, event) => deltaRow(r, event, add)
									)
								)
							)
					)
				)
			: acc
	)

/** Folds intents one by one: the reference the combined batch is compared against. */
export const applyAll = (model: Model, intents: ReadonlyArray<BatchItem>): Model =>
	Arr.reduce(intents, model, apply)

// ============================================================================
// Plain views for comparison
// ============================================================================

const sums = (
	contributions: HashMap.HashMap<EventId, AddVector>
): Readonly<Record<string, number>> =>
	HashMap.reduce(contributions, Object.freeze<Record<string, number>>({}), (acc, add) =>
		Arr.reduce(Object.entries(add), acc, (s, [column, n]) => ({
			...s,
			[column]: (s[column] ?? 0) + n,
		}))
	)

const lwwColumns = (lww: LwwPart): Readonly<Record<string, unknown>> =>
	HashMap.reduce(lww.groups, { ...lww.insert }, (acc, write, group) => ({
		...acc,
		...write.set,
		[`${group}_at`]: write.stamp.at.epochMilliseconds,
		[`${group}_event`]: write.stamp.event,
	}))

const sortedStrings = (set: Iterable<string>) => Arr.sort(Arr.fromIterable(set), Order.String)

/**
 * The rows as a table would hold them: insert-only and group columns with
 * their `<group>_at` / `<group>_event` stamps, and the summed delta columns.
 * With `log`, also the contribution log (which events applied, which undone).
 */
export const rows = (model: Model, options: { readonly log?: boolean } = {}) =>
	Arr.sort(
		Arr.flatMap(Arr.fromIterable(model), ([table, tableRows]) =>
			Arr.getSomes(
				Arr.map(Arr.fromIterable(tableRows), ([key, row]) => {
					const counted = !HashMap.isEmpty(row.contributions)
					const logged = options.log === true && (counted || HashSet.size(row.undone) > 0)
					return Option.isNone(row.lww) && !counted && !logged
						? Option.none()
						: Option.some({
								table,
								key,
								lww: Option.getOrNull(Option.map(row.lww, lwwColumns)),
								counters: counted ? sums(row.contributions) : null,
								...(logged
									? {
											applied: sortedStrings(HashMap.keys(row.contributions)),
											undone: sortedStrings(row.undone),
										}
									: {}),
							})
				})
			)
		),
		Order.mapInput(
			Order.String,
			(r: { readonly table: string; readonly key: string }) => `${r.table}\u0000${r.key}`
		)
	)
