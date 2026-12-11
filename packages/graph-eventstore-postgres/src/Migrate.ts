/** The Postgres store's schema migration: numbered steps over a layout record (MG01). */
import { Effect, Option, Schedule } from "effect"
import * as Arr from "effect/Array"
import { ensureMetaTable, hashDdl, knownLayoutVersion, readLayoutVersion, runMigrations } from "graph-eventstore/internal"
import type { MigrationRun, MigrationStep } from "graph-eventstore/internal"
import { EventStoreSchemaPendingError, StoreLayoutTooNew } from "graph-eventstore"
import type { SealedEventRegistry } from "graph-eventstore"
import { TAG_LINEAGE } from "./FilterSql.js"
import type * as SqlError from "effect/sql/SqlError"
import {
	sequenceIndexOf,
	tagSequenceIndexOf,
	tagLineageIndexOf,
	payloadFieldIndexOf,
	notifyChannelOf,
	notifyFunctionOf,
	notifyTriggerOf,
	quoteLiteral,
	quoteIdentifier,
} from "./Schema.js"
import type { PgStoreConfig } from "./Config.js"

/** What the schema migration reads of a store's config: its client, table names and DDL options. */
export type MigrationConfig = Pick<
	PgStoreConfig<SealedEventRegistry>,
	"sql" | "table" | "schemaLiteral" | "syncStatusTable" | "trackPending" | "migrationsTable" | "payloadIndexes"
>

export const makeMigrations = (config: MigrationConfig) => {
	const {
		sql,
		table,
		schemaLiteral,
		syncStatusTable,
		trackPending,
		migrationsTable,
		payloadIndexes,
	} = config

	// ================================================================
	// Schema migration: numbered steps over a layout record (MG01)
	// ================================================================
	// The layout record (layout version, id format version, applied
	// steps) lives in a sidecar meta table, with the instance id and the
	// backlink-migration watermarks. The steady-state fast path is one
	// cheap SELECT of the layout version; a step runs only when the
	// recorded layout is older than the steps below (`Migrations.ts`).
	const schemaMetaTable = `${table}_schema_meta`

	const migrationDdl: ReadonlyArray<{
		readonly span: string
		readonly statement: string
	}> = [
		{
			span: "create_table",
			statement: `
						CREATE TABLE IF NOT EXISTS "${table}" (
							id TEXT PRIMARY KEY,
							sequence_number BIGINT GENERATED ALWAYS AS IDENTITY,
							tag TEXT NOT NULL,
							payload JSONB NOT NULL,
							backlinks JSONB NOT NULL,
							flat_ids JSONB NOT NULL,
							occurred_at TIMESTAMPTZ NOT NULL,
							persisted_at TIMESTAMPTZ NOT NULL,
							synced_at TIMESTAMPTZ NOT NULL
						)`,
		},
		{
			span: "create_index_tag",
			statement: `CREATE INDEX IF NOT EXISTS idx_tag ON "${table}" (tag)`,
		},
		{
			span: "create_index_synced_at",
			statement: `CREATE INDEX IF NOT EXISTS idx_synced_at ON "${table}" (synced_at)`,
		},
		{
			span: "create_index_lineage",
			statement: `CREATE INDEX IF NOT EXISTS idx_lineage ON "${table}" USING GIN (flat_ids)`,
		},
		// The ADD COLUMN statements are wrapped in a catalog-checked DO
		// block instead of relying on ADD COLUMN IF NOT EXISTS: the shape
		// check keeps re-runs genuinely ALTER-free (no ALTER TABLE, and
		// so no lock on the events table, when the column is already
		// there), and an external DDL guard, should one be installed on
		// this table, would reject the ALTER before Postgres evaluated
		// IF NOT EXISTS.
		{
			span: "add_column_backlink_paths",
			statement: `
						DO $do$
						BEGIN
							IF NOT EXISTS (
								SELECT 1 FROM information_schema.columns
								WHERE table_schema = ${schemaLiteral}
									AND table_name = '${table}'
									AND column_name = 'backlink_paths'
							) THEN
								ALTER TABLE "${table}" ADD COLUMN backlink_paths JSONB NOT NULL DEFAULT '{}';
							END IF;
						END
						$do$;`,
		},
		{
			span: "add_column_persisted_at",
			statement: `
						DO $do$
						BEGIN
							IF NOT EXISTS (
								SELECT 1 FROM information_schema.columns
								WHERE table_schema = ${schemaLiteral}
									AND table_name = '${table}'
									AND column_name = 'persisted_at'
							) THEN
								ALTER TABLE "${table}" ADD COLUMN persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
							END IF;
						END
						$do$;`,
		},
		{
			// Split from the trigger below: a prepared statement (the
			// protocol `sql.unsafe` now always uses) accepts exactly one
			// command, and these were one string with two.
			span: "create_notify_function",
			statement: `
						CREATE OR REPLACE FUNCTION notify_event_inserted()
						RETURNS TRIGGER AS $$
						BEGIN
							-- Minimal payload: only id and sequence_number.
							-- Consumers batch these notifications and query the events table
							-- for the full rows, avoiding pg_notify's 8KB size limit.
							PERFORM pg_notify(
								'event_updates',
								json_build_object(
									'id', NEW.id,
									'sequence_number', NEW.sequence_number
								)::text
							);
							RETURN NEW;
						END;
						$$ LANGUAGE plpgsql;`,
		},
		{
			span: "create_notify_trigger",
			statement: `
						CREATE OR REPLACE TRIGGER trg_event_inserted
						AFTER INSERT ON "${table}"
						FOR EACH ROW EXECUTE FUNCTION notify_event_inserted();`,
		},
	]

	/**
	 * The hash of the DDL above as the last hash-gated build stored it
	 * (`ddl_hash`): a store that has it needs no statement to reach
	 * layout 1. The DDL above is frozen as the baseline; a later change
	 * to the table is a new numbered step, never an edit to it.
	 */
	const baselineDdlHash = hashDdl(migrationDdl.map((d) => d.statement))

	/**
	 * Baseline statements the baseline step no longer runs: they create
	 * objects named for every table at once (`idx_tag`, `idx_synced_at`,
	 * `idx_lineage`, `notify_event_inserted` and its channel), which layout
	 * 2 replaces with per-table ones or drops (B6). They stay in
	 * `migrationDdl` only because its hash recognises old stores.
	 */
	const replacedByLayout2 = new Set([
		"create_index_tag",
		"create_index_synced_at",
		"create_index_lineage",
		"create_notify_function",
		"create_notify_trigger",
	])

	/**
	 * Layout 2 (T06, B6): every object the store owns is named for its
	 * table. A per-table notify function, channel and trigger replace the
	 * shared ones; the shared function goes once no trigger uses it (another
	 * store in the database may still be at layout 1); the never-read
	 * `<table>_effective_backlinks` view goes unless something depends on
	 * it. Every statement is idempotent, so the step runs again whole after
	 * an interruption. The shared-name indexes (`idx_tag`, `idx_synced_at`,
	 * `idx_lineage`) are dropped at init, outside this transaction, once
	 * what covers them is valid (see `dropLegacyIndexes`).
	 */
	const layout2Ddl: ReadonlyArray<{ readonly span: string; readonly statement: string }> = [
		{
			span: "create_table_notify_function",
			statement: `
						CREATE OR REPLACE FUNCTION ${quoteIdentifier(notifyFunctionOf(table))}()
						RETURNS TRIGGER AS $$
						BEGIN
							-- Minimal payload: only id and sequence_number. Consumers read the
							-- rows by sequence, avoiding pg_notify's 8KB size limit.
							PERFORM pg_notify(
								${quoteLiteral(notifyChannelOf(table))},
								json_build_object(
									'id', NEW.id,
									'sequence_number', NEW.sequence_number
								)::text
							);
							RETURN NEW;
						END;
						$$ LANGUAGE plpgsql;`,
		},
		{
			span: "create_table_notify_trigger",
			statement: `
						CREATE OR REPLACE TRIGGER ${quoteIdentifier(notifyTriggerOf(table))}
						AFTER INSERT ON ${quoteIdentifier(table)}
						FOR EACH ROW EXECUTE FUNCTION ${quoteIdentifier(notifyFunctionOf(table))}();`,
		},
		{
			span: "drop_shared_notify_trigger",
			statement: `DROP TRIGGER IF EXISTS trg_event_inserted ON ${quoteIdentifier(table)}`,
		},
		{
			span: "drop_shared_notify_function",
			statement: `
						DO $do$
						BEGIN
							IF to_regprocedure('notify_event_inserted()') IS NOT NULL
								AND NOT EXISTS (
									SELECT 1 FROM pg_trigger WHERE tgfoid = to_regprocedure('notify_event_inserted()')
								) THEN
								DROP FUNCTION notify_event_inserted();
							END IF;
						END
						$do$;`,
		},
		{
			span: "drop_effective_backlinks_view",
			statement: `
						DO $do$
						BEGIN
							DROP VIEW IF EXISTS ${quoteIdentifier(`${table}_effective_backlinks`)};
						EXCEPTION WHEN dependent_objects_still_exist THEN
							RAISE NOTICE 'kept %: other objects depend on it', ${quoteLiteral(`${table}_effective_backlinks`)};
						END
						$do$;`,
		},
	]
	const runDdl = (ddl: ReadonlyArray<{ readonly span: string; readonly statement: string }>) =>
		Effect.forEach(
			ddl,
			({ span, statement }) =>
				sql.unsafe(statement).withoutTransform.pipe(
					Effect.withSpan(`graph_eventstore.init.${span}`, {
						attributes: { "db.table": table },
					})
				),
			{ discard: true }
		)

	/**
	 * The numbered steps of this store's layout (MG01): each runs once,
	 * in a transaction of its own under the setup lock, and is recorded
	 * in `schemaMetaTable` (`Migrations.ts`).
	 */
	const migrationSteps: ReadonlyArray<MigrationStep> = [
		{
			// Layout 1, the baseline. A fresh store runs the DDL above; a
			// store migrated by a hash-gated build at today's hash runs
			// nothing (no data change); one at an older hash runs the
			// DDL, which is idempotent, as that build did.
			id: 1,
			name: "baseline",
			run: Effect.gen(function* () {
				const stored = yield* sql`
							SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'ddl_hash'
						`.withoutTransform.pipe(Effect.map((rows) => rows[0]?.value as string | undefined))
				if (stored === baselineDdlHash) {
					yield* Effect.logInfo("eventstore init: table at the baseline DDL hash, recording layout 1")
					return
				}
				yield* runDdl(migrationDdl.filter((d) => !replacedByLayout2.has(d.span)))
			}),
		},
		{
			id: 2,
			name: "per-table object names",
			run: runDdl(layout2Ddl),
		},
		{
			// Layout 3: each event's payload revision, `rev`, stored outside its
			// id's preimage (`docs/spec/event-id.md` §2, ID02). Rows written
			// before it hold NULL and are read by shape.
			id: 3,
			name: "payload_revision",
			run: runDdl([
				{
					span: "add_column_rev",
					statement: `ALTER TABLE ${quoteIdentifier(table)} ADD COLUMN IF NOT EXISTS rev INTEGER`,
				},
			]),
		},
	]
	const knownLayout = knownLayoutVersion(migrationSteps)

	/** Whether an index of this name is on `table`, and valid; `None` when there is none. */
	const indexState = (name: string) =>
		sql<{ valid: boolean }>`
					SELECT i.indisvalid AS valid
					FROM pg_index i
					JOIN pg_class c ON c.oid = i.indexrelid
					WHERE i.indrelid = to_regclass(quote_ident(${table}))
					  AND c.relname = ${name}
				`.withoutTransform.pipe(Effect.map((rows) => Option.map(Arr.head(rows), (r) => r.valid)))

	// Owner services migrate; readers (migrate: false) wait for them.
	const migrateSchema: Effect.Effect<MigrationRun, SqlError.SqlError | StoreLayoutTooNew> = Effect.gen(function* () {
		yield* ensureMetaTable(sql, schemaMetaTable).pipe(
			Effect.withSpan("graph_eventstore.init.create_schema_meta_table", {
				attributes: { "db.table": schemaMetaTable },
			})
		)

		// DML on the meta table, not DDL on the events table.
		yield* sql`
					INSERT INTO ${sql(schemaMetaTable)} (key, value)
					VALUES ('instance_id', gen_random_uuid()::text)
					ON CONFLICT (key) DO NOTHING
				`.withoutTransform

		// pg_advisory_xact_lock serializes concurrent boots (prevents
		// "tuple concurrently updated" from parallel CREATE OR REPLACE of
		// the notify function) and — unlike a session lock — is taken on
		// the connection that runs the step, and released at its commit or
		// rollback. A step is sound only while it is ADDITIVE on ${table}
		// (the projectors read it while it migrates); a DROP/RENAME on
		// ${table} must be a coordinated migration instead.
		const lockKey = 2147483647
		const run = yield* runMigrations(sql, {
			table,
			metaTable: schemaMetaTable,
			steps: migrationSteps,
			lock: sql`SELECT pg_advisory_xact_lock(${lockKey})`.withoutTransform.pipe(Effect.asVoid),
		}).pipe(
			Effect.withSpan("graph_eventstore.init.migrate_schema", {
				attributes: { "db.table": table, "db.layout_version": knownLayout },
			})
		)
		yield* Effect.logInfo(
			run.applied.length === 0
				? `eventstore init: table=${table} at layout ${knownLayout}, nothing to migrate`
				: `eventstore init: table=${table} migrated to layout ${knownLayout} (${run.applied.map((s) => `${s.id} ${s.name}`).join(", ")})`
		)

		// ================================================================
		// Indexes: sequence_number (live delivery reads by sequence range)
		// ================================================================
		// Outside the migration steps on purpose: an index does not change
		// the table's shape, and CREATE INDEX CONCURRENTLY cannot run in a
		// step's transaction. Built CONCURRENTLY so a large table keeps
		// taking appends meanwhile, and catalog-checked so a steady-state
		// boot runs no DDL. Not fatal: without it the live scans fall back
		// to sequential scans, which is slow but still correct.
		// On an empty table (a fresh store) every index here is built
		// plainly: CONCURRENTLY would wait out every open snapshot in the
		// database for nothing.
		const concurrently = yield* sql<{ empty: boolean }>`
					SELECT NOT EXISTS (SELECT 1 FROM ${sql(table)}) AS empty
				`.withoutTransform.pipe(
			Effect.map((rows) => sql.literal(rows[0]?.empty === true ? "" : "CONCURRENTLY")),
			Effect.orElseSucceed(() => sql.literal("CONCURRENTLY"))
		)
		/**
		 * Creates an index on `table` when there is none of that name, and
		 * says so when one is there but INVALID (an interrupted concurrent
		 * build). Not fatal: `fallback` says what reads do without it.
		 */
		const ensureIndex = (spec: {
			readonly name: string
			readonly create: Effect.Effect<unknown, SqlError.SqlError>
			readonly fallback: string
			readonly span: string
			readonly attributes?: Record<string, unknown>
		}) =>
			indexState(spec.name).pipe(
				Effect.flatMap(
					Option.match({
						onNone: () =>
							spec.create.pipe(
								Effect.andThen(Effect.logInfo(`eventstore init: created ${spec.name}`))
							),
						onSome: (valid) =>
							valid
								? Effect.void
								: Effect.logWarning(
										`eventstore init: ${spec.name} is INVALID (an interrupted concurrent build); drop it so the next boot rebuilds it. ${spec.fallback} until then.`
									),
					})
				),
				Effect.catch((e) =>
					Effect.logWarning(
						`eventstore init: could not create ${spec.name}; ${spec.fallback} until it exists`,
						e
					)
				),
				Effect.withSpan(`graph_eventstore.init.${spec.span}`, {
					attributes: { "db.table": table, ...spec.attributes },
				})
			)
		/** Drops indexes on `table` once `replacement` is valid; not fatal. */
		const dropIndexesOnceValid = (replacement: string, names: ReadonlyArray<string>) =>
			indexState(replacement).pipe(
				Effect.flatMap((valid) =>
					Option.contains(valid, true)
						? Effect.forEach(
								names,
								(name) =>
									indexState(name).pipe(
										Effect.flatMap(
											Option.match({
												onNone: () => Effect.void,
												onSome: () =>
													sql`DROP INDEX ${concurrently} IF EXISTS ${sql(name)}`.withoutTransform.pipe(
														Effect.andThen(
															Effect.logInfo(
																`eventstore init: dropped ${name} (covered by ${replacement})`
															)
														)
													),
											})
										)
									),
								{ discard: true }
							)
						: Effect.void
				),
				Effect.catch((e) =>
					Effect.logWarning(
						`eventstore init: could not drop ${names.join(", ")}; they stay until the next boot`,
						e
					)
				)
			)

		yield* ensureIndex({
			name: sequenceIndexOf(table),
			create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(sequenceIndexOf(table))} ON ${sql(table)} (sequence_number)`
				.withoutTransform,
			fallback: "Live scans use sequential scans",
			span: "create_sequence_index",
		})

		// ================================================================
		// lineage index: (tag, ancestor), jsonb_path_ops
		// ================================================================
		// GIN (TAG_LINEAGE jsonb_path_ops) WITH (fastupdate = off): one
		// entry per (tag, ancestor) pair, so a tagged `tracesTo` read is
		// exact whatever the ancestor's other descendants (chained lineage
		// filters §5 step 4). Every lineage condition in this file probes
		// it (`tagLineageCondition`); none reads `flat_ids @>` alone any
		// more, so the indexes on bare `flat_ids` of older stores go once
		// it is valid: layout 1's `idx_lineage` (default jsonb_ops; a fresh
		// store no longer creates it) and the `jsonb_path_ops` index that
		// replaced it. The drops wait for a valid new index, so an
		// interrupted build never leaves lineage reads with no index; DROP
		// INDEX CONCURRENTLY cannot run inside a transaction block, and this
		// block runs outside one.
		const lineageIndex = tagLineageIndexOf(table)
		yield* ensureIndex({
			name: lineageIndex,
			create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(lineageIndex)} ON ${sql(table)} USING GIN ((${sql.literal(TAG_LINEAGE)}) jsonb_path_ops) WITH (fastupdate = off)`
				.withoutTransform,
			fallback:
				"Lineage filters use the flat_ids indexes, if present (as bitmap intersections with the tag),",
			span: "create_lineage_index",
		})
		yield* dropIndexesOnceValid(lineageIndex, ["idx_lineage", `${table}_lineage_pathops_idx`])

		// ================================================================
		// Payload field indexes: lookups by one field of one tag (an option)
		// ================================================================
		// A command input that decodes a wire id into the event it names by
		// a payload field reads the whole tag through `(tag,
		// sequence_number)` and filters in Postgres (chained lineage
		// filters §2 step "a small index"). A partial expression index on
		// the field, scoped to the tag, turns that into an index probe. The
		// application lists them (`PostgresStoreOptions.payloadIndexes`).
		// The query must spell the key as literal SQL, not a bound
		// parameter, for the planner to match it (`pgFieldAccess`,
		// json-logic-effect).
		yield* Effect.forEach(
			payloadIndexes,
			({ tag, field }) => {
				const indexName = payloadFieldIndexOf(table, tag, field)
				return ensureIndex({
					name: indexName,
					create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(indexName)} ON ${sql(table)} ((payload->>${sql.literal(quoteLiteral(field))})) WHERE tag = ${sql.literal(quoteLiteral(tag))}`
						.withoutTransform,
					fallback: "The lookup scans the tag",
					span: "create_payload_field_index",
					attributes: { "db.tag": tag, "db.field": field },
				})
			},
			{ discard: true }
		)

		// ================================================================
		// (tag, sequence_number) index: the projectors' range reads
		// ================================================================
		// A projector reads `(checkpoint, head]` of its own tags. Through
		// the sequence index alone that walks every row in between and
		// throws away the other tags' (production: mostly pings, so ~16
		// rows read per row kept for a projector that reads no pings);
		// with this index `readRange` reads each tag's rows and merges
		// them (analytics projector performance §4: 0.64 ms instead of
		// 5.6 ms a 500-row step). `readRange` uses the per-tag read only
		// once it is valid. It also covers every `tag = …` read, so layout
		// 1's `idx_tag` goes once it is valid, and `idx_synced_at` (read by
		// no query) with it.
		const tagSequenceIndex = tagSequenceIndexOf(table)
		yield* ensureIndex({
			name: tagSequenceIndex,
			create: sql`CREATE INDEX ${concurrently} IF NOT EXISTS ${sql(tagSequenceIndex)} ON ${sql(table)} (tag, sequence_number)`
				.withoutTransform,
			fallback: "Range reads filter the sequence index",
			span: "create_tag_sequence_index",
		})
		yield* dropIndexesOnceValid(tagSequenceIndex, ["idx_tag", "idx_synced_at"])

		// ================================================================
		// Sync-status sidecar (pending-queue design)
		// ================================================================
		// Design choice: PENDING-QUEUE over full mirror. A row exists in the
		// sidecar iff the event is locally originated AND not yet synced to
		// remotes (the old `is_replicated = FALSE AND is_synced = FALSE`).
		// Rows are inserted in the same transaction as the event insert and
		// DELETEd by recordSyncOutcome — the events table is never UPDATEd.
		// This is lossless for the public interface: `is_replicated` /
		// `is_synced` were only ever read through the conjunction above
		// (getPendingChains), never independently.
		// ON DELETE CASCADE keeps dev/test truncation of the events table
		// working; production events are append-only and never deleted.
		// Only with `trackPending` (T07): a store that pushes nothing keeps
		// no queue, and pays no row per append.
		if (trackPending) {
			yield* sql`
						CREATE TABLE IF NOT EXISTS ${sql(syncStatusTable)} (
							event_id TEXT PRIMARY KEY REFERENCES ${sql(table)} (id) ON DELETE CASCADE
						)`.withoutTransform.pipe(
				Effect.withSpan("graph_eventstore.init.create_sync_status_table", {
					attributes: { "db.table": syncStatusTable },
				})
			)
		}

		// ================================================================
		// Backlink-migration side table
		// ================================================================
		// Outside the hashed DDL on purpose, like the sequence index: it
		// does not change the events table's shape.
		yield* sql`
					CREATE TABLE IF NOT EXISTS ${sql(migrationsTable)} (
						event_id TEXT NOT NULL,
						key TEXT NOT NULL,
						tag TEXT NOT NULL,
						target_id TEXT,
						PRIMARY KEY (event_id, key)
					)`.withoutTransform.pipe(
			Effect.withSpan("graph_eventstore.init.create_backlink_migrations_table", {
				attributes: { "db.table": migrationsTable },
			})
		)
		// No legacy-column step (T07): stores from before the sidecar kept
		// `is_replicated` / `is_synced` columns, and every boot re-queued
		// from them, undoing `recordSyncOutcome` (B7). Each such store has
		// booted through builds that copied them into the sidecar, and no
		// compatibility with them is kept (DR-15); the columns stay, unread.
		return run
	})

	const awaitMigrated = readLayoutVersion(sql, schemaMetaTable).pipe(
		Effect.map(Option.getOrElse(() => 0)),
		// A newer layout never becomes this code's: refuse at once.
		Effect.filterOrFail(
			(recorded) => recorded <= knownLayout,
			(recorded) => new StoreLayoutTooNew({ table, recorded, known: knownLayout })
		),
		Effect.filterOrFail(
			(recorded) => recorded === knownLayout,
			() => new EventStoreSchemaPendingError({ table, expectedLayout: knownLayout })
		),
		// A missing meta table (fresh database) or an older layout means an
		// owner service has not migrated yet. Poll for ~2 minutes, then fail
		// so the container restarts and tries again.
		Effect.tapError((e) =>
			e._tag === "StoreLayoutTooNew"
				? Effect.void
				: Effect.logInfo(
						`eventstore init: waiting for ${table} layout ${knownLayout} (migrate: false)`
					)
		),
		Effect.retry({
			schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(60)]),
			while: (e) => e._tag !== "StoreLayoutTooNew",
		}),
		Effect.catchTag("SqlError", () =>
			Effect.fail(new EventStoreSchemaPendingError({ table, expectedLayout: knownLayout }))
		)
	)

	return { schemaMetaTable, knownLayout, indexState, migrateSchema, awaitMigrated }
}
