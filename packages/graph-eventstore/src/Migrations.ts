/**
 * Store layouts and the one migration runner of the SQL stores
 * (`docs/architecture/evolution.md` §4, MG01).
 *
 * Each SQL store keeps a **layout record** in its `<table>_schema_meta` table:
 *
 * - `layout_version`: the number of the last migration step applied;
 * - `id_format_version`: the id format the store's events are written in
 *   (`docs/spec/event-id.md` §7);
 * - `migration:<n>`: one row per applied step, its name and when it ran.
 *
 * A store's structure changes only through numbered steps: each runs once, in
 * a transaction of its own under the store's setup lock, and is recorded in the
 * same transaction, so a step interrupted halfway leaves nothing recorded and
 * runs again whole on the next start. A store whose recorded layout is newer
 * than its code knows is refused (`StoreLayoutTooNew`) before any step runs.
 *
 * A small runner of our own rather than `@effect/sql`'s `Migrator`: that one
 * runs every pending step in a single transaction, keeps no layout or id-format
 * record, and opens a newer database without complaint.
 */
import { Data, Effect, Option } from "effect"
import type { SqlClient, SqlError } from "effect/sql"

/** The id format version this code writes (`docs/spec/event-id.md` §7). */
export const ID_FORMAT_VERSION = 1

/** What a store's stored structure is: its layout version and its id format version. */
export interface StoreLayout {
	/** The number of the last migration step applied (memory: constant). */
	readonly version: number
	/** The id format version of the events it holds (`docs/spec/event-id.md` §7). */
	readonly idFormat: number
}

/** A store whose recorded layout is newer than its code knows: a newer build migrated it. */
export class StoreLayoutTooNew extends Data.TaggedError("StoreLayoutTooNew")<{
	readonly table: string
	/** The layout version recorded in the store. */
	readonly recorded: number
	/** The newest layout version this code knows. */
	readonly known: number
}> {
	get message() {
		return `Event store table "${this.table}" is at layout ${this.recorded}, newer than the ${this.known} this code knows: run a build that knows layout ${this.recorded}`
	}
}

/** One numbered step of a store's layout. */
export interface MigrationStep {
	/** 1, 2, 3, … in order; the layout version once it has run. */
	readonly id: number
	readonly name: string
	/** The step's statements; it runs inside the step's transaction. */
	readonly run: Effect.Effect<void, SqlError.SqlError>
}

/** A store's steps and its setup lock. */
export interface MigrationPlan {
	/** The events table, for messages and errors. */
	readonly table: string
	/** The key-value table that holds the layout record (`<table>_schema_meta`). */
	readonly metaTable: string
	/** Numbered 1…n without gaps. */
	readonly steps: ReadonlyArray<MigrationStep>
	/**
	 * The store's setup lock, taken first inside each step's transaction
	 * (Postgres: a transaction-scoped advisory lock; SQLite: none, its
	 * transactions begin IMMEDIATE and so already exclude other writers).
	 */
	readonly lock: Effect.Effect<void, SqlError.SqlError>
}

/** What one run of the runner did. */
export interface MigrationRun {
	/** The steps this run applied, in order; empty when the store was current. */
	readonly applied: ReadonlyArray<{ readonly id: number; readonly name: string }>
	readonly layout: StoreLayout
}

/** The newest layout version a plan knows: its last step's number. */
export const knownLayoutVersion = (steps: ReadonlyArray<MigrationStep>): number =>
	steps.length === 0 ? 0 : steps[steps.length - 1]!.id

const assertNumbered = (steps: ReadonlyArray<MigrationStep>) =>
	steps.forEach((step, i) => {
		if (step.id !== i + 1)
			throw new Error(`migration steps must be numbered 1…n without gaps; step ${i + 1} is ${step.id}`)
	})

/** The meta table, created when missing (it holds the layout record itself). */
export const ensureMetaTable = (sql: SqlClient.SqlClient, metaTable: string) =>
	sql`CREATE TABLE IF NOT EXISTS ${sql(metaTable)} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`.withoutTransform.pipe(
		Effect.asVoid
	)

/** The recorded layout version, `None` when the store has no layout record yet. */
export const readLayoutVersion = (
	sql: SqlClient.SqlClient,
	metaTable: string
): Effect.Effect<Option.Option<number>, SqlError.SqlError> =>
	sql<{ value: string }>`SELECT value FROM ${sql(metaTable)} WHERE key = 'layout_version'`.withoutTransform.pipe(
		Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]?.value), Number))
	)

const upsert = (sql: SqlClient.SqlClient, metaTable: string, key: string, value: string) =>
	sql`
		INSERT INTO ${sql(metaTable)} (key, value) VALUES (${key}, ${value})
		ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
	`.withoutTransform

/**
 * Brings a store to the newest layout its plan knows: refuses a newer recorded
 * layout, then applies each step after the recorded one, each in a transaction
 * of its own under the plan's lock. Running it again applies nothing.
 */
export const runMigrations = (
	sql: SqlClient.SqlClient,
	plan: MigrationPlan
): Effect.Effect<MigrationRun, SqlError.SqlError | StoreLayoutTooNew> =>
	Effect.gen(function* () {
		assertNumbered(plan.steps)
		const known = knownLayoutVersion(plan.steps)
		const { metaTable, table } = plan
		const tooNew = (recorded: number) => new StoreLayoutTooNew({ table, recorded, known })

		yield* ensureMetaTable(sql, metaTable)
		const recorded = Option.getOrElse(yield* readLayoutVersion(sql, metaTable), () => 0)
		if (recorded > known) return yield* tooNew(recorded)

		const applied: Array<{ readonly id: number; readonly name: string }> = []
		for (const step of plan.steps) {
			if (step.id <= recorded) continue
			const ran = yield* Effect.gen(function* () {
				yield* plan.lock
				// Re-read under the lock: a concurrent start may have applied it meanwhile.
				const current = Option.getOrElse(yield* readLayoutVersion(sql, metaTable), () => 0)
				if (current > known) return yield* tooNew(current)
				if (current >= step.id) return false
				yield* Effect.logInfo(`eventstore migrate: table=${table} step ${step.id} ${step.name}`)
				yield* step.run
				yield* upsert(
					sql,
					metaTable,
					`migration:${step.id}`,
					JSON.stringify({ name: step.name, appliedAt: new Date().toISOString() })
				)
				yield* upsert(sql, metaTable, "layout_version", String(step.id))
				yield* upsert(sql, metaTable, "id_format_version", String(ID_FORMAT_VERSION))
				return true
			}).pipe(
				sql.withTransaction,
				Effect.withSpan("graph_eventstore.migrate.step", {
					attributes: { "db.table": table, "migration.id": step.id, "migration.name": step.name },
				})
			)
			if (ran) applied.push({ id: step.id, name: step.name })
		}
		return { applied, layout: { version: known, idFormat: ID_FORMAT_VERSION } }
	})
