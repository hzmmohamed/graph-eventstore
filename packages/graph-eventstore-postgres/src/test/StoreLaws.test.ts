/**
 * The store laws of V03 (`laws/StoreLaws.ts`) on every store of 0.1:
 * idempotence, order and missing parent (part 1); filter algebra, agreement
 * with `filterMatcher` (the SQL compilers), conformance with the memory store
 * and convergence through `insertReplicatedEvent` (part 2); positions and
 * registry evolution (part 3), each over 200
 * generated histories of the library fixture. Postgres runs with `GES_PG_URL` (skipped and listed
 * otherwise). A divergence a law finds is marked on its store with its bug id
 * (`docs/architecture/module-analysis.md` §2): the law runs as `it.fails`
 * there, so fixing the store turns it red until the marker comes off.
 *
 * Each law's run prints what it covered (B-17): how many histories and events,
 * how many orders exhaustively and how many sampled, how many non-extension
 * orders, how many filter expressions and identities, how many replica pairs.
 */
import { describe, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer, ManagedRuntime } from "effect"
import { SqlClient } from "effect/sql"
import * as fc from "fast-check"

import { InMemoryStoreLayer } from "../../../graph-eventstore/src/EventStoreMemory.js"
import { PostgresStoreLayer } from "../Layers.js"
import { SqliteStoreLayerWith } from "graph-eventstore-sqlite"
import * as History from "../../../graph-eventstore/src/laws/History.js"
import * as StoreLaws from "../../../graph-eventstore/src/laws/StoreLaws.js"
import { libraryRegistry } from "../../../graph-eventstore/src/test/conformance/libraryRegistry.js"
import { describePg, TestSqlLayer } from "./postgresFixtures.js"
import * as Evolution from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"

import type * as Orders from "../../../graph-eventstore/src/laws/Orders.js"
import type { KnownGap } from "../../../graph-eventstore/src/test/conformance/index.js"

/** Histories per law per store (the V03 "Done when"). */
const HISTORIES = 200

/**
 * The evolution law's registry revisions: n, and n+1 adding backlinks to
 * `TripObserved` (derived at read time) and deprecating `OldThing`.
 */
const evolution = { before: Evolution.base.seal(), after: Evolution.registry }

type Law =
	| "idempotence"
	| "order"
	| "missingParent"
	| "missingParentInChain"
	| "filterAlgebra"
	| "filterAgreement"
	| "conformance"
	| "convergence"
	| "positions"
	| "evolution"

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
	const histories = History.accepted(libraryRegistry, { maxEvents: config.maxEvents }).arbitrary
	// The missing-parent laws need a backlink to break: histories of roots only say nothing there.
	const withBacklink = histories.filter((plan) => plan.events.some((event) => Object.keys(event.parents).length > 0))

	const law = (
		which: Law,
		title: string,
		arbitrary: fc.Arbitrary<History.HistoryPlan>,
		run: (
			plan: History.HistoryPlan,
			seed: number
		) => Effect.Effect<
			{
				coverage?: Orders.Coverage
				tried?: number
				filters?: StoreLaws.FilterCoverage
				converged?: boolean
				positions?: StoreLaws.PositionCoverage
				evolution?: StoreLaws.EvolutionCoverage
			},
			StoreLaws.StoreLawViolation,
			R
		>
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
						fc.asyncProperty(arbitrary, fc.nat(), async (plan, seed) => {
							const { coverage, tried, ...more } = await runtime.runPromise(run(plan, seed))
							StoreLaws.record(tally, plan, coverage, tried, more)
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
	const filterLaw = (which: "filterAlgebra" | "filterAgreement" | "conformance", check: StoreLaws.FilterCheck, title: string) =>
		law(which, title, histories, (plan, seed) =>
			StoreLaws.filters(libraryRegistry, config.layer, plan, check, { seed }).pipe(Effect.map((filters) => ({ filters })))
		)
	filterLaw("filterAlgebra", "algebra", "or and and are commutative, associative and idempotent on the store")
	filterLaw("filterAgreement", "agreement", "reads, counts and subscriptions select exactly what filterMatcher selects")
	filterLaw("conformance", "conformance", "reads, counts and subscriptions equal the memory store's")
	law("convergence", "two replicas exchanging halves through insertReplicatedEvent, in any legal order, hold the same events", histories, (plan, seed) =>
		StoreLaws.convergence(libraryRegistry, config.layer, plan, { seed }).pipe(Effect.as({ converged: true }))
	)
	law("positions", "a subscription resumed from any position has no gap and no repeat", histories, (plan, seed) =>
		StoreLaws.positions(libraryRegistry, config.layer, plan, { seed }).pipe(Effect.map((positions) => ({ positions })))
	)
	const evolving = History.accepted(evolution.before, { maxEvents: config.maxEvents }).arbitrary
	law("evolution", "a history written under revision n reads under n+1, payloads decoding and migrated backlinks inside the closure", evolving, (plan) =>
		StoreLaws.evolution(evolution.before, evolution.after, config.layer, plan).pipe(Effect.map((evolution) => ({ evolution })))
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
		knownBugs: { missingParentInChain: "B42" },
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
		knownBugs: { missingParentInChain: "B42" },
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
						yield* sql`DELETE FROM ${sql(tableName)}`
					}).pipe(Effect.provide(context), Effect.orDie)
				)
			),
		outside: TestSqlLayer,
		maxEvents: 8,
		choose: PG_CHOOSE,
		missing: MISSING,
		knownBugs: { missingParentInChain: "B42" },
		timeout: 300_000,
	})
})
