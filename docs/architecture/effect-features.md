# graph-eventstore: Effect 4 features that could replace hand-written code

**Date:** 2026-12-10. **Status:** investigation for the owner. No library code was changed, nothing was run.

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
| `effect/cluster` (`Singleton`, sharding) | Do not adopt for leases | Needs runners, runner storage and message storage; far heavier than an advisory lock and it does not fit a serverless drain |
| `effect/workflow` (`Workflow`, `Activity`, `DurableClock`, `DurableDeferred`) | Watch | A candidate for process managers, which the library lacks; but it brings its own persistence beside the event store |
| `effect/persistence` `PersistedQueue` | Do not adopt | Would duplicate the outbox the events already imply |
| `effect/reactivity` (`Reactivity`, atoms, `SqlClient.reactive`) | Watch | In-process, string-keyed invalidation. Does not solve read-your-writes across processes; may suit live queries on a device |
| `Schema.Class` / `TaggedClass` (`E/Schema.ts:17612, 17748`) | Depends on T04 | The class-per-event definition style the evaluation proposed; the type benchmark decides |
| `Schema.toCodecJson`, `toStandardSchemaV1`, `toJsonSchemaDocument` | Adopt with generated surfaces | For RPC, HTTP and MCP generation |
| A canonical JSON codec for hashing | **Does not exist.** Keep `canonicalStringify` | `encoding/SchemaBinary`'s fingerprint depends on the schema layout, so it cannot produce content hashes that survive a payload revision |
| `Arbitrary.schema` with `checkEffect` (`E/Arbitrary.ts:423, 855`) | **Adopt in tests** | Random payloads from each event's schema, for T18's property test and the differential harness (T46), with no fast-check dependency |
| `SchemaTransformation` for payload upcasts | Watch | Would be a redesign of `revisePayload` |
| `effect/sql` `Migrator` (`E/sql/Migrator.ts:29`) | Optional, T06 / T09 | Numbered, recorded migrations with a table per store; fits the store DDL that T06 and T09 must migrate. Needs a baseline step from today's hash-gated script. Does not fit projector DDL, which is diffed from declarations |
| `SqlError.isRetryable` and `reason._tag` (`E/sql/SqlError.ts:219-358, 459`) | **Adopt, T40** | Covers `08*`, `40P01`, `40001`, `55P03`, `57014`. `TransientError.ts`'s SQLSTATE table shrinks to `57P01`–`57P03`, `53300` and the socket codes |
| `Schedule` | Keep the hand-written reset | 4.1.1 has no `resetAfter` |
| `Config` | Not in library code | T39 already replaces environment reads by options; a host maps `Config` to options |
| `effect/crypto` `Digest.sha256` (`E/crypto/Digest.ts:85`) | **Do not adopt** | Runs on `crypto.subtle`: asynchronous, and absent on Hermes without a polyfill. `hashEvent` is synchronous and runs inside `append` (and must stay synchronous for a Durable Object commit). Keep `@noble/hashes` |
| `PgClient.listen` / `notify` | Do not adopt | `PostgresLiveDelivery.ts:384-387` documents why; `notify` is outside the caller's transaction |

## 5. Shortlist

**Adopt now** (low risk, independent of the rebuild)

1. Bound the backlink-migration cache with `Cache.make` (`BacklinkMigration.ts:69`).
2. In the application, try `multiplex: true` on the `PgClient` used for reads outside transactions, and measure.

**Adopt during the rebuild**

| Todo | Feature |
|---|---|
| T08 | `SqlResolver.findById` + `batchN(1000)` for the Postgres event cache; first a test with two concurrent transactions calling `getById` |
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
