/**
 * The SQLite event store: one instance built from its parts (config, schema
 * migration, caches, reads, writes and append, sync columns, subscriptions,
 * contexts). The layer that provides it is in `Layers.ts`.
 */
import * as SqlClient from "effect/sql/SqlClient"
import { Effect } from "effect"
import { seqPositionFor } from "../Position.js"
import { ensureMetaTable, ID_FORMAT_VERSION, runMigrations, StoreLayoutTooNew } from "../Migrations.js"
import { EventStore, queryOf } from "../EventStore.js"
import { makeSqliteFilterCompiler } from "./FilterSql.js"
import type { SealedEventRegistry } from "../EventRegistry.js"
import type { StoreInstance } from "../StoreCapabilities.js"
import type * as SqlError from "effect/sql/SqlError"
import type { Context } from "effect"
import type { SqliteStoreOptions } from "./Options.js"
import { makeConfig } from "./Config.js"
import { makeMigrations } from "./Schema.js"
import { makeCaches } from "./Caches.js"
import { makeReads } from "./Read.js"
import { makeAppend, makeWrites } from "./Append.js"
import { makeSyncColumns } from "./SyncColumns.js"
import { makeSubscribe } from "./Subscribe.js"
import { makeCaptureContext } from "./CaptureContext.js"

export const make = <Reg extends SealedEventRegistry>(
	eventRegistry: Reg,
	options?: SqliteStoreOptions
): Effect.Effect<
	StoreInstance,
	SqlError.SqlError | StoreLayoutTooNew,
	SqlClient.SqlClient
> =>
	Effect.withSpan("graph_eventstore.sqlite.client.make", { root: true })(
		Effect.gen(function* () {
			const config = yield* makeConfig(eventRegistry, options)
			const { sql, table } = config
			const { schemaMetaTable, migrationSteps, knownLayout } = makeMigrations(config)

			yield* ensureMetaTable(sql, schemaMetaTable).pipe(
				Effect.withSpan("graph_eventstore.sqlite.init.create_schema_meta_table", {
					attributes: { "db.table": schemaMetaTable },
				})
			)

			yield* sql`INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`
			const instanceId =
				yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.pipe(
					Effect.map((rows) => String(rows[0]?.value))
				)
			/** A stored event's position in this store instance. */
			const eventPosition = seqPositionFor(instanceId)

			// SQLite's transactions begin IMMEDIATE: a step's transaction is its lock.
			yield* runMigrations(sql, {
				table,
				metaTable: schemaMetaTable,
				steps: migrationSteps,
				lock: Effect.void,
			}).pipe(
				Effect.withSpan("graph_eventstore.sqlite.init.migrate_schema", {
					attributes: { "db.table": table, "db.layout_version": knownLayout },
				})
			)

			/** Reads, counts and the conflict check build their WHERE clause here (T23). */
			const { compileFilter } = makeSqliteFilterCompiler(eventRegistry)

			const { cache, migrator, transactionMigrator, commutativityReader } = yield* makeCaches(config, { eventPosition })
			const reads = makeReads(config, { instanceId, eventPosition, schemaMetaTable, compileFilter, cache, migrator })
			const writes = makeWrites(config, { schemaMetaTable, latestSequenceNumber: reads.latestSequenceNumber })
			const sync = makeSyncColumns(config, { writes, cache })
			const append = makeAppend(config, {
				instanceId,
				writes,
				checkConflicts: reads.checkConflicts,
				commutativityReader,
				transactionMigrator,
				latestSequenceNumber: reads.latestSequenceNumber,
			})
			const { subscribe, head } = makeSubscribe(config, {
				instanceId,
				eventPosition,
				migrator,
				latestSequenceNumber: reads.latestSequenceNumber,
			})
			const { captureContext } = makeCaptureContext(config, {
				instanceId,
				latestSequenceNumber: reads.latestSequenceNumber,
				queryDecoded: reads.queryDecoded,
			})

			return {
				registry: eventRegistry,
				layout: { version: knownLayout, idFormat: ID_FORMAT_VERSION },
				replicateFromRemote: sync.replicateFromRemote,
				insertReplicatedEvent: sync.insertReplicatedEvent,
				recordSyncOutcome: (eventIds) => sync.markEventsSynced(eventIds),
				syncProgress: sync.syncProgress,
				deleteEvents: sync.deleteEvents,
				getPendingChains: sync.getPendingChains,
				append,
				// Each read fails with `PositionFromAnotherInstance` only in its position form.
				query: queryOf(reads.queryDecoded, reads.queryEncoded),
				count: reads.countMatching as Context.Service.Shape<typeof EventStore>["count"],
				subscribe,
				getById: reads.getById,
				captureContext,
				head,
			}
		})
	)
