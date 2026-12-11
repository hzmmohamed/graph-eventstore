/**
 * The store laws of V03 part 1 (`laws/StoreLaws.ts`) on every store of 0.1:
 * idempotence, order and missing parent, each over 200 generated histories of
 * the library fixture. Postgres runs with `GES_PG_URL` (skipped and listed
 * otherwise). A divergence a law finds is marked on its store with its bug id
 * (`docs/architecture/module-analysis.md` §2): the law runs as `it.fails`
 * there, so fixing the store turns it red until the marker comes off.
 *
 * Each law's run prints what it covered (B-17): how many histories and events,
 * how many orders exhaustively and how many sampled, how many non-extension
 * orders.
 */
import { describe, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import * as fc from "fast-check"

import { InMemoryStoreLayer } from "../GraphEventStoreClientMemory.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import * as History from "../laws/History.js"
import * as StoreLaws from "../laws/StoreLaws.js"
import { libraryRegistry } from "./conformance/libraryRegistry.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"

import type * as Orders from "../laws/Orders.js"
import type { KnownGap } from "./conformance/index.js"

/** Histories per law per store (the V03 "Done when"). */
const HISTORIES = 200

type Law = "idempotence" | "order" | "missingParent" | "missingParentInChain" | "idempotenceRefusedString"

interface LawConfig<R> {
	readonly name: string
	readonly layer: StoreLaws.StoreLayer<R>
	/** What the store Layer needs from outside, built once per law. */
	readonly outside: Layer.Layer<R, unknown>
	/** The most events per history. */
	readonly maxEvents: number
	readonly choose: Orders.ChooseOptions
	readonly missing: StoreLaws.MissingParentOptions
	/** Divergences the laws find on this store, by law. */
	readonly knownBugs: Partial<Record<Law, KnownGap>>
	readonly timeout: number
}

const runStoreLaws = <R>(config: LawConfig<R>): void => {
	const generated = History.accepted(libraryRegistry, { maxEvents: config.maxEvents }).arbitrary
	// Canonical form v1 refuses U+0000 and unpaired surrogates on every store
	// (ID02); until then the stores disagree on them (B41, the last law below),
	// so the laws run over histories without them.
	const histories = generated.filter((plan) => !StoreLaws.hasRefusedString(libraryRegistry, plan))
	const withRefusedString = generated.filter((plan) => StoreLaws.hasRefusedString(libraryRegistry, plan))
	// The missing-parent laws need a backlink to break: histories of roots only say nothing there.
	const withBacklink = histories.filter((plan) => plan.events.some((event) => Object.keys(event.parents).length > 0))

	const law = (
		which: Law,
		title: string,
		arbitrary: fc.Arbitrary<History.HistoryPlan>,
		run: (plan: History.HistoryPlan) => Effect.Effect<{ coverage?: Orders.Coverage; tried?: number }, StoreLaws.StoreLawViolation, R>
	) => {
		const bug = config.knownBugs[which]
		const test = bug === undefined ? it : it.fails
		test(
			bug === undefined ? title : `${title} (${bug})`,
			async () => {
				const runtime = ManagedRuntime.make(config.outside)
				const tally = StoreLaws.emptyTally()
				const started = Date.now()
				try {
					await fc.assert(
						fc.asyncProperty(arbitrary, async (plan) => {
							const { coverage, tried } = await runtime.runPromise(run(plan))
							StoreLaws.record(tally, plan, coverage, tried)
						}),
						// A marked law is expected to fail: no need to shrink it.
						{ numRuns: HISTORIES, endOnFailure: bug !== undefined }
					)
				} finally {
					await runtime.dispose()
				}
				console.log(
					`${StoreLaws.describeTally(`${config.name}, ${which}`, tally, config.choose)}\n  ${((Date.now() - started) / 1000).toFixed(1)} s`
				)
			},
			config.timeout
		)
	}

	law("idempotence", "appending a history twice changes nothing", histories, (plan) =>
		StoreLaws.idempotence(libraryRegistry, config.layer, plan).pipe(Effect.as({}))
	)
	law("order", "every linear extension stores the same events, ids and closures", histories, (plan) =>
		StoreLaws.order(libraryRegistry, config.layer, plan, config.choose).pipe(Effect.map((coverage) => ({ coverage })))
	)
	law("missingParent", "a non-extension order, one event per append, fails with MissingCausalParent at the first orphan and stores nothing of it", withBacklink, (plan) =>
		StoreLaws.missingParent(libraryRegistry, config.layer, plan, { ...config.missing, delivery: "events" }).pipe(
			Effect.map((tried) => ({ tried }))
		)
	)
	law("missingParentInChain", "a non-extension order as one chain fails with MissingCausalParent and stores nothing", withBacklink, (plan) =>
		StoreLaws.missingParent(libraryRegistry, config.layer, plan, { ...config.missing, delivery: "chain" }).pipe(
			Effect.map((tried) => ({ tried }))
		)
	)
	law("idempotenceRefusedString", "appending a history with U+0000 or an unpaired surrogate in a payload twice changes nothing", withRefusedString, (plan) =>
		StoreLaws.idempotence(libraryRegistry, config.layer, plan).pipe(Effect.as({}))
	)
}

/**
 * Bounds per history: every order up to 5 events, else 4 sampled orders and
 * the 3 adversarial ones; 3 non-extension orders. Plans hold up to 10 events.
 * Postgres builds a store per order (a table emptied per build), so it runs
 * smaller histories and fewer orders, to keep each law under a minute.
 */
const CHOOSE: Orders.ChooseOptions = { exhaustiveUpTo: 5, samples: 4, seed: 53 }
const MISSING: StoreLaws.MissingParentOptions = { orders: 3, seed: 53 }
const PG_CHOOSE: Orders.ChooseOptions = { exhaustiveUpTo: 4, samples: 3, seed: 53 }

describe("store laws: memory (V03)", () => {
	runStoreLaws({
		name: "memory",
		layer: (registry) => InMemoryStoreLayer(registry),
		outside: Layer.empty,
		maxEvents: 10,
		choose: CHOOSE,
		missing: MISSING,
		knownBugs: { missingParentInChain: "B40" },
		timeout: 120_000,
	})
})

describe("store laws: SQLite (V03)", () => {
	runStoreLaws({
		name: "SQLite",
		layer: (registry) => SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" }))),
		outside: Layer.empty,
		maxEvents: 10,
		choose: CHOOSE,
		missing: MISSING,
		knownBugs: { missingParentInChain: "B40" },
		timeout: 120_000,
	})
})

describePg("store laws: Postgres (V03)", () => {
	const tableName = "store_law_events"
	runStoreLaws({
		name: "Postgres",
		layer: (registry) =>
			PostgresStoreLayer(registry, { tableName }).pipe(
				Layer.tap((context) =>
					Effect.gen(function* () {
						const sql = yield* SqlClient.SqlClient
						yield* sql`DELETE FROM ${sql(`${tableName}_sync_status`)}`
						yield* sql`DELETE FROM ${sql(tableName)}`
					}).pipe(Effect.provide(context), Effect.orDie)
				)
			),
		outside: TestSqlLayer,
		maxEvents: 8,
		choose: PG_CHOOSE,
		missing: MISSING,
		knownBugs: { missingParentInChain: "B40", idempotenceRefusedString: "B41" },
		timeout: 300_000,
	})
})
