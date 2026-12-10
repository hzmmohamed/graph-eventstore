# Postgres store

The server-side `EventStore`: one append-only events table (content-addressed `id`, identity `sequence_number`, JSONB payload/backlinks/ancestor closure), a per-table advisory lock that serialises every write, and SQL compiled from lineage filters and JSONLogic predicates.
Live delivery is sequence-driven: a "safe frontier" tracker (PostgresLiveDelivery.ts) scans `sequence_number`, waits out gaps by watching `pg_locks`, and is woken early by a dedicated LISTEN connection on the shared `event_updates` channel.
It also carries phone-oriented sync bookkeeping (a pending-sync sidecar table, pending-chain discovery) and five methods that die because only the KV store implements them.

All paths below are relative to `packages/graph-eventstore/src/`. Line numbers refer to the files as read on 2026-12-10.

---

## `GraphEventStoreClientPostgres.ts` (3677 lines)

**Purpose.** Builds the Postgres implementation of `EventStore` (`make`, line 461) and the three layers that expose it (`PostgresStoreLayer`, `PostgresReaderLayer`, `PostgresWriterLayer`). It owns the schema (DDL gated by a hash), the append path (hashing, closure derivation, tag/commutativity/conflict checks, idempotent insert), query compilation (lineage, payload predicates, windows, ids), decoding of stored rows into `LiveEventNode`s with read-time `addBacklink` migration, live subscriptions over the safe frontier, range reads for the projector feed, and the sync-bookkeeping surface. One closure, `make`, holds all of it: everything from line 461 to line 3482 is a single `Effect.gen`.

**Entry points.** `postgres.ts` exports `PostgresReaderLayer`, `PostgresStoreLayer`, `PostgresWriterLayer`, `liveNodesCreatedTotal`, `decodeLiveEventNode`, `toLiveEventNode`, and the type `PostgresStoreOptions`. `make`, `tagLineageIndexOf`, `payloadFieldIndexOf` and `tagLineageCondition` are exported from the module but from no entry point (tests import them directly). Not exported from `index.ts`.

**Imports.** Internal: `GraphEventStoreClient.ts` (values: `EventNotFoundError`, `EventStoreSchemaPendingError`, `InvalidBacklinkTag`, `MissingCausalParent`, `EventStore`, `EventStoreReader`, `EventStoreWriter`, `OptimisticLockError`, `PersistedStorageError`, `UndecodableEvent`, `projectLayer`; types `LocalTagStats`, `EventDeletionRefused`, `OnUndecodable`, `RangeItem`, `RangeRead`, `RangeReadOptions`, `ReadOptions`, `UndecodableReason`, `UnregisteredTagCount`, `AppendResult`, `GraphStoreError`, `ReplicationResult`, `SequenceNumber`), `PendingChains.ts` (`selectPendingChains`; type `PendingChainsOptions`), `LocalOnly.ts` (`resolveLocalOnlyTags`; type `LocalOnlyOptions`), `EventDeletion.ts` (`refusalOf`), `Cursor.ts` (`seqCursorFor`, `sequenceStart`; type `SubscribeOptions`), `DdlHash.ts` (`hashDdl`), `FilterMatch.ts` (`filterMatcher`), `PostgresUtils.ts` (`describeSqlError`), `PostgresLiveDelivery.ts` (`makeLiveFrontier`, `runListenSession`, `watchSubscription`; types `HighWaterMark`, `LiveFrontier`), `DraftEventChain.ts` (`ChainExecutionError`, `isInputSlot`, `isNodeRef`; type `DraftEventChain`), `BacklinkMigration.ts` (`backlinkMigrationsOf`, `lacksMigratedKey`, `makeBacklinkMigrator`), `Commutativity.ts` (`backlinkPathEntry`, `enforceCommutativity`, `presentBacklinks`; type `CommutativityReader`), `EventRegistry.ts` (`backlinkTagMismatch`, `ensureEmittable`, `EventTagSchema`; type `SealedEventRegistry`), `EventHash.ts` (`EventIdSchema`, `hashEvent`), `LiveEventNodeBuilder.ts` (`buildEncodedEventNode`, `buildLiveEventNode`), `Uuid7.ts` (`makeUuid7s`), `LineageEventFilter.ts` (`pinnedFilters`; types `LineageEventFilter`, `TagsFromFilters`), `SyncClient.ts` (type `Fetcher`, imported with `import { type Fetcher }`), type-only: `EventChain.ts`, `FineGrainedContext.ts`, `GraphNode.ts`, `SyncProtocol.ts`.
External: `@effect/sql-pg` (`PgClient`), `effect` (Filter, Cache, Chunk, DateTime, Deferred, Duration, Effect, Exit, Result, HashMap, identity, Layer, Metric, Option, SchemaIssue, PubSub, Ref, Request, RequestResolver, Schedule, Scope, SchemaTransformation, Stream, SubscriptionRef, type Context), `effect/Array`, `effect/Clock`, `effect/Schema`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type), `json-logic-effect` (`compileFragment`, `introspectSchema`, `jsonLogicToPostgresWhere`).

**Imported by.** Source: `postgres.ts`. Tests: `test/PostgresBatchedLookup.test.ts`, `test/PostgresGraphEventStore.test.ts`, `test/PostgresLiveDelivery.test.ts`, `test/PostgresParentCache.test.ts`, `test/PostgresRegistryEvolution.test.ts`, `test/fixtures.ts`, `test/projector/Feed.pg.test.ts`, `test/projector/FeedLoad.pg.test.ts`, `test/projector/Undecodable.pg.test.ts` (the other `test/projector/*.pg.test.ts` files reach it through `fixtures.ts`/`ProjectorTesting`, not verified per file).

### Exports

| Symbol | Kind | Signature (brief) | What it does |
|---|---|---|---|
| `tagLineageIndexOf` | const fn | `(table: string) => string` | Name of the (tag, ancestor) GIN index: `${table}_tag_lineage_idx` (345). |
| `payloadFieldIndexOf` | const fn | `(table, tag, field) => string` | Name of a partial payload-field index, `${table}_${tag}_${field}_idx` lower-cased (354). |
| `tagLineageCondition` | const fn | `(sql: SqlClient, tag: string, ancestors: ReadonlyArray<unknown>) => Fragment` | `jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> '{"<tag>":[...ancestors]}'::jsonb` — the probe the lineage index matches (378). |
| `PostgresStoreOptions` | interface | extends `LocalOnlyOptions` (`localOnlyTags?`) | All options; see "Options" below (393–459). |
| `make` | const fn | `<Reg>(registry: Reg, options?) => Effect<EventStore shape, SqlError \| EventStoreSchemaPendingError, PgClient \| Scope>` | Builds the store; runs migration or waits for it; starts background fibers in the caller's scope (461–3482). |
| `liveNodesCreatedTotal` | const | `Metric.Counter` `graph_eventstore_live_node_instances_created_total` | Incremented once per node decoded (3484). |
| `PostgresStoreLayer` | const fn | `(registry, options?) => Layer<EventStore \| EventStoreReader \| EventStoreWriter, SqlError \| EventStoreSchemaPendingError, PgClient>` | One `make`, three services (3492). |
| `PostgresReaderLayer` | const fn | `(registry, options?) => Layer<EventStoreReader, …>` | Its own `make`, projected to the reader (3534). |
| `PostgresWriterLayer` | const fn | `(registry, options?) => Layer<EventStoreWriter, …>` | Its own `make`, projected to the writer (3569). |
| `decodeLiveEventNode` | const fn | `<Reg, Tag>(registry, row: EntrySql.Type) => Result<LiveEventNode, UndecodableEvent>` | Row to node; `UNKNOWN_TAG` if tag not in registry, `PAYLOAD` if schema decode fails (3591). |
| `toLiveEventNode` | const fn | `<Reg, Tag>(registry, row) => LiveEventNode` | Same, throws `StoredPayloadUndecodable` (via `Result.getOrThrowWith`) on failure (3622). |

The returned service object (2437–3480) has these members: `registry`, `replicateFromRemote`, `insertReplicatedEvent`, `getPendingLocalEvents`, `markEventsSynced`, `deleteEvents`, `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress`, `localStats`, `getPendingChains`, `append`, `queryStream`, `queryEncodedStream`, `queryCount`, `subscribe`, `getLatestSequenceNumber`, `safeFrontier` and `safeFrontierChanges` (only when `live`), `readRange`, `unregisteredTagsBetween`, `getById`, `captureContext`, `subscribeToLatestSequence`. Each is described under Logic and in the conformance table.

### Internal (non-exported) functions and state

Module level:

- `formatIssue` (107): `SchemaIssue.makeFormatterDefault()`, formats payload decode failures into `UndecodableEvent.detail`.
- `NumberFromBigInt` (115): `Schema.BigInt` decoded to `number` (the driver returns BIGINT as `bigint`).
- `EntrySql` (125): the row schema. `id: EventIdSchema`, `tag: EventTagSchema`, `payload: Schema.Any`, `backlinks: Record<string, EventIdSchema>`, `flat_ids: Array<EventIdSchema>`, `occurred_at`/`persisted_at`/`synced_at`: `Union[DateTimeUtcFromString, DateTimeUtcFromDate]`, `sequence_number: Union[NumberFromString, Number, NumberFromBigInt]`. Every id in `flat_ids` is validated on every decode.
- `decodeEntry` (141): `Schema.decodeUnknownEffect(EntrySql)`.
- `decodeOrReport` (148): `decodeLiveEventNode` then, on failure, `Effect.die(toDefect())` without a reporter, or log-debug + call `onUndecodable` + `Option.none()` with one.
- `NotifyPayload` / `decodeNotifyPayload` (167–171): `{ id, sequence_number }`, parsed from NOTIFY text.
- `GetStoredEvent` request (174–182) and `BATCHED_LOOKUP_MAX_IDS = 1000` (185).
- `makeCachedLookup` (191–329): builds the event cache. Returns `{ cache, getInFiber }`. Details under "Caches". Its `cacheHitsTotal` parameter is never used inside it.
- `ParentMeta` (332): `{ tag, flatIds, backlinkPaths }`, what append reads of an external parent.
- `PARENT_META_CACHE_CAPACITY = 50_000` (339).
- `tagSequenceIndexOf` (342): `${table}_tag_sequence_idx`.
- `TAG_LINEAGE` (368): the literal SQL expression `jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)`.
- `PER_TAG_READ_MAX_TAGS = 64` (389).
- `quoteIdentifier` (391): `"…"` with doubled quotes. Does not split `schema.table`.
- `buildLiveEventNode` (3638): maps the row to a `RawEventRecord`, runs `Effect.runSync` per node to bump `liveNodesCreatedTotal` and log debug, then calls the shared builder.

Inside `make` (closure state and helpers):

- Names: `table` (default `"events"`, 473), `syncStatusTable = ${table}_sync_status` (479), `migrationsTable = ${table}_backlink_migrations` (495), `effectiveBacklinksView = ${table}_effective_backlinks` (497), `schemaMetaTable = ${table}_schema_meta` (564).
- `localOnly` (485): `ReadonlySet<string>` from `resolveLocalOnlyTags` (dies on unknown tags or on any registry event that backlinks a local-only tag).
- Durations: `cycleInterval` (30 min), `livePollInterval` (5 s), `gapTimeout` (10 s), `stallWarnAfter` (2 min) (498–501). `live` (502), `onAppended` (503), `runMigrate` (505), `runBacklinkBackfill` (506).
- Metrics (511–551): see "Observability".
- `migrationDdl` (566), `ddlHash` (668), `migrateSchema` (671), `awaitMigrated` (1097), `instanceId` (1120).
- Query builders: `windowClause` (1131), `idsCondition` (1146), `idsClause` (1158), `pooledLineageClause` (1172), `buildSingleFilterCondition` (1182), `matchingRows` (1361).
- `checkConflicts` (1230), `queryCount` (1292), `queryStream` (1406), `queryEncodedStream` (1516).
- `parentMetaCache` (1558), `rememberParents` (1563), `cache`/`getInFiber` (1569).
- `storageError` (1584), `migrator` (1589), `getByIdMigrated` (1647), `commutativityReader` (1654), `materialiseMigrations` (1686).
- `getLatestSequenceNumber` (1695), `generateIds = makeUuid7s` (1710).
- `insertReplicatedEvent` (1730), `getPendingLocalEvents` (1855), `markEventsSynced` (1880), `getPendingChains` (1903), `allPendingChains` (1912).
- `notificationPubSub` (2054, unbounded), `liveQueryRetrySchedule` (2060), `startLive` (2068), `liveFrontier: Option<LiveFrontier>` (2154), `requireLive` (2158).
- Backfill: `backfillBatchSize = 500` (2178), `backfillTag` (2179), `migratedTags` (2235), `backfill` (2238).
- `subscriptionCounter` (2251, mutable `let`), `liveBatchSize = 1_000` (2252).
- `tagSequenceIndexed` (2260), `rangeColumns` (2271), `perTagRange` (2280), `readRange` (2291), `deleteEvents` (2366), `replicateFromRemote` (2430).

### Logic

#### Options (`PostgresStoreOptions`, 393–459)

| Option | Default | Effect in the code |
|---|---|---|
| `localOnlyTags` (from `LocalOnlyOptions`) | none | Tags never enqueued in the sidecar (2900–2902), filtered out of `getPendingLocalEvents`/`getPendingChains` (1867, 1930), reported as `localOnly` by `localStats` (2479), never `PENDING` for `deleteEvents` (2398). |
| `tableName` | `"events"` | Base name of every owned object. Not schema-qualified anywhere: `information_schema` checks hard-code `table_schema = 'public'` (611, 627, 1070) while `to_regclass(quote_ident(…))` follows `search_path`. |
| `listenCycleInterval` | 30 minutes | How long one LISTEN session lives before it is closed and reopened (2109). |
| `migrate` | `true` (with `live`); only explicit `true` without `live` | `runMigrate` (505). Also gates writing to the backlink-migration side table: `save` is a no-op when `options?.migrate === false` (1628) — note it checks the raw option, so with `live: false` and `migrate` unset it still writes. |
| `livePollInterval` | 5 seconds | The frontier tracker's tick when no wake arrives (`makeLiveFrontier`'s `pollInterval`). |
| `gapTimeout` | 10 seconds | Last-resort skip of a sequence gap; also bounds the initial-frontier wait. |
| `stallWarnAfter` | 2 minutes | Watchdog threshold per subscription (`watchSubscription`). |
| `backfillBacklinkMigrations` | `true` with `live` (if migrating); only explicit `true` without `live` | `runBacklinkBackfill` (506–508). |
| `live` | `true` | `false`: no frontier, no LISTEN, no schema wait (`awaitMigrated` only runs when `live`, 1118), backfill runs inline instead of forked (2247), `subscribe` dies (`requireLive`, 2158), `safeFrontier`/`safeFrontierChanges` are absent (3204), `subscribeToLatestSequence` emits the head once (3476). |
| `onAppended` | none | `sql.afterCommit(onAppended(lastSequenceNumber))` when the append inserted ≥1 event (2927–2929). Not called by `insertReplicatedEvent` or `deleteEvents`. |

#### Schema it owns (DDL quoted)

Hashed DDL (`migrationDdl`, 566–666; `ddlHash = hashDdl(statements)`, 668):

```sql
CREATE TABLE IF NOT EXISTS "<table>" (
  id TEXT PRIMARY KEY,
  sequence_number BIGINT GENERATED ALWAYS AS IDENTITY,
  tag TEXT NOT NULL,
  payload JSONB NOT NULL,
  backlinks JSONB NOT NULL,
  flat_ids JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  persisted_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tag ON "<table>" (tag);
CREATE INDEX IF NOT EXISTS idx_synced_at ON "<table>" (synced_at);
CREATE INDEX IF NOT EXISTS idx_lineage ON "<table>" USING GIN (flat_ids);
-- DO block: ADD COLUMN backlink_paths JSONB NOT NULL DEFAULT '{}' if information_schema lacks it
-- DO block: ADD COLUMN persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW() if information_schema lacks it
CREATE OR REPLACE FUNCTION notify_event_inserted() RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_notify('event_updates',
    json_build_object('id', NEW.id, 'sequence_number', NEW.sequence_number)::text);
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER trg_event_inserted
  AFTER INSERT ON "<table>" FOR EACH ROW EXECUTE FUNCTION notify_event_inserted();
```

- The sequence is the identity column's implicit sequence. `backlink_paths` exists only through the ALTER (it is not in the CREATE TABLE). The `persisted_at` DO block is redundant on a fresh table.
- `idx_tag`, `idx_synced_at`, `idx_lineage` are not prefixed by the table name. Index names are schema-wide in Postgres, so a second store table in the same schema gets none of them (`IF NOT EXISTS` sees the first table's index). `notify_event_inserted()` is one function for every table, and the channel `event_updates` is shared by every table.
- `idx_lineage` is created by the hashed DDL and then dropped by the unhashed block below once the (tag, ancestor) index is valid; the comment (818–821) says it stays in the DDL only to keep `ddl_hash` stable.

Unhashed objects (created every owner boot, catalog-checked, not fatal on failure):

- Meta table (672): `CREATE TABLE IF NOT EXISTS <table>_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`. Keys: `instance_id` (`gen_random_uuid()::text`, insert-if-absent, 683), `ddl_hash`, and `backlink_migrations:<tag>:<keys,…>` watermarks (2182).
- Sequence index (775–807): `CREATE INDEX [CONCURRENTLY] IF NOT EXISTS <table>_sequence_number_idx ON <table> (sequence_number)`. `CONCURRENTLY` is used unless the table is empty (769–774; on a failed emptiness probe it assumes `CONCURRENTLY`). An existing INVALID index only logs a warning.
- Lineage index (829–887): `CREATE INDEX [CONCURRENTLY] IF NOT EXISTS <table>_tag_lineage_idx ON <table> USING GIN ((jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)) jsonb_path_ops) WITH (fastupdate = off)`. Once valid, drops `idx_lineage` and `<table>_lineage_pathops_idx` (`DROP INDEX [CONCURRENTLY] IF EXISTS`, 838–858).
- Payload field indexes (906–944): for the hard-coded list `[{ tag: "UserAccountCreated", field: "authSystemId" }, { tag: "UserAccountCreated", field: "email" }]`: `CREATE INDEX [CONCURRENTLY] IF NOT EXISTS <table>_useraccountcreated_<field>_idx ON <table> ((payload->>'<field>')) WHERE tag = 'UserAccountCreated'`. Created whatever the registry is.
- Tag/sequence index (958–983): `CREATE INDEX [CONCURRENTLY] IF NOT EXISTS <table>_tag_sequence_idx ON <table> (tag, sequence_number)`.
- Sync-status sidecar (998–1005): `CREATE TABLE IF NOT EXISTS <table>_sync_status (event_id TEXT PRIMARY KEY REFERENCES <table> (id) ON DELETE CASCADE)`. A row means "authored here, not yet synced".
- Backlink-migration side table (1013–1024): `CREATE TABLE IF NOT EXISTS <table>_backlink_migrations (event_id TEXT NOT NULL, key TEXT NOT NULL, tag TEXT NOT NULL, target_id TEXT, PRIMARY KEY (event_id, key))`. No FK. `target_id` NULL = optional backlink migrated to absent.
- Effective-backlinks view (1029–1062), created only if absent (never replaced):

```sql
CREATE VIEW "<table>_effective_backlinks" AS
SELECT e.id, e.tag, e.sequence_number, e.occurred_at,
       COALESCE(m.migrated, '{}'::jsonb) || e.backlinks AS backlinks,
       e.backlinks AS stored_backlinks
FROM "<table>" e
LEFT JOIN (SELECT event_id, jsonb_object_agg(key, target_id) AS migrated
           FROM "<table>_backlink_migrations" WHERE target_id IS NOT NULL
           GROUP BY event_id) m ON m.event_id = e.id;
```

  The store never reads it (for SQL consumers only).
- Legacy migration (1068–1094): if both `is_replicated` and `is_synced` columns exist, `INSERT INTO <table>_sync_status SELECT id FROM <table> WHERE is_replicated = FALSE AND is_synced = FALSE ON CONFLICT DO NOTHING` in a transaction, then logs "legacy sync columns dropped". The `ALTER TABLE … DROP COLUMN` is commented out (1082–1085), so the columns stay, the log line is false, and the backfill re-runs on every owner boot.

#### Schema creation and migration

1. `runMigrate` true → `migrateSchema` (671): create the meta table, insert `instance_id`, read the stored `ddl_hash`. Equal → skip the hashed DDL. Different or absent → one transaction (`sql.withTransaction`, 750): `SELECT pg_advisory_xact_lock(2147483647)` (715–717; one key for every table), re-read the hash, run every hashed statement through `sql.unsafe(...)` (one command per prepared statement, hence the function/trigger split, 637–639), upsert `ddl_hash`. Then always run the unhashed block above.
2. `runMigrate` false and `live` true → `awaitMigrated` (1097): poll `SELECT value FROM <meta> WHERE key='ddl_hash'` every 2 s, up to 60 retries (about 2 minutes), then fail `EventStoreSchemaPendingError { table, expectedHash }`. A missing meta table (`SqlError`) maps to the same error.
3. Both false (`live: false` without `migrate: true`): no check at all.
4. Then `instanceId` is read from the meta table (1120). This fails with `SqlError` if the meta table does not exist (a `live: false` reader on a fresh database).

The comment at 712–714 states the rule: the self-service migration is only sound for additive DDL; a DROP or RENAME must be a manual migration.

#### `append` (2501–3016), step by step

The whole `Effect.gen` is wrapped, in this order: `withSpan("graph_eventstore.append")`, `sql.withTransaction`, then after-commit taps. So the transaction begins before step 1.

1. **Deprecated tags** (2517): `ensureEmittable(registry, tags)` fails `DeprecatedEventEmitted`. Runs inside the open transaction.
2. Span annotations and a debug log (2522–2536).
3. **occurredAt** (2546–2547): `now = DateTime.now` once; `occurredAts[i] = node.occurredAt ?? now`.
4. **Payload encoding** (2552–2564): `Schema.encodeEffect(registry.events[tag].payload)`. For a revised tag that schema is the read union `[current, upcast]` (`EventRegistry.ts:852`); the first member encodes. Failure → `ChainExecutionError`.
5. **Backlink resolution and id hashing** (2568–2641), one topological pass: a `NodeRef` resolves through `nameToId` (unknown or forward name → `ChainExecutionError`), an `InputSlot` fails `ChainExecutionError`, `null` fails `ChainExecutionError`, a string is taken as an existing id. `hashEvent({ tag, payload: encoded, occurredAt, backlinks: resolved })` gives the id. Named nodes fill `namedIds`.
6. **Lock** (2650): `SELECT pg_advisory_xact_lock(hashtext('graph_eventstore.append:<table>'))`. Held to commit. Purpose (comment 2643–2649): the conflict check sees every earlier commit, and commits land in `sequence_number` order. All appends, `insertReplicatedEvent` and `deleteEvents` on one table run one at a time. Isolation is the connection default (READ COMMITTED; the code sets none).
7. **Optimistic lock** (2663–2688), only with `validatedAgainst`: `checkConflicts(context, ids)` (1230). `pinnedFilters(context.filters)`: `None` (every filter advisory) → no check; `Some(pinned)` → for each pinned filter `buildSingleFilterCondition(f, { minSequenceNumber: atSequence + 1 })`, OR-ed (or `true` when the context had no filters at all, so any later event conflicts), then:

   ```sql
   SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
   FROM <table>
   WHERE (false OR (<filter 1 condition>) OR …)
     AND sequence_number > <atSequence>
     AND id NOT IN (<this chain's ids>)
   ```

   `count > 0` → `OptimisticLockError { expectedSequence: atSequence, actualSequence: max_seq }`, counted in `graph_eventstore_append_conflicts_total`. Excluding the chain's own ids makes a retried append that already landed not conflict with itself. Each pinned filter is exact (its own tag, predicate, window, lineage, ids), unlike `queryStream`'s pooled form.
8. **External parents** (2691–2739): every resolved backlink id not in the chain. Look each up in `parentMetaCache` (`Cache.getOption`), read misses in one `SELECT id, tag, flat_ids, backlink_paths FROM <table> WHERE id IN (…)`. `outermost` (2743) is true when the transaction depth is 0.
9. **Missing parent**: not checked. A parent id found neither in the chain nor in the table gives `parentTag = ""` and an empty closure contribution (2764, 2786); the tag check skips it (2797). The event is stored with a backlink to a non-existent event and an ancestor closure that lacks the parent's ancestors. `MissingCausalParent` is never raised by `append`.
10. **Ancestor closure** (2749–2769): `flatIds = parentIds ∪ (each in-chain parent's flatIds, if earlier) ∪ (each external parent's flat_ids)`, deduplicated by `Set`.
11. **Backlink tag check** (2790–2810): inline, per backlink, on the parent tag already in hand (in-chain from `resolvedNodes`, external from step 8): `backlinkTagMismatch(registry, node.tag, key, parentTag)` → `InvalidBacklinkTag`. Not `Commutativity.enforceBacklinkTags` (which memory and KV use).
12. **backlink_paths** (2812–2817): `backlinkPathEntry(definition, parentId, parentTag, parentPaths)` — `{ _id, …parent paths }`, under `[Tag]` for a union backlink. Materialised so commutativity can walk paths without reads.
13. **Cycle check**: none. Not reachable: a backlink can only name an earlier chain node or an existing id, and an id is the hash of its backlinks. `CycleDetected` is never raised.
14. **Commutativity** (2824–2843): `migrator.derivePending(...)` fills added backlinks a writer omitted; `enforceCommutativity(registry, nodes, commutativityReader)` fails `CommutativityViolationError`. `commutativityReader.node` reads a stored event with `getByIdMigrated` plus a second `SELECT backlink_paths FROM <table> WHERE id = $1`; `withTag` is `SELECT id FROM <table> WHERE tag = $1 AND id IN (…)`. Both run in the transaction's fiber.
15. **Insert** (2848–2888): rows with `payload`, `backlinks`, `flat_ids`, `backlink_paths` as JSON text, `occurred_at`, `persisted_at = synced_at = now`. `INSERT INTO <table> (…) VALUES … ON CONFLICT (id) DO NOTHING RETURNING id, sequence_number, tag`. `insertedIds` = returned ids. A conflicting row still draws an identity value: the number is burned and becomes a gap the frontier must resolve.
16. **Sidecar** (2900–2909): for returned rows whose tag is not local-only, `INSERT INTO <table>_sync_status (event_id) … ON CONFLICT (event_id) DO NOTHING`. Converged rows are not enqueued.
17. **lastSequenceNumber** (2915–2921): `SELECT COALESCE(MAX(sequence_number),0) FROM <table> WHERE id IN (<all chain ids>)`. Empty chain (2866–2870): `MAX(sequence_number)` of the whole table.
18. `onAppended` registered with `sql.afterCommit` (2927); metrics and span annotations; returns `{ ids, namedIds, insertedIds, lastSequenceNumber, parentsRead }`.
19. After the transaction: `rememberParents(parentsRead)` (only rows read by an outermost transaction), strip `parentsRead`, `materialiseMigrations` for chain events lacking an added key (errors logged, never fail the append), `tapError` logs at error level (including expected `OptimisticLockError`s), `SqlError` → `PersistedStorageError` with `describeSqlError`.

Batching: one multi-row INSERT per chain; one parent read per chain; no batching across appends (the lock serialises them). NOTIFY: one per inserted row, from the trigger, delivered at commit.

#### Query compilation (lineage, payload, windows, ids)

- **Single filter** (`buildSingleFilterCondition`, 1182): `(tag = $t AND <payload fragment> [AND sequence_number >= min] [AND sequence_number <= max] [AND occurred_at >= from::timestamptz] [AND occurred_at < to::timestamptz] [AND <tagLineageCondition>] [AND id IN (…) | AND false])`. Used by `checkConflicts` and by `captureContext`'s batched groups.
- **Payload predicates**: `jsonLogicToPostgresWhere(predicate, introspectSchema(registry.events[tag].payload), "payload")` returns a parameterised `Fragment` (`payload -> 'a' ->> 'b'`, `::NUMERIC`/`::TIMESTAMP`/`::TEXT` casts from the schema's encoded types; array containment as `(payload -> …) @> $json::jsonb`). It runs against the stored (encoded) payload; rows stored under an older `revisePayload` shape are matched in their old shape. `json-logic-effect` throws `JsonLogicError` (12 `throw` sites) on an unsafe or undeclared path; inside the store's generators that is a defect.
- **Lineage**: `tracesTo` values flattened to one ancestor list. Probed as `jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> '{"<tag>":[…]}'::jsonb`, which matches the GIN `jsonb_path_ops` expression index exactly (one entry per (tag, ancestor) pair). The doc comments in `GraphEventStoreClient.ts` (`queryStream`: "GIN index on flat_ids") describe the older index.
- **Multi-filter reads** (`matchingRows`, 1361; `queryCount`, 1292): `tag IN (all tags) AND sql.and(every filter's payload fragment) [seq bounds] <windowClause> <idsClause> <pooledLineageClause> ORDER BY sequence_number ASC`. `windowClause` and `idsClause` are OR-ed per filter (`(tag = t AND window)` …), so they never cross tags. Payload predicates are AND-ed across all filters (TODO at 1387: "can drop valid events"), and the lineage ancestors of all filters are pooled into one probe per tag (`pooledLineageClause`, 1172), so every row must reach every filter's ancestors. `FilterMatch.filterMatcher` documents the pooled lineage as "the stores' existing semantics"; the AND-ed predicate is not shared by `filterMatcher`, which evaluates payload per filter.
- `advisory` has no effect on reads; only `checkConflicts` reads it.

#### Reads and decoding

- **`queryStream`** (1406): builds `matchingRows`, then **executes `query.raw` eagerly** inside a `logDebug` argument (1438) — `Statement.raw` runs the statement (`effect/dist/sql/Statement.js:787`), so every call runs the full SELECT once at call time and discards it, whatever the log level; errors of that run are swallowed (`Effect.catch(() => Effect.void)`). Then `query.stream` → per row: a `Stream.tap` that, for every row, logs each filter's predicate and `JSON.stringify(introspectedSchema)` at debug (1442–1460; arguments are evaluated even when debug is off) → `decodeEntry` → `decodeOrReport(…, readOptions?.onUndecodable)` → drop `None` → `migrator.apply` → count. `onEnd` bumps `graph_eventstore_queries_total`. Errors map to `PersistedStorageError { message: describeSqlError(e), cause }`, built inside `Effect.runSync` (logging there runs outside the stream's fiber).
- **`queryEncodedStream`** (1516): same statement, no extra `raw` run, `decodeEntry` then `buildEncodedEventNode`; no payload decode, no migration, no `onUndecodable`.
- **`queryCount`** (1292): `SELECT COUNT(*)` with the same WHERE as `matchingRows`; also runs `query.raw` for its debug log (1350), so a count runs the count twice.
- **`decodeLiveEventNode`** (3591): registry lookup by tag (`UNKNOWN_TAG`), `Schema.decodeUnknownResult(definition.payload)` (the registry's payload schema, which for a revised tag is the union with the upcast member, so old shapes upcast here), `PAYLOAD` on failure with `formatIssue`. Success → `buildLiveEventNode` → shared `LiveEventNodeBuilder.buildLiveEventNode` (ghost backlinks; required keys are ids, optional keys `Option`s; `encodedPayload` = stored payload; `encodedBacklinks` = stored backlinks; `ancestorClosure` = `flat_ids`).
- **`getById`** (3237): `Cache.get(cache, id)` (batched lookup, see Caches), bumps `cacheHitsTotal` unconditionally (a miss counts as a miss and a hit), then `migrator.apply`. Undecodable rows die (`toLiveEventNode`).
- **`readRange`** (2291): `perTag` when `tags` is given, non-empty, ≤ 64 tags, and `tagSequenceIndexed` (catalog check cached 1 h when valid, 1 min otherwise). Per-tag form (`perTagRange`, 2280):

  ```sql
  SELECT * FROM (
    (SELECT <cols>, pg_column_size(payload)+pg_column_size(backlinks)+pg_column_size(flat_ids) AS stored_bytes
       FROM "<table>" WHERE tag = $4 AND sequence_number > $1 AND sequence_number <= $2
       ORDER BY sequence_number LIMIT $3)
    UNION ALL (… tag = $5 …) …
  ) r ORDER BY sequence_number LIMIT $3
  ```

  Otherwise `WHERE sequence_number > after AND sequence_number <= upTo [AND tag IN (…)] ORDER BY sequence_number LIMIT limit`. Retried with `liveQueryRetrySchedule`. Each row: `UNKNOWN_TAG` → dropped; `PAYLOAD` → the `UndecodableEvent` itself as the item; success → `migrator.apply`. `complete` = last row's sequence when `rows.length === limit` (counting dropped rows), else `upTo`.
- **`unregisteredTagsBetween`** (3214): `SELECT tag, count(*), max(sequence_number) FROM <table> WHERE sequence_number > $after AND sequence_number <= $upTo AND tag NOT IN (<registry tags>) GROUP BY tag ORDER BY tag`.
- **`getLatestSequenceNumber`** (1695): `SELECT COALESCE(MAX(sequence_number), 0)`. Error message reads "error in subscribe.live" whatever the caller.

#### `captureContext` (3275–3454)

1. `atSequence = this.getLatestSequenceNumber` (committed MAX, not the safe frontier; sound here because every writer takes the append lock and the conflict check is `> atSequence`).
2. Filters are grouped by `JSON.stringify([eventTag, payloadPredicate, occurredAt.from, occurredAt.to, advisory !== undefined])` (3330).
3. A group of one → `queryStream([filter], atSequence, 0)` (3379), which runs the eager `query.raw` described above at capture time.
4. A larger group → one statement `WHERE cond_1 OR … OR cond_N ORDER BY sequence_number` (each `cond_i` from `buildSingleFilterCondition` with `maxSequence`), wrapped in `Effect.cached` so the first member stream consumed runs it once; rows decoded (undecodable → die) and migrated; each member stream re-filters with its own `filterMatcher([filter])`.
5. Returns `{ streams, atSequence, filters }`. Any error is replaced by `new PersistedStorageError()` with no message and no cause (3450), after logging inside `Effect.runSync`.

#### Caches

| Cache | Where | Key → value | Size / TTL | Filled | Invalidated |
|---|---|---|---|---|---|
| Event cache (`cache`) | `makeCachedLookup` 304 | id → registry-erased `LiveEventNode` (pre-migration) | 10 000 entries, 5 minutes | On a `Cache.get` miss via `batchedLookup`; by `getInFiber` with `Cache.set` | `deleteEvents` (2420); otherwise only by TTL/capacity. Events never change, so staleness is not a concern. |
| Batched lookup | `batchedResolver` 251 | `GetStoredEvent` requests | 1000 ids per statement | Misses requested together (`Effect.request`) → `SELECT … WHERE id = ANY($1::text[])` via `sql.unsafe(...).withoutTransform`; each entry completes alone (not found → `EventNotFoundError`, decode failure → that entry dies, `SqlError` → every entry of the chunk fails) | — |
| `getInFiber` path | 318 | — | — | On miss, runs the single-id `lookup` (211) in the caller's fiber (so inside `append`'s transaction it uses the transaction's connection), then `Cache.set` | — |
| Parent meta cache | 1558 | id → `ParentMeta` | 50 000 entries, `Duration.infinity` | Only after an outermost append commits, with rows that append read (`rememberParents`, 2970) | `deleteEvents` (2420) |
| Migration materialisation | `<table>_backlink_migrations` (durable) | (event_id, key) → target | unbounded | `migrator` `save` (1617), owner only | `deleteEvents` deletes the event's rows |
| `tagSequenceIndexed` | 2260 | — | `cachedWithTTL` 1 h (valid) / 1 min | first `readRange` | TTL |
| Captured batch rows | `captureContext` 3385 | per group | per context | first member consumed | never (bounded by `atSequence`) |

`getById` uses `Cache.get`, whose lookup runs under the context the cache was built with, not the caller's transaction (the comment at 312–317 explains why `getInFiber` exists for `append`). A `getById` issued inside a caller's transaction therefore borrows a second pool connection.

#### `addBacklink` migration on read

`migrator = makeBacklinkMigrator(registry, { fetchRaw: getInFiber…, materialisation: { load, save } })` (1589). `load` reads `<table>_backlink_migrations` for one event (errors → derive, logged at debug). `save` inserts `ON CONFLICT (event_id, key) DO NOTHING`, skipped unless `migrate !== false`. Every node returned by `queryStream`, `getById`, `subscribe`, `readRange`, `getPendingLocalEvents`, and `captureContext` batches goes through `migrator.apply`. `queryEncodedStream` does not. Fresh writes lacking an added key are materialised after commit (`materialiseMigrations`, 1686, best effort). The startup backfill (2178–2249) walks each migrated tag in batches of 500 (`WHERE tag = $t AND sequence_number > $after AND (NOT jsonb_exists(backlinks, k1) OR …)`), applies `getByIdMigrated` with concurrency 4, and stores a watermark per `(tag, keys)` in the meta table; forked in the layer scope with `live`, inline without it; failures are logged and resume next boot.

#### Live delivery and `subscribe` (3021–3198)

`startLive` (2068), only with `live`: `makeLiveFrontier({ sql, table, pollInterval, gapTimeout })`; fork `liveFrontier.run` with `Effect.forkScoped`; fork the LISTEN loop: `runListenSession({ config: sql.config, channel: "event_updates", cycleInterval, pingInterval: 30 s, pingTimeout: 10 s, onNotification, onListening: wake + resolve firstListen })`, `Effect.retry` (exponential from 1 s capped at 30 s, jittered, unbounded), `Effect.repeat(Schedule.forever)`, forked scoped. `make` waits up to 5 s for the first LISTEN (2140) and only warns on timeout. `onNotification` wakes the frontier and publishes the parsed `{ id, sequence_number }` to `notificationPubSub` (unbounded); the payload plays no part in delivery.

`subscribe(filters, options)`:

1. `requireLive` (dies without `live`).
2. `cutoff = liveFrontier.refresh` (a scan now; returns the safe frontier).
3. `start = sequenceStart(options.from, instanceId, cutoff)`: `undefined`/`"beginning"` → 0, `"now"` → cutoff, a token → its `seq` if it is a `seq` envelope whose `instance` is absent or equals this table's `instance_id`, else 0 (`Cursor.ts:88`).
4. `matcher = filterMatcher(filters)`; `tags` = distinct filter tags; `liveStart = max(start, cutoff)`; `hwm` ref.
5. **Backlog** (3076): if `start < cutoff`, `SELECT … WHERE sequence_number > start AND sequence_number <= cutoff AND tag IN (tags) ORDER BY sequence_number ASC` streamed; not retried.
6. **Live** (3095–3158): `Stream.paginate` over `liveStep`: resolve `until` to a sequence number by `SELECT sequence_number FROM <table> WHERE id = $until` (repeated each step until found); stop when `until ≤ hwm`; wait for `frontier > hwm` on `SubscriptionRef.changes`; `bound = min(until, frontier)`; `SELECT … WHERE sequence_number > hwm AND sequence_number <= bound AND tag IN (tags) ORDER BY sequence_number LIMIT 1000` retried with `liveQueryRetrySchedule` (exponential 1 s, capped 30 s, jittered, 10 recurrences, then the stream fails); `next = last row's seq` if a full batch, else `bound`.
7. Each row: `decodeEntry` → `decodeOrReport(…, options.onUndecodable)` (a skipped row still advances `hwm`) → `migrator.apply`.
8. A `watchSubscription` watchdog is forked into the caller's scope (it outlives a stream that ended by `until` until the scope closes).
9. Concatenate backlog and live, map errors to `PersistedStorageError`, filter with `matcher` in JS — tag, pooled lineage, window, ids and payload per filter, on the decoded payload (`n.payload`) — and wrap as `{ event, cursor: seqCursorFor(instanceId)(sequenceNumber) }`.

The seam: the position is fixed when the effect runs (cutoff), the backlog ends at cutoff and the live part starts at cutoff, so nothing is dropped or repeated, and nothing depends on a NOTIFY being heard. Payload predicates here are evaluated by `json-logic-js` on decoded values, whereas `queryStream` evaluates them in SQL on stored values; the two can disagree for fields whose decoded and encoded forms differ (dates, sets).

`subscribeToLatestSequence` (3456): the current MAX, then (with `live`) every `sequence_number` from `notificationPubSub`. The channel is shared by every table whose trigger calls `notify_event_inserted()`, so numbers from other tables in the same database appear in this stream. The stream emits one value per inserted row, and values can be above the safe frontier.

`safeFrontier` = `SubscriptionRef.get(frontier)` (no scan; lags by up to one poll interval); `safeFrontierChanges` = `SubscriptionRef.changes(frontier)` (current value first).

#### Sync bookkeeping

- `insertReplicatedEvent` (1730): in a transaction: the append lock; `SELECT id, tag, flat_ids FROM <table> WHERE id IN (<parents>)` (error drops `cause`); a missing parent → `MissingCausalParent`; a parent of the wrong tag → `InvalidBacklinkTag` (inline `backlinkTagMismatch`); closure = parents ∪ their `flat_ids`; `INSERT … ON CONFLICT (id) DO NOTHING` with `persisted_at = event.persistedAt ?? now`, `synced_at = now`. No sidecar row, no `backlink_paths` (column default `{}`), no hash re-verification, no registry check of the tag (an unknown tag is stored), no `onAppended`, no metrics. After commit, `materialiseMigrations` if a migrated key is missing.
- `getPendingLocalEvents` (1855): `SELECT e.* FROM <table> e JOIN <table>_sync_status s ON s.event_id = e.id ORDER BY e.sequence_number`, drop local-only tags, decode with `toLiveEventNode` (undecodable dies), migrate. Unbounded.
- `markEventsSynced` (1880): `DELETE FROM <table>_sync_status WHERE event_id IN (…)`. Ignores local-only and unknown ids by construction.
- `getPendingChains` (1903) → `allPendingChains` (1912): a non-empty `scope` dies ("implemented only by the KV store"). Otherwise the same sidecar join, local-only dropped, adjacency built from backlinks among pending events, roots = events with no pending parent, BFS components from each root, Kahn topological sort per component, one `EventChain { chainId: uuid7, events, createdAt: now, deviceId }` per component (`as EventChain` cast). Then `selectPendingChains(chains, options)` applies `admit`, `maxChains`, `maxEvents` after building everything.
- `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` (2448–2455): `Effect.die(new Error("… is implemented only by the KV store"))`.
- `replicateFromRemote` (2430): `Effect.die(new Error("replicateFromRemote is not supported on the server-side Postgres store"))`.
- `localStats` (2460): `SELECT e.tag, COUNT(s.event_id)::int AS pending, (COUNT(*) - COUNT(s.event_id))::int AS received FROM <table> e LEFT JOIN <sidecar> s … GROUP BY e.tag`. `uploaded` and `blocked` are always 0; a local-only tag reports everything as `localOnly`.
- On a hub, events appended by commands get a sidecar row that nothing deletes (the hub never calls `markEventsSynced`); events arriving from phones come through `insertReplicatedEvent` (`SyncServer.ts:363`) and get none.

#### `deleteEvents` (2366–2428)

Dedupe; empty → 0. In a transaction: the append lock; `SELECT e.id, e.tag, (s.event_id IS NOT NULL) AS unsynced FROM <table> e LEFT JOIN <sidecar> s … WHERE e.id = ANY($1)`; descendants:

```sql
SELECT DISTINCT a.ancestor
FROM <table> e, jsonb_array_elements_text(e.flat_ids) AS a(ancestor)
WHERE e.flat_ids ?| $1::text[] AND NOT (e.id = ANY($1::text[])) AND a.ancestor = ANY($1::text[])
```

`refusalOf(candidates with pending = unsynced && !localOnly, held)` → `EventDeletionRefused` (nothing deleted). Then `DELETE FROM <migrations> WHERE event_id = ANY($1)`, `DELETE FROM <table> WHERE id = ANY($1)` (sidecar cascades). After commit, both caches invalidate the ids. The comment (2360) says the descendant check uses the `flat_ids` GIN index; the init block drops every index on bare `flat_ids` once the (tag, ancestor) index is valid, so on a migrated store this is a sequential scan. A deleted row's number becomes a gap for readers that have not passed it.

#### Layers

`PostgresStoreLayer` (3492): `base = Layer.effect(EventStore, make(…))`; `Layer.mergeAll(base, projectLayer(base, EventStore, EventStoreReader, …), projectLayer(base, EventStore, EventStoreWriter, …))`. Sharing one instance relies on Effect's layer memoisation by reference (not verified at runtime here). Reader members: `registry`, `getLatestSequenceNumber`, optional `safeFrontier`, `safeFrontierChanges`, `readRange`, `unregisteredTagsBetween`, `getById`, `queryStream`, `queryEncodedStream`, `queryCount`, `subscribe`, `subscribeToLatestSequence`, `captureContext`, `getPendingLocalEvents`, `getPendingChains`. Writer members: `registry`, `append`, `replicateFromRemote`, `insertReplicatedEvent`, `markEventsSynced`. `deleteEvents`, `localStats`, parking and `scopeProgress` are only on `EventStore`. `PostgresReaderLayer` and `PostgresWriterLayer` each call `make` themselves (a second LISTEN connection, frontier, caches) and repeat the projection objects verbatim (duplicated at 3499–3519 / 3542–3562 and 3520–3526 / 3577–3583).

#### Error handling

Typed failures: `PersistedStorageError` (SQL errors, usually with `describeSqlError` message; several sites drop `cause`: 1766, 1830, 1865, 1890, 1928, 2498), `OptimisticLockError`, `MissingCausalParent`/`InvalidBacklinkTag` (replicated insert), `InvalidBacklinkTag`, `CommutativityViolationError`, `DeprecatedEventEmitted`, `ChainExecutionError`, `EventNotFoundError`, `EventDeletionRefused`, `EventStoreSchemaPendingError`. Defects: undecodable rows on reads without a reporter (`StoredPayloadUndecodable`), JSONLogic compile errors, `requireLive`, the five KV-only methods, `getPendingChains(scope)`, `replicateFromRemote`, local-only misconfiguration. Swallowed: index creation/drop failures and view creation (warnings), migration-table load errors (debug), materialisation failures (warning), backfill failures (warning), the debug `query.raw` errors, frontier scan failures (warning, next tick), watchdog check failures.

#### Observability

Metrics: `graph_eventstore_appends_total`, `graph_eventstore_append_latency_ms` (histogram 10…10000), `graph_eventstore_events_appended_total` (inserted only), `graph_eventstore_append_conflicts_total`, `graph_eventstore_queries_total` (queryStream/queryEncodedStream end), `graph_eventstore_cache_hits_total` (every `getById`), `graph_eventstore_cache_misses_total`, `graph_eventstore_subscription_events_total` (declared, never updated), `graph_eventstore_live_node_instances_created_total` (per node, via `Effect.runSync`). Commented-out: query latency, ghost fetch count/latency. Spans: `graph_eventstore.client.make` (root), `graph_eventstore.init.*` (one per DDL step), `graph_eventstore.append`, `graph_eventstore.check_conflicts`, `queryStream`, `queryEncodedStream`, `queryCount` (no prefix), `graph_eventstore.cache_lookup`, `graph_eventstore.getById`, `graph_eventstore.captureContext`, `graph_eventstore.subscribe`, `graph_eventstore.read_range`, `graph_eventstore.live_frontier`, `graph_eventstore.listen_cycle_loop`, `graph_eventstore.backlink_migration_backfill`, `postgres_eventstore.insert_replicated_event`, `postgres_eventstore.get_pending_local_events`, `postgres_eventstore.mark_events_synced`, `postgres_eventstore.get_pending_chains`, `postgres_eventstore.delete_events`. Logs: init progress at info, most per-call detail at debug.

#### Limits and magic numbers

Event cache 10 000 / 5 min; parent cache 50 000 / ∞; batched lookup 1000 ids; per-tag range ≤ 64 tags; live batch 1000; frontier scan 5000 (PostgresLiveDelivery); backfill batch 500, concurrency 4; migration lock key 2147483647; schema wait 2 s × 60; first LISTEN wait 5 s; ping 30 s / timeout 10 s; live read retry 10 times; index-validity cache 1 h / 1 min.

#### Assumptions about the PgClient

Most statements use the default transform (`sql\`…\``), some `.withoutTransform`, and `sql.unsafe` calls neither. Row field access is by snake_case names (`max_seq`, `flat_ids`, `sequence_number`), so a `PgClient` configured with `transformResultNames` would break the default-transform reads (decoding `EntrySql` would fail). Not exercised by any test (not verified beyond reading).

### Tests

- `test/PostgresGraphEventStore.test.ts` (607): lineage persist/query via `tracesTo`; a performance run; polymorphic ghost traversal; two appends validated against one context cannot both commit (advisory lock); a fresh store ends with a valid (tag, ancestor) index and no `flat_ids` index, existing `flat_ids` indexes are dropped, a tagged `tracesTo` is planned on the index; payload field indexes exist and are scoped to `UserAccountCreated`; `live: false` appends and reads by sequence without LISTEN/frontier/subscriptions; `readRange` per tag merges in sequence order and cuts at the limit; local-only tags (fixture at line 40).
- `test/PostgresBatchedLookup.test.ts` (154): concurrent `getById` misses are one read; a missing id fails alone.
- `test/PostgresParentCache.test.ts` (172): an external parent is read once; cached rows produce the same stored rows as a cold store; a rolled-back transaction caches nothing; concurrent appends off one parent all write its closure.
- `test/PostgresRegistryEvolution.test.ts` (143): added backlinks derived and materialised in the side table; appending a deprecated event fails while stored ones still read.
- `test/PostgresLiveDelivery.test.ts` (194): a commit out of sequence order waits for the lower number; a gap whose writer never ends is skipped after `gapTimeout`.
- `test/projector/Feed.pg.test.ts`, `FeedLoad.pg.test.ts`, `Undecodable.pg.test.ts` (and other `*.pg.test.ts`, gated by `PROJECTOR_IT=1`): the shared feed over `readRange`/`safeFrontierChanges`; undecodable rows reported per event and named-defect failures for reads that did not ask; `unregisteredTagsBetween`.
- `test/fixtures.ts`: `TestSqlLayer` (localhost, database `routelab`), `MainTestLayer` (`tableName: "test_events"`).

Not tested against Postgres (no Postgres test mentions them): `deleteEvents`, `insertReplicatedEvent`, `getPendingChains`, `getPendingLocalEvents`, `markEventsSynced`, `localStats`, `queryEncodedStream`, `onAppended`, `subscribe`'s `from`/`until` cursor semantics outside the projector tests, `captureContext`'s batched groups, multi-filter `queryStream` semantics, the legacy sync-column migration, `migrate: false` waiting.

### Notes

- Stale comment: 3006–3008 says payload encoding happens before the transaction; the encode is inside the `Effect.gen` that `sql.withTransaction` wraps (2968).
- Stale comment: 2360 ("descendant check goes through the `flat_ids` GIN index") — see `deleteEvents`.
- Stale doc in the interface: `queryStream`'s "Optimized with GIN index on `flat_ids`" (`GraphEventStoreClient.ts:752`); the store now probes the (tag, ancestor) expression index.
- False log: "legacy sync columns dropped" (1086) after the drop was commented out.
- `EntrySql`'s comment (133) is a first-person stream of thought about date parsing.
- `insertReplicatedEvent` has two consecutive JSDoc blocks (1716–1729); the first says "Backlinks not validated", which is no longer true.
- `getLatestSequenceNumber`'s error message "error in subscribe.live" (1704) is wrong for every caller.
- Casts: `rows as unknown as Arr.NonEmptyReadonlyArray<Record<string, unknown>>` (1638, 2882, 2906; `sql.insert` overload loses the index signature), `append(...) as any` (3016) and `subscribe(...) as any` (3198) with stated TS limitations, `// @ts-expect-error` in `captureContext` (3278), `Cache.get(...) as Effect<LiveEventNode<R, T>…>` (3246), `as EventChain` (2027), several `row.x as string`.
- Dead: `Chunk` import (12) unused; `subscriptionEventsTotal` (538) never updated; `cacheHitsTotal` parameter of `makeCachedLookup` (195) unused; commented-out metrics (527–531, 541–551).
- RouteLab leftovers in code: the hard-coded `UserAccountCreated` payload indexes (910–911); comments citing production incidents and dates (2026-11-06, 2026-11-08, 2026-11-09), "Lambda→RDS", "gql-api", "serverless leapfrog", "the Observer", "chained lineage filters §…", "analytics projector performance §4"; test database name `routelab`.
- `instance_id` changes if the meta table is recreated; every outstanding cursor then replays from 0 (intended by `Cursor.ts`).

---

## `PostgresLiveDelivery.ts` (536 lines)

**Purpose.** The machinery behind Postgres live delivery, marked `@internal`: the safe-frontier tracker (`makeLiveFrontier`), a per-subscription stall watchdog (`watchSubscription`), and a self-owned LISTEN connection (`runListenSession`). Subscriptions read by sequence up to the frontier; NOTIFY only wakes the tracker early. The module doc (1–30) gives the soundness argument for waiting out gaps via `pg_locks`.

**Entry points.** Internal only.

**Imports.** Internal: none. External: `effect` (Cause, Data, Deferred, Duration, Effect, Exit, HashSet, Option, Queue, Redacted, Ref, Schedule, Semaphore, SubscriptionRef), `effect/Array`, `effect/Clock`, `pg` (node-postgres, `Pg.Client`, `Pg.escapeIdentifier`, types), `effect/sql/SqlError` (type), `@effect/sql-pg` (type `PgClient`).
**Imported by.** Source: `GraphEventStoreClientPostgres.ts`. Tests: none directly; `test/PostgresLiveDelivery.test.ts` and the projector `*.pg.test.ts` exercise it through the store.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `PendingGap` | interface | `{ upTo: number; holders: HashSet<string>; since: number }` | A gap being waited on: the visible number above it, the open writers' virtual xids when first seen, first-seen time. |
| `FrontierState` | interface | `{ frontier: number; pending: Option<PendingGap> }` | Tracker state. |
| `FrontierView` | interface | `{ frontier; advancedAt; pending }` | What the watchdog reads. |
| `LiveFrontier` | interface | `{ frontier: SubscriptionRef<number>; view: Ref<FrontierView>; wake: Effect<void>; refresh: Effect<number, SqlError>; run: Effect<never> }` | The tracker handle. |
| `contiguousEnd` | fn | `(frontier: number, seqs: ReadonlyArray<number>) => number` | End of the run `frontier+1, frontier+2, …` in ascending `seqs`. |
| `makeLiveFrontier` | fn | `(options: { sql: PgClient; table: string; pollInterval: Duration; gapTimeout: Duration; scanLimit?: number }) => Effect<LiveFrontier, SqlError>` | Builds the tracker; waits for the initial frontier. |
| `HighWaterMark` | interface | `{ seq: number; at: number }` | A subscription's position and when it last moved. |
| `watchSubscription` | fn | `(options: { subscription; table; hwm: Ref<HighWaterMark>; view: Ref<FrontierView>; globalMax: Effect<number, unknown>; stallAfter: Duration }) => Effect<never>` | Warning-only stall watchdog. |
| `ListenConnectionError` | class (`Data.TaggedError`) | `{ reason: string; cause?: unknown }` | Why a LISTEN session ended badly. |
| `runListenSession` | fn | `(options: { config: PgClientConfig; channel; cycleInterval; pingInterval; pingTimeout; onNotification: (payload: string) => Effect<void>; onListening: Effect<void> }) => Effect<void, ListenConnectionError>` | One LISTEN session: fails on break or unanswered ping, succeeds after `cycleInterval`. |

### Internal (non-exported) functions and state

- `disjoint` (105): `HashSet` intersection is empty.
- In `makeLiveFrontier`: `scanLimit` (default 5000), `maxSequence` (120), `scan(after)` (125), `holders` (136), `resolvePending` (146), `step` (174), `drive` (205), `initialFrontier` (212), `frontier` SubscriptionRef, `view` Ref, `wakeQueue` (`Queue.sliding<void>(1)`, 244), `publish` (246), `state` Ref (263), `lock` (`Semaphore.make(1)`, 267), `refresh` (268), `tick` (277).
- `clientConfig` (389): `PgClientConfig` → `Pg.ClientConfig`; resolves a password given as an Effect (rotating credentials) or `Redacted`; copies url, user, host, database, ssl, port, stream; `connectionTimeoutMillis` from `connectTimeout` (default 10 s); `application_name = <applicationName ?? "@effect/sql-pg">:listen`; `keepAlive: true`.
- `destroySocket` (418): reaches into `client.connection.stream.destroy()` (cast) when `end()` hangs.

### Logic

**Safe frontier.** Definition (module doc): the highest S such that every number ≤ S is committed and visible or will never appear. Statements:

```sql
SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM <table>;               -- maxSequence
SELECT sequence_number FROM <table> WHERE sequence_number > $after
  ORDER BY sequence_number ASC LIMIT 5000;                                       -- scan
SELECT DISTINCT virtualtransaction AS vxid FROM pg_locks
WHERE locktype = 'relation'
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND relation = to_regclass(quote_ident($table))
  AND mode = 'RowExclusiveLock'
  AND pid IS DISTINCT FROM pg_backend_pid();                                     -- holders
```

`step(state)`: (1) `resolvePending`: if a gap is pending and the current holders are disjoint from the holders recorded when it was seen, jump to `gap.upTo`; else if it has waited ≥ `gapTimeout`, log a warning and jump anyway; else keep. (2) `scan(frontier)`, `end = contiguousEnd`, `top` = last scanned. (3) A pending gap below `end` is dropped. (4) If `top > end` and nothing pending: read holders; none → frontier = `top` (a burned or rolled-back number with no writer open is skipped at once); some → frontier = `end`, pending `{ upTo: top, holders, since: now }`. Else frontier = `end`. `more` = full scan and frontier reached `top`; `drive` repeats while `more`.

Soundness (module doc 18–27): a missing g below a visible M was allocated before M; its writer holds `RowExclusiveLock` on the table from before allocation until it ends; holders read after the scan therefore include g's writer if still open; once they have all ended, g is resolved. With the store's append lock, gaps come mainly from `ON CONFLICT DO NOTHING` burns, rollbacks and deletes; any unrelated long transaction that wrote to the table delays gap resolution until it ends or `gapTimeout` passes.

**Initial frontier** (212): `top = MAX`, then wait (polling holders every 50 ms, up to `gapTimeout`) until none of the writers open at start remain; warn if some still are; frontier starts at `top`.

**Concurrency.** `refresh` holds a one-permit semaphore around `state` → `drive` → `state` → `publish`. `publish` updates `view` (frontier never decreases; `advancedAt` only on advance) and sets the `SubscriptionRef` only when it advanced. `tick`: `Queue.take(wakeQueue)` with `timeoutOption(pollInterval)`, then `refresh`; scan failures are logged and retried next tick; interruption propagates (comment 280–282 cites a CLI that never exited). `run = Effect.forever(tick)`. `wake` offers to a sliding queue of one, so wakes coalesce.

**How it feeds the store.** `subscribe` calls `refresh` once to get its cutoff and then waits on `SubscriptionRef.changes(frontier)`; `safeFrontier`/`safeFrontierChanges` expose the same ref; the projector feed (`projector/Feed.ts`) wakes on `safeFrontierChanges`. NOTIFY → `wake`; a LISTEN (re)connect → `wake` (`onListening`); otherwise the poll.

**Stall watchdog** (317–372): every `max(1 s, stallAfter/4)` (30 s by default): if the frontier has not advanced for `stallAfter` and `globalMax > frontier` → warn "frontier stalled"; else if the subscription's hwm has not moved for `stallAfter` and `frontier > hwm` → warn "stalled behind the safe frontier". At most one warning per `stallAfter`. Never restarts anything. Failures skipped; interruption ends it.

**LISTEN connection** (389–536). One `Pg.Client` per session, built from the PgClient's config (not `PgClient.listen`, so a broken socket is an error, and closing never waits for UNLISTEN). Acquire: `connect()` with a no-op `error` handler, timed out at `pingTimeout`. Release: `end()` with a 2 s timeout, else destroy the socket. Handlers (acquired/released as a resource): `notification` (matching channel → unbounded queue), `error`/`end` → complete `failed` with `ListenConnectionError`. Then `LISTEN "<channel>"` (timed out at `pingTimeout`), `onListening`, and race: `failed` / drain (queue → `onNotification`, forever) / ping (`SELECT 1` every `pingInterval`, each timed out at `pingTimeout`) / `sleep(cycleInterval)` (success). Reconnection lives in the store: retry with exponential backoff (1 s → 30 s cap, jittered, unbounded), then `repeat` forever (2124–2129). The LISTEN connection needs a session-mode connection to the server; through a transaction-mode pooler LISTEN does not hold (not handled in code).

**Error handling.** `SqlError` from scans flows to `refresh`'s caller (subscribe maps it) or is logged by `tick`. LISTEN failures are `ListenConnectionError` with a reason string: "password lookup failed", "connect failed", "connect timed out", "connection error", "connection ended", "LISTEN failed[: timed out]", "ping failed[: timed out]".

### Tests

`test/PostgresLiveDelivery.test.ts`: out-of-order commit (N+1 visible before N) is held until N commits; a gap whose writer never ends is skipped after `gapTimeout`. `test/projector/Feed.pg.test.ts`: late join under concurrent appends with writers holding transactions open, exactly once in order. `contiguousEnd`, the watchdog and LISTEN reconnection have no direct test (not visible).

### Notes

- `contiguousEnd`, `PendingGap`, `FrontierState`, `FrontierView`, `ListenConnectionError` are exported but used only inside this module and the store (grep).
- `destroySocket` depends on node-postgres internals (`client.connection.stream`), with a cast.
- `holders` treats every `RowExclusiveLock` holder on the table as a possible gap owner, including `deleteEvents` and any external writer; this is conservative, not wrong.
- `Effect.timeoutOrElse` on connect uses `pingTimeout` (10 s), independent of `connectionTimeoutMillis`.

---

## `PostgresUtils.ts` (210 lines)

**Purpose.** Turning Postgres failures into readable text and log fields. `describeSqlError` is used by the store for every `PersistedStorageError.message`; `failureFields`/`failureMessage` are used by the projector drain (`projector/Drain.ts`). Despite the name, nothing in it talks to Postgres; it inspects error objects.

**Entry points.** `postgres.ts`: `describeSqlError`. `index.ts` (package root): `failureFields`, `failureMessage` (index.ts:50).

**Imports.** Internal: none. External: `effect/sql/SqlError` (`isSqlError`), `effect` (Cause, Option, pipe, Predicate), `effect/Array`.
**Imported by.** Source: `GraphEventStoreClientPostgres.ts`, `index.ts`, `postgres.ts`, `projector/Drain.ts`. Tests: `test/FailureFields.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `describeSqlError` | fn | `(error: unknown) => string` | `String(error)` plus the driver's message, `code=` and `position=`, looking one or two `cause` levels down (v4 `SqlError → reason → driver error`). Never throws. |
| `failureFields` | fn | `(u: unknown) => Readonly<Record<string, string>>` | Flat log fields for a `Cause` or error: `error`, `error_chain`, `error_message`, `sql_reason`, `sql_operation`, `pg_*`. An interruption alone → `{ error: "Interrupted" }`. |
| `failureMessage` | fn | `(u: unknown) => string` | One line: outer message, the inner (server) message where different, ` (SQLSTATE)`. |

### Internal (non-exported) functions and state

`MAX_CHAIN = 8` (60), `STATEMENT_CHARS = 200` (63), `TEXT_CHARS = 1000` (66), `PG_FIELDS` (76: code, severity, message, detail, hint, position, internalQuery, internalPosition, where, schema, table, column, constraint, routine → `pg_*` names with length caps), `SQLSTATE = /^[0-9A-Z]{5}$/` (93), `truncate` (95), `stringField` (98), `chainOf` (102, follows `cause` up to 8 links), `nameOf` (108, `_tag` else `name` else "Object"), `errorOf` (116, first fail reason else first defect of a `Cause`).

### Logic

`describeSqlError`: `reason = error.cause`; `inner = reason.cause`; uses `inner` if it has a string `code`, else `reason`; formats `"<String(error)>: <message> code=<code> position=<pos>"`. `failureFields`: picks the error, walks its cause chain, takes the innermost message, the first `SqlError`'s `reason._tag`/`operation`, and the `PG_FIELDS` of the first link whose `code` matches a SQLSTATE. Pure; no I/O.

### Tests

`test/FailureFields.test.ts` (94): server message and SQLSTATE under a bare `SqlError`; through a step failure and a `Cause`, with a long statement cut; a defect, an interruption, a non-error value. `describeSqlError` has no direct test.

### Notes

- The module doc (1–10) plans a Postgres parser for pointing at the rejected token; not implemented.
- `failureFields`/`failureMessage` are generic (any cause chain); only `pg_*` extraction is Postgres-shaped, and it is exported from the package root, not the Postgres entry.

---

## `DdlHash.ts` (16 lines)

**Purpose.** `hashDdl(statements)`: hex SHA-256 of the statements joined by `"\n"`. Used to gate idempotent migrations on a stored hash instead of a table-exists check.

**Entry points.** Internal only.

**Imports.** External: `@noble/hashes/sha2.js`. **Imported by.** `GraphEventStoreClientPostgres.ts`, `GraphEventStoreClientSqlite.ts`, `ProjectorSetup.ts`, `projector/Setup.ts`. Tests: none.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `hashDdl` | fn | `(statements: ReadonlyArray<string>) => string` | 64-char lowercase hex SHA-256 of `statements.join("\n")`. |

### Logic

Any whitespace change in a statement changes the hash and re-runs the whole migration. The Postgres store's statements embed the table name, so each table has its own hash.

### Tests

None direct; covered by store init in the Postgres/SQLite tests.

### Notes

Store-agnostic; shared by both relational stores and the projector setup.

---

## `postgres.ts` (13 lines)

**Purpose.** The `graph-eventstore/postgres` entry point (tsup).

**Entry points.** Is the entry point `postgres.ts`.

**Imports.** `GraphEventStoreClientPostgres.ts`, `PostgresUtils.ts`, `Cursor.ts`. **Imported by.** None in src; consumers via the package export.

### Exports

`PostgresReaderLayer`, `PostgresStoreLayer`, `PostgresWriterLayer`, `liveNodesCreatedTotal`, `decodeLiveEventNode`, `toLiveEventNode`, type `PostgresStoreOptions` (from the store); `describeSqlError` (from `PostgresUtils.ts`); `sequenceCursor` (from `Cursor.ts`: builds a `seq` cursor token without an instance id, which `sequenceStart` accepts from any instance).

### Notes

`make`, `tagLineageCondition`, `tagLineageIndexOf`, `payloadFieldIndexOf` are not re-exported. `failureFields`/`failureMessage` from the same `PostgresUtils.ts` are exported from the package root instead.

---

## Contract conformance: Postgres

All references are to `GraphEventStoreClientPostgres.ts` unless another file is named.

| Contract item | Postgres |
|---|---|
| `registry` | The registry passed to `make` (2438). |
| `getLatestSequenceNumber` | `SELECT COALESCE(MAX(sequence_number), 0)` (1695–1707); committed head, can be above the safe frontier; error message "error in subscribe.live". |
| `safeFrontier` | Present only with `live` (3204–3210): `SubscriptionRef.get` of the tracker's frontier (`PostgresLiveDelivery.ts:238`); no scan on read, lags ≤ one poll interval. Absent with `live: false`. |
| `safeFrontierChanges` | Present only with `live` (3208): `SubscriptionRef.changes(frontier)`, current value first, then each advance. |
| `unregisteredTagsBetween` | Implemented (3214–3236): `GROUP BY tag` over `(after, upTo]` with `tag NOT IN (registry tags)`. |
| `readRange` | Implemented (2291–2352): per-tag `UNION ALL` (≤ 64 tags and a valid `(tag, sequence_number)` index) or one sequence-range read; `UNKNOWN_TAG` rows dropped, `PAYLOAD` rows returned as `UndecodableEvent` items with `storedBytes`; migrated; `complete` per contract; retried 10×. |
| `append: deprecated-tag check` | `ensureEmittable` first (2517), inside the transaction; fails `DeprecatedEventEmitted`. |
| `append: missing parent` | Not checked. A parent not in the chain or table is skipped (`parentTag = ""`, 2786, 2797) and contributes nothing to `flat_ids` (2764); the event is stored. `MissingCausalParent` is never raised by `append` (KV raises it: `GraphEventStoreClientKV.ts:1884`). |
| `append: backlink tag check` | Inline per backlink (2790–2810) on the parent tag from the chain or the one batched parent read; `InvalidBacklinkTag`. Unresolved parents skipped. |
| `append: cycle check` | None; structurally impossible (backlinks name earlier nodes or existing ids, 2584–2618; ids are hashes of backlinks). `CycleDetected` never raised. |
| `append: commutativity check` | `migrator.derivePending` then `enforceCommutativity` with materialised `backlink_paths` and a reader that reads stored events in the transaction (2822–2843, 1654–1679). |
| `append: optimistic lock (validatedAgainst)` | After the advisory lock (2663–2688): pinned filters only (`pinnedFilters`), each compiled exactly by `buildSingleFilterCondition` with `sequence_number >= atSequence+1`, OR-ed (`true` if the context had no filters), plus `AND id NOT IN (chain ids)`; `count > 0` → `OptimisticLockError { expectedSequence, actualSequence: max_seq }` (1230–1290). All advisory → no check. |
| `append: idempotent skip / insertedIds` | `INSERT … ON CONFLICT (id) DO NOTHING RETURNING id, sequence_number, tag`; `insertedIds` = returned ids in insert order (2876–2888). Converged rows burn an identity value. |
| `append: lastSequenceNumber meaning` | `MAX(sequence_number)` over all chain ids, inserted or converged (2915–2921). Empty chain: the whole table's MAX (2866–2870). |
| `append: atomicity of a multi-event chain` | One `sql.withTransaction` (2968) around everything, under `pg_advisory_xact_lock(hashtext('graph_eventstore.append:<table>'))` (2650); nested calls become savepoints; READ COMMITTED (not set explicitly). |
| `append: local-only tags` | Stored and readable like others; not enqueued in `<table>_sync_status` (2900–2902). |
| `subscribe: backlog order` | Sequence order (`ORDER BY sequence_number ASC`, 3076–3089), which puts parents before children for every parent that existed when the child was stored (not for a child appended before its missing parent; see "missing parent"). |
| `subscribe: from / cursor` | `sequenceStart(from, instanceId, cutoff)` (3040; `Cursor.ts:88`): beginning → 0, now → cutoff, a token of this table's `instance_id` (or none) → its seq, anything else → 0. Each delivery carries `seqCursorFor(instanceId)(sequenceNumber)` (3186–3189). |
| `subscribe: until` | Id resolved to a sequence number per live step (3095–3127); the backlog runs to the cutoff, then the stream completes once `until ≤ hwm`; live reads are bounded by `min(until, frontier)`. An id that never arrives keeps the stream open. |
| `subscribe: onUndecodable` | Honoured (3057–3072): report, skip, advance hwm; without it the stream dies with `StoredPayloadUndecodable`. Rows of unregistered tags are never read (`tag IN (filter tags)`). |
| `subscribe: attach-before-return / seam` | Position fixed at call time: `cutoff = liveFrontier.refresh` (3031); backlog `(start, cutoff]`, live from `max(start, cutoff)` (3045, 3144). No dependence on NOTIFY. Dies (defect) without `live` (2158). Forks a stall watchdog into the caller's scope (3160). |
| `getById` | `Cache.get` on the 10 000/5 min event cache with batched misses (3237–3273, 251–302), then `migrator.apply`; `EventNotFoundError`; undecodable → defect. Lookup runs outside the caller's transaction. |
| `captureContext` | `atSequence = MAX(sequence_number)` (3295); solo filters via `queryStream(…, atSequence, 0)`; filters sharing tag/predicate/window/advisory batched into one OR query, `Effect.cached`, re-attributed with `filterMatcher` (3330–3414). Errors become a bare `PersistedStorageError()` (3450). |
| `queryStream: tag / payload predicate / tracesTo / occurredAt window / ids / advisory` | SQL (1361–1404): `tag IN`; predicates via `jsonLogicToPostgresWhere` on the stored payload, **AND-ed across all filters**; `tracesTo` pooled across filters into one (tag, ancestor) probe per tag; windows and ids OR-ed per filter; `advisory` ignored argument for reads. |
| `queryStream: maxSequenceNumber / fromSequenceNumber` | `sequence_number <= max`, `>= from` (1395–1396), both inclusive. |
| `queryStream: ordering` | `ORDER BY sequence_number ASC` (1400). |
| `queryStream: payload decode + revisePayload upcast` | `decodeLiveEventNode` with the registry's payload schema (3612), which for a revised tag is `Union[current, upcast]` (`EventRegistry.ts:852–866`), so old rows upcast. |
| `queryStream: addBacklink migration` | `migrator.apply` per node (1473), with side-table materialisation (owner only). |
| `queryStream: readOptions.onUndecodable` | Honoured (1465–1472): report and skip; without it, defect. Also: every call first executes the whole query once more via `query.raw` for a debug log (1438). |
| `queryEncodedStream` | Same SQL as `queryStream` (1516–1549); rows as stored via `buildEncodedEventNode`; no decode, no migration; no `onUndecodable` parameter. |
| `queryCount` | `SELECT COUNT(*)` with `queryStream`'s WHERE (same AND-ed predicates and pooled lineage) (1292–1354); runs the count twice (`query.raw`, 1350). |
| `subscribeToLatestSequence` | Current MAX, then every `sequence_number` from NOTIFYs on `event_updates` (3456–3479), including other tables' events on the same channel; with `live: false`, the head once. |
| `replicateFromRemote` | Not supported: `Effect.die("… not supported on the server-side Postgres store")` (2430–2435). |
| `insertReplicatedEvent (closure derivation, tag check)` | Under the append lock in a transaction (1730–1850): missing parent → `MissingCausalParent`; wrong parent tag → `InvalidBacklinkTag`; closure derived from parents' `flat_ids`; `ON CONFLICT DO NOTHING`; no sidecar row, no `backlink_paths`, no hash check, no registry check of the event's own tag. |
| `getPendingLocalEvents` | Sidecar join, sequence order, local-only filtered, decoded (defect on undecodable) and migrated (1855–1873). Unbounded. |
| `markEventsSynced` | `DELETE FROM <table>_sync_status WHERE event_id IN (…)` (1880–1896). |
| `recordSyncFailure` | Not supported: dies "implemented only by the KV store" (2448). |
| `getParkedEvents` | Not supported: dies (2450). |
| `unparkEvents` | Not supported: dies (2452). |
| `scopeProgress` | Not supported: dies (2454). |
| `localStats` | Per tag from the sidecar (2460–2499): `pending` = sidecar rows, `received` = the rest; `uploaded` and `blocked` always 0; local-only tags → `localOnly`. |
| `deleteEvents` | Implemented (2366–2428): append lock, `PENDING`/`HAS_DESCENDANTS` refusal via `refusalOf`, deletes migration rows and events (sidecar cascades), invalidates both caches. Descendant check is `flat_ids ?|` without a usable index once the old indexes are dropped. |
| `getPendingChains (deviceId, scope, options)` | `deviceId` stamped on each chain; non-empty `scope` → defect ("implemented only by the KV store") (1920–1921); `options` applied after building every chain (`selectPendingChains`, 1909). Components by BFS, Kahn sort (1923–2031). |
| `Reader layer members` | `registry, getLatestSequenceNumber, [safeFrontier, safeFrontierChanges, readRange, unregisteredTagsBetween], getById, queryStream, queryEncodedStream, queryCount, subscribe, subscribeToLatestSequence, captureContext, getPendingLocalEvents, getPendingChains` (3499–3519; again 3542–3562 for `PostgresReaderLayer`, its own instance). |
| `Writer layer members` | `registry, append, replicateFromRemote, insertReplicatedEvent, markEventsSynced` (3520–3526; again 3577–3583 for `PostgresWriterLayer`, its own instance). |
| `node fields (sequenceNumber, persistedAt, syncedAt, flat ids/closure)` | `sequenceNumber` = identity column; `persistedAt` = append time (2853) or the sender's `persistedAt ?? now` for replicated rows (1825); `syncedAt` = append time (2854) or replication time (1826) — never updated, so it does not mean "synced"; `ancestorClosure` = `flat_ids` (3672), derived at write (2749–2769, 1811–1814); `encodedPayload`/`encodedBacklinks` as stored. |
