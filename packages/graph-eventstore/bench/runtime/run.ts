#!/usr/bin/env node
/**
 * Runtime benchmarks (PF01): append, query, start-up and bundle size on the
 * memory, SQLite and Postgres stores. `docs/architecture/operations.md` §4
 * lists what is measured; `RESULTS.md` (next to this file) has the numbers.
 *
 *   pnpm build && pnpm bench:runtime             every scenario; Postgres when GES_PG_URL is set
 *   node bench/runtime/run.ts --only append --stores memory --runs 1
 *   node bench/runtime/run.ts --out run.json     also write the run as JSON (for compare.ts and record.ts)
 *
 * Options: `--stores memory,sqlite,postgres`, `--only append,query,startup,bundle`, `--runs N`
 * (default 3: each number is the median of N runs), `--query-sizes 1000,10000`,
 * `--startup-sizes 10000,100000`. Plain Node (>= 22.18 strips the types); it
 * imports the built package, so run `pnpm build` first.
 */
import { writeFileSync } from "node:fs"
import { cpus, platform, release, totalmem } from "node:os"
import { parseArgs } from "node:util"

import { Context, Effect, Stream } from "effect"
import type { Layer } from "effect"

import { EventStore, Filter, Sequenced, makeLineageEventFilter } from "graph-eventstore"
import pg from "pg"

import { measureBundles } from "./bundle.ts"
import { type AnyChain, appendChain, expectedRows, libraryChain, type QueryKind, queries, registry, runQuery, seed, type Seeded } from "./fixture.ts"
import type { Run } from "./runs.ts"
import { median, percentile, round3 } from "./stats.ts"
import { freshPlace, type Place, type StoreName, storeLayer, storeNames } from "./stores.ts"

const { values: args } = parseArgs({
	options: {
		stores: { type: "string" },
		only: { type: "string" },
		runs: { type: "string", default: "3" },
		out: { type: "string" },
		"query-sizes": { type: "string", default: "1000,10000" },
		"startup-sizes": { type: "string", default: "10000,100000" },
	},
})

const pgUrl = process.env["GES_PG_URL"] || undefined
const stores = (args.stores?.split(",") ?? storeNames.filter((s) => s !== "postgres" || pgUrl !== undefined)) as Array<StoreName>
const scenarios = args.only?.split(",") ?? ["append", "query", "startup", "bundle"]
const runs = Number(args.runs)

for (const s of stores) if (!storeNames.includes(s)) throw new Error(`unknown store ${s}`)
if (stores.includes("postgres") && pgUrl === undefined) throw new Error("--stores postgres needs GES_PG_URL")

/**
 * The memory store's inbound sync port, found by its key: the sync ports are in
 * no published entry (DR-15, T43), but the memory store still provides them,
 * and start-up loads a snapshot through `insertReplicatedEvent`.
 */
class SyncInbox extends Context.Service<
	SyncInbox,
	{ readonly insertReplicatedEvent: (event: unknown) => Effect.Effect<void, unknown> }
>()("SyncInbox") {}

const metrics: Record<string, number> = {}
const record = (key: string, value: number) => {
	metrics[key] = round3(value)
	console.log(`  ${key.padEnd(52)} ${metrics[key]}`)
}

// `any`: the store layers differ in their error types
type AnyLayer = Layer.Layer<EventStore | Sequenced, any, never>

/** Runs `program` against a new store instance over `place`. */
const onStore = <A>(place: Place, program: Effect.Effect<A, unknown, EventStore | Sequenced | SyncInbox>): Promise<A> =>
	Effect.runPromise(program.pipe(Effect.provide(storeLayer(place) as AnyLayer)) as Effect.Effect<A>)

const now = () => Effect.sync(() => performance.now())

/** A new place, used by `f`, then removed. */
const withPlace = async <A>(store: StoreName, f: (place: Place) => Promise<A>): Promise<A> => {
	const place = await freshPlace(store, pgUrl)
	try {
		return await f(place)
	} finally {
		await place.dispose()
	}
}

// ---------------------------------------------------------------------------
// Append: one event (latency), chains of 10 and 100 (throughput)
// ---------------------------------------------------------------------------

const appendSamples = (size: number, count: number, warmup: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const times: Array<number> = []
		for (let i = 0; i < warmup + count; i++) {
			const chain: AnyChain = libraryChain(size)
			const t0 = yield* now()
			yield* appendChain(chain)
			const t1 = yield* now()
			if (i >= warmup) times.push(t1 - t0)
		}
		return times
	})

const appendScenario = async (store: StoreName) => {
	const p50: Array<number> = []
	const p99: Array<number> = []
	const chain10: Array<number> = []
	const chain100: Array<number> = []
	for (let r = 0; r < runs; r++) {
		await withPlace(store, async (place) => {
			const times = await onStore(place, appendSamples(1, 500, 20))
			p50.push(percentile(times, 0.5))
			p99.push(percentile(times, 0.99))
		})
		await withPlace(store, async (place) => {
			const times = await onStore(place, appendSamples(10, 100, 5))
			chain10.push((10 * times.length) / (times.reduce((a, b) => a + b, 0) / 1000))
		})
		await withPlace(store, async (place) => {
			const times = await onStore(place, appendSamples(100, 30, 3))
			chain100.push((100 * times.length) / (times.reduce((a, b) => a + b, 0) / 1000))
		})
	}
	record(`${store}.append.single.p50_ms`, median(p50))
	record(`${store}.append.single.p99_ms`, median(p99))
	record(`${store}.append.chain10.events_per_s`, median(chain10))
	record(`${store}.append.chain100.events_per_s`, median(chain100))
}

// ---------------------------------------------------------------------------
// Query: by tag, by lineage (OpenLoans-shaped), with a payload predicate;
// cold (the first query of a new store instance) and warm (median of 20 after it)
// ---------------------------------------------------------------------------

const timeQuery = (kind: QueryKind, seeded: Seeded, warmCount: number) =>
	Effect.gen(function* () {
		const t0 = yield* now()
		const rows = yield* runQuery(kind, seeded)
		const cold = (yield* now()) - t0
		if (rows !== expectedRows(kind, seeded))
			return yield* Effect.die(new Error(`${kind} query returned ${rows} rows, expected ${expectedRows(kind, seeded)}`))
		const warm: Array<number> = []
		for (let i = 0; i < warmCount; i++) {
			const t = yield* now()
			yield* runQuery(kind, seeded)
			warm.push((yield* now()) - t)
		}
		return { cold, warm: median(warm) }
	})

const queryKinds = Object.keys(queries) as Array<QueryKind>

const queryScenario = async (store: StoreName, n: number) => {
	const cold: Record<string, Array<number>> = {}
	const warm: Record<string, Array<number>> = {}
	const push = (kind: string, c: number, w: number) => {
		;(cold[kind] ??= []).push(c)
		;(warm[kind] ??= []).push(w)
	}
	await withPlace(store, async (place) => {
		if (store === "memory") {
			// Nothing persists, so every run seeds a new instance; its first query is the cold one.
			for (let r = 0; r < runs; r++) {
				await onStore(
					place,
					Effect.gen(function* () {
						const seeded = yield* seed(n)
						for (const kind of queryKinds) {
							const t = yield* timeQuery(kind, seeded, 20)
							push(kind, t.cold, t.warm)
						}
					})
				)
			}
			return
		}
		const seeded = await onStore(place, seed(n))
		for (let r = 0; r < runs; r++)
			for (const kind of queryKinds) {
				const t = await onStore(place, timeQuery(kind, seeded, 20))
				push(kind, t.cold, t.warm)
			}
	})
	for (const kind of queryKinds) {
		record(`${store}.query.${kind}.cold.n${n}_ms`, median(cold[kind]!))
		record(`${store}.query.${kind}.warm.n${n}_ms`, median(warm[kind]!))
	}
}

// ---------------------------------------------------------------------------
// Start-up: a new store instance over N events, to its first read
// ---------------------------------------------------------------------------

/** The first read: the latest sequence number, then the lineage query. */
const firstRead = (seeded: Seeded) =>
	Effect.gen(function* () {
		const sequenced = yield* Sequenced
		yield* sequenced.head.current
		return yield* runQuery("lineage", seeded)
	})

const allTags = (["BookAdded", "MemberRegistered", "BookLoaned", "BookReturned"] as const).map((tag) =>
	makeLineageEventFilter(registry, tag)
)

/** The memory store's snapshot: every event, encoded, in sequence order. */
const snapshot = Effect.gen(function* () {
	const store = yield* EventStore
	const rows = yield* Stream.runCollect(yield* store.query(Filter.or(...allTags), { decode: false }))
	return [...rows]
		.sort((a, b) => a.sequenceNumber - b.sequenceNumber)
		.map((e) => ({
			id: e.id,
			tag: e.tag,
			payload: e.encodedPayload,
			occurredAt: e.occurredAt,
			persistedAt: e.persistedAt,
			backlinks: e.encodedBacklinks,
		}))
})

const startupScenario = async (store: StoreName, n: number) => {
	const times: Array<number> = []
	await withPlace(store, async (place) => {
		if (store === "memory") {
			// Nothing persists: start-up is loading a snapshot of N events into a new instance.
			const { seeded, events } = await onStore(
				place,
				Effect.gen(function* () {
					const seeded = yield* seed(n)
					return { seeded, events: yield* snapshot }
				})
			)
			for (let r = 0; r < runs; r++) {
				const t0 = performance.now()
				await onStore(
					place,
					Effect.gen(function* () {
						const inbox = yield* SyncInbox
						for (const e of events) yield* inbox.insertReplicatedEvent(e)
						yield* firstRead(seeded)
					})
				)
				times.push(performance.now() - t0)
			}
			return
		}
		const seeded = await onStore(place, seed(n))
		for (let r = 0; r < runs; r++) {
			const t0 = performance.now()
			const t1 = await onStore(place, firstRead(seeded).pipe(Effect.andThen(now())))
			times.push(t1 - t0)
		}
	})
	record(`${store}.startup.n${n}_ms`, median(times))
}

// ---------------------------------------------------------------------------

const machine = async (): Promise<Record<string, string>> => {
	const cpu = cpus()
	const m: Record<string, string> = {
		cpu: `${cpu[0]?.model ?? "unknown"} (${cpu.length} threads)`,
		memory: `${Math.round(totalmem() / 2 ** 30)} GiB`,
		os: `${platform()} ${release()}`,
		node: process.version,
	}
	if (pgUrl !== undefined && stores.includes("postgres")) {
		const client = new pg.Client({ connectionString: pgUrl })
		await client.connect()
		const { rows } = await client.query<{ server_version: string }>("SHOW server_version")
		await client.end()
		m["postgres"] = `${rows[0]?.server_version ?? "?"} (GES_PG_URL host ${new URL(pgUrl).hostname})`
	}
	return m
}

const main = async () => {
	console.log(`stores: ${stores.join(", ")} · scenarios: ${scenarios.join(", ")} · runs: ${runs}`)
	for (const store of stores) {
		if (scenarios.includes("append")) {
			console.log(`${store}: append`)
			await appendScenario(store)
		}
		if (scenarios.includes("query"))
			for (const n of args["query-sizes"].split(",").map(Number)) {
				console.log(`${store}: query at ${n} source events`)
				await queryScenario(store, n)
			}
		if (scenarios.includes("startup"))
			for (const n of args["startup-sizes"].split(",").map(Number)) {
				console.log(`${store}: start-up with ${n} events`)
				await startupScenario(store, n)
			}
	}
	if (scenarios.includes("bundle")) {
		console.log("bundle")
		for (const [k, v] of Object.entries(await measureBundles())) record(k, v)
	}

	const run: Run = { recordedAt: new Date().toISOString(), machine: await machine(), runs, metrics }
	if (args.out !== undefined) {
		writeFileSync(args.out, `${JSON.stringify(run, null, "\t")}\n`)
		console.log(`wrote ${args.out}`)
	}
}

await main()
