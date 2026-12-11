import { SqlClient, Statement } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Result, Layer, Schema as S, SchemaTransformation, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore, UndecodableEvent } from "../GraphEventStoreClient.js"
import {
	payloadFieldIndexOf,
	PostgresReaderLayer,
	PostgresStoreLayer,
	PostgresWriterLayer,
	tagLineageIndexOf,
} from "../GraphEventStoreClientPostgres.js"
import { tagLineageCondition } from "../PostgresFilterSql.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"
import { describePg, MainTestLayer, pgLayer, TestSqlLayer, truncate } from "./postgresFixtures.js"
import {
	describeUnionCommutativityContract,
	postgresCapabilities,
	runConformance,
} from "./conformance/index.js"

import type {
	ConformanceLayerFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "./conformance/index.js"


/** A Postgres store on its own table, emptied every time the layer builds. */
const postgresTestLayer =
	(tableName: string, sqlLayer: typeof TestSqlLayer = TestSqlLayer): ConformanceLayerFactory =>
	(registry, localOnly = {}) => {
		// Bound before returning: a contextually typed return narrows the tap's
		// context to EventStore, and SqlClient then looks unprovided.
		const layer = PostgresStoreLayer(registry, { tableName, ...localOnly }).pipe(
			Layer.provideMerge(sqlLayer),
			Layer.tap((context) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					yield* sql`DELETE FROM ${sql(`${tableName}_sync_status`)}`
					yield* sql`DELETE FROM ${sql(tableName)}`
				}).pipe(Effect.provide(context), Effect.orDie)
			)
		)
		return layer
	}

/**
 * The standalone reader and writer layers on one table and one pool, each its
 * own store instance; built one after the other (each runs the table's DDL),
 * then the table is emptied.
 */
const postgresViews =
	(tableName: string): ConformanceViewsFactory =>
	(registry) => {
		const layer = PostgresWriterLayer(registry, { tableName }).pipe(
			Layer.provideMerge(PostgresReaderLayer(registry, { tableName })),
			Layer.provideMerge(TestSqlLayer),
			Layer.tap((context) =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					yield* sql`DELETE FROM ${sql(`${tableName}_sync_status`)}`
					yield* sql`DELETE FROM ${sql(tableName)}`
				}).pipe(Effect.provide(context), Effect.orDie)
			)
		)
		return layer
	}

describePg("PostgresGraphEventStore Integration Tests", () => {
	// Use it.layer to automatically inject the store service
	it.layer(MainTestLayer)("test layer", (it) =>
		it.effect("should persist and query lineage using Postgres JSONB", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore

				// Create chain with Organization and Project
				const chain = DraftEventChain.create(stressRegistry)
					.add("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
					.add("project", (ctx) => ({
						tag: "Project",
						payload: {},
						backlinks: { org: ctx.refs.org },
					}))

				const result = yield* store.append(chain)
				const orgId = result.namedIds.org

				const filter = makeLineageEventFilter(stressRegistry, "Project", {
					tracesTo: { Organization: [orgId] },
				})
				const stream = yield* store.queryStream(filter)
				const results = yield* stream.pipe(Stream.runCollect)
				expect(results.length).toBe(1)
			})
		)
	)
})

/**
 * Counts the statements run under it: the transformer sees every execution
 * (`execute`, `raw`, `stream`), so a statement run twice is counted twice.
 */
const countingStatements = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const executed: Array<string> = []
		const result = yield* effect.pipe(
			Effect.provideService(Statement.CurrentTransformer, (statement) =>
				Effect.sync(() => {
					executed.push(statement.compile()[0])
					return statement
				})
			)
		)
		return { result, executed }
	})

describePg("reads run their statement once (T05)", () => {
	it.layer(MainTestLayer)((it) =>
		it.effect("queryStream and queryCount execute one statement each", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore
				yield* store.append(
					DraftEventChain.create(stressRegistry)
						.add("org", { tag: "Organization", payload: {}, backlinks: {} })
						.add("project", (ctx) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: ctx.refs.org },
						}))
				)
				const filter = makeLineageEventFilter(stressRegistry, "Project", { tracesTo: {} })

				const streamed = yield* countingStatements(
					Effect.flatMap(store.queryStream(filter), Stream.runCollect)
				)
				expect(streamed.result.length).toBe(1)
				expect(streamed.executed).toHaveLength(1)

				const counted = yield* countingStatements(store.queryCount(filter))
				expect(counted.result).toBe(1)
				expect(counted.executed).toHaveLength(1)
			})
		)
	)
})

describePg("PostgresGraphEventStore Performance", () => {
	it.layer(MainTestLayer)((it) =>
		it.skip("should handle 1,000 concurrent 5-level chains (High Pressure Write)", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore
				const TOTAL_CHAINS = 1000
				const CONCURRENCY = 20 // Matches typical DB pool size

				const createChain = Effect.gen(function* () {
					const chain = DraftEventChain.create(stressRegistry)
						.add("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
						})
						.add("project", (ctx) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: ctx.refs.org },
						}))
						.add("trip", (ctx) => ({
							tag: "Trip",
							payload: {},
							backlinks: { project: ctx.refs.project },
						}))
						.add("survey", (ctx) => ({
							tag: "Survey",
							payload: {},
							backlinks: { trip: ctx.refs.trip },
						}))
						.add("validation", (ctx) => ({
							tag: "Validation",
							payload: {},
							backlinks: { survey: ctx.refs.survey },
						}))

					return yield* store.append(chain)
				})

				console.time(`Postgres: Append ${TOTAL_CHAINS} chains`)
				yield* Effect.replicateEffect(createChain, TOTAL_CHAINS, {
					concurrency: CONCURRENCY,
				})
				console.timeEnd(`Postgres: Append ${TOTAL_CHAINS} chains`)

				// Verify final count
				const filter = makeLineageEventFilter(stressRegistry, "Validation", {
					tracesTo: {},
				})
				const stream = yield* store.queryStream(filter)
				const allValidations = yield* stream.pipe(Stream.runCollect)
				expect(allValidations.length).toBe(TOTAL_CHAINS)
			}))
	)
})

describePg("Graph Polymorphism", () => {
	it.layer(MainTestLayer)((it) =>
		it.effect("should traverse through a polymorphic ghost to a grandparent", () =>
			Effect.gen(function* () {
				const store = yield* EventStore

				// Create chain with Organization -> Post -> Comment
				const chain = DraftEventChain.create(stressRegistry)
					.add("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
					.add("post", (ctx) => ({
						tag: "Post",
						payload: { title: "Polymorphism in Effect" },
						backlinks: { org: ctx.refs.org },
					}))
					.add("comment", (ctx) => ({
						tag: "Comment",
						payload: { text: "Great architecture!" },
						backlinks: { parent: ctx.refs.post },
					}))

				const result = yield* store.append(chain)
				const orgId = result.namedIds.org
				const commentId = result.namedIds.comment

				// --- TRAVERSAL ---

				// Retrieve the leaf node (Comment)
				const commentNode = yield* store.getById(commentId)

				// Access the polymorphic path: Comment -> Ghost(Post|Video) -> Ghost(Org)
				// The Proxy handles the fact that 'parent' is defined as ["Post", "Video"]
				const orgGhost = commentNode.backlinks.parent.backlinks.org

				// Materialize the Org from the ghost
				const orgNode = yield* orgGhost.fetch

				// --- ASSERTIONS ---
				expect(orgNode.tag).toBe("Organization")
				expect(orgNode.id).toBe(orgId)

				// Verify the parent identity (narrowing the union)
				const parentNode = yield* commentNode.backlinks.parent.fetch

				expect(parentNode.tag).toBe("Post")
				if (parentNode.tag === "Post") {
					expect(parentNode.payload.title).toBe("Polymorphism in Effect")
				}
			})
		)
	)
})

describePg("PostgresGraphEventStore concurrency", () => {
	it.layer(MainTestLayer)("advisory append lock", (it) =>
		it.effect("two appends validated against one context cannot both commit", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore
				const { namedIds } = yield* store.append(
					DraftEventChain.create(stressRegistry).add("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
				)
				const posts = makeLineageEventFilter(stressRegistry, "Post", {
					tracesTo: { Organization: [namedIds.org] },
				})
				const context = yield* store.captureContext<typeof stressRegistry, { posts: typeof posts }>(
					{ posts }
				)

				// Distinct titles give distinct content ids, so neither can converge
				// with the other; each invalidates the other's context.
				const appendPost = (title: string) =>
					store
						.append(
							DraftEventChain.create(stressRegistry).add("post", {
								tag: "Post",
								payload: { title },
								backlinks: { org: namedIds.org },
							}),
							{ validatedAgainst: context }
						)
						.pipe(Effect.result)

				const results = yield* Effect.all([appendPost("a"), appendPost("b")], {
					concurrency: "unbounded",
				})
				const failures = results.filter(Result.isFailure)
				expect(failures).toHaveLength(1)
				expect(failures[0]?.failure._tag).toBe("OptimisticLockError")
			})
		)
	)
})

// T23: `subscribe` matches what is stored, as `queryStream` does: a payload
// predicate sees the stored (encoded) payload, not the decoded one.
const casedRegistry = new EventRegistry()
	.add("Code", {
		domain: "Test",
		payload: S.Struct({
			code: S.String.pipe(
				S.decodeTo(
					S.String,
					SchemaTransformation.transform({
						decode: (s) => s.toUpperCase(),
						encode: (s) => s.toLowerCase(),
					})
				)
			),
		}),
		backlinks: {},
	})
	.seal()

describePg("subscribe matches the stored payload", () => {
	it.live("an event selected by queryStream is delivered by subscribe", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const append = (code: string) =>
				store.append(
					DraftEventChain.create(casedRegistry).add({ tag: "Code", payload: { code }, backlinks: {} })
				)
			yield* append("ABC")
			yield* append("XYZ")
			// Stored lower case: the predicate is over the stored form.
			const filter = makeLineageEventFilter(casedRegistry, "Code", {
				payload: { "==": [{ var: "code" }, "abc"] },
			})
			const read = Array.from(
				yield* store.queryStream(filter).pipe(Effect.flatMap(Stream.runCollect))
			).map((e) => e.payload.code)
			expect(read).toEqual(["ABC"])
			const stream = yield* store.subscribe(filter)
			const delivered = yield* Stream.runCollect(Stream.take(stream, 1)).pipe(
				Effect.timeout("3 seconds")
			)
			expect(Array.from(delivered).map((d) => d.event.payload.code)).toEqual(["ABC"])
		}).pipe(Effect.scoped, Effect.provide(postgresTestLayer("stored_payload_events")(casedRegistry)))
	)
})

/** Postgres's divergences from the contract today (`docs/architecture/module-analysis.md` §2). */
const POSTGRES_BUGS = ["B1"] as const

// Every case on one table: each case's layer empties it when it builds.
describePg("Postgres store contracts", () => {
	runConformance(
		"Postgres store",
		postgresTestLayer("conformance_events"),
		postgresCapabilities,
		POSTGRES_BUGS,
		postgresViews("conformance_view_events")
	)

	// The union contract again on a pool of ONE connection: rule checking reads
	// stored events (cache misses included) through append's own transaction, so
	// an append never waits on a second connection.
	const oneConnection: ConformanceStore = {
		name: "Postgres store, one pooled connection",
		layer: postgresTestLayer("union_commutativity_events", pgLayer({ maxConnections: 1 })),
		capabilities: postgresCapabilities,
		knownBugs: POSTGRES_BUGS,
	}
	describeUnionCommutativityContract(oneConnection)
})

// Chained lineage filters §5 step 4: the lineage index is GIN on the (tag,
// ancestor) key with jsonb_path_ops and fastupdate = off, built outside the
// hashed DDL, and the indexes on bare `flat_ids` (the hashed DDL's
// `idx_lineage`, the path-ops index of Q1) go once it is valid.
describePg("lineage index (tag, ancestor)", () => {
	const table = "lineage_index_events"
	const lineageIndex = tagLineageIndexOf(table)
	const pathOpsIndex = `${table}_lineage_pathops_idx`
	const concurrentBuild = 120_000
	const initStore = Effect.scoped(
		Layer.build(PostgresStoreLayer(stressRegistry, { tableName: table }))
	)
	const indexesOnTable = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const rows = yield* sql<{ name: string; valid: boolean; def: string }>`
			SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(c.oid) AS def
			FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			WHERE i.indrelid = to_regclass(quote_ident(${table}))
		`
		return rows
	})

	it.layer(TestSqlLayer)((it) => {
		it.effect(
			"a fresh store ends with a valid (tag, ancestor) index and no flat_ids index",
			() =>
				Effect.gen(function* () {
					yield* initStore
					const indexes = yield* indexesOnTable
					const created = indexes.find((i) => i.name === lineageIndex)
					expect(created?.valid).toBe(true)
					expect(created?.def).toContain("jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)")
					expect(created?.def).toContain("jsonb_path_ops")
					expect(created?.def).toContain("fastupdate=off")
					expect(indexes.some((i) => i.name === "idx_lineage")).toBe(false)
					expect(indexes.some((i) => i.name === pathOpsIndex)).toBe(false)
				}),
			// CREATE INDEX CONCURRENTLY waits out every open snapshot in the
			// database, and other sessions on dev hold some for seconds.
			concurrentBuild
		)

		it.effect(
			"existing flat_ids indexes are dropped on the next init",
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					yield* initStore
					yield* sql`CREATE INDEX idx_lineage ON ${sql(table)} USING GIN (flat_ids)`
					yield* sql`CREATE INDEX ${sql(pathOpsIndex)} ON ${sql(table)} USING GIN (flat_ids jsonb_path_ops)`
					const before = yield* indexesOnTable
					expect(before.some((i) => i.name === "idx_lineage")).toBe(true)
					expect(before.some((i) => i.name === pathOpsIndex)).toBe(true)
					yield* initStore
					const indexes = yield* indexesOnTable
					expect(indexes.some((i) => i.name === "idx_lineage")).toBe(false)
					expect(indexes.some((i) => i.name === pathOpsIndex)).toBe(false)
					expect(indexes.find((i) => i.name === lineageIndex)?.valid).toBe(true)
				}),
			concurrentBuild
		)

		it.effect(
			"a tagged tracesTo condition is planned on the (tag, ancestor) index",
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					yield* initStore
					// The store's own condition, with the `tag = …` and sequence bound
					// its reads carry, over a tag with many rows (each under its own
					// ancestor), so reading the whole tag costs more than the probe;
					// a small table may seq-scan whatever, so not here. Rolled back.
					const plan = yield* Effect.gen(function* () {
						yield* sql`
							INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
							SELECT 'plan-' || n, 'Post', '{}', '{}', jsonb_build_array('ancestor-' || n), now(), now(), now()
							FROM generate_series(1, 5000) n
						`
						yield* sql`ANALYZE ${sql(table)}`
						yield* sql`SET LOCAL enable_seqscan = off`
						const explained = yield* sql<{ "QUERY PLAN": unknown }>`
							EXPLAIN (FORMAT JSON) SELECT id FROM ${sql(table)}
							WHERE tag = ${"Post"} AND ${tagLineageCondition(sql, "Post", ["ancestor-7"])}
								AND sequence_number <= ${1_000_000}
						`
						return yield* Effect.fail({ _tag: "RolledBack" as const, explained })
					}).pipe(
						sql.withTransaction,
						Effect.flip,
						Effect.flatMap((e) =>
							e._tag === "RolledBack" ? Effect.succeed(e.explained) : Effect.fail(e)
						)
					)
					expect(JSON.stringify(plan)).toContain(lineageIndex)
				}),
			concurrentBuild
		)
	})
})

// Chained lineage filters §2 step "a small index" (2026-11-09): a decode-time
// lookup on one payload field, scoped to one tag (UserAccountCreated by
// authSystemId or email), gets its own partial expression index so it never
// scans the tag. The key must be inlined as literal SQL (json-logic-effect's
// `pgFieldAccess`) for the planner to match it under a generic plan. The
// application lists them (`payloadIndexes`, T06); the default is none.
describePg("payload field index (decode-time lookups)", () => {
	const table = "payload_field_index_events"
	const authIdIndex = payloadFieldIndexOf(table, "UserAccountCreated", "authSystemId")
	const emailIndex = payloadFieldIndexOf(table, "UserAccountCreated", "email")
	const initStore = Effect.scoped(
		Layer.build(
			PostgresStoreLayer(stressRegistry, {
				tableName: table,
				payloadIndexes: [
					{ tag: "UserAccountCreated", field: "authSystemId" },
					{ tag: "UserAccountCreated", field: "email" },
				],
			})
		)
	)
	const indexesOnTable = Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		return yield* sql<{ name: string; valid: boolean; def: string }>`
			SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(c.oid) AS def
			FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
			WHERE i.indrelid = to_regclass(quote_ident(${table}))
		`
	})

	it.layer(TestSqlLayer)((it) => {
		it.effect(
			"by default a store creates no payload field index",
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					const bare = "payload_field_default_events"
					yield* sql.unsafe(
						`DROP TABLE IF EXISTS "${bare}", "${bare}_sync_status", "${bare}_backlink_migrations", "${bare}_schema_meta" CASCADE`
					)
					yield* Effect.scoped(Layer.build(PostgresStoreLayer(stressRegistry, { tableName: bare })))
					const names = yield* sql<{ name: string }>`
						SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
						WHERE i.indrelid = to_regclass(quote_ident(${bare}))
					`
					expect(names.map((r) => r.name).sort()).toEqual(
						[
							`${bare}_pkey`,
							`${bare}_sequence_number_idx`,
							`${bare}_tag_lineage_idx`,
							`${bare}_tag_sequence_idx`,
						].sort()
					)
				}),
			120_000
		)

		it.effect(
			"a fresh store ends with valid authSystemId and email indexes, scoped to UserAccountCreated",
			() =>
				Effect.gen(function* () {
					yield* initStore
					const indexes = yield* indexesOnTable
					const authId = indexes.find((i) => i.name === authIdIndex)
					const email = indexes.find((i) => i.name === emailIndex)
					expect(authId?.valid).toBe(true)
					expect(authId?.def).toContain("((payload ->> 'authSystemId'::text))")
					expect(authId?.def).toContain("WHERE (tag = 'UserAccountCreated'::text)")
					expect(email?.valid).toBe(true)
					expect(email?.def).toContain("((payload ->> 'email'::text))")
				}),
			120_000
		)

		it.effect(
			"an authSystemId lookup, literal key, is planned on the partial index",
			() =>
				Effect.gen(function* () {
					const sql = yield* SqlClient.SqlClient
					yield* initStore
					// Rows under the tag the index scopes to, plus noise under another
					// tag so a whole-tag scan would read more. Rolled back.
					const plan = yield* Effect.gen(function* () {
						yield* sql`
							INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
							SELECT 'acct-' || n, 'UserAccountCreated',
								jsonb_build_object('authSystemId', 'auth-' || n, 'email', 'user' || n || '@example.com'),
								'{}', '[]', now(), now(), now()
							FROM generate_series(1, 2000) n
						`
						yield* sql`
							INSERT INTO ${sql(table)} (id, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
							SELECT 'noise-' || n, 'Post', '{}', '{}', '[]', now(), now(), now()
							FROM generate_series(1, 2000) n
						`
						yield* sql`ANALYZE ${sql(table)}`
						yield* sql`SET LOCAL enable_seqscan = off`
						// The literal-key shape `pgFieldAccess` now emits for Postgres
						// (json-logic-effect, chained lineage filters §2): the field name
						// is SQL text, not a bound parameter, so a generic plan (as a
						// prepared statement settles on after repeated executions) still
						// matches the partial index.
						const explained = yield* sql<{ "QUERY PLAN": unknown }>`
							EXPLAIN (FORMAT JSON) SELECT id FROM ${sql(table)}
							WHERE tag = ${"UserAccountCreated"} AND payload->>'authSystemId' = ${"auth-7"}
						`
						return yield* Effect.fail({ _tag: "RolledBack" as const, explained })
					}).pipe(
						sql.withTransaction,
						Effect.flip,
						Effect.flatMap((e) =>
							e._tag === "RolledBack" ? Effect.succeed(e.explained) : Effect.fail(e)
						)
					)
					expect(JSON.stringify(plan)).toContain(authIdIndex)
				}),
			120_000
		)
	})
})

// Serverless leapfrog §2: `live: false` builds a store with none of the live
// machinery — no LISTEN session, no frontier poll, no schema step, no backfill.
describePg("live: false", () => {
	const table = "live_false_events"
	const listenSessions = Effect.flatMap(SqlClient.SqlClient, (sql) =>
		sql<{ n: number }>`
			SELECT count(*)::int AS n FROM pg_stat_activity
			WHERE query ILIKE 'LISTEN%' AND datname = current_database()
		`.pipe(Effect.map((rows) => rows[0]?.n ?? 0))
	)

	it.layer(TestSqlLayer)((it) => {
		it.effect("appends and reads by sequence without LISTEN, frontier or subscriptions", () =>
			Effect.gen(function* () {
				// The deploy step's store: it migrates (explicitly), still without the live machinery.
				yield* Effect.scoped(
					Layer.build(
						PostgresStoreLayer(stressRegistry, { tableName: table, live: false, migrate: true })
					)
				)
				const before = yield* listenSessions
				const context = yield* Layer.build(
					PostgresStoreLayer(stressRegistry, { tableName: table, live: false })
				)
				const store = Context.get(context, EventStore)
				expect(yield* listenSessions).toBe(before)
				expect(store.safeFrontier).toBeUndefined()

				const appended = yield* store.append(
					DraftEventChain.create(stressRegistry).add("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
				)
				const head = yield* store.getLatestSequenceNumber
				const readRange = store.readRange
				if (readRange === undefined) return yield* Effect.die("the Postgres store reads ranges")
				const range = yield* readRange({
					after: head - 1,
					upTo: head,
					tags: ["Organization"],
					limit: 10,
				})
				expect(range.items.map((i) => i.item.sequenceNumber)).toEqual([head])
				expect(appended.namedIds.org).toBeDefined()

				const latest = yield* store.subscribeToLatestSequence
				expect(yield* Stream.runCollect(latest)).toEqual([head])

				const subscribed = yield* Effect.exit(
					store.subscribe(
						makeLineageEventFilter(stressRegistry, "Organization", { tracesTo: {} })
					)
				)
				expect(Exit.hasDies(subscribed)).toBe(true)
			}).pipe(Effect.scoped)
		)
	})
})

// The projectors' range read (analytics projector performance §4): with the
// (tag, sequence_number) index the migrating store builds, one read per tag,
// merged.
describePg("readRange per tag", () => {
	const table = "tag_range_events"

	it.layer(TestSqlLayer)((it) => {
		it.effect("merges the tags' reads in sequence order, cut at the limit", () =>
			Effect.gen(function* () {
				const context = yield* Layer.build(
					PostgresStoreLayer(stressRegistry, { tableName: table, live: false, migrate: true })
				)
				const sql = yield* SqlClient.SqlClient
				yield* sql`DELETE FROM ${sql(table)}`
				const store = Context.get(context, EventStore)
				const readRange = store.readRange
				if (readRange === undefined) return yield* Effect.die("the Postgres store reads ranges")
				const indexed = yield* sql<{ valid: boolean }>`
					SELECT i.indisvalid AS valid FROM pg_index i
					JOIN pg_class c ON c.oid = i.indexrelid
					WHERE c.relname = ${`${table}_tag_sequence_idx`}
				`.pipe(Effect.map((rows) => rows[0]?.valid === true))
				expect(indexed).toBe(true)
				// Distinct times: ids are content addresses, so two empty Projects would be one event.
				const at = (n: number) => DateTime.makeUnsafe(Date.UTC(2020, 0, 1, 0, n))
				const mixed = yield* store.append(
					DraftEventChain.create(stressRegistry)
						.add("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
							occurredAt: at(1),
						})
						.add("p1", (c) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: c.refs.org },
							occurredAt: at(2),
						}))
						.add("post", (c) => ({
							tag: "Post",
							payload: { title: "x" },
							backlinks: { org: c.refs.org },
							occurredAt: at(3),
						}))
						.add("p2", (c) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: c.refs.org },
							occurredAt: at(4),
						}))
				)
				const after = (yield* store.getLatestSequenceNumber) - 4
				const next = yield* store.getLatestSequenceNumber
				const read = (limit: number) =>
					readRange({ after, upTo: next, tags: ["Project", "Organization"], limit })
				const all = yield* read(10)
				expect(
					all.items.map((i) => (i.item instanceof UndecodableEvent ? i.item.eventId : i.item.id))
				).toEqual([mixed.namedIds.org, mixed.namedIds.p1, mixed.namedIds.p2])
				expect(all.complete).toBe(next)
				const cut = yield* read(2)
				expect(
					cut.items.map((i) => (i.item instanceof UndecodableEvent ? i.item.eventId : i.item.id))
				).toEqual([mixed.namedIds.org, mixed.namedIds.p1])
				expect(cut.complete).toBe(cut.items[1]!.item.sequenceNumber)
			}).pipe(Effect.scoped)
		)
	})
})
