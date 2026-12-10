# SQLite store and json-logic-effect

The SQLite store (`GraphEventStoreClientSqlite.ts`, entry `graph-eventstore/sqlite`) keeps every event in one TEXT-typed table, allocates sequence numbers as `MAX+1` inside one transaction per append, filters with `json_extract`/`json_each`, and delivers `subscribe` arrivals through an in-process `PubSub`.
It never decodes payloads: every read returns the stored (encoded) JSON as both `payload` and `encodedPayload`, so `revisePayload` upcasts never run there, while `addBacklink` migrations are derived on every live read.
`json-logic-effect` is the sibling package that compiles a JSONLogic subset to Postgres and SQLite WHERE fragments (used by both SQL stores); its own Effect evaluator is not used by the library, whose in-memory matching (`FilterMatch.ts`) uses `json-logic-js`.

All line references without a file name are to `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` in the SQLite sections and to the file named in the section heading in the json-logic-effect sections.

---

## `GraphEventStoreClientSqlite.ts` (2348 lines)

**Purpose.** The SQLite implementation of the `EventStore` service (`GraphEventStoreClient.ts:556`). One `make(registry, options)` effect builds the whole service over an `effect/sql` `SqlClient`, creates or migrates its table, and returns the service shape. It is the only store whose live reads hand back the stored payload without decoding it. It also exports the four layer constructors and the row-to-node function `toLiveEventNode`. The tests run it over `@effect/sql-sqlite-node` with `:memory:` databases; no source module or example in the repository uses it outside `sqlite.ts`.

**Entry points.** `graph-eventstore/sqlite` (`sqlite.ts`) re-exports `SqliteReaderLayerWith`, `SqliteStoreLayer`, `SqliteStoreLayerWith`, `SqliteWriterLayerWith`, `toLiveEventNode` and the type `SqliteStoreOptions`. `make` and `liveNodesCreatedTotal` are exported from the module but from no entry point. Nothing from this file is in `index.ts`.

**Imports.** Internal: `GraphEventStoreClient.ts` (errors, `EventStore`, `EventStoreReader`, `EventStoreWriter`, `projectLayer`; `LocalTagStats`, `EventDeletionRefused`, `AppendResult`, `GraphStoreError`, `ReplicationResult`, `SequenceNumber` type-only), `PendingChains.ts` (`selectPendingChains`; `PendingChainsOptions` type), `LocalOnly.ts` (`resolveLocalOnlyTags`; `LocalOnlyOptions` type), `EventDeletion.ts` (`refusalOf`), `Cursor.ts` (`seqCursorFor`, `sequenceStart`; `SubscribeOptions` type), `DdlHash.ts` (`hashDdl`), `FilterMatch.ts` (`filterMatcher`), `DraftEventChain.ts` (`ChainExecutionError`, `isInputSlot`, `isNodeRef`; `DraftEventChain` type), `BacklinkMigration.ts` (`makeBacklinkMigrator`), `Commutativity.ts` (`enforceCommutativity`, `presentBacklinks`; `CommutativityReader` type), `EventRegistry.ts` (`backlinkTagMismatch`, `ensureEmittable`, `EventTagSchema`; `SealedEventRegistry` type), `EventHash.ts` (`EventIdSchema`, `hashEvent`), `Uuid7.ts` (`makeUuid7s`), `LiveEventNodeBuilder.ts` (`buildEncodedEventNode`, `buildLiveEventNode`), `LineageEventFilter.ts` (`pinnedFilters`; `LineageEventFilter`, `TagsFromFilters` types), `SyncClient.ts` (`Fetcher`); type-only: `EventChain.ts`, `FineGrainedContext.ts`, `GraphNode.ts`, `SyncProtocol.ts`. External: `effect` (`Cache`, `Chunk` (imported, unused), `DateTime`, `Duration`, `Effect`, `Layer`, `Metric`, `Option`, `PubSub`, `Ref`, `Stream`, `Context` type), `effect/Schema`, `effect/sql/SqlClient`, `effect/sql/SqlError` (type), `json-logic-effect` (`compileFragment`, `introspectSchema`, `jsonLogicToSqliteWhere`).

**Imported by.** Source: `sqlite.ts`. Tests: `test/SqliteGraphEventStore.test.ts`, `test/backlinkTag.test.ts`, `test/unionCommutativity.test.ts`, `test/registry-evolution.test.ts`, `test/projector/BackfillFailure.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `SqliteStoreOptions` | interface (`extends LocalOnlyOptions`) | `{ tableName?: string; localOnlyTags?: ReadonlyArray<string> }` | `tableName` names the events table (default `"events"`, 271); `localOnlyTags` (from `LocalOnly.ts:21`) names tags that are stored but never pending. No other option exists. |
| `make` | function | `<Reg>(registry: Reg, options?: SqliteStoreOptions) => Effect<EventStore shape, SqlError, SqlClient>` | Builds the store: local-only set, PubSub, metrics, DDL migration, caches, migrators, and every member (260-2181). Wrapped in a root span `graph_eventstore.sqlite.client.make`. Dies if `localOnlyTags` is invalid (`resolveLocalOnlyTags`). |
| `liveNodesCreatedTotal` | `Metric.Counter` | `graph_eventstore_live_node_instances_created_total` | Incremented once per `toLiveEventNode` call (2183, 2323). Same metric name as Postgres's own counter (`GraphEventStoreClientPostgres.ts:3484`). |
| `SqliteStoreLayer` | function | `(registry, options?) => Layer<EventStore \| EventStoreReader \| EventStoreWriter, SqlError, SqlClient>` | One `make` instance projected to the three services (2191-2216). |
| `SqliteStoreLayerWith` | function | same | Byte-for-byte the same body as `SqliteStoreLayer` (2222-2250); kept for callers that "composed a random source into it" (2219). |
| `SqliteReaderLayerWith` | function | `(registry, options?) => Layer<EventStoreReader, SqlError, SqlClient>` | Its own `make` instance, projected to the reader (2256-2277). |
| `SqliteWriterLayerWith` | function | `(registry, options?) => Layer<EventStoreWriter, SqlError, SqlClient>` | Its own `make` instance, projected to the writer (2283-2298). |
| `toLiveEventNode` | function | `<Reg, Tag>(registry: Reg, row: typeof EntrySql.Type) => LiveEventNode<Reg, Tag>` | Maps a decoded row to `RawEventRecord` and calls `buildLiveEventNode(registry, raw, row.payload, row.payload)` (2310-2348): the stored payload is passed as both `payload` and `encodedPayload`. Runs `Effect.runSync` per call for a metric and a debug log. No migration. |

The service returned by `make` has these members (1353-2179): `registry`, `replicateFromRemote`, `insertReplicatedEvent`, `getPendingLocalEvents`, `markEventsSynced`, `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress`, `localStats`, `deleteEvents`, `getPendingChains`, `append`, `queryStream`, `queryEncodedStream`, `queryCount`, `subscribe`, `getLatestSequenceNumber`, `getById`, `captureContext`, `subscribeToLatestSequence`. The optional Postgres members `safeFrontier`, `safeFrontierChanges`, `unregisteredTagsBetween`, `readRange` are absent. Each member is described under Logic.

### Internal (non-exported) functions and state

| Name | Line | What it is |
|---|---|---|
| `EntrySql` | 74-90 | Row schema for full reads: `id: EventIdSchema`, `tag: EventTagSchema`, `payload: Schema.Any` (no decode), `backlinks: Record<string, EventIdSchema>`, `flat_ids: Array<EventIdSchema>`, the three timestamps as `DateTimeUtcFromString \| DateTimeUtcFromDate`, `sequence_number: NumberFromString \| Number`, `is_replicated`/`is_synced` with decoding default 0. JSON columns must be parsed first (`parseJsonFields`). |
| `decodeEntry` | 92 | `Schema.decodeUnknownEffect(EntrySql)`. Used in `queryStream`, `queryEncodedStream`, `subscribe`. Elsewhere `Schema.decodeUnknownSync(EntrySql)` (201, 1040, 1114) throws, which becomes a defect. |
| `ReplicateRowSql` / `decodeReplicateRow` | 101-109 | Row of `replicateFromRemote`'s existence check; JSON columns via `Schema.fromJsonString`. Sync decode. |
| `FlatIdsRowSql` / `decodeFlatIdsRow` | 118-126 | `id, tag, flat_ids` for append's external-parent read; `flat_ids` accepts JSON text or an already-parsed array. |
| `SeqRowSql` / `decodeSeqRow` | 128-132 | `id, sequence_number` for append's existing-ids read. |
| `SqlWithParams`, `EMPTY_SQL`, `joinSqlWithParams` | 141-154 | `(sql, params)` pair; joining concatenates SQL with a separator and params in order (`?` placeholders need no renumbering). Empty list → `"1=1"`. |
| `parseJsonFields` | 159-174 | `JSON.parse` on `payload`, `backlinks`, `flat_ids` when they are strings. Throws on bad JSON (a defect or, inside `Stream.map`, a stream defect). |
| `makeCachedLookup` | 179-243 | `fetchStored(id)` (one `SELECT ... WHERE id = ?`, `EventNotFoundError` with a warning log if absent, else `toLiveEventNode(decodeSync(parseJsonFields(row)))`) and an Effect `Cache` (`capacity: 10_000`, `timeToLive: "5 minutes"`) whose lookup counts a miss and annotates spans. |
| `localOnly`, `isLocalOnly` | 278-282 | The validated set and its SQL predicate: `"0"` when empty, else `tag IN ('a', 'b')` with quotes doubled. |
| `notificationPubSub` | 290 | `PubSub.unbounded<{ id, sequence_number }>()`, per `make` call. |
| `nextSubId`, `activeSubscriptionsRef` | 299-300 | Mutable counter and `Ref` of `{ id, filterTags }`, used only for a debug log in `append` (1806-1821). |
| Metrics | 303-324 | Counters `graph_eventstore_appends_total`, `..._events_appended_total`, `..._append_conflicts_total`, `..._queries_total`, `..._cache_hits_total`, `..._cache_misses_total`; histogram `graph_eventstore_append_latency_ms` (boundaries 10, 50, 100, 500, 1000, 5000, 10000). Same names as the other stores. |
| `schemaMetaTable`, `migrationDdl`, `ddlHash` | 339-384 | See "Schema". |
| `instanceId` | 396-400 | Random 16-byte hex id stored in the meta table; makes cursors store-specific and survives restarts. |
| `idsTerm`, `idsCondition` | 433-453 | `ids` filters as inlined, quote-doubled `id IN ('…')`; `"0"` for `ids: []`; OR-ed per filter with its tag. |
| `buildSingleFilterCondition` | 455-493 | One filter as one parenthesised condition (tag, compiled payload fragment, optional sequence bounds, lineage `EXISTS`, ids). Used only by `checkConflicts`. Does not include the `occurredAt` window. |
| `checkConflicts` | 495-556 | Optimistic lock check (see append step 5). |
| `windowCondition` | 564-586 | `occurredAt` windows as text comparisons, OR-ed per filter with its tag. |
| `selectMatchingRows` | 593-663 | The one SELECT behind `queryStream` and `queryEncodedStream`. |
| `cache`, `fetchStored` | 816-822 | From `makeCachedLookup`. |
| `migrator` | 827-834 | `makeBacklinkMigrator` whose `fetchRaw` is `Cache.get(cache, id)`; no `materialisation` (derived backlinks are cached only in the migrator's in-memory `Ref`, never persisted). |
| `readUncached`, `transactionMigrator` | 838-846 | A second migrator over `fetchStored` directly, for use inside `append`'s transaction ("the cache's lookup would wait for" the transaction's connection, 836-837). |
| `commutativityReader` | 849-870 | `node(id)` = uncached read, `transactionMigrator.apply`, mapped to `{ id, tag, backlinks: presentBacklinks(immediateBacklinkIds), backlinkPaths: {}, ancestorClosure }`; `withTag(ids, tag)` = `SELECT id FROM t WHERE tag = ? AND id IN (…)` (bound). |
| `getLatestSequenceNumber` | 872-884 | `SELECT COALESCE(MAX(sequence_number), 0) as max_seq`; errors → `PersistedStorageError("error getting latest sequence number")`. |
| `getNextSequenceNumber` | 887-890 | `MAX + 1`; used only by `insertReplicatedEvent`. |
| `generateIds` | 894 | Alias for `makeUuid7s`; used only for `chainId` in `getPendingChains`. |
| `insertReplicatedEvent`, `getPendingLocalEvents`, `markEventsSynced`, `getPendingChains`, `allPendingChains`, `replicateFromRemote`, `deleteEvents` | 914-1351 | Sync bookkeeping and deletion; see Logic. |

### Logic

#### Schema (DDL it owns) and migration

Two tables per `tableName` (default `events`), names interpolated unquoted into every statement.

The meta table, created on every boot (386-394):

```sql
CREATE TABLE IF NOT EXISTS ${table}_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)
```

Keys: `instance_id` (inserted once, 396: `INSERT OR IGNORE INTO … (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`) and `ddl_hash`.

The events table and its indexes (`migrationDdl`, 341-382), run in order, each in its own span `graph_eventstore.sqlite.init.<span>`:

```sql
CREATE TABLE IF NOT EXISTS ${table} (
  id TEXT PRIMARY KEY,
  sequence_number INTEGER NOT NULL,
  tag TEXT NOT NULL,
  payload TEXT NOT NULL,
  backlinks TEXT NOT NULL,
  flat_ids TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  persisted_at TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  is_replicated INTEGER NOT NULL DEFAULT 0,
  is_synced INTEGER NOT NULL DEFAULT 0
)
CREATE INDEX IF NOT EXISTS idx_tag ON ${table} (tag)
CREATE INDEX IF NOT EXISTS idx_synced_at ON ${table} (synced_at)
CREATE INDEX IF NOT EXISTS idx_sequence ON ${table} (sequence_number)
CREATE INDEX IF NOT EXISTS idx_is_replicated ON ${table} (is_replicated)
CREATE INDEX IF NOT EXISTS idx_is_synced ON ${table} (is_synced)
```

No triggers. No unique constraint on `sequence_number` (the index is plain). No index on `flat_ids` or on any payload field (SQLite has no GIN; 336). Index names are not prefixed with the table name, and SQLite index names are database-wide: a second store with another `tableName` in the same database hits `IF NOT EXISTS` on `idx_tag` etc. and gets no indexes at all.

Stored formats: `payload`, `backlinks`, `flat_ids` are `JSON.stringify` text; timestamps are `DateTime.formatIso` text (fixed-width UTC with milliseconds, so text order is time order, 559-562); booleans are 0/1 integers.

Migration gate (384-425): `ddlHash = hashDdl(migrationDdl.map(d => d.statement))` (SHA-256 hex of the statements joined with `\n`, `DdlHash.ts:13`). If the stored `ddl_hash` equals it, skip with a debug log; otherwise run every statement (all idempotent) and upsert `ddl_hash` (`INSERT … ON CONFLICT (key) DO UPDATE SET value = excluded.value`). The meta-table creation and instance-id insert run on every boot regardless. Nothing in the script alters an existing table, so a column added later would need an `ALTER` statement added to the list. Init is not wrapped in a transaction.

#### Filters compiled to SQL

Every read that takes `LineageEventFilter`s builds its WHERE clause by string concatenation (`selectMatchingRows` 593-663, `queryCount` 740-813, `buildSingleFilterCondition` 455-493):

- Tags: `tag IN ('A', 'B')` (618, 770); tags are inlined without quote escaping (`windowCondition`/`idsCondition` do escape theirs).
- Payload predicate: for each filter, `introspectSchema(registry.events[tag].payload)` (recomputed on every call), `jsonLogicToSqliteWhere(filter.payloadPredicate, typeMap, "payload")`, `compileFragment(…, "sqlite")` → `(sql, params)` with `?` placeholders (607-614). **The per-filter fragments are joined with `AND`, across filters** (614, 767), and are not tied to their filter's tag. A query with two filters whose predicates name different tags' fields requires every row to satisfy both predicates; for a field the row's payload lacks, `json_extract` gives NULL and the comparison fails. Postgres does the same (04, row "queryStream: tag / payload predicate"); `subscribe` here and the memory store evaluate predicates per filter (`FilterMatch.ts:88-92`).
- A predicate the compiler rejects (unknown path, unsupported operator) throws a `JsonLogicError` object synchronously inside the generator: a defect, not a typed failure.
- Lineage (`tracesTo`): every ancestor of every filter pooled, each as `EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = '<id>')`, AND-ed (633-640). Ids inlined unescaped. With no index this is a scan of every candidate row's JSON array.
- Sequence bounds: `sequence_number >= from`, `<= max`, both inclusive, inlined numbers (622-628).
- `occurredAt` windows: `(tag = 'A' AND occurred_at >= '<iso>' AND occurred_at < '<iso>') OR …` per filter (564-586); a filter without a window contributes `(tag = 'X')`.
- `ids`: `(tag = 'A' AND id IN ('…')) OR …` per filter (441-453).
- `advisory`: ignored by reads (only `checkConflicts` looks at it via `pinnedFilters`).

Only the payload fragment contributes bound parameters, so the final `sql.unsafe(text, payloadWhere.params)` passes params in text order (650-659).

#### Reads and decoding

`queryStream(filters, max?, from?)` (665-703): runs `selectMatchingRows` eagerly (all rows into memory: "SQLite doesn't stream like PostgreSQL", 649), counts a query, then returns `Stream.fromIterable(rows)` → `parseJsonFields` → `decodeEntry` → `toLiveEventNode` → `migrator.apply`; every stream error (including a row that fails `EntrySql`) becomes `PersistedStorageError`. The fourth parameter `readOptions` (`onUndecodable`) is not declared: ignored argument. Ordering `ORDER BY sequence_number ASC`.

`queryEncodedStream` (706-738): the same SELECT, mapped to `buildEncodedEventNode` with the stored payload and backlinks and the real `sequence_number`; no migration (as the contract asks).

`queryCount` (740-813): `SELECT COUNT(*) as count` with the same WHERE (built again, not shared with `selectMatchingRows`).

`getById(id)` (2045-2081): `Cache.get(cache, id)`, then counts a cache **hit unconditionally** (2061: the lookup counted a miss too, so every miss is also counted as a hit), then `migrator.apply`. The Effect 4 `Cache` keeps failed lookups for the same TTL (a constant `timeToLive` applies to every exit, `effect/src/Cache.ts:317`, `:648`), so an `EventNotFoundError` for an id that is appended or replicated afterwards is returned for up to 5 minutes. A row that fails `EntrySql` throws inside `Effect.succeed(...)` (198-205): a defect, also cached.

**Payload decoding, verified per read path.** The earlier claim "SQLite returns payloads undecoded, so `revisePayload` upcasts are not applied there" is correct, and wider: no payload is ever decoded with the registry schema on any read path, revised or not, so DateTime, Option, HashSet and similar fields arrive in their encoded JSON form while the type says `Schema.Type<payload>`. `EntrySql.payload` is `Schema.Any` (77) and `toLiveEventNode` passes `row.payload` as both `payload` and `encodedPayload` (2345-2346); its doc comment says this is deliberate (2305-2309), as does `GraphNode.ts:180-191`.

| Read path | Payload decoded with registry schema? | `revisePayload` upcast runs? | `addBacklink` migration derived? |
|---|---|---|---|
| `queryStream` | No (`decodeEntry` with `payload: Schema.Any`, 696) | No | Yes, `migrator.apply` (700) |
| `queryEncodedStream` | No (by contract) | No | No (by contract) |
| `getById` | No (`fetchStored` → `toLiveEventNode`, 198-205) | No | Yes, `migrator.apply` (2073) |
| `subscribe` (backlog and live) | No (`decodeRows`, 1945-1951) | No | Yes, `migrator.apply` (1950), applied to every notified event before the filter |
| `captureContext` | No (its streams are `queryStream`, 2116) | No | Yes (through `queryStream`) |
| `getPendingLocalEvents` | No (1038-1041) | No | Yes, `migrator.apply` (1039) |
| `getPendingChains` | No; `PersistedEvent.payload = entry.payload` (1122), which is the right form for the wire | No | No (wire form; correct) |
| `toLiveEventNode` (exported) | No | No | No (callers apply the migrator themselves) |
| `commutativityReader.node` (append's rule reads) | No | No | Yes, `transactionMigrator.apply` (852) |

Inside the migrator the payload is decoded: `BacklinkMigration.ts:287` decodes `encodedPayload` with the registry's payload schema to build the closure view a `migrate` function sees, so a `migrate` callback receives decoded (and upcast) payloads even on SQLite. The node handed back to the caller still carries the raw payload.

#### `append(chain, { validatedAgainst? })` step by step (1408-1902)

Everything below runs inside one `sql.withTransaction` (1876); a nested call inside a caller's transaction becomes a savepoint (Effect SQL semantics, not verified for the sqlite-node driver). `SqlError` → `PersistedStorageError` (1890); every failure is logged with `logError` and span attributes (1877-1889).

1. **Deprecated tags**: `ensureEmittable(registry, chain.nodes.map(n => n.tag))` → `DeprecatedEventEmitted` (1424-1427). First step.
2. **Timestamps**: one `now`; `occurredAts[i] = node.occurredAt ?? now` (1453-1454), so the stored value equals the hashed one.
3. **Payload encoding**: `Schema.encodeEffect(registry.events[tag].payload)(node.payload)` per node → failure `ChainExecutionError("Payload encoding failed …")` (1459-1471). (The comment at 1891-1893 says this happens "BEFORE the transaction"; it is inside it.)
4. **Backlink resolution and id hashing**, one topological pass (1485-1548): a `NodeRef` resolves to an earlier node's id (`ChainExecutionError` if not yet defined), an `InputSlot` fails `ChainExecutionError("Unsatisfied input slot")`, `null`/`undefined` fails `ChainExecutionError`, any other value is taken as an existing id. Then `hashEvent({ tag, payload: encodedPayload, occurredAt, backlinks: resolvedBacklinks })` (1529). `namedIds` collects named nodes.
5. **Optimistic lock** (only with `validatedAgainst`, 1553-1578; `checkConflicts` 495-556): `pinnedFilters(context.filters)`; `None` (every filter advisory) → no check. Otherwise each pinned filter becomes `buildSingleFilterCondition(f, { minSequenceNumber: atSequence + 1 })` (tag, payload, lineage, ids; no window), OR-ed (`1=1` if the context had no filters at all, so any later event conflicts), and:

   ```sql
   SELECT COUNT(*) as count, MAX(sequence_number) as max_seq
   FROM ${table}
   WHERE (<filters OR-ed>)
   AND sequence_number > ${atSequence}
   AND id NOT IN ('<chain ids>')
   ```

   `count > 0` → `OptimisticLockError { expectedSequence: atSequence, actualSequence: max_seq }`, plus the conflict metric and a warning (1559-1576). The chain's own ids are excluded so an identical retry does not conflict with itself (499-507). The check runs inside the write transaction, so it is atomic with the inserts (memory reads it outside its write).
6. **Missing parents** (1594-1633): one read of every external parent (`SELECT id, tag, flat_ids FROM t WHERE id IN ('…')`, ids inlined unescaped). Any absent → `ChainExecutionError("Missing external backlink target(s) in local store: <id> (referenced by <node>.<key>) … Use store.replicateFromRemote() …")`. Not `MissingCausalParent` (KV), and not accepted (memory, Postgres).
7. **Ancestor closure and backlink tag check**, per node in order (1636-1682): `flat_ids = unique(parents ∪ each in-chain parent's flat_ids ∪ each external parent's stored flat_ids)`. Then each backlink's actual tag (from the chain or the batched read) goes through `backlinkTagMismatch(registry, node.tag, key, actualTag)` → `InvalidBacklinkTag { eventTag, backlinkKey, targetId, actualTag, expectedTags }`.
8. **Cycle check**: none. Backlinks name earlier nodes or existing ids, and ids hash the resolved backlinks, so a cycle cannot be built; `CycleDetected` is never raised.
9. **Added backlinks for rules**: `transactionMigrator.derivePending` over the chain (1686-1695) gives the backlinks reads will present.
10. **Commutativity**: `enforceCommutativity(registry, nodes, commutativityReader)` with `backlinkPaths: {}` (this store materialises no paths, so every step is read from the table) (1696-1707).
11. **Idempotent skip and sequence allocation** (1731-1795): empty chain → `lastSequenceNumber = MAX`. Otherwise `SELECT id, sequence_number FROM t WHERE id IN (<chain ids>)` marks held ids; `currentSeq = MAX(sequence_number)` read once; for each not-held row, `currentSeq += 1` and

    ```sql
    INSERT OR IGNORE INTO ${table} (id, sequence_number, tag, payload, backlinks, flat_ids, occurred_at, persisted_at, synced_at)
    VALUES ('<id>', <seq>, '<tag>', '<payload json>', '<backlinks json>', '<flat_ids json>', '<iso>', '<iso>', '<iso>')
    ```

    with every value inlined (JSON quote-doubled, id and tag not escaped). `is_replicated` and `is_synced` default to 0. Held rows take no sequence, so no gaps. `persisted_at = synced_at = now`.
12. **Result**: `ids` (all, chain order), `namedIds`, `insertedIds` (written only), `lastSequenceNumber = max(sequence of every chain id, written or held)` (1788-1794).
13. **Local-only tags**: written like any other row; exclusion happens only in the sync reads (`isLocalOnly` predicate).
14. **Notification**: `PubSub.publish(notificationPubSub, { id, sequence_number })` for each written row (1798-1802). This runs inside the transaction, before COMMIT; a live subscriber's id lookup then waits for the connection (not verified; single-connection driver assumed from 836-837). If an outer transaction later rolls back, `subscribeToLatestSequence` has already emitted the number.
15. Metrics (`appendsTotal`, `eventsAppendedTotal` = written count, latency) and a debug log of how many active subscriptions match each written tag (1806-1851).

Return value cast `as any` (1902) because the conditional `keyof Required extends never ? … : never` type cannot be produced by one shared implementation (comment 1894-1901).

#### `subscribe(filters, { from?, until?, onUndecodable? })` (1908-2042)

1. `PubSub.subscribe(notificationPubSub)` first, then `cutoff = getLatestSequenceNumber` ("Attach first, THEN read the cutoff", 1913-1915). Scoped to the caller's `Scope`.
2. `start = sequenceStart(from, instanceId, cutoff)` (`Cursor.ts:88`): beginning/absent → 0, `"now"` → cutoff, a `seq` token of this table's `instance_id` (or instance-less) → its `seq`, anything else → 0. Cursor per delivery: `seqCursorFor(instanceId)(event.sequenceNumber)` (2013-2016). Because `instance_id` is persisted in the meta table, cursors stay valid across restarts.
3. `until`: if the id is already held (`SELECT 1 … WHERE id = ? LIMIT 1`), the live part is `Stream.empty` and the stream ends after the backlog; else the notification stream is `takeUntil(n => n.id === until)`, so it ends when that id is appended or replicated, whatever its tag (1921-1927, 1972-1975).
4. Backlog, read when pulled (1955-1966): `SELECT … WHERE sequence_number > start AND sequence_number <= cutoff AND tag IN (<filter tags>) ORDER BY sequence_number ASC`, all rows at once; empty when `start >= cutoff`.
5. Live (1969-1994): notifications with `sequence_number > cutoff`, batched by `Stream.groupedWithin(100, 200 ms)` (up to 200 ms added latency), each batch `SELECT … WHERE id IN (…) AND sequence_number > cutoff ORDER BY sequence_number ASC`. Rows of any tag are decoded and migrated before filtering.
6. Both parts go through `parseJsonFields` → `decodeEntry` → `toLiveEventNode` → `migrator.apply`, then `filterMatcher(filters)` (`FilterMatch.ts`, json-logic-js over the stored payload, pooled lineage, per-filter window/ids/payload) (2004-2012). So `subscribe` and `queryStream` evaluate the same predicate with different engines (JS vs SQL); see the json-logic-effect section for where they disagree.
7. Errors → `PersistedStorageError("error in sqlite subscribe")`. `onUndecodable` is ignored. A subscription is unregistered from `activeSubscriptionsRef` in `Stream.ensuring`.

Notifications exist only within one `make` instance: a reader built by `SqliteReaderLayerWith` never hears appends made through a separate `SqliteWriterLayerWith` instance, and no instance hears writes by another process to the same file.

#### `captureContext(filters)` (2083-2158)

`maxSeq = this.getLatestSequenceNumber` (2102; `this` binding, so a detached call fails), then `queryStream([filter], maxSeq, 0)` per named filter via `Effect.all`. The SELECTs run at capture time (the streams only decode lazily). Returns `{ streams, atSequence: maxSeq, filters }`. Any error becomes a bare `new PersistedStorageError()` after a log run with `Effect.runSync` inside `mapError` (2145-2156): the cause is dropped. `@ts-expect-error` at 2086.

#### `subscribeToLatestSequence` (2160-2178)

`Stream.make(MAX)` then every published `sequence_number` from the PubSub. Not attached before reading the head (it reads the head first, then `Stream.fromPubSub` subscribes when pulled), so an append between the two is missed until the next one. Includes the phantom numbers published by `insertReplicatedEvent` for an already-held id (below).

#### Sync bookkeeping

- `insertReplicatedEvent(event)` (914-1016), in a transaction: `sequenceNumber = MAX + 1` first; read parents (`SELECT id, tag, flat_ids … WHERE id IN (…)`, ids inlined unescaped); any absent → `MissingCausalParent { id }`; any parent tag mismatching `backlinkTagMismatch` → `InvalidBacklinkTag`; closure = parents ∪ their `flat_ids`; then `INSERT OR IGNORE … VALUES (…, is_replicated = 1, is_synced = 1)` with `persisted_at = event.persistedAt ?? now`, `synced_at = now`; then publishes `{ id, sequence_number }` **whether or not the insert was ignored** (1006-1009). No content-hash check, no check that `event.tag` is registered, no check that the id is already held before validating. Two stacked JSDoc blocks (900-913): the first says "backlinks not validated", which the code contradicts.
- `replicateFromRemote(eventId)` (1219-1302): held (`SELECT … WHERE id = '<id>' LIMIT 1`) → `{ _tag: "AlreadyExists", event }` built from the row; else `Fetcher.fetchEvent`, any failure → `PersistedStorageError("Remote fetch failed: …")`; recompute `hashEvent` and require it to equal `eventId` → `ContentAddressMismatch`; replicate each backlink target first, depth-first, `concurrency: 1`; then `insertReplicatedEvent`; `{ _tag: "Fetched", event }`. Same algorithm as memory and KV.
- `getPendingLocalEvents()` (1021-1043): `WHERE is_replicated = 0 AND is_synced = 0 AND NOT <isLocalOnly> ORDER BY sequence_number ASC`, each row sync-decoded (defect on a bad row), `toLiveEventNode`, `migrator.apply`. Unbounded.
- `markEventsSynced(ids)` (1048-1068): `UPDATE t SET is_synced = 1 WHERE id IN ('…') AND NOT <isLocalOnly>` (ids inlined unescaped). `synced_at` is not updated.
- `getPendingChains(deviceId, scope?, options?)` (1075-1216): non-empty `scope` → `Effect.die("getPendingChains(scope) is implemented only by the KV store")`. Else read the same pending set as above (sync decode), build parent→children adjacency within it, roots = events with no pending parent, BFS components from each root, Kahn topological sort within each, one `EventChain { chainId: uuid7, events, createdAt: now, deviceId }` per component (`as EventChain` cast, 1207). `selectPendingChains(chains, options)` applies window and budget afterwards (1081). Same algorithm as memory and Postgres.
- `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress`: each `Effect.die(new Error("… is implemented only by the KV store"))` (1363-1370).
- `localStats()` (1372-1405): one `GROUP BY tag` query: `uploaded` = local, not local-only, `is_synced = 1`; `pending` = local, not local-only, `is_synced = 0`; `received` = `is_replicated = 1`; `local_only` = local and local-only; `blocked` always 0. Partitions every row.

#### `deleteEvents(ids)` (1310-1351)

In a transaction: dedupe; read `id, tag, is_replicated, is_synced` of the named rows; read held ancestors:

```sql
SELECT DISTINCT j.value AS ancestor
FROM ${table} e, json_each(e.flat_ids) j
WHERE j.value IN (<ids>) AND e.id NOT IN (<ids>)
```

(a full scan of every row's closure, "O(store)", 1305-1309); `refusalOf(candidates, held)` with `pending = is_replicated = 0 && is_synced = 0 && !localOnly.has(tag)` → `EventDeletionRefused` (`PENDING` / `HAS_DESCENDANTS`); else `DELETE FROM t WHERE id IN (…)` and return the count of rows found. Ids are quote-escaped here. It does not invalidate the event `Cache` nor the migrators' caches, so `getById` keeps returning a deleted event for up to 5 minutes. Deleting the row with the highest sequence number makes the next append reuse that number (`MAX + 1`), so a cursor saved at that number skips the new event.

#### Layers (2191-2298)

`SqliteStoreLayer` and `SqliteStoreLayerWith`: `base = Layer.effect(EventStore, make(...))`, merged with two `projectLayer` projections over the same `base` (one instance, layer memoisation). Reader members: `registry, getLatestSequenceNumber, getById, queryStream, queryEncodedStream, queryCount, subscribe, subscribeToLatestSequence, captureContext, getPendingLocalEvents, getPendingChains`. Writer members: `registry, append, replicateFromRemote, insertReplicatedEvent, markEventsSynced`. `SqliteReaderLayerWith` and `SqliteWriterLayerWith` each build their own instance (own cache, own PubSub). Every layer requires `SqlClient` and can fail with `SqlError`.

#### Concurrency, errors, observability, limits

- Sequence numbers come from `MAX(sequence_number) + 1` inside the transaction. Correct with one connection; two processes writing the same file could both read the same MAX (not verified how the driver's `BEGIN` locks).
- Typed failures: `PersistedStorageError` (SQL errors, decode errors in streams), `EventNotFoundError`, `OptimisticLockError`, `ChainExecutionError`, `InvalidBacklinkTag`, `DeprecatedEventEmitted`, `MissingCausalParent` (replication only), `ContentAddressMismatch`, `EventDeletionRefused`, `BacklinkMigrationError` mapped to `PersistedStorageError` by the migrator. Defects: `JsonLogicError` thrown by the compiler, sync `EntrySql` decodes (201, 1040, 1114), `JSON.parse` failures, an unknown tag in `toLiveEventNode` (`definition` undefined, 2317-2318), the five KV-only members.
- Spans: `graph_eventstore.sqlite.*` for make/init/append/queryStream/queryEncodedStream/queryCount/subscribe/getById/captureContext/check_conflicts/cache_lookup; `sqlite_eventstore.*` for the sync and delete members (a second prefix).
- Limits: cache 10 000 entries, 5 min TTL; live batch 100 ids / 200 ms; every read materialises its full result.

### Tests

- `test/SqliteGraphEventStore.test.ts`: one own test ("appends and counts"); then runs `describeQueryWindowContract`, `describeSubscribeContract`, `describeAdvisoryReadContract`, `describeIdsReadContract` (`contexts: true`), `describeEncodedReadContract` (`sequences: true`), `describeLocalOnlyContract` (`parking: false`), `describeDeleteContract`, each over `SqliteClient.layer({ filename: ":memory:" })`.
- `test/backlinkTag.test.ts`: `describeBacklinkTagContract` on SQLite (append and `insertReplicatedEvent` tag checks; the "skips a target this store doesn't have" case accepts SQLite's `ChainExecutionError` because it only asserts the failure is not `InvalidBacklinkTag`, `backlinkTagContract.ts:150-178`).
- `test/unionCommutativity.test.ts`: `describeUnionCommutativityContract` on SQLite.
- `test/registry-evolution.test.ts`: `addBacklink` read-time migration (getById, queries, subscriptions, `tracesTo` through a migrated key, invalid migrate results) and `deprecate` on memory, KV and SQLite (`stores`, 49-53).
- `test/projector/BackfillFailure.test.ts`: uses a SQLite store as the event source for projector backfill failure cases.
- Not tested on SQLite: `revisePayload` (`revise-payload.test.ts` uses memory only; the no-upcast behaviour is pinned by nothing), `replicateFromRemote`, `getPendingChains` beyond the local-only contract, `markEventsSynced` beyond it, `subscribeToLatestSequence`, multi-filter queries with predicates on different tags, the DDL hash migration path, the cache, two stores in one database, sequence reuse after deletion. `DistributedSync.test.ts:62` says "each call creates a fresh in-memory SQLite store" but builds `InMemoryStoreLayer` (stale comment).

### Notes

- Stale or contradictory comments: 1891-1893 (encoding "BEFORE the transaction"; it is inside); 900-904 (first JSDoc says replicated backlinks are not validated); 284-285 ("Mirrors the Postgres LISTEN/NOTIFY pattern"); 2305-2309 ("this is the mobile store") versus 1308 ("this store runs no phone") and 1359-1360 (KV is "the one the mobile app pushes from"); `GraphNode.ts:186` also calls it "the Sqlite (mobile) store". The interface's doc for `queryStream` promises lazy streaming and a GIN index (`GraphEventStoreClient.ts:716`, `:752`), neither true here.
- `Chunk` is imported and unused (11).
- Casts: `as any` on `append` (1902) and `subscribe` (2042), `@ts-expect-error` on `getById` (2053) and `captureContext` (2086), `as unknown as` on returned ids (1863-1869), `row as Record<string, unknown>` throughout, `as EventChain` (1207), non-null `!` (957, 963).
- Escaping is inconsistent: values bound in `fetchStored`, `withTag`, `until` check; quote-doubled in `idsTerm`, `windowCondition`, `isLocalOnly`, `deleteEvents`, subscribe's `quote`, JSON payload text; inlined raw in `selectMatchingRows`/`queryCount` tags, lineage ancestor ids, `checkConflicts` chain ids, append's external-parent ids and `id`/`tag` values, `insertReplicatedEvent`'s parent ids, `id` and `tag` (from a remote peer), `markEventsSynced` ids, `replicateFromRemote`'s `eventId`.
- `toLiveEventNode` calls `Effect.runSync` per node (2321-2331): the metric and log go through a fresh default runtime, not the caller's logger or level.
- Dated incident references: "2026-11-08 incident" (115, 944, 1658).

---

## `sqlite.ts` (10 lines)

**Purpose.** The `graph-eventstore/sqlite` entry point. Re-exports the SQLite layers, `toLiveEventNode`, the options type and `sequenceCursor`.

**Entry points.** Is the `sqlite` entry (`tsup.config.ts:7`, `package.json` `./sqlite`).

**Imports.** `GraphEventStoreClientSqlite.ts`, `Cursor.ts`. External: none.
**Imported by.** None in src; no test imports it (tests import `GraphEventStoreClientSqlite.ts` directly).

### Exports

| Symbol | Kind | From |
|---|---|---|
| `SqliteReaderLayerWith`, `SqliteStoreLayer`, `SqliteStoreLayerWith`, `SqliteWriterLayerWith`, `toLiveEventNode` | values | `GraphEventStoreClientSqlite.ts` |
| `SqliteStoreOptions` | type | `GraphEventStoreClientSqlite.ts` |
| `sequenceCursor` | function `(seq: number) => CursorToken` | `Cursor.ts:56`: an instance-less `seq` token, accepted by any sequence store instance |

### Internal (non-exported) functions and state

None.

### Logic

Pure re-exports. `make` is not exported, so a caller cannot get the bare service effect; `liveNodesCreatedTotal` is not exported either (the Postgres entry exports its own).

### Tests

None directly.

### Notes

Two names for one layer (`SqliteStoreLayer`, `SqliteStoreLayerWith`) are both public.

---

## `json-logic-effect/package.json` (37 lines)

**Purpose.** Workspace package `json-logic-effect`, `private: true`, version `0.0.0`, ESM (`"type": "module"`), `sideEffects: false`. One export `"."` → `dist/index.js` / `dist/index.d.ts` (the tsup config also emits CJS, which `exports` does not list). Runtime dependency `effect` 4.1.1 only. Scripts: `tsup` build, `vitest run`, `oxlint`, `tsgo` typecheck.

**Entry points.** n/a (package manifest). `graph-eventstore/package.json` lists `json-logic-effect: workspace:*` under both `dependencies` (37) and `devDependencies` (50), and separately depends on `json-logic-js` `^2.0.5` (38) for `FilterMatch.ts`.

### Notes

Being `private`, the package cannot be published, yet `graph-eventstore` declares it as a runtime dependency.

---

## `json-logic-effect/src/index.ts` (11 lines)

**Purpose.** The package's only entry point.

**Exports.** `evaluateJsonLogic` (from `evaluator.ts`); `compileFragment`, `introspectSchema`, `jsonLogicToPostgresWhere`, `jsonLogicToSqliteWhere` and the types `FieldType`, `FieldTypeMap`, `SqlFragment` (from `jsonlogic-to-sql.ts`); the types `JsonLogicRule`, `JsonLogicValue`, `TypedRulesLogic` (from `jsonlogic-types.ts`).

**Imported by.** `GraphEventStoreClientPostgres.ts:38` (`compileFragment`, `introspectSchema`, `jsonLogicToPostgresWhere`), `GraphEventStoreClientSqlite.ts:23` (`compileFragment`, `introspectSchema`, `jsonLogicToSqliteWhere`), `LineageEventFilter.ts:5` (type `TypedRulesLogic`). Nothing in graph-eventstore imports `evaluateJsonLogic`.

### Notes

`JsonLogicError`, the thing every compiler function throws, is not exported, so a consumer cannot `instanceof`-check or catch it by class.

---

## `json-logic-effect/src/evaluator.ts` (176 lines)

**Purpose.** An Effect-returning JSONLogic evaluator over plain data, plus the `JsonLogicError` class the SQL compiler also throws. It supports a small operator set. Nothing in `graph-eventstore` uses the evaluator; the in-memory matching there is `json-logic-js` (`FilterMatch.ts:4`, `:24`).

**Entry points.** `evaluateJsonLogic` via `index.ts`. `JsonLogicError`, `EvaluationEffect` are exported from the module only.

**Imports.** `effect/Effect`, `effect/Equal`; type-only `jsonlogic-types.ts`.
**Imported by.** `index.ts`, `jsonlogic-to-sql.ts` (`JsonLogicError`); test `src/test/evaluator.test.ts`, `src/test/sql-conversion.test.ts` (`JsonLogicError`).

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `JsonLogicRule` | type re-export | `= JsonLogicValue` | Rule type. |
| `JsonLogicError` | class | `new JsonLogicError(message: string, rule: JsonLogicRule)`, `_tag = "JsonLogicError"` | Plain class, not an `Error` subclass and not a `Data.TaggedError`: no stack, and Effect's `Effect.catchTag` works only by the `_tag` field. |
| `EvaluationEffect` | type | `Effect<unknown, JsonLogicError, never>` | Result of evaluation. |
| `evaluateJsonLogic` | function | `(rule: JsonLogicRule, data: unknown) => EvaluationEffect` | Evaluates the rule. |

### Internal (non-exported) functions and state

`toArgList` (25: array or wrap), `isIndexable` (29), `resolveVar(path, data)` (34-45: split on `.`, walk objects, `undefined` for a missing step; wrapped in `Effect.try` though nothing can throw), `toOrdinalPair` (51-56: both strings → compare as strings, else `Number()` both).

### Logic

- A primitive or array rule → `Boolean(rule)` (61-63).
- `var` (top-level or nested) → the value at the path; non-string path → `JsonLogicError("Var path must be a string.")`. No default-value form (`{ var: ["a", 0] }` fails).
- `and` → every argument evaluated (all of them, no short-circuit), `every(Boolean)`; `or` → `Effect.reduce` with short-circuit; `!` → negation of the first argument.
- `==`, `===`, `!=`, `!==` → `Equal.equals(a, b)` (structural, no type coercion: `1 == "1"` is false, unlike json-logic-js's loose `==`).
- `>`, `>=`, `<`, `<=` → `toOrdinalPair`, then JS comparison. Only the first two arguments are used (the three-argument "between" form silently drops the third).
- Anything else → `JsonLogicError("Unsupported JSON Logic operator: …")`. That includes `in`, `!!`, `if`, `missing`, arithmetic.
- Arguments that are not operator objects are returned as-is (`evaluate`, 84-108).

### Tests

`src/test/evaluator.test.ts` (260 lines): `var` (top-level, nested, deep, missing, explicit null/undefined), comparisons (`===`, `!==`, `==` false case, `>`, `<=`, booleans), `and`/`or`/`!`/nested, errors (unsupported operator, non-string var path), and one placeholder test, "test success", that divides 4 by 2 and has nothing to do with the package (238-245). `console.log` calls remain in tests.

### Notes

Unused by the library: no import of `evaluateJsonLogic` exists outside this package (checked with grep over `packages/`).

---

## `json-logic-effect/src/jsonlogic-to-sql.ts` (811 lines)

**Purpose.** Introspects an Effect Schema into a path→type map and compiles a JSONLogic subset into a dialect-specific WHERE `Fragment` (`effect/sql/Statement`), with every value bound as a parameter. Shared operator walk; per-dialect leaf rendering for Postgres (`->`/`->>`, casts, `@>`) and SQLite (`json_extract`, `json_each`). Also renders fragments to `(sql, params)` without a live connection.

**Entry points.** Via `index.ts`: `compileFragment`, `introspectSchema`, `jsonLogicToPostgresWhere`, `jsonLogicToSqliteWhere`, types `FieldType`, `FieldTypeMap`, `SqlFragment`.

**Imports.** `effect` (`SchemaAST`), `effect/sql/Statement`, `./evaluator.js` (`JsonLogicError`); types from `./jsonlogic-types.js` and `effect` (`Schema`).
**Imported by.** `index.ts`; test `src/test/sql-conversion.test.ts`.

### Exports

| Symbol | Kind | Signature | What it does |
|---|---|---|---|
| `FieldType` | type | `"string" \| "number" \| "boolean" \| "date" \| "array"` | Simple type of a payload path. |
| `FieldTypeMap` | type | `Map<string, FieldType>` | Dot path → type. |
| `SqlFragment` | type | `= Stmt.Fragment` | Literal and parameter segments. |
| `introspectSchema` | function | `(schema: S.Top) => FieldTypeMap` | Walks `schema.ast` (205-210). |
| `jsonLogicToPostgresWhere` | function (two overloads) | `(logic: TypedRulesLogic<TData> \| JsonLogicValue, typeMap, columnName = "data") => Stmt.Fragment` | Postgres fragment; throws `JsonLogicError`. |
| `jsonLogicToSqliteWhere` | function (two overloads) | `(logic, typeMap, columnName = "payload") => Stmt.Fragment` | SQLite fragment; throws `JsonLogicError`. |
| `compileFragment` | function | `(fragment, dialect: "pg" \| "sqlite") => { sql: string; params: ReadonlyArray<string \| number \| boolean \| null> }` | `Stmt.makeCompilerSqlite()` (`?`) or a custom pg compiler (`$1…`, `"ident"` quoting); throws `JsonLogicError` on a non-primitive bind. |

The two overloads per dialect exist because `TypedRulesLogic<TData>` members lack the index signature `JsonLogicOperation` needs (comment 692-704).

### Internal (non-exported) functions and state

| Name | Line | What it does |
|---|---|---|
| `DATE_IDENTIFIER`, `ARRAY_IDENTIFIER` | 35-36 | `"Date"`, `"Array"`: identifier annotations that decide `date`/`array`. |
| `encodedSide` | 46-50 | `AST.toEncoded(ast)` when the node has an encoding. |
| `getBaseType` | 56-130 | Identifier `Date` → date, `Array` → array; else the encoded side; else String/Number/Boolean keywords; declarations by identifier or first type parameter (number); `Arrays` with one element and one rest → array; literals by JS type; unions with exactly one member left after the filter at 115-119; else `null`. |
| `traverseAST` | 138-191 | Records leaf paths; recurses into struct properties (string keys only), the encoded side, `Suspend` thunks and every union member (later members overwrite earlier ones). Index signatures (records) are skipped. |
| `SQL_OP_MAP` | 217-226 | `==`→`=`, `!=`→`!=`, `>`, `>=`, `<`, `<=`, `===`→`=`, `!==`→`!=`. |
| `SAFE_PATH_SEGMENT`, `isSafePathSegment` | 234-238 | `^(?:[A-Za-z_][A-Za-z0-9_]*\|\d+)$`. |
| `requireKnownFieldPath` | 252-266 | Every segment safe and the whole path in the map, else `JsonLogicError`. Returns the type. |
| `isPrimitiveLiteral` | 273-276 | null, string, boolean, finite number. |
| `requireNoNulByte`, `requireFiniteNumber` | 278-288 | Reject `\u0000` and non-finite numbers. |
| `lit`, `param`, `concatFragments`, `joinFragments` | 310-329 | Fragment builders. |
| `TRUE_FRAGMENT`, `FALSE_FRAGMENT`, `constFragmentName` | 331-346 | Constant fragments and their recognition for `and`/`or` simplification. |
| `DialectOps` | 356-377 | `comparisonField`, `fieldRefValue`, `literalValue`, `containment`. |
| `pgFieldAccess` | 381-402 | `column->'a'->>'b'`; keys inlined as literal SQL text (quote-doubled) so expression indexes can match (comment 288-308, 389-398). |
| `pgLiteralValue` | 404-416 | `NULL` literal, string param, boolean as param `'true'`/`'false'`, number param. |
| `postgresOps` | 418-442 | Casts: number `(…)::NUMERIC`, date `(…)::TIMESTAMP`, boolean `(…)::TEXT`, else text; containment `(column->'a') @> $n::jsonb` with `JSON.stringify([needle])`. |
| `sqliteFieldAccess` | 452-455 | `json_extract(column, ?)` with the path `$.a.b` bound as one parameter. |
| `sqliteLiteralValue` | 457-469 | `NULL` literal, string param, boolean as 1/0 param, number param. |
| `sqliteOps` | 471-490 | No casts; containment `EXISTS (SELECT 1 FROM json_each(json_extract(column, ?)) WHERE value = ?)`. |
| `asVarPath`, `isOperation` | 501-515 | `{ var: "path" }` recognition (string only); object-not-array guard. |
| `convert` | 523-686 | The operator walk. |
| `sqliteCompiler`, `postgresCompiler`, `requirePrimitiveBind` | 769-797 | Standalone compilers. |

### Logic

Supported operators (the complete list; anything else throws `"JSONLogic operator '<op>' is not supported in SQL WHERE clause conversion."`, 682-685):

1. A primitive rule: `String(x).toUpperCase() === "TRUE"` → `TRUE`, anything else → `FALSE` (530-532). So `true`/`"true"` → TRUE; `1`, `"yes"`, a non-empty array → FALSE.
2. `and`, `or`: convert each argument; an absorbing constant (`FALSE` for and, `TRUE` for or) decides; neutral constants drop; no clauses left → `TRUE` for and, `FALSE` for or; else `(a AND b)` (544-573).
3. `!`: `NOT (<arg>)` (575-577).
4. `==`, `!=`, `===`, `!==`, `>`, `>=`, `<`, `<=`: the left argument must be `{ var: "path" }` (known path); the right is either another known `{ var }` (field-to-field, rendered without a cast) or a primitive literal; rendered `<field> <op> <value>` (582-615). Only arguments 0 and 1 are read: the three-argument `<`/`<=` "between" form allowed by `TypedRulesLogic` drops the third silently.
5. `in`, form 1: `{ in: [{ var: "f" }, [v1, v2]] }` → `<field> IN (?, ?)` (empty list → `FALSE`); candidates must be primitives (626-652).
6. `in`, form 2: `{ in: [needle, { var: "arrayField" }] }` → containment; the field's type must be `array`, the needle a primitive (656-676). The string-substring meaning of json-logic-js's `in` is not supported.

Field paths: every `var` path in a rule is checked against the schema map (`requireKnownFieldPath`), including the right side of a field-to-field comparison and the field in `in` form 1. `introspectSchema` maps the encoded side, which is what is stored, so a `DateTimeUtc` field maps to `string` (its identifier is not `"Date"`), a `DateFromString` annotated `Date` maps to `date`. Paths inside records or arrays of structs are absent, so a predicate on them throws.

Dialects:

| Aspect | Postgres | SQLite |
|---|---|---|
| Field access | `payload->'a'->>'b'`, keys inlined | `json_extract(payload, ?)`, path `$.a.b` bound |
| Casts | `::NUMERIC`, `::TIMESTAMP`, `::TEXT` by type | none (dynamic typing) |
| Boolean literal | `'true'`/`'false'` text param against `(…)::TEXT` | `1`/`0` param |
| Array containment | `(payload->'a') @> '["x"]'::jsonb` | `EXISTS (SELECT 1 FROM json_each(json_extract(payload, ?)) WHERE value = ?)` |
| Placeholders after `compileFragment` | `$1, $2, …` | `?` |
| Default column | `data` | `payload` |

How the stores use it: Postgres interpolates `jsonLogicToPostgresWhere(…, "payload")` fragments and compiles with `compileFragment(…, "pg")` (`GraphEventStoreClientPostgres.ts:38`; not mapped here); SQLite compiles every predicate to `(sql, params)` and threads params into `sql.unsafe` (`GraphEventStoreClientSqlite.ts:462-466`, `:607-614`, `:760-767`); both call `introspectSchema` per filter per query. The memory and KV stores, and both SQL stores' `subscribe` paths, use `FilterMatch.ts`, which evaluates the same predicate with `json-logic-js` `apply`, returns `true` immediately for the predicate `true`, and turns any exception into "no match" (`FilterMatch.ts:21-28`).

Where the in-memory evaluation (json-logic-js in `FilterMatch.ts`) and the SQL compiler give different answers for the same rule:

- Unsupported operators or unknown paths: SQL throws (a defect in the stores); json-logic-js evaluates them (`if`, `+`, `missing`, `var` defaults, substring `in`) or, on exception, says no match. So `queryStream` dies where `subscribe` filters.
- Missing field: SQL gets `NULL`, so `!=`, `NOT (…)` and every comparison are not true; json-logic-js gets `undefined`, so `{"!=": [{var:"x"}, "a"]}` and `{"!": {"==": [{var:"x"}, "a"]}}` are true.
- `null` literal: SQL renders `= NULL` / `!= NULL`, never true; json-logic-js `null == null` and `undefined == null` are true.
- Loose versus strict equality: json-logic-js `==` coerces (`5 == "5"` true), `===` does not; SQL maps both to `=`. In SQLite an integer never equals a text value (`json_extract` returns INTEGER, the param is TEXT), in Postgres the `::NUMERIC` cast coerces a numeric string: the two SQL dialects disagree with each other too.
- Booleans: SQLite compares 1/0; Postgres compares text `'true'`; json-logic-js compares JS booleans (and coerces `true == 1`). A boolean field compared to `"true"` matches in neither SQL dialect.
- Dates: Postgres casts the field to `TIMESTAMP` (so `"2024-01-01"` equals `"2024-01-01T00:00:00.000Z"`); SQLite and json-logic-js compare the ISO strings as text.
- Truthiness of a primitive rule: `1` is FALSE in SQL, true in json-logic-js.
- Three-argument `<`/`<=`: json-logic-js applies "between"; SQL ignores the third argument.
- Payload form: SQL always sees the stored JSON. `FilterMatch` sees whatever payload the store passes: the stored one in SQLite (raw nodes), the decoded `LiveEventNode.payload` in Postgres's subscribe (`GraphEventStoreClientPostgres.ts:3182`), so a predicate on a field whose decoded form differs from its JSON (DateTime, Option) matches differently there.
- This package's own `evaluateJsonLogic` adds a third behaviour (structural `Equal.equals`, no `in`), but nothing uses it.

### Tests

`src/test/sql-conversion.test.ts` (683 lines): introspection of a test schema (number, string, optional boolean, annotated date, annotated array, nested struct, literals; asserts `size === 8`); Postgres rendering of comparisons and casts, deep paths, `in` containment, `and`/`or`/`!`; error cases; SQLite rendering (no cast, 1/0 booleans, `json_each` containment, `in` list form, shared walk); path-validation rejections in every position; value binding (never in SQL text); NUL, Infinity, NaN, object and nested-array rejection; a SQLite round trip through `node:sqlite` with injection payloads; a Postgres round trip through `docker exec … psql` against container `routelab-monorepo-db-primary-1`, database `routelab` (545-546), skipped when unavailable (`describe.skipIf`, 619-621). Not tested: null/missing-field semantics, equality coercion, agreement with json-logic-js.

### Notes

- RouteLab leftovers: the Postgres test target (545-546); the comment example `(payload->>'authSystemId')` (297); dated plan references "2026-11-09, chained lineage filters §2" (294, 390).
- The union filter at 115-119 keeps every non-literal member, including `Undefined`/`Null` keywords if they are not literals, so whether `S.NullOr(S.String)` maps to `string` or is dropped is not verified (the test only covers `S.optional`).
- The `date` branch inside the declaration check (81) is unreachable after the identifier check at 61-63.

---

## `json-logic-effect/src/jsonlogic-types.ts` (434 lines)

**Purpose.** Types: the untyped runtime shape (`JsonLogicValue`) the evaluator and compiler walk, and a typed rule type `TypedRulesLogic<TData>` whose `var` paths are constrained to `TData`'s nested keys. `LineageEventFilter.payloadPredicate` is `TypedRulesLogic<Payload>` (`LineageEventFilter.ts:88`).

**Entry points.** `JsonLogicRule`, `JsonLogicValue`, `TypedRulesLogic` via `index.ts`; the rest from the module only.

**Imports.** None.
**Imported by.** `evaluator.ts`, `jsonlogic-to-sql.ts` (types); tests.

### Exports

| Symbol | Kind | What it is |
|---|---|---|
| `JsonLogicOperation` | interface | `{ readonly [operator: string]: JsonLogicValue }` |
| `JsonLogicValue` | type | `string \| number \| boolean \| null \| JsonLogicValue[] \| JsonLogicOperation` (mutable array on purpose, 31-36) |
| `JsonLogicRule` | type | `= JsonLogicValue` |
| `AdditionalOperation` | type | `{ [k: string]: unknown } & Partial<Record<ReservedOperations, never>>` |
| `TypedRulesLogic<TData, AddOps = never>` | type | `boolean \| string \| number \| null` or any of the operator types below, or `AddOps` |
| `ReservedOperations` | type | `keyof AllTypedOperationsInterface<unknown, never>` |
| `AllTypedOperationsInterface<TData, AddOps>` | interface | Argument shapes for `var` (path, `[path]`, `[path, default]`), `missing`, `missing_some`, `if`, `==`, `===`, `!=`, `!==`, `!`, `!!`, `or`, `and`, `>`, `>=`, `<` (2 or 3 args), `<=` (2 or 3), `max`, `min`, `+`, `-`, `*`, `/`, `%`, `map`, `filter`, `reduce`, `all`, `none`, `some`, `merge`, `inArray`, `inString`, `cat`, `substr`, `log` |
| `TypedJsonLogicVar`, `…Missing`, `…MissingSome`, `…If`, `…Equal`, `…StrictEqual`, `…NotEqual`, `…StrictNotEqual`, `…Negation`, `…DoubleNegation`, `…Or`, `…And`, `…GreaterThan`, `…GreaterThanOrEqual`, `…LessThan`, `…LessThanOrEqual`, `…Max`, `…Min`, `…Sum`, `…Difference`, `…Product`, `…Quotient`, `…Remainder`, `…Map`, `…Filter`, `…Reduce`, `…All`, `…None`, `…Some`, `…Merge`, `…InArray`, `…InString`, `…Cat`, `…Substr`, `…Log` | types | Each a `Pick<AllTypedOperationsInterface, "<op>">` |
| `TypedJsonLogicIn` | type | `RenameToIn<InArray & InString>`: one `in` key with the intersection of both argument types |

### Internal (non-exported) functions and state

`Primitive` (47), `NestedKeys<T>` (52-62: recursive dot paths, arrays are leaves), `MAXIMUM_ALLOWED_BOUNDARY = 80` and `Mapped` (67-78: builds unions of tuples up to 80 levels) for `AnyArrayOfOddLengthMin3` (80, the `if` argument), `RenameToIn` (85-87). Module-level sample values `UserData`, `validRule`, `invalidRule`, `invalidPathRule` (394-434) with `@ts-expect-error` lines: compile-time tests living in the source file; the three constants are unused at runtime.

### Logic

Type-level only. The typed rule admits every json-logic-js operator, but the SQL compiler accepts only `and`, `or`, `!`, the eight comparisons and two `in` forms, and the evaluator a subset of that, so most typed rules compile and then throw at query time. `NestedKeys<TData>` is computed over the decoded payload type, while both SQL dialects and SQLite's matcher read the encoded JSON: paths that differ between the two (a `DateTimeUtc` field, an `Option`, a class) type-check against the wrong shape.

### Tests

Only the inline sample values; the test files use the types indirectly.

### Notes

`Mapped` with an 80-step recursion bound and the recursive `NestedKeys` over every registered payload type are the type-level cost of `LineageEventFilter`'s `payloadPredicate`.

---

## Contract conformance: SQLite

All references are to `GraphEventStoreClientSqlite.ts` unless another file is named.

| Contract item | SQLite |
|---|---|
| `registry` | The registry passed to `make` (1354). |
| `getLatestSequenceNumber` | `SELECT COALESCE(MAX(sequence_number), 0)` (872-884); can go down after `deleteEvents` removes the head. |
| `safeFrontier` | Not supported: member omitted (1353-2179). |
| `safeFrontierChanges` | Not supported: omitted. |
| `unregisteredTagsBetween` | Not supported: omitted. |
| `readRange` | Not supported: omitted. |
| `append: deprecated-tag check` | First step, `ensureEmittable` → `DeprecatedEventEmitted` (1424), inside the transaction. |
| `append: missing parent` | Fails `ChainExecutionError("Missing external backlink target(s) in local store …")` from one batched parent read (1594-1633). Not `MissingCausalParent` (KV) and not accepted (memory, Postgres). `backlinkTagContract.ts:150` tolerates it. |
| `append: backlink tag check` | Inline per backlink after the closure, against the chain or the batched parent read; `InvalidBacklinkTag` (1664-1681). No unresolved case (missing parents already failed). |
| `append: cycle check` | None; structurally impossible (backlinks name earlier nodes or existing ids, ids hash backlinks, 1485-1548). `CycleDetected` never raised. |
| `append: commutativity check` | `transactionMigrator.derivePending` then `enforceCommutativity` with `backlinkPaths: {}` and a reader that reads uncached rows inside the transaction (1686-1707, 849-870). |
| `append: optimistic lock (validatedAgainst)` | Inside the write transaction, after id hashing: pinned filters only, each `buildSingleFilterCondition` (tag, payload, lineage, ids; no window) with `sequence_number >= atSequence+1`, OR-ed (`1=1` if no filters), `AND id NOT IN (chain ids)`; `count > 0` → `OptimisticLockError { expectedSequence, actualSequence: max_seq }` (495-556, 1553-1578). All advisory → no check. Tested (`advisoryReadContract`). |
| `append: idempotent skip / insertedIds` | `SELECT id, sequence_number … WHERE id IN (chain ids)` inside the transaction; held rows skipped (no sequence, no publish), others `INSERT OR IGNORE`; `insertedIds` = written ids (1740-1783, 1824). |
| `append: lastSequenceNumber meaning` | Max sequence over written and pre-existing chain events; empty chain → table MAX (1731-1733, 1788-1794). |
| `append: atomicity of a multi-event chain` | Atomic: everything (validation, lock check, inserts, publish) in one `sql.withTransaction` (1876). Notifications are published before COMMIT (1798). |
| `append: local-only tags` | Written like any other; excluded in `getPendingLocalEvents`, `getPendingChains`, `markEventsSynced`, `localStats` by the `isLocalOnly` predicate (279-282, 1031, 1060, 1100, 1376-1379). |
| `subscribe: backlog order` | `ORDER BY sequence_number ASC` over `(start, cutoff]` and the filter tags (1955-1966); parents first because a child cannot be appended before its parent here. Sequence numbers can be reused after deleting the head. |
| `subscribe: from / cursor` | `sequenceStart(from, instanceId, cutoff)` (1916; `Cursor.ts:88`); cursor `seqCursorFor(instanceId)(sequenceNumber)` (1917, 2013-2016). `instance_id` persisted in `<table>_schema_meta` (396-400), so tokens survive restarts. |
| `subscribe: until` | Held at subscribe time → live part empty, ends after the backlog; else `takeUntil` on the first notification with that id, filter or not (1921-1927, 1972-1975). An id that never arrives keeps the stream open. |
| `subscribe: onUndecodable` | Ignored argument; a row failing `EntrySql` is a `PersistedStorageError` stream failure (1945-1951, 1997-2003); payloads are never schema-decoded so a payload-shape mismatch is not detected at all. |
| `subscribe: attach-before-return / seam` | `PubSub.subscribe` then read the cutoff (1914-1915); live keeps only `sequence_number > cutoff` (1970, 1983). In-process only: separate instances (reader/writer layers) and other processes are not heard. `insertReplicatedEvent` of an already-held id publishes again, so a row with `sequence_number > cutoff` can be delivered twice (1006-1009). |
| `getById` | `Cache.get` (10 000 entries, 5 min TTL, failures cached too), then `migrator.apply` (2045-2081, 238-242); `EventNotFoundError`; raw payload; hit metric counted on every call. Cache not invalidated by `deleteEvents`. |
| `captureContext` | `atSequence = MAX` via `this.getLatestSequenceNumber`; each filter `queryStream([f], maxSeq, 0)`, rows read at capture (2102-2119). Errors become a bare `PersistedStorageError()` (2145-2156). No batching. |
| `queryStream: tag / payload predicate / tracesTo / occurredAt window / ids / advisory` | SQL (593-663): `tag IN`; predicates via `jsonLogicToSqliteWhere` on the stored payload, **AND-ed across all filters**; `tracesTo` pooled across filters as `EXISTS (… json_each(flat_ids) …)`; windows and ids OR-ed per filter; `advisory` ignored argument for reads. A rejected predicate is a defect. |
| `queryStream: maxSequenceNumber / fromSequenceNumber` | `sequence_number <= max`, `>= from`, both inclusive (622-628). |
| `queryStream: ordering` | `ORDER BY sequence_number ASC` (656). |
| `queryStream: payload decode + revisePayload upcast` | Not supported: no decode (`EntrySql.payload: Schema.Any`, 77); `payload` = `encodedPayload` = stored JSON (2345-2346), so no upcast and no decode of any field. |
| `queryStream: addBacklink migration` | `migrator.apply` per node (700), derived from the cache, not materialised. |
| `queryStream: readOptions.onUndecodable` | Ignored argument (parameter not declared, 669). |
| `queryEncodedStream` | Same SQL as `queryStream`; stored payload and backlinks, real `sequenceNumber`; no migration (706-738). Tested with sequence bounds (`sequences: true`). |
| `queryCount` | `SELECT COUNT(*)` with the same conditions, built separately (740-813). |
| `subscribeToLatestSequence` | Current MAX, then every published `sequence_number` (2160-2178); subscribes only when pulled, after reading the head; includes phantom numbers from ignored replicated inserts. |
| `replicateFromRemote` | Held → `AlreadyExists`; fetch (any error → `PersistedStorageError`); hash check → `ContentAddressMismatch`; ancestors first, sequential; `insertReplicatedEvent` (1219-1302). |
| `insertReplicatedEvent (closure derivation, tag check)` | In a transaction: sequence `MAX+1` first; missing parent → `MissingCausalParent`; wrong parent tag → `InvalidBacklinkTag`; closure = parents ∪ their `flat_ids`; `INSERT OR IGNORE` with `is_replicated = 1, is_synced = 1`; publishes even when ignored; no hash check, no own-tag registry check (914-1016). Tested (`backlinkTagContract`). |
| `getPendingLocalEvents` | `is_replicated = 0 AND is_synced = 0 AND NOT local-only`, sequence order, raw payload, migrated (1021-1043). Unbounded. |
| `markEventsSynced` | `UPDATE … SET is_synced = 1 WHERE id IN (…) AND NOT local-only` (1048-1068); `synced_at` unchanged. |
| `recordSyncFailure` | Not supported: dies "implemented only by the KV store" (1363). |
| `getParkedEvents` | Not supported: dies (1365). |
| `unparkEvents` | Not supported: dies (1367). |
| `scopeProgress` | Not supported: dies (1369). |
| `localStats` | Per tag from one `GROUP BY`: uploaded / pending / received / localOnly; `blocked` always 0 (1372-1405). |
| `deleteEvents` | One transaction; descendant check scans every row's `flat_ids` via `json_each`; `refusalOf`; `DELETE` (1310-1351). No cache invalidation; deleting the head lets the next append reuse its sequence number. Tested (`deleteContract`). |
| `getPendingChains (deviceId, scope, options)` | `deviceId` stamped; non-empty `scope` dies "implemented only by the KV store" (1092-1093); `options` applied after building every chain (`selectPendingChains`, 1081). Components by BFS, Kahn sort (1084-1216). |
| `Reader layer members` | `registry, getLatestSequenceNumber, getById, queryStream, queryEncodedStream, queryCount, subscribe, subscribeToLatestSequence, captureContext, getPendingLocalEvents, getPendingChains` (2195-2207; same in `SqliteStoreLayerWith` 2229-2241 and `SqliteReaderLayerWith` 2264-2276, the last its own instance). |
| `Writer layer members` | `registry, append, replicateFromRemote, insertReplicatedEvent, markEventsSynced` (2208-2214; 2242-2248; `SqliteWriterLayerWith` 2291-2297, its own instance). |
| `node fields (sequenceNumber, persistedAt, syncedAt, flat ids/closure)` | `sequenceNumber` = `MAX+1` at write (1-based, reusable after deleting the head); `persistedAt` = append time or the sender's `persistedAt ?? now` for replicated rows (982); `syncedAt` = append time or replication time, never updated by `markEventsSynced`; ISO text with millisecond precision; `ancestorClosure` = `flat_ids`, derived at write (1636-1656, 975-980); `payload` = `encodedPayload` = stored JSON; `encodedBacklinks` as stored. |
