/**
 * What a SQLite store keeps in its database: layout constants, the stored
 * backlink paths, and the numbered migration steps (MG01).
 */
import { Effect } from "effect"
import { hashDdl } from "../internal/DdlHash.js"
import { knownLayoutVersion, type MigrationStep } from "../Migrations.js"
import { backlinkPathEntry } from "../AppendChecks.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { SqliteStoreConfig } from "./Config.js"

/** A stored event's tag and `backlink_paths`, as its children's paths need them. */
export interface StoredPaths {
	readonly tag: string
	readonly paths: Readonly<Record<string, unknown>>
}

/** A `backlink_paths` column value, parsed; `{}` for one that holds none. */
export const parsePaths = (value: unknown): Readonly<Record<string, unknown>> => {
	const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value
	return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
}

/**
 * An event's `backlink_paths` (layout 4): per backlink, `{ _id, …the parent's
 * paths }`, keyed `[Tag]` for a union (`backlinkPathEntry`), as the memory and
 * Postgres stores materialise them. A parent `parentOf` does not know
 * contributes its id alone.
 */
export const backlinkPathsOf = (
	registry: SealedEventRegistry,
	tag: string,
	backlinks: Readonly<Record<string, unknown>>,
	parentOf: (id: string) => StoredPaths | undefined
): Record<string, unknown> => {
	const paths: Record<string, unknown> = {}
	for (const [key, parentId] of Object.entries(backlinks)) {
		if (typeof parentId !== "string") continue
		const parent = parentOf(parentId)
		paths[key] = backlinkPathEntry(
			registry.events[tag]?.backlinks[key],
			parentId,
			parent?.tag ?? "",
			parent?.paths ?? {}
		)
	}
	return paths
}

/** `xs` in consecutive slices of at most `size` (at least one per slice). */
export const chunksOf = <A>(xs: ReadonlyArray<A>, size: number): ReadonlyArray<ReadonlyArray<A>> => {
	const step = Math.max(1, Math.floor(size))
	const out: Array<ReadonlyArray<A>> = []
	for (let i = 0; i < xs.length; i += step) out.push(xs.slice(i, i + step))
	return out
}

/**
 * SQLite's default bound-parameter limit (`SQLITE_MAX_VARIABLE_NUMBER`, 32,766
 * since 3.32). A Cloudflare Durable Object allows 100.
 */
export const SQLITE_MAX_BOUND_PARAMETERS = 32_766

/** The meta-table key of the last sequence number handed out (layout 2). */
export const SEQUENCE_KEY = "last_sequence_number"

/** The baseline's indexes, renamed `<table>_<index>` by layout 3. */
export const INDEXED_COLUMNS: ReadonlyArray<{ readonly index: string; readonly column: string }> = [
	{ index: "idx_tag", column: "tag" },
	{ index: "idx_synced_at", column: "synced_at" },
	{ index: "idx_sequence", column: "sequence_number" },
	{ index: "idx_is_replicated", column: "is_replicated" },
	{ index: "idx_is_synced", column: "is_synced" },
]

/** The store's migration steps and the layout they reach. */
export const makeMigrations = <Reg extends SealedEventRegistry>(config: SqliteStoreConfig<Reg>) => {
	const { eventRegistry, sql, table, maxBound } = config

	// ================================================================
	// Schema migration: numbered steps over a layout record (MG01)
	// ================================================================
	// As in the Postgres client: the layout record lives in a sidecar
	// meta table, the steady-state boot path is one SELECT of the layout
	// version, and a step runs only when the recorded layout is older
	// than the steps below (`Migrations.ts`).
	//
	// Note: SQLite stores JSON as TEXT and doesn't have GIN indexes.
	// sequence_number is managed manually since SQLite AUTOINCREMENT only
	// works on INTEGER PRIMARY KEY.
	const schemaMetaTable = `${table}_schema_meta`

	const migrationDdl: ReadonlyArray<{
		readonly span: string
		readonly statement: string
	}> = [
		{
			span: "create_table",
			statement: `
						CREATE TABLE IF NOT EXISTS ${table} (
							id TEXT PRIMARY KEY,
							sequence_number INTEGER NOT NULL,
							tag TEXT NOT NULL,
							payload TEXT NOT NULL,
							backlinks TEXT NOT NULL,
							flat_ids TEXT NOT NULL,
							occurred_at TEXT NOT NULL,
							persisted_at TEXT NOT NULL,
							synced_at TEXT NOT NULL,
							is_replicated INTEGER NOT NULL DEFAULT 0,
							is_synced INTEGER NOT NULL DEFAULT 0
						)`,
		},
		{
			span: "create_index_tag",
			statement: `CREATE INDEX IF NOT EXISTS idx_tag ON ${table} (tag)`,
		},
		{
			span: "create_index_synced_at",
			statement: `CREATE INDEX IF NOT EXISTS idx_synced_at ON ${table} (synced_at)`,
		},
		{
			span: "create_index_sequence",
			statement: `CREATE INDEX IF NOT EXISTS idx_sequence ON ${table} (sequence_number)`,
		},
		{
			span: "create_index_is_replicated",
			statement: `CREATE INDEX IF NOT EXISTS idx_is_replicated ON ${table} (is_replicated)`,
		},
		{
			span: "create_index_is_synced",
			statement: `CREATE INDEX IF NOT EXISTS idx_is_synced ON ${table} (is_synced)`,
		},
	]

	/**
	 * The hash of the DDL above as the last hash-gated build stored it
	 * (`ddl_hash`): a store that has it needs no statement to reach layout
	 * 1. The DDL above is frozen as the baseline; a later change to the
	 * table is a new numbered step, never an edit to it.
	 */
	const baselineDdlHash = hashDdl(migrationDdl.map((d) => d.statement))

	/** Layout 4's back-fill: every row's `backlink_paths`, from its stored backlinks. */
	const backfillBacklinkPaths = Effect.gen(function* () {
		// A batch's parents are read back in one bound list.
		const batchSize = Math.min(500, maxBound)
		let after = 0
		for (;;) {
			const rows = yield* sql<{
				id: string
				tag: string
				backlinks: string
				sequence_number: number
			}>`
						SELECT id, tag, backlinks, sequence_number FROM ${sql(table)}
						WHERE sequence_number > ${after}
						ORDER BY sequence_number ASC
						LIMIT ${batchSize}
					`
			if (rows.length === 0) return
			after = Number(rows[rows.length - 1]!.sequence_number)
			const backlinksOf = rows.map((row) => parsePaths(row.backlinks))
			// Parents before this batch, read from the rows already filled.
			const inBatch = new Set(rows.map((row) => row.id))
			const earlier = [
				...new Set(
					backlinksOf.flatMap((b) =>
						Object.values(b).filter(
							(id): id is string => typeof id === "string" && !inBatch.has(id)
						)
					)
				),
			]
			const known = new Map<string, StoredPaths>()
			for (const chunk of chunksOf(earlier, maxBound)) {
				const parents = yield* sql<{ id: string; tag: string; backlink_paths: string }>`
							SELECT id, tag, backlink_paths FROM ${sql(table)} WHERE id IN ${sql.in(chunk)}
						`
				for (const parent of parents)
					known.set(parent.id, { tag: parent.tag, paths: parsePaths(parent.backlink_paths) })
			}
			for (const [i, row] of rows.entries()) {
				if (Object.keys(backlinksOf[i]!).length === 0) {
					known.set(row.id, { tag: row.tag, paths: {} })
					continue
				}
				const paths = backlinkPathsOf(eventRegistry, row.tag, backlinksOf[i]!, (id) =>
					known.get(id)
				)
				known.set(row.id, { tag: row.tag, paths })
				yield* sql`UPDATE ${sql(table)} SET backlink_paths = ${JSON.stringify(paths)} WHERE id = ${row.id}`
			}
		}
	})

	/**
	 * The numbered steps of this store's layout (MG01), each run once in a
	 * transaction of its own and recorded in `schemaMetaTable`
	 * (`Migrations.ts`).
	 */
	const migrationSteps: ReadonlyArray<MigrationStep> = [
		{
			// Layout 1, the baseline: the DDL above, or nothing for a store a
			// hash-gated build left at today's hash (no data change).
			id: 1,
			name: "baseline",
			run: Effect.gen(function* () {
				const stored = yield* sql`
							SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'ddl_hash'
						`.pipe(Effect.map((rows) => rows[0]?.value as string | undefined))
				if (stored === baselineDdlHash) return
				yield* Effect.forEach(
					migrationDdl,
					({ span, statement }) =>
						sql.unsafe(statement).pipe(
							Effect.withSpan(`graph_eventstore.sqlite.init.${span}`, {
								attributes: { "db.table": table },
							})
						),
					{ discard: true }
				)
			}),
		},
		{
			// Layout 2: sequence numbers come from a counter, so a deleted
			// number is never handed out again (B11). Seeded from the rows.
			id: 2,
			name: "sequence_counter",
			run: sql`
						INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value)
						SELECT ${SEQUENCE_KEY}, CAST(COALESCE(MAX(sequence_number), 0) AS TEXT) FROM ${sql(table)}
					`.pipe(Effect.asVoid),
		},
		{
			// Layout 3: index names carry the table's name, so a second
			// table in the database gets its own (B6). Only the indexes
			// on this table are dropped: another table may own `idx_tag`.
			id: 3,
			name: "per_table_index_names",
			run: Effect.forEach(
				INDEXED_COLUMNS,
				({ index, column }) =>
					Effect.gen(function* () {
						const old = yield* sql`
									SELECT name FROM sqlite_master
									WHERE type = 'index' AND name = ${index} AND tbl_name = ${table}
								`
						if (old.length > 0) yield* sql`DROP INDEX ${sql(index)}`
						yield* sql`CREATE INDEX IF NOT EXISTS ${sql(`${table}_${index}`)} ON ${sql(table)} (${sql(column)})`
					}),
				{ discard: true }
			),
		},
		{
			// Layout 4: each event's backlink paths, so a lineage leaf that
			// names a role path matches on them (T23, DR-06). Existing rows
			// are filled in sequence order, which puts every parent before
			// its children, in batches, from the stored backlinks.
			id: 4,
			name: "backlink_paths",
			run: Effect.gen(function* () {
				const columns = yield* sql<{ name: string }>`
							SELECT name FROM pragma_table_info(${table})
						`
				if (!columns.some((c) => c.name === "backlink_paths"))
					yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN backlink_paths TEXT NOT NULL DEFAULT '{}'`
				yield* backfillBacklinkPaths
			}),
		},
		{
			// Layout 5: each event's payload revision, `rev`, stored outside its
			// id's preimage (`docs/spec/event-id.md` §2, ID02). Rows written
			// before it hold NULL and are read by shape.
			id: 5,
			name: "payload_revision",
			run: Effect.gen(function* () {
				const columns = yield* sql<{ name: string }>`
							SELECT name FROM pragma_table_info(${table})
						`
				if (!columns.some((c) => c.name === "rev")) yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN rev INTEGER`
			}),
		},
	]
	const knownLayout = knownLayoutVersion(migrationSteps)

	return { schemaMetaTable, migrationSteps, knownLayout }
}
