/**
 * What a Postgres store puts in its database, as names and data: the objects
 * derived from its table name, the layout version, and the quoting helpers
 * its DDL and reads share.
 */
import { hashDdl } from "graph-eventstore/internal"
import type { PostgresStoreOptions } from "./Options.js"

/** The sequence_number index of an events table (live delivery reads by sequence range). */
export const sequenceIndexOf = (table: string) => `${table}_sequence_number_idx`

/** The (tag, sequence_number) index of an events table (the projectors' per-tag range reads). */
export const tagSequenceIndexOf = (table: string) => `${table}_tag_sequence_idx`

/** The (tag, ancestor) lineage index of an events table: every tagged `tracesTo` read. */
export const tagLineageIndexOf = (table: string) => `${table}_tag_lineage_idx`

/**
 * A partial expression index on one payload field, scoped to one tag: a
 * decode-time lookup (`UserAccountsFromAuthSystemId`, chained lineage
 * filters §2 step "a small index") that would otherwise scan the whole tag
 * through `(tag, sequence_number)` and filter every row's payload. Named
 * `<table>_<tag>_<field>_idx` so several fields and tags can each have one.
 */
export const payloadFieldIndexOf = (table: string, tag: string, field: string) =>
	`${table}_${tag}_${field}_idx`.toLowerCase()

/**
 * The NOTIFY channel an events table's inserts wake (layout 2). One per table,
 * so two stores in one database never wake each other (B6).
 */
export const notifyChannelOf = (table: string) => `${table}_inserted`

/** The trigger function that sends {@link notifyChannelOf} (layout 2). */
export const notifyFunctionOf = (table: string) => `${table}_notify_inserted`

/** The AFTER INSERT trigger on the events table that calls {@link notifyFunctionOf} (layout 2). */
export const notifyTriggerOf = (table: string) => `${table}_inserted_trg`

/** The newest layout of the Postgres store: its last numbered migration step. */
export const POSTGRES_LAYOUT_VERSION = 3

/** One database object a Postgres store owns. */
export interface PostgresStoreObject {
	readonly kind: "table" | "index" | "sequence" | "function" | "trigger" | "channel"
	/** As Postgres stores it (an identifier longer than 63 bytes is truncated there). */
	readonly name: string
	/** The table an index or a trigger is on. */
	readonly on?: string
}

/** What a Postgres store with given options puts in its database, as data. */
export interface PostgresStoreSchema {
	readonly table: string
	/** The layout these objects are at ({@link POSTGRES_LAYOUT_VERSION}). */
	readonly layout: number
	/** Every object the store owns; each name is derived from `table`, so two stores never share one. */
	readonly objects: ReadonlyArray<PostgresStoreObject>
	/**
	 * Whether the store keeps the `<table>_sync_status` side table (the
	 * manifest's `store.syncTable`; the store option `trackPending`).
	 */
	readonly syncTable: boolean
	/** sha256 of the layout, the objects and the payload indexes: equal hashes, equal structure. */
	readonly ddlHash: string
}

/**
 * The objects a Postgres store owns and the hash of its structure, for given
 * options, without a database (T06; the Alchemy amendment: a deployment
 * manifest and `Graph.StoreSchema` can host several stores in one database
 * and diff their structure). Every name is derived from the table name.
 */
export const postgresStoreSchema = (
	options?: Pick<PostgresStoreOptions, "tableName" | "payloadIndexes" | "trackPending">
): PostgresStoreSchema => {
	const table = options?.tableName ?? "events"
	const payloadIndexes = options?.payloadIndexes ?? []
	const syncTable = options?.trackPending ?? false
	const sideTable = (suffix: string): ReadonlyArray<PostgresStoreObject> => [
		{ kind: "table", name: `${table}_${suffix}` },
		{ kind: "index", name: `${table}_${suffix}_pkey`, on: `${table}_${suffix}` },
	]
	const objects: ReadonlyArray<PostgresStoreObject> = [
		{ kind: "table", name: table },
		{ kind: "index", name: `${table}_pkey`, on: table },
		{ kind: "sequence", name: `${table}_sequence_number_seq` },
		{ kind: "index", name: sequenceIndexOf(table), on: table },
		{ kind: "index", name: tagSequenceIndexOf(table), on: table },
		{ kind: "index", name: tagLineageIndexOf(table), on: table },
		...payloadIndexes.map(
			({ tag, field }): PostgresStoreObject => ({
				kind: "index",
				name: payloadFieldIndexOf(table, tag, field),
				on: table,
			})
		),
		{ kind: "function", name: notifyFunctionOf(table) },
		{ kind: "trigger", name: notifyTriggerOf(table), on: table },
		{ kind: "channel", name: notifyChannelOf(table) },
		...sideTable("schema_meta"),
		...(syncTable ? sideTable("sync_status") : []),
		...sideTable("backlink_migrations"),
	]
	return {
		table,
		layout: POSTGRES_LAYOUT_VERSION,
		objects,
		syncTable,
		ddlHash: hashDdl([
			JSON.stringify({ layout: POSTGRES_LAYOUT_VERSION, objects, payloadIndexes }),
		]),
	}
}

/** A string as a SQL literal. */
export const quoteLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`

export const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`
