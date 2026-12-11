import { sequenceOf } from "../../../graph-eventstore/src/Position.js"
import { Sequenced } from "../../../graph-eventstore/src/StoreCapabilities.js"
import { SqlClient, Statement } from "effect/sql"
import { describe, expect, it } from "@effect/vitest"
import {
	Cause,
	Context,
	DateTime,
	Effect,
	Exit,
	Layer,
	Logger,
	Metric,
	Option,
	Result,
	Schema as S,
	SchemaTransformation,
	Stream,
} from "effect"

import { DraftEventChain } from "../../../graph-eventstore/src/DraftEventChain.js"
import { EventRegistry } from "../../../graph-eventstore/src/EventRegistry.js"
import { EventStore, UndecodableEvent } from "../../../graph-eventstore/src/EventStore.js"
import { payloadFieldIndexOf, tagLineageIndexOf } from "../Schema.js"
import { PostgresReaderLayer, PostgresStoreLayer, PostgresWriterLayer } from "../Layers.js"
import type { PostgresStoreOptions } from "../Options.js"
import { tagLineageCondition } from "../FilterSql.js"
import { makeLineageEventFilter } from "../../../graph-eventstore/src/LineageEventFilter.js"
import { stressRegistry } from "../../../graph-eventstore/src/test/fixtures.js"
import { describePg, MainTestLayer, pgLayer, TestSqlLayer, truncate } from "./postgresFixtures.js"
import { SyncQueue } from "../../../graph-eventstore/src/SyncPorts.js"
import {
	describeUnionCommutativityContract,
	everyCapability,
	runConformance,
	runDifferential,
} from "graph-eventstore-testing"

import type {
	ConformanceLayerFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "graph-eventstore-testing"
import { withAncestors } from "../../../graph-eventstore/src/Ancestors.js"


/** A Postgres store on its own table, emptied every time the layer builds. */
const postgresTestLayer =
	(tableName: string, sqlLayer: typeof TestSqlLayer = TestSqlLayer): ConformanceLayerFactory =>
	(registry, localOnly = {}) => {
		// Bound before returning: a contextually typed return narrows the tap's
		// context to EventStore, and SqlClient then looks unprovided.
		// The conformance suite tests the outbound queue: keep it (T07).
		const layer = PostgresStoreLayer(registry, { tableName, trackPending: true, ...localOnly }).pipe(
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
		const layer = PostgresWriterLayer(registry, { tableName, trackPending: true }).pipe(
			Layer.provideMerge(PostgresReaderLayer(registry, { tableName, trackPending: true })),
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
				const stream = yield* store.query(filter)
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
		it.effect("query and count execute one statement each", () =>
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
					Effect.flatMap(store.query(filter), Stream.runCollect)
				)
				expect(streamed.result.length).toBe(1)
				expect(streamed.executed).toHaveLength(1)

				const counted = yield* countingStatements(store.count(filter))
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
				const stream = yield* store.query(filter)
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
				const orgGhost = withAncestors(store.registry, commentNode).backlinks.parent.backlinks.org

				// Materialize the Org from the ghost
				const orgNode = yield* orgGhost.fetch

				// --- ASSERTIONS ---
				expect(orgNode.tag).toBe("Organization")
				expect(orgNode.id).toBe(orgId)

				// Verify the parent identity (narrowing the union)
				const parentNode = yield* withAncestors(store.registry, commentNode).backlinks.parent.fetch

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
				const context = yield* store.captureContext(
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

// T23: `subscribe` matches what is stored, as `query` does: a payload
// predicate sees the stored (encoded) payload, not the decoded one.
const casedRegistry = new EventRegistry()
	.add("Code", {
		domain: "Test",
		identity: { key: ["code"] },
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
	it.live("an event selected by query is delivered by subscribe", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const queue = yield* SyncQueue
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
				yield* store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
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

// Every case on one table: each case's layer empties it when it builds.
describePg("Postgres store contracts", () => {
	runConformance(
		"Postgres store",
		postgresTestLayer("conformance_events"),
		everyCapability,
		// Postgres's divergences from the contract (`docs/architecture/module-analysis.md` §2): none.
		[],
		postgresViews("conformance_view_events")
	)

	// The union contract again on a pool of ONE connection: rule checking reads
	// stored events (cache misses included) through append's own transaction, so
	// an append never waits on a second connection.
	const oneConnection: ConformanceStore = {
		name: "Postgres store, one pooled connection",
		layer: postgresTestLayer("union_commutativity_events", pgLayer({ maxConnections: 1 })),
		capabilities: everyCapability,
		knownBugs: [],
	}
	describeUnionCommutativityContract(oneConnection)

	// Random histories here and on the memory store: the same events, parents first. Each history builds
	// a store, so fewer than the default.
	runDifferential("Postgres store", postgresTestLayer("differential_events"), { runs: 25 })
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
				const sequenced = Context.get(context, Sequenced)
				expect(yield* listenSessions).toBe(before)

				const appended = yield* store.append(
					DraftEventChain.create(stressRegistry).add("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
				)
				const head = yield* sequenced.head.current
				const readRange = sequenced.readRange
				if (readRange === undefined) return yield* Effect.die("the Postgres store reads ranges")
				const range = yield* readRange({
					after: head - 1,
					upTo: head,
					tags: ["Organization"],
					limit: 10,
				})
				expect(range.items.map((i) => sequenceOf(i.item))).toEqual([head])
				expect(appended.namedIds.org).toBeDefined()

				const latest = sequenced.head.changes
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
				const sequenced = Context.get(context, Sequenced)
				const readRange = sequenced.readRange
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
				const after = (yield* sequenced.head.current) - 4
				const next = yield* sequenced.head.current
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
				expect(cut.complete).toBe(sequenceOf(cut.items[1]!.item))
			}).pipe(Effect.scoped)
		)
	})
})

// T08 (first half): the Postgres store's smaller defects (B17).
describePg("Postgres smaller defects (T08)", () => {
	const orgChain = () =>
		DraftEventChain.create(stressRegistry).add("org", {
			tag: "Organization",
			payload: {},
			backlinks: {},
		})

	/** A fresh store on `table`: the table and its side tables dropped first. */
	const freshStore = (table: string, options: Omit<PostgresStoreOptions, "tableName"> = {}) =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			for (const suffix of ["_sync_status", "_backlink_migrations", "_schema_meta", ""]) {
				yield* sql.unsafe(`DROP TABLE IF EXISTS "${table}${suffix}" CASCADE`)
			}
			const context = yield* Layer.build(
				PostgresStoreLayer(stressRegistry, { tableName: table, ...options })
			)
			return {
				...Context.get(context, EventStore),
				...Context.get(context, Sequenced),
				/** Provided only with `trackPending`. */
				queue: Context.getOption(context, SyncQueue),
			}
		})

	it.layer(TestSqlLayer)((it) => {
		it.effect("a failed read keeps its message and its cause", () =>
			Effect.gen(function* () {
				const table = "t08_cause_events"
				const sql = yield* SqlClient.SqlClient
				const store = yield* freshStore(table, { trackPending: true })
				yield* store.append(orgChain())

				yield* sql.unsafe(`ALTER TABLE "${table}_sync_status" RENAME TO "${table}_sync_status_gone"`)
				const pending = yield* Effect.flip(Option.getOrThrow(store.queue).getPendingChains("device"))
				yield* sql.unsafe(`ALTER TABLE "${table}_sync_status_gone" RENAME TO "${table}_sync_status"`)
				expect(pending._tag).toBe("PersistedStorageError")
				expect(pending.message).toContain(`${table}_sync_status`)
				expect((pending.cause as { _tag?: string })._tag).toBe("SqlError")

				yield* sql.unsafe(`ALTER TABLE "${table}" RENAME TO "${table}_gone"`)
				const capture = yield* Effect.flip(
					store.captureContext({
						orgs: makeLineageEventFilter(stressRegistry, "Organization", { tracesTo: {} }),
					})
				)
				const head = yield* Effect.flip(store.head.current)
				yield* sql.unsafe(`ALTER TABLE "${table}_gone" RENAME TO "${table}"`)
				expect(capture._tag).toBe("PersistedStorageError")
				expect(capture.message).toContain(table)
				expect((capture.cause as { _tag?: string })._tag).toBe("SqlError")
				expect(head.message).not.toContain("subscribe.live")
				expect(head.message).toContain(table)
			}).pipe(Effect.scoped)
		)

		it.effect("a live: false reader on a database without the store fails as schema pending", () =>
			Effect.gen(function* () {
				const table = "t08_never_migrated_events"
				const sql = yield* SqlClient.SqlClient
				for (const suffix of ["_sync_status", "_backlink_migrations", "_schema_meta", ""]) {
					yield* sql.unsafe(`DROP TABLE IF EXISTS "${table}${suffix}" CASCADE`)
				}
				const exit = yield* Effect.exit(
					Layer.build(PostgresStoreLayer(stressRegistry, { tableName: table, live: false }))
				)
				expect(Exit.isFailure(exit)).toBe(true)
				if (Exit.isFailure(exit)) {
					const failure = Cause.findErrorOption(exit.cause)
					expect(Option.map(failure, (e) => (e as { _tag: string })._tag)).toEqual(
						Option.some("EventStoreSchemaPendingError")
					)
				}
			}).pipe(Effect.scoped)
		)

		it.effect("getById inside a transaction sees the transaction's own events", () =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				const store = yield* freshStore("t08_tx_events")

				let rolledBack = ""
				let seenTag = ""
				yield* Effect.gen(function* () {
					const { namedIds } = yield* store.append(orgChain())
					const node = yield* store.getById(namedIds.org)
					rolledBack = namedIds.org
					seenTag = node.tag
					return yield* Effect.fail("roll back")
				}).pipe(sql.withTransaction, Effect.ignore)
				expect(seenTag).toBe("Organization")

				// Rolled back: the event read inside the transaction was not cached.
				const after = yield* Effect.flip(store.getById(rolledBack))
				expect(after._tag).toBe("EventNotFoundError")
			}).pipe(Effect.scoped)
		)

		it.effect("the cache-hit counter counts hits only", () =>
			Effect.gen(function* () {
				const store = yield* freshStore("t08_cache_events")
				const { namedIds } = yield* store.append(orgChain())
				const hits = Metric.value(
					Metric.counter("graph_eventstore_cache_hits_total", { description: "Total cache hits" })
				).pipe(Effect.map((s) => s.count))

				const before = yield* hits
				yield* store.getById(namedIds.org)
				const afterMiss = yield* hits
				yield* store.getById(namedIds.org)
				const afterHit = yield* hits
				expect(afterMiss - before).toBe(0)
				expect(afterHit - afterMiss).toBe(1)
			}).pipe(Effect.scoped)
		)

		it.effect("an optimistic lock conflict is not logged as an error", () =>
			Effect.gen(function* () {
				const store = yield* freshStore("t08_conflict_events")
				const { namedIds } = yield* store.append(orgChain())
				const posts = makeLineageEventFilter(stressRegistry, "Post", {
					tracesTo: { Organization: [namedIds.org] },
				})
				const context = yield* store.captureContext(
					{ posts }
				)
				const appendPost = (title: string) =>
					store.append(
						DraftEventChain.create(stressRegistry).add("post", {
							tag: "Post",
							payload: { title },
							backlinks: { org: namedIds.org },
						}),
						{ validatedAgainst: context }
					)
				yield* appendPost("first")

				const errors: Array<string> = []
				const capturing = Logger.make(({ logLevel, message }) => {
					if (logLevel === "Error" || logLevel === "Fatal") errors.push(String(message))
				})
				const conflict = yield* Effect.flip(appendPost("second")).pipe(
					Effect.provide(Logger.layer([capturing]))
				)
				expect(conflict._tag).toBe("OptimisticLockError")
				expect(errors).toEqual([])
			}).pipe(Effect.scoped)
		)
	})

	describe("a store outside the public schema", () => {
		const schema = "t08_other_schema"
		const table = "t08_schema_events"
		it.effect("migrates, appends and reads with the schema option", () =>
			Effect.gen(function* () {
				const sql = yield* SqlClient.SqlClient
				yield* sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
				yield* sql.unsafe(`CREATE SCHEMA "${schema}"`)
				// Nothing of that name in public: the column checks must look in the store's schema.
				for (const suffix of ["_sync_status", "_backlink_migrations", "_schema_meta", ""]) {
					yield* sql.unsafe(`DROP TABLE IF EXISTS public."${table}${suffix}" CASCADE`)
				}

				const inSchema = Effect.gen(function* () {
					const context = yield* Layer.build(
						PostgresStoreLayer(stressRegistry, { tableName: table, schema })
					)
					const store = Context.get(context, EventStore)
					const { namedIds } = yield* store.append(orgChain())
					const node = yield* store.getById(namedIds.org)
					expect(node.tag).toBe("Organization")
				}).pipe(
					Effect.scoped,
					Effect.provide(pgLayer({ startupParameters: { search_path: schema } }))
				)
				yield* inSchema

				const [{ n }] = yield* sql<{ n: number }>`
					SELECT count(*)::int AS n FROM information_schema.tables
					WHERE table_schema = ${schema} AND table_name = ${table}`
				expect(n).toBe(1)
			}).pipe(Effect.provide(TestSqlLayer))
		)
	})
})
