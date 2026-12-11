/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import type { Sequenced } from "../StoreCapabilities.js"
import * as SqlClient from "effect/sql/SqlClient"
import { Data, Effect, Result, HashMap, Option, Request, RequestResolver } from "effect"
import type { Context } from "effect"
import * as Arr from "effect/Array"
import type * as SqlError from "effect/sql/SqlError"

import { EventStoreReader } from "../EventStore.js"
import type { EventNotFoundError, PersistedStorageError } from "../StoreErrors.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { LiveEventNode } from "../GraphNode.js"
import type { TableModel } from "./Declaration.js"
import { arrayCast, arrayParam, quoteIdent } from "./Emit.js"
import { keyString } from "./Intent.js"
import type { Key, TableName } from "./Intent.js"

export type Row = Readonly<Record<string, unknown>>

export type AnyEvent = LiveEventNode<SealedEventRegistry, string>

export class LookupError extends Data.TaggedError("LookupError")<{
	readonly reason: string
}> {}

export interface Lookup {
	/** The committed row of a declared table with this primary key. */
	readonly row: (
		table: TableName,
		key: Key
	) => Effect.Effect<Option.Option<Row>, SqlError.SqlError | LookupError>
	/** An event by id (the store's `getById`). */
	readonly event: (
		id: string
	) => Effect.Effect<AnyEvent, EventNotFoundError | PersistedStorageError>
	/** The first event of `tag` in the ancestor closure of `event`. */
	readonly ancestor: (
		event: AnyEvent,
		tag: string
	) => Effect.Effect<Option.Option<AnyEvent>, EventNotFoundError | PersistedStorageError>
}

// ============================================================================
// Requests
// ============================================================================

interface GetRow extends Request.Request<Option.Option<Row>, SqlError.SqlError | LookupError> {
	readonly _tag: "GetRow"
	readonly table: TableName
	readonly key: Key
}

const GetRow = Request.tagged<GetRow>("GetRow")

interface GetEvent extends Request.Request<AnyEvent, EventNotFoundError | PersistedStorageError> {
	readonly _tag: "GetEvent"
	readonly id: string
}

const GetEvent = Request.tagged<GetEvent>("GetEvent")

/**
 * Cache misses dispatched into the store's batched read at once: unbounded
 * (2026-11-06's OOM, apps/projectors-drain at 1 GB) held every miss of a
 * handler batch (up to `maxBatch`, 1,000 for ANALYTIC) decoded in memory
 * simultaneously — each row carries `flat_ids`, the full ancestor closure,
 * not just the payload. Bounded, the store's own batched read (one
 * `WHERE id = ANY` per up to 1,000 ids, `EventStorePostgres.ts`)
 * still coalesces a wave's misses into one query; only the wave size — and
 * so the rows alive at once — shrinks.
 */
export const FETCH_CONCURRENCY = 200

// ============================================================================
// Resolvers
// ============================================================================

/** One query per table: the requested keys as an `unnest` source joined to the table. */
const rowsOf = (
	sql: SqlClient.SqlClient,
	schema: string,
	model: TableModel,
	keys: ReadonlyArray<Key>
): Effect.Effect<HashMap.HashMap<string, Row>, SqlError.SqlError | LookupError> => {
	const pk = Arr.getSomes(
		Arr.map(model.primaryKey, (name) => Arr.findFirst(model.columns, (c) => c.name === name))
	)
	if (pk.length === 0 || pk.length !== model.primaryKey.length) {
		return Effect.fail(new LookupError({ reason: `${model.name} has no usable primary key` }))
	}
	const params = [
		Arr.map(keys, keyString),
		// Each PK component as its own array parameter: v4's sql-pg infers an
		// array's element type from its values regardless of the query text's
		// `::type[]` cast, and throws when every element is null (Emit.ts's
		// arrayParam).
		...Arr.map(pk, (c) =>
			arrayParam(
				c.pgType,
				Arr.map(keys, (k) => k[c.name] ?? null)
			)
		),
	]
	const text = `SELECT u.__k, t.* FROM unnest($1::text[], ${Arr.map(
		pk,
		(c, i) => `$${i + 2}::${arrayCast(c.pgType)}`
	).join(", ")}) AS u(__k, ${Arr.map(pk, (c) => quoteIdent(c.name)).join(", ")}) JOIN ${quoteIdent(
		schema
	)}.${quoteIdent(model.name)} AS t ON ${Arr.map(
		pk,
		(c) => `t.${quoteIdent(c.name)} = u.${quoteIdent(c.name)}`
	).join(" AND ")}`
	return sql
		.unsafe<Row & { __k: string }>(text, params)
		.withoutTransform.pipe(
			Effect.map((rows) =>
				HashMap.fromIterable(Arr.map(rows, ({ __k, ...row }) => [__k, row as Row] as const))
			)
		)
}

const rowResolver = (
	sql: SqlClient.SqlClient,
	schema: string,
	tables: HashMap.HashMap<string, TableModel>
) =>
	RequestResolver.make((entries: Arr.NonEmptyArray<Request.Entry<GetRow>>) =>
		Effect.forEach(
			Object.entries(Arr.groupBy(entries, (e) => e.request.table)),
			([table, group]) =>
				Option.match(HashMap.get(tables, table), {
					onNone: () =>
						Effect.forEach(
							group,
							(e) =>
								Request.fail(e, new LookupError({ reason: `${table} is not a declared table` })),
							{ discard: true }
						),
					onSome: (model) =>
						rowsOf(
							sql,
							schema,
							model,
							Arr.map(group, (e) => e.request.key)
						).pipe(
							Effect.flatMap((found) =>
								Effect.forEach(
									group,
									(e) => Request.succeed(e, HashMap.get(found, keyString(e.request.key))),
									{ discard: true }
								)
							),
							Effect.catch((error) =>
								Effect.forEach(group, (e) => Request.fail(e, error), { discard: true })
							)
						),
				}),
			{ discard: true }
		)
	)

const eventResolver = (store: Context.Service.Shape<typeof EventStoreReader>) =>
	RequestResolver.make((entries: Arr.NonEmptyArray<Request.Entry<GetEvent>>) =>
		// Bounded at FETCH_CONCURRENCY: the store still batches a wave's misses
		// into one statement, but no more than FETCH_CONCURRENCY rows are ever
		// decoded and held in memory at once.
		Effect.forEach(
			entries,
			(e) => Request.completeEffect(e, store.getById<SealedEventRegistry, string>(e.request.id)),
			{ concurrency: FETCH_CONCURRENCY, discard: true }
		)
	)

/** The lookups of one projector, bound to its schema, tables, database and store. */
export const make = (
	schema: string,
	tables: HashMap.HashMap<string, TableModel>
): Effect.Effect<Lookup, never, SqlClient.SqlClient | EventStoreReader | Sequenced> =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const store = yield* EventStoreReader
		const rows = rowResolver(sql, schema, tables)
		const events = eventResolver(store)
		const event = (id: string) => Effect.request(GetEvent({ id }), events)
		return {
			row: (table, key) => Effect.request(GetRow({ table, key }), rows),
			event,
			// Each fetch is captured (Effect.result) inside the batched forEach: on
			// effect 3.21 a failure there that is not the last element hangs it.
			// v4 batches through the resolver whenever the fetches run concurrently.
			ancestor: (node, tag) =>
				Effect.forEach(node.ancestorClosure, (id) => Effect.result(event(id)), {
					concurrency: FETCH_CONCURRENCY,
				}).pipe(
					Effect.flatMap((fetched) => Effect.fromResult(Result.all(fetched))),
					Effect.map((ancestors) => Arr.findFirst(ancestors, (a) => a.tag === tag))
				),
		}
	})
