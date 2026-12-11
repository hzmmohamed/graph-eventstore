import { SqlClient } from "effect/sql"
import { expect, it } from "@effect/vitest"
import { Context, DateTime, Effect, Exit, Result, Layer, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore, UndecodableEvent } from "../GraphEventStoreClient.js"
import {
	payloadFieldIndexOf,
	PostgresStoreLayer,
	tagLineageCondition,
	tagLineageIndexOf,
} from "../GraphEventStoreClientPostgres.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { stressRegistry } from "./fixtures.js"
import { describePg, MainTestLayer, pgLayer, TestSqlLayer, truncate } from "./postgresFixtures.js"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"
import { describeUnionCommutativityContract } from "./unionCommutativityContract.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"

import type { StoreLayerFactory } from "./queryWindowContract.js"
import type { LocalOnlyStoreLayerFactory } from "./localOnlyContract.js"

/** A Postgres store on its own table, emptied every time the layer builds. */
const postgresTestLayer =
	(tableName: string, sqlLayer: typeof TestSqlLayer = TestSqlLayer): StoreLayerFactory =>
	(registry) =>
		postgresLocalOnlyLayer(tableName, sqlLayer)(registry, {})

const postgresLocalOnlyLayer =
	(tableName: string, sqlLayer: typeof TestSqlLayer = TestSqlLayer): LocalOnlyStoreLayerFactory =>
	(registry, localOnly) => {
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

describePg("PostgresGraphEventStore Integration Tests", () => {
	// Use it.layer to automatically inject the store service
	it.layer(MainTestLayer)("test layer", (it) =>
		it.effect("should persist and query lineage using Postgres JSONB", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore

				// Create chain with Organization and Project
				const chain = DraftEventChain.create(stressRegistry)
					.addWithRef("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
					.addWithRef("project", (ctx) => ({
						tag: "Project",
						payload: {},
						backlinks: { org: ctx.refs.org },
					}))

				const result = yield* store.append(chain)
				const orgId = result.namedIds.org

				const filter = makeLineageEventFilter(stressRegistry, "Project", {
					tracesTo: { Organization: [orgId] },
				})
				const stream = yield* store.queryStream([filter])
				const results = yield* stream.pipe(Stream.runCollect)
				expect(results.length).toBe(1)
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
						.addWithRef("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
						})
						.addWithRef("project", (ctx) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: ctx.refs.org },
						}))
						.addWithRef("trip", (ctx) => ({
							tag: "Trip",
							payload: {},
							backlinks: { project: ctx.refs.project },
						}))
						.addWithRef("survey", (ctx) => ({
							tag: "Survey",
							payload: {},
							backlinks: { trip: ctx.refs.trip },
						}))
						.addWithRef("validation", (ctx) => ({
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
				const stream = yield* store.queryStream([filter])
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
					.addWithRef("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
					.addWithRef("post", (ctx) => ({
						tag: "Post",
						payload: { title: "Polymorphism in Effect" },
						backlinks: { org: ctx.refs.org },
					}))
					.addWithRef("comment", (ctx) => ({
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
					DraftEventChain.create(stressRegistry).addWithRef("org", {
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
							DraftEventChain.create(stressRegistry).addWithRef("post", {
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

describePg("Postgres store contracts", () => {
	describeQueryWindowContract("Postgres store", postgresTestLayer("window_contract_events"))

	describeSubscribeContract("Postgres store", postgresTestLayer("subscribe_contract_events"))

	describeUnionCommutativityContract(
		"Postgres store",
		postgresTestLayer("union_commutativity_events")
	)

	// The same contract on a pool of ONE connection: rule checking reads stored
	// events (cache misses included) through append's own transaction, so an
	// append never waits on a second connection.
	describeUnionCommutativityContract(
		"Postgres store, one pooled connection",
		postgresTestLayer(
			"union_commutativity_events",
			pgLayer({ maxConnections: 1 })
		)
	)

	describeBacklinkTagContract("Postgres store", postgresTestLayer("backlink_tag_events"))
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
// `pgFieldAccess`) for the planner to match it under a generic plan.
describePg("payload field index (decode-time lookups)", () => {
	const table = "payload_field_index_events"
	const authIdIndex = payloadFieldIndexOf(table, "UserAccountCreated", "authSystemId")
	const emailIndex = payloadFieldIndexOf(table, "UserAccountCreated", "email")
	const initStore = Effect.scoped(
		Layer.build(PostgresStoreLayer(stressRegistry, { tableName: table }))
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
					DraftEventChain.create(stressRegistry).addWithRef("org", {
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
					store.subscribe([
						makeLineageEventFilter(stressRegistry, "Organization", { tracesTo: {} }),
					])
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
						.addWithRef("org", {
							tag: "Organization",
							payload: {},
							backlinks: {},
							occurredAt: at(1),
						})
						.addWithRef("p1", (c) => ({
							tag: "Project",
							payload: {},
							backlinks: { org: c.refs.org },
							occurredAt: at(2),
						}))
						.addWithRef("post", (c) => ({
							tag: "Post",
							payload: { title: "x" },
							backlinks: { org: c.refs.org },
							occurredAt: at(3),
						}))
						.addWithRef("p2", (c) => ({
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

describePg("Postgres store read and delete contracts", () => {
	describeAdvisoryReadContract("Postgres store", postgresTestLayer("advisory_contract_events"))

	describeIdsReadContract("Postgres store", postgresTestLayer("ids_contract_events"), {
		contexts: true,
	})

	describeEncodedReadContract("Postgres store", postgresTestLayer("encoded_contract_events"), {
		sequences: true,
	})

	describeLocalOnlyContract("Postgres store", postgresLocalOnlyLayer("local_only_contract_events"), {
		parking: false,
	})

	describeDeleteContract("Postgres store", postgresLocalOnlyLayer("delete_contract_events"))
})
