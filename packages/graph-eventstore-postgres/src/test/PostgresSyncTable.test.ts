/**
 * T07 (B7): the Postgres store's sync side table is opt-in. By default a store
 * keeps no `<table>_sync_status` table and writes no row per append; with
 * `trackPending: true` it keeps the outbound queue, and a second boot leaves
 * the pending set as it was (no legacy-column re-queue).
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Option } from "effect"
import { SqlClient } from "effect/sql"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventStore } from "../../../graph-eventstore/src/EventStore.js"
import { PostgresStoreLayer } from "../Layers.js"
import { postgresStoreSchema } from "../Schema.js"
import { layoutRegistry } from "../../../graph-eventstore/src/test/layoutContract.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import { SyncQueue, SyncStatus } from "../../../graph-eventstore/src/SyncPorts.js"

import type { PostgresStoreOptions } from "../Options.js"

const dropStore = (table: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql.unsafe(
			`DROP TABLE IF EXISTS "${table}", "${table}_sync_status", "${table}_backlink_migrations", "${table}_schema_meta" CASCADE`
		)
	)

/** Builds a store on `table` in the current scope: its core, and the sync ports its layer provides. */
const openStore = (table: string, options: Omit<PostgresStoreOptions, "tableName"> = {}) =>
	Layer.build(PostgresStoreLayer(layoutRegistry, { tableName: table, ...options })).pipe(
		Effect.map((context) => ({
			...Context.get(context, EventStore),
			queue: Context.getOption(context, SyncQueue),
			status: Context.getOption(context, SyncStatus),
		}))
	)

type OpenStore = Effect.Success<ReturnType<typeof openStore>>

/** Appends `count` distinct events, `perChain` to a chain. */
const appendThings = (
	store: Context.Service.Shape<typeof EventStore>,
	prefix: string,
	count: number,
	perChain = 100
) =>
	Effect.forEach(
		Array.from({ length: Math.ceil(count / perChain) }, (_, c) => c),
		(c) => {
			let chain = DraftEventChain.create(layoutRegistry)
			for (let i = c * perChain; i < Math.min(count, (c + 1) * perChain); i++) {
				chain = chain.add(`t${i}`, { tag: "Thing", payload: { name: `${prefix}-${i}` }, backlinks: {} })
			}
			return store.append(chain)
		},
		{ discard: true }
	)

const tableExists = (name: string) =>
	Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ present: boolean }>`SELECT to_regclass(quote_ident(${name})) IS NOT NULL AS present`.pipe(
			Effect.map((rows) => rows[0]!.present)
		)
	)

/** The store's queue: its layer provides one only with `trackPending`. */
const queueOf = (store: OpenStore) => Option.getOrThrow(store.queue)

const pendingIds = (store: OpenStore) =>
	Effect.map(queueOf(store).getPendingChains("device"), (chains) =>
		chains.flatMap((chain) => chain.events.map((e) => e.id as string)).sort()
	)

describe("postgresStoreSchema: the sync side table (T07)", () => {
	it("lists no sync table by default, and lists it with trackPending", () => {
		const plain = postgresStoreSchema({ tableName: "a_events" })
		const tracked = postgresStoreSchema({ tableName: "a_events", trackPending: true })
		expect(plain.syncTable).toBe(false)
		expect(tracked.syncTable).toBe(true)
		expect(plain.objects.map((o) => o.name)).not.toContain("a_events_sync_status")
		expect(tracked.objects).toContainEqual({ kind: "table", name: "a_events_sync_status" })
		expect(tracked.objects).toContainEqual({
			kind: "index",
			name: "a_events_sync_status_pkey",
			on: "a_events_sync_status",
		})
		expect(tracked.ddlHash).not.toBe(plain.ddlHash)
	})
})

describePg("Postgres sync side table is opt-in (T07)", () => {
	it.layer(TestSqlLayer)((it) => {
		it.effect(
			"with the default options, 1,000 appends leave no sync table and no queue, and every event counts as received",
			() =>
				Effect.gen(function* () {
					const table = "t07_default_events"
					yield* dropStore(table)
					const store = yield* openStore(table)
					yield* appendThings(store, "default", 1_000)

					expect(yield* tableExists(`${table}_sync_status`)).toBe(false)
					expect(Option.isNone(store.queue)).toBe(true)
					const stats = yield* Option.getOrThrow(store.status).syncProgress()
					expect(stats).toEqual([
						{ tag: "Thing", uploaded: 0, pending: 0, blocked: 0, received: 1_000, localOnly: 0 },
					])
				}).pipe(Effect.scoped),
			120_000
		)

		it.effect("with trackPending, a second boot does not change the pending set", () =>
			Effect.gen(function* () {
				const table = "t07_reboot_events"
				const sql = yield* SqlClient.SqlClient
				yield* dropStore(table)
				const first = yield* Effect.scoped(
					Effect.gen(function* () {
						const store = yield* openStore(table, { trackPending: true })
						yield* appendThings(store, "reboot", 4)
						expect(yield* tableExists(`${table}_sync_status`)).toBe(true)
						const all = yield* pendingIds(store)
						expect(all).toHaveLength(4)
						yield* queueOf(store).recordSyncOutcome(all.slice(0, 2), { _tag: "Synced" })
						return yield* pendingIds(store)
					})
				)
				expect(first).toHaveLength(2)

				// The columns of a store from before the sidecar: the build before
				// T07 re-queued every event they mark unsynced on each boot.
				yield* sql.unsafe(
					`ALTER TABLE "${table}" ADD COLUMN is_replicated BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN is_synced BOOLEAN NOT NULL DEFAULT FALSE`
				)
				for (let boot = 0; boot < 2; boot++) {
					const again = yield* Effect.scoped(
						Effect.flatMap(openStore(table, { trackPending: true }), pendingIds)
					)
					expect(again).toEqual(first)
				}
			})
		)
	})
})
