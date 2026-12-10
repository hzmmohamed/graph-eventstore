# graph-eventstore: Effect 4 features that could replace hand-written code

**Date:** 2026-12-10. **Status:** investigation for the owner. No library code was changed, nothing was run.

**Updated for Effect 4.2.1 (2026-12-10).** The library now runs on `effect` and `@effect/sql-pg` 4.2.1. Passages
marked **[4.2]** below change a conclusion of the 4.1.1 review; the entry-by-entry record is
[`effect-4.2-changelog.md`](effect-4.2-changelog.md). Line numbers in unmarked passages are still those of 4.1.1.
The main changes: `SqlClient.batch` exists (section 1); a statement from a fibre that outlives its transaction
now fails (1.1); the driver binds all-null and string arrays itself (1.5). Unchanged in 4.2.1, checked in the
source: `SqlResolver` and the request batching internals (identical files), no `Schedule.resetAfter`, no
canonical JSON codec, `Digest` still asynchronous.

**Read for this:** the installed `effect` 4.1.1 and `@effect/sql-pg` 4.1.1 source under `node_modules`, and the
library files named below. Paths: `E/` = `node_modules/effect/src/`, `PG/` = `node_modules/@effect/sql-pg/src/`;
library files are under `packages/graph-eventstore/src/`. In 4.1.1 the sql, rpc, eventlog, cluster, workflow,
persistence and reactivity modules import as `effect/sql`, `effect/rpc` and so on, and every one of them is marked
`@stability unstable`. `Request`, `RequestResolver`, `Cache` and `Effect.tx` are stable.

**How sure this is.** Signatures and line numbers were read in the installed files. Two behavioural claims rest on
reading code paths and not on a run: that a `RequestResolver.make` batch executes in the first caller's context
(`E/internal/request.ts:110-200`), and that `Cache.get` forks its lookup from the caller (`E/Cache.ts:637, 677`).
Confirm the first with a test before acting on it.

## 1. "The batch method in the sql module"

**There is no method named `batch`** on `SqlClient`, `Statement` or `PgClient` in 4.1.1 (checked:
`E/sql/SqlClient.ts`, `E/sql/Statement.ts`, `PG/PgClient.ts`). The only `withBatch` is `Reactivity.withBatch`
(`E/reactivity/Reactivity.ts:137`), which groups cache invalidations. Two things are close to what the name
suggests:

| What | Where | What it does |
|---|---|---|
| **`SqlResolver`**: `ordered`, `grouped`, `findById`, `void` | `E/sql/SqlResolver.ts:135, 185, 256, 314` | Request batching with Schema encode and decode. Requests issued concurrently are collected and run as one statement. **Batches are keyed by transaction** (`:437-452`), so reads from different transactions never share one. `findById` de-duplicates ids and fails a missing id with `NoSuchElementError`. No size limit per batch; combine with `RequestResolver.batchN(n)` (`E/RequestResolver.ts:1072`) |
| **`multiplex: true`** on `PgClient` | `PG/PgClient.ts:146-153`; `PG/PgConnection.ts:356-630` | Pipelining: statements from different fibres go out on one connection in one write (`multiplexConcurrency`, default 32). Transactions, streams and listeners still reserve a connection. A multiplexed statement cannot be interrupted |

Also present and already used well by the library: `sql.insert(rows)` (multi-row), `sql.in`, `sql.and` / `sql.or`,
`withTransaction`, `afterCommit`. Not present: COPY (`PG/PgConnection.ts:1558`: "COPY is not supported").

**[4.2] `SqlClient.batch` was added in 4.2.0** (`sql.batch([a, b, …])`, `effect/src/sql/SqlClient.ts:226`;
`PgConnection.batch`, `@effect/sql-pg/src/PgConnection.ts:322-331`). It is not request batching: it runs a fixed
list of statements in order on one connection and returns each statement's rows as a typed tuple.

| Property | What the 4.2.1 source says |
|---|---|
| Round trips | Postgres and libSQL: one write closed by one `Sync`. Other drivers (sqlite-node has no `Connection.executeBatch`) run the statements one at a time |
| Atomicity | Outside `withTransaction` the batch is one implicit transaction: a failing statement keeps nothing, and `SET LOCAL` / `set_config(…, true)` lasts to its end. Inside a transaction it runs on that transaction's connection and a failure aborts it |
| Cost | Statements are unnamed: no prepared-statement cache, no retry of a stale statement. One span named `BATCH <target>` instead of one per statement |
| Results | Later statements cannot use earlier results in the client; a dependent write must be expressed in SQL (a CTE, `RETURNING`) |
| With `multiplex` | The batch is pipelined without pinning a connection |

Where it fits: the projector step commit (`SET LOCAL search_path`, the rendered statements, the checkpoint write
and `pg_notify`: N + 5 round trips today), the old builders' per-statement `BEGIN; SET LOCAL; stmt; COMMIT`
(`RelationalProjector.ts:231`), and the tail of `append` (the insert and the `MAX(sequence_number)` read).
**Todo:** E02 (projector), T18 scope note (append). It does not replace `SqlResolver` for the two cases below:
those batch *requests from different fibres*, which `sql.batch` does not do.

The library already batches by hand with `RequestResolver` in two places (the Postgres event cache, and
`projector/Lookup.ts`). So adopting "batching" is narrower than it sounds. What it actually buys:

### 1.1 The Postgres event cache: a correctness hazard, and less code

`GraphEventStoreClientPostgres.ts:173-329` hand-writes a resolver (chunks of 1,000 ids, `id = ANY($1)`, decode per
entry) plus a separate single-id `lookup` with `getInFiber` for reads inside a transaction.

**Hazard (from reading the source).** `RequestResolver.make` uses a constant batch key. `getById` calls from
different transactions, or from inside and outside one, can share a batch, and the batch runs in the first
caller's context: on someone else's transaction connection or on the pool. What it reads is then cached. This is a
sharper form of `B17` ("`getById` takes a second pool connection inside a transaction").

**Replace with** `SqlResolver.findById` plus `RequestResolver.batchN(1000)`. The resolver body (about 45 lines)
goes, and probably `lookup` and `getInFiber` (about 40). To keep: map `NoSuchElementError` back to
`EventNotFoundError`; decode rows per entry, not per batch, so one undecodable row does not fail its neighbours;
do not cache an event read inside a transaction that may roll back (the parent cache already has this rule).
**Todo:** T08.

**[4.2] The failure mode changed in 4.1.3** (#10433). A statement issued under a transaction that has already
ended now fails with `SqlError` "SqlClient: the transaction has already ended" (`SqlClient.ts:377, 616`) instead
of running on the connection that transaction released. So when the first caller of a shared lookup is inside a
transaction and is interrupted while others wait, the others get that error, the hand-written resolver fails the
whole chunk with it, and the cache keeps the failure for its five-minute `timeToLive` (failures are cached like
successes; that part is not new). While the first caller's transaction is still open the hazard is as described
above: the batch reads on that transaction's connection. Read in the source, not reproduced. `SqlResolver`
is unchanged in 4.2.1 and still keys batches by transaction, so the replacement stands; T08 also gives the cache
a `timeToLive` function that returns zero for a failure. `SqlClient.activeTransactionConnection` (4.1.3,
`SqlClient.ts:645`) is the supported way to ask whether a transaction in the context is still live.
`Cache.get` was rewritten in 4.2.1 (#11550, `Cache.ts:637`): an invalidation that raced the start of a lookup
could be lost before, which matters for `deleteEvents`.

### 1.2 The backlink-migration side table: the one real N+1

`GraphEventStoreClientPostgres.ts:1598-1641` reads the materialised migration of an event with one `SELECT` per
event and writes it with one `INSERT` per event. A stream of N events of a migrated tag costs N extra round trips.

**Replace with** `SqlResolver.grouped` keyed on `event_id` for the read and `SqlResolver.void` for the write (one
multi-row insert). Batching only happens when requests are concurrent, so `migrator.apply` must run with
`Stream.mapEffect(apply, { concurrency: k })` (order is kept unless `unordered` is set, `E/Stream.ts:2195`).
N round trips become about N / k. **This is the largest pure speed-up found.** **Todo:** new, E01 in the plan.

### 1.3 `captureContext`: leave the code, consider pipelining

`captureContext` (PG:3304-3414) merges filters of the same shape into one `OR` statement, eagerly. A resolver
would only merge reads consumed in the same tick; the eager grouping is more predictable. **Do not convert.**
`multiplex: true` in the *host's* `PgClient.layer` would make the remaining one-statement-per-group reads cost one
round trip when preconditions consume them concurrently. That is a setting in the application, to be measured
there (risks: head-of-line blocking on the shared connection, no interruption).

### 1.4 SQLite append: one bound insert

`GraphEventStoreClientSqlite.ts:1756-1781` issues one `INSERT OR IGNORE` per event, built by string interpolation
with manual quote escaping. One `sql.insert(rows)` with bound values is one statement per chain, deletes the
escaping, and fixes part of `B22`. SQLite's variable limit (32,766) means splitting chains above about 3,600
events; a Durable Object's limit is 100 parameters per statement (see `cloudflare.md`), so chunk by parameter
count, not by rows. **Todo:** T09.

### 1.5 The emitter's array-parameter workaround

`projector/Emit.ts:105-160` (`bindableArray`, `inferredElementType`, `literalElement`) exists because the driver
infers an array's element type from its values (`PG/PgConnection.ts:958-998`), which fails for all-null and mixed
int/float arrays; both failures reached production. A typed parameter (`PgTypes.Parameter` with an explicit array
OID, `PG/PgTypes.ts:1780-1798`, array OIDs at `:301-350`) skips inference. About 50 lines of guessing go. Binary
codecs are strict (`int8` wants a `bigint`, `numeric` a string) and geometry, enums and domains have no built-in
OID, so they keep the text path. The parameter object is built by hand from a public interface; there is no
documented constructor. **Todo:** T38.

**[4.2] Half of the workaround is gone since 4.2.0** (#11073; `@effect/sql-pg/src/PgConnection.ts:1193-1228`). An
array of only strings and nulls is now bound as an untyped array literal, so the all-null case no longer throws
and that branch of `bindableArray` was deleted on the upgrade branch. Mixed `int4` / `float8` / `int8` arrays
still throw "Array parameter elements must have the same inferred OID", so the rest stays until T38. The same
change means a plain string array is no longer `text[]`: a statement that gives the parameter no type
(`unnest(${ids})` with no cast) now fails. Every array parameter in the library is cast; host handlers must be
checked. The driver still has no case for `DateTime.Utc`, so `makeDateTimeSafeSql` stays.

### 1.6 Not worth changing

- `projector/Lookup.ts`: `RequestResolver.grouped` would save about five lines.
- `projector/Checkpoint.ts`: do **not** replace `SELECT pg_notify(...)` with `PgClient.notify`. The current form is
  delivered on commit; `notify` takes its own connection and fires at once.
- SQLite `getById` and `captureContext`: the database is in-process; there is no round trip to save.

## 2. Request batching and caching in core Effect

| Feature | Fit |
|---|---|
| `Cache.make({ capacity, timeToLive })` (`E/Cache.ts:198`) | Bounds `BacklinkMigration.ts:69`'s unbounded `Ref<HashMap>` in a few lines. **Adopt now** |
| `Effect.cached`, `cachedWithTTL` | Already used (`ContextReads.ts:163`, PG:2269, PG:3385) |
| `Stream.share({ replay })` (`E/Stream.ts:16067`) for `ContextReads.memoizeContextStream` | No: replays a window only, has no row budget. Keep the current code |
| Request batching for ghost `fetch` (`GraphNode.ts:357-387`) | No Effect feature removes one read per hop. Reading through `ancestorClosure` (already on the node) does |
| `KeyValueStore` (`E/persistence/KeyValueStore.ts`) for the key-value store's port | No: effectful, no `listen`, no `setMany`; the port is synchronous by design |
| `RequestResolver.persisted`, `PersistedCache` | Watch: immutable events cached across serverless cold starts |

## 3. Transactions and STM

`TxRef`, `TxHashMap`, `TxQueue`, `TxPubSub`, `TxSemaphore` and the rest exist (`E/Tx*.ts`); `Effect.tx` is
optimistic, retried, and nested calls compose into one transaction (`E/Effect.ts:26520`).

**`B3` (the memory store's conflict check outside its write transaction) needs no new primitive.** The store reads
state at Mem:1060, checks outside the transaction, and writes in a separate `Effect.tx` at Mem:1192. The fix is to
call `checkConflicts` on the state read inside that same `Effect.tx`: it is a pure function of the state, a failure
aborts the transaction, and the body must stay free of side effects because it can be retried. `TxHashMap` buys
nothing: every append bumps the sequence counter, so appends conflict with each other regardless. One `TxRef`
holding immutable maps is the simplest correct shape. **Todo:** T21.

## 4. Other modules

| Module | Verdict | Why |
|---|---|---|
| `effect/eventlog` (`EventLog`, `EventJournal`, encrypted remote, compaction) | **Do not adopt.** It is the thing a reader will ask "why not this?" | A linear journal per store with opaque payload bytes, events keyed by `(event, primaryKey)`, server-assigned order. No DAG, no backlinks, no content-addressed ids, no lineage queries, no per-command consistency. It is a device-sync log for local-first apps; this library is a graph store. Nothing in its sync protocol is reusable (ours needs parents-first chains and re-hashing). Worth one paragraph in the public comparison page |
| `effect/rpc` | Already used (`SyncRpc.ts`) | |
| `effect/http-api`, `effect/ai` (`McpServer`, `Tool`, `Toolkit`) | Watch | The targets for generated command and query surfaces, which the plan puts after wave 5 |
| `effect/cluster` (`Singleton`, sharding) | Do not adopt for leases | Needs runners, runner storage and message storage; far heavier than an advisory lock and it does not fit a serverless drain. **[4.2]** 4.1.3 added an experimental cluster on Cloudflare Durable Objects (`@effect/platform-cloudflare`, #7322): a reference for wave 6's Worker glue, not a reason to change this verdict |
| `effect/workflow` (`Workflow`, `Activity`, `DurableClock`, `DurableDeferred`) | Watch | A candidate for process managers, which the library lacks; but it brings its own persistence beside the event store |
| `effect/persistence` `PersistedQueue` | Do not adopt | Would duplicate the outbox the events already imply |
| `effect/reactivity` (`Reactivity`, atoms, `SqlClient.reactive`) | Watch | In-process, string-keyed invalidation. Does not solve read-your-writes across processes; may suit live queries on a device |
| `Schema.Class` / `TaggedClass` (`E/Schema.ts:17612, 17748`) | Depends on T04 | The class-per-event definition style the evaluation proposed; the type benchmark decides |
| `Schema.toCodecJson`, `toStandardSchemaV1`, `toJsonSchemaDocument` | Adopt with generated surfaces | For RPC, HTTP and MCP generation |
| A canonical JSON codec for hashing | **Does not exist.** Keep `canonicalStringify` | `encoding/SchemaBinary`'s fingerprint depends on the schema layout, so it cannot produce content hashes that survive a payload revision |
| `Arbitrary.schema` with `checkEffect` (`E/Arbitrary.ts:423, 855`) | **Adopt in tests** | Random payloads from each event's schema, for T18's property test and the differential harness (T46), with no fast-check dependency. **[4.2]** 4.2.1 fixed `checkEffect` getting stuck at size zero on filtered inputs such as non-blank strings (#11525); do not run these tests on 4.1.x |
| `SchemaTransformation` for payload upcasts | Watch | Would be a redesign of `revisePayload` |
| `effect/sql` `Migrator` (`E/sql/Migrator.ts:29`) | Optional, T06 / T09 | Numbered, recorded migrations with a table per store; fits the store DDL that T06 and T09 must migrate. Needs a baseline step from today's hash-gated script. Does not fit projector DDL, which is diffed from declarations. **[4.2]** 4.1.6 fixed a skipped migration with id `0` (#10834), which a `0000_baseline` step would have hit |
| `SqlError.isRetryable` and `reason._tag` (`E/sql/SqlError.ts:219-358, 459`) | **Adopt, T40** | Covers `08*`, `40P01`, `40001`, `55P03`, `57014`. `TransientError.ts`'s SQLSTATE table shrinks to `57P01`–`57P03`, `53300` and the socket codes. **[4.2]** More pressing since 4.2.0: a connection retired after an unconfirmed cancellation fails later queries with a `ConnectionError` that has no code and a message our table does not know, while `isRetryable` is `true` (#11208). Todo E03 takes this part now |
| `Schedule` | Keep the hand-written reset | 4.1.1 has no `resetAfter`. **[4.2]** Nor does 4.2.1 |
| `Config` | Not in library code | T39 already replaces environment reads by options; a host maps `Config` to options |
| `effect/crypto` `Digest.sha256` (`E/crypto/Digest.ts:85`) | **Do not adopt** | Runs on `crypto.subtle`: asynchronous, and absent on Hermes without a polyfill. `hashEvent` is synchronous and runs inside `append` (and must stay synchronous for a Durable Object commit). Keep `@noble/hashes` |
| `PgClient.listen` / `notify` | Do not adopt | `PostgresLiveDelivery.ts:384-387` documents why; `notify` is outside the caller's transaction |
| **[4.2]** `SqlClient.batch` (4.2.0) | **Adopt, E02; T18** | See section 1 |
| **[4.2]** `PgClient` `connectRetrySchedule`, `poolStats.acquiring` (4.2.0) | Host setting; gauge in T39 | Retry of a failed connect before any statement is sent; in-flight connection attempts apart from waiting borrowers |
| **[4.2]** `RpcServer` `onInvalidRequest` (4.2.0) | Host setting; note in T12 | Sees sync requests rejected before dispatch |
| **[4.2]** `Supervisor`, `FiberDiagnostics` (4.2.0, 4.2.1, experimental) | Watch | Would show what a stuck projector's fibres wait on |
| **[4.2]** `PgClient.queryTextValues` (4.1.6) | Watch | Raw text rows without codecs; could spare the feed a decode-then-encode pass |

## 5. Shortlist

**Adopt now** (low risk, independent of the rebuild)

1. Bound the backlink-migration cache with `Cache.make` (`BacklinkMigration.ts:69`).
2. In the application, try `multiplex: true` on the `PgClient` used for reads outside transactions, and measure.
   **[4.2]** Safer than in 4.1.1: 4.1.6 fixed a multiplexed connection holding completed queries until the
   pipeline drained (#10828). Behind PgBouncer older than 1.26.0 it needs `prepare: false` (#10827).
3. **[4.2]** Done on the upgrade branch: the all-null branch of `bindableArray` is deleted.
4. **[4.2]** E03: treat a `SqlError` whose reason is a connection error as transient.

**Adopt during the rebuild**

| Todo | Feature |
|---|---|
| T08 | `SqlResolver.findById` + `batchN(1000)` for the Postgres event cache; first a test with two concurrent transactions calling `getById`. **[4.2]** Also: failures are not cached; a caller interrupted inside a transaction does not fail the callers outside it |
| E02 (new, **[4.2]**) | `sql.batch` for the projector step commit and the old builders' per-statement transaction |
| T18 (**[4.2]**) | `sql.batch` for the tail of `append` |
| E01 (new) | `SqlResolver.grouped` / `void` for the migration side table, with ordered concurrent `apply` |
| T09 | SQLite append as one bound `sql.insert`, chunked by parameter count |
| T18, T46 | `Arbitrary.schema` for random chains |
| T21 | The conflict check inside the existing `Effect.tx` |
| T38 | Typed array parameters in place of `bindableArray` |
| T40 | `SqlError.reason` for transient-error classification |
| T06, T09 | `Migrator` for the stores' DDL (optional) |

**Watch:** `RequestResolver.persisted`; `Reactivity`; `effect/workflow`; `McpServer` / `Tool` / `HttpApi`;
`SchemaTransformation`.

**Do not adopt:** `effect/eventlog`; `cluster` singletons for leases; `Digest` for hashing; Schema codecs for the
canonical form; `PgClient.listen` / `notify`; `KeyValueStore` as the key-value port; `PersistedQueue` for sync;
`Config` inside the library; a resolver in place of `captureContext`'s eager grouping.
