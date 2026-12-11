# graph-eventstore on Cloudflare: Workers and Durable Objects

**Date:** 2026-12-10. **Status:** investigation and proposal for the owner. No library code was changed.

> **Superseded on placement (2026-12-11).** Topology A's "one Durable Object per scope", the declared `scopeRoot`
> and `home` registry additions, and the router that copies ancestors in after `MissingCausalParent` are
> superseded: the owner rejected declared scopes, placement is derived ([`dynamic-placement.md`](dynamic-placement.md)),
> and copies follow contract rule 1′ (stubs), not copy-on-refusal. What stands: the runtime and driver findings
> (section 1), the storage fit (section 2.1), the platform limits (section 4) and the todos C02–C05, C08–C16, which
> serve **one unit** on a Durable Object in milestone 0.3 (decision register DR-32). C01 and C20 are withdrawn; C06
> is "the unit store", C07 "the unit router" under P11/P16 (later); C17 and C18 are merged into L10 and L09; C19 into
> L05 and L06. The plan ([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)) governs.

**Read for this:** the library source, the installed packages under `node_modules`, the module map and analysis in
this folder, and the design history (`packages/graph-eventstore/docs/history/`, notably
`2026-10-28-alchemy-domain-serverless-mechanics.md`). Bundle sizes were measured with the installed esbuild.
Nothing was installed or downloaded and nothing was run on Cloudflare.

**Platform facts are from memory.** Every statement about Cloudflare marked ‡ comes from the author's knowledge of
the platform, not from documentation read for this report. Limits change; check each against current Cloudflare
documentation before relying on it. Everything unmarked comes from code in this repository.

Line references are into `packages/graph-eventstore/src/`; SQ and PG are the SQLite and Postgres store files.

## Summary

1. **Most of the library already runs on Workers.** The core, the memory store, the sync protocol and the pure
   projection code import no Node built-in. Hashing (`@noble/hashes`) and JSONLogic (`json-logic-js`) are pure
   JavaScript.
2. **What does not fit is how state is held and how work runs in the background.** No long-lived fibres outside a
   request or an alarm‡; no interactive SQL transactions in a Durable Object‡; no LISTEN through a pooler‡; no
   run-time WASM compilation‡.
3. **Recommended topology: one Durable Object per scope**, holding that scope's log in the object's SQLite
   storage, with a Worker in front as router. A single-threaded object makes the append lock, the safe frontier
   and sequence allocation trivial. It is built from the SQLite store after the rebuild's write-path todos, with
   one new idea: the commit is a synchronous function.
4. **The existing Postgres store stays usable from Workers through Hyperdrive**, in its `live: false` mode with
   the drain. That is the bridge for RouteLab's current deployment, and it needs the fewest changes.
5. **Three decisions are the owner's:** what a scope is, which scope an event belongs to, and how a command that
   spans two scopes works.

## 1. What runs on Workers today

### 1.1 What the source uses

| Checked | Result |
|---|---|
| `node:` imports, `require` | None outside tests |
| `process.` | `projector/Runtime.ts:273` reads `process.env["PROJECTOR_BATCH_SIZE"]`; `projector/testing.ts:18` reads `process.env["PROJECTOR_IT"]` **at import**, so importing `./projector/testing` throws where `process` does not exist‡ |
| `Buffer`, `crypto`, timers | No `Buffer`. Ids come from Effect's `Clock` and `Random`. No `setInterval` or `setTimeout`; all waits are `Schedule` / `sleep` |
| Hashing | `EventHash.ts`, `DdlHash.ts` use `@noble/hashes/sha2.js`: pure, synchronous |
| Import-time effects | `projector/Parse.ts:77` builds a cached effect at import (harmless) that loads the parser's WASM (not harmless, next row) |
| WASM | `pgsql-parser` → `libpg-query`: a 1.7 MB WebAssembly file (338 KB gzipped), loaded by fetching or reading the file and calling `WebAssembly.instantiate(bytes)`. Workers do not compile WASM from bytes at run time; a module must be imported at upload time‡. `projector/Parse.ts` cannot run on Workers unchanged |
| `pg` (`PostgresLiveDelivery.ts:49`) | `pg` 8.23 depends on `pg-cloudflare`, which uses `cloudflare:sockets`. Runs with `nodejs_compat`‡ |
| `@effect/sql-pg` 4.1.1 | Its own wire-protocol client: imports `node:net`, `node:tls`, `node:crypto`, `node:buffer`, `node:os`, `node:fs/promises`, `node:path` (`PgConnection.ts:22-33`). Needs `nodejs_compat` and workerd's `node:net` / `node:tls`‡. There is a seam: `PgClient` accepts `stream?: () => Duplex` (`PgClient.ts:116`), so a `cloudflare:sockets` socket can be supplied |
| `@effect/sql-sqlite-node` (dev only) | Imports `DatabaseSync` from `node:sqlite`. Not on workerd‡ |

### 1.2 Drivers

Installed: `@effect/sql-pg` and `@effect/sql-sqlite-node` only. No D1, Durable Object, WASM or libsql driver, and no
Miniflare, workerd, wrangler or `vitest-pool-workers`.

Upstream, from memory‡: the Effect 3 line published `@effect/sql-d1` and `@effect/sql-sqlite-do`. Whether the
Effect 4 line publishes them yet is not known here. The installed Effect 4.1.1 expects such a client:
`effect/src/eventlog/SqlEventJournal.ts:680` caps statements at 100 bound parameters and cites Durable Object
SQLite's limit. **Check upstream before writing one.**

### 1.3 Is the SQLite store tied to its driver?

No. `GraphEventStoreClientSqlite.ts` imports only the generic `effect/sql` `SqlClient` and `SqlError`. Four things
in it assume a host a Durable Object is not:

1. **Transactions are `sql.withTransaction`** (SQ:1014, 1344, 1876), which Effect implements by sending `BEGIN`,
   `SAVEPOINT` and `COMMIT`. A Durable Object's SQL API rejects transaction-control statements and offers
   `ctx.storage.transactionSync(fn)` instead‡. A synchronous callback cannot contain an asynchronous Effect.
2. **Notification is an in-process `PubSub`** (SQ:290), published inside the transaction and for ignored inserts
   (`B8`).
3. **Live delivery batches on a timer**: `Stream.groupedWithin(100, 200 ms)` (SQ:1977), which keeps an object
   awake.
4. **Values are inlined into SQL text**, some unescaped (`B22`); every insert inlines its payload JSON
   (SQ:1767-1770), which runs into the statement-length limit‡.

### 1.4 Verdict per proposed package

| Package (analysis, section 6) | On Workers | Why |
|---|---|---|
| core (registry, hash, chains, filters, commands, append plan) | **As is** | No Node import |
| memory store | **As is** | Per isolate: tests and edge caches only |
| SQLite store | **Needs a driver and a different transaction mechanism** | 1.3 |
| key-value store | As is, given a port adapter over the object's synchronous KV API‡. **Wrong fit for a hub** | It indexes every key in memory at start (128 MB ceiling‡), and cannot run commands until positions land (todo T27) |
| Postgres store | **With `nodejs_compat`, through Hyperdrive, `live: false`** | No LISTEN through a pooler‡; `live: false` (PG:436-449) already exists for Lambda |
| sync protocol | As is | Schemas and `effect/rpc` |
| sync hub (`SyncServer`) | As is, **on a store that is `Sequenced`** | It calls `getLatestSequenceNumber` and bounded `queryStream` |
| sync device (`SyncClient` worker) | Not in a stateless Worker | `Effect.forever` loops with sleeps (`SyncClient.ts:592-641`) |
| projection (intents, combiner, `ModelTable`) | As is | Pure |
| projection-postgres | Steps through Hyperdrive; **not** the runtime, the leases or the parser | Session advisory-lock leases with heartbeats; `Runtime.ts:878` and `Feed.ts:599` loop forever; WASM |
| delivery / feed | Not in a stateless Worker | Polling loops; default window 64 MiB (`Feed.ts:222`), half an isolate‡ |

**Scheduler.** Effect's own sources say to use the synchronous scheduler on Workers
(`effect/src/Scheduler.ts:165-171`). Inside a Durable Object that matters for correctness as well: with microtask
yields, no other incoming event interleaves with a fibre that is doing CPU work and synchronous SQL.

### 1.5 Bundle sizes (measured)

Each entry bundled and minified with `node:*` external:

| Entry | Minified | Gzipped |
|---|---:|---:|
| root | 740 KB | 234 KB |
| `memory` | 598 KB | 190 KB |
| `sqlite` | 571 KB | 183 KB |
| `kv` | 555 KB | 179 KB |
| `projector` | 907 KB | 275 KB (plus the 1.7 MB WASM) |
| `postgres` | 803 KB | 257 KB |

`effect` itself is about 595 KB of each. All are well under the Worker size limits (3 MB compressed on the free
plan, 10 MB paid‡). The parser is tree-shaken out of the root bundle because the package declares
`sideEffects: false`; the "root loads 50 modules" finding matters for bundlers that do not tree-shake and for
startup time‡.

## 2. Which storage fits which part of the store contract

### 2.1 Durable Object with SQLite storage: the natural home

A Durable Object runs one event at a time, and its SQL API is synchronous‡. Each piece of the contract:

- **`append` with the optimistic-lock check: split it in two.** (1) An asynchronous *prepare*: resolve the chain,
  hash, read parents, run commutativity reads. This is `planAppend` from todo T18. Parents are immutable, so
  reading them before the write is safe. (2) One synchronous *commit* inside `transactionSync`‡: the conflict
  check (`SELECT EXISTS(… WHERE seq > :at)`), "parents still present", sequence allocation, the inserts, outbox
  rows. Nothing can interleave with a synchronous block in a single-threaded object, so check and write are atomic
  by construction.
- **What becomes trivial.** The append lock (PG takes an advisory lock at PG:1736). The safe frontier
  (`PostgresLiveDelivery.ts`'s gap tracker exists only because writers are concurrent): frontier = head, so the
  store can declare the `Frontier` capability for free. Sequence allocation: race-free, though `MAX + 1` still
  reuses a deleted head's number (`B11`); use `INTEGER PRIMARY KEY AUTOINCREMENT` or the meta counter of todo T09.
- **`subscribe`.** The in-process `PubSub` becomes complete, because the object is the only writer of its scope.
  Remote subscribers are hibernatable WebSockets‡, not fibres: keep the filters and the cursor in the socket's
  attachment, and after the commit returns, push to the matching sockets through `filterMatcher`. Drop the
  200 ms batching timer.
- **`captureContext`.** As today: position = head, then read the filters.
- **Lineage queries.** Today: `EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = '<id>')`, a scan of every
  candidate row's JSON, with the id inlined. Durable Object SQLite bills per row read‡. Add a normalised table:

  ```sql
  CREATE TABLE ancestors (
    ancestor_id TEXT NOT NULL, tag TEXT NOT NULL, seq INTEGER NOT NULL,
    PRIMARY KEY (ancestor_id, tag, seq)
  ) WITHOUT ROWID;
  -- events of tags T that trace to X:  seq IN (SELECT seq FROM ancestors WHERE ancestor_id = ?1 AND tag IN (…))
  -- conflict check:  EXISTS (SELECT 1 FROM ancestors WHERE ancestor_id = ?1 AND tag IN (…) AND seq > ?2)
  ```

  Each append writes one row per ancestor (typically 5 to 20). Good for reads; it costs row writes‡. Measure with
  real closure sizes before choosing between this and `flat_ids`.
- **Payload predicates.** Already compiled: `json-logic-effect` has a SQLite dialect. Bind parameters, **at most
  100 per statement**‡, so `IN` lists are chunked.
- **Limits that bite**‡: about 100 KB per statement, about 2 MB per row or string, 10 GB per object. Inlined
  payload JSON fails first.
- **Point-in-time recovery**‡ rewinds sequence numbers. The cursor's `instance_id` (SQ:396) must change on a
  restore, or a saved cursor skips re-used numbers.
- **Alarms** (one per object‡): projection steps, the outbox backstop, exports.

### 2.2 The other services

| Service | Fit |
|---|---|
| Durable Object KV API | Works for a fixed key layout; no secondary indexes, so lineage and tag queries become hand-built index keys (the key-value store's design). SQLite is strictly better for this contract |
| D1 | SQLite over a network hop with no interactive transactions; `batch()` is atomic‡. An atomic append is still possible with a guard statement inside the batch that fails when the conflict check or a parent check fails. It has no push notification, a round trip per prepare-phase read, and a 10 GB cap‡ on the whole database. Its read replicas and session bookmarks‡ match the opaque position of todo T26. **Use it for cross-scope read models, not as the log** |
| Workers KV | Cannot hold the log: eventually consistent, last write wins, no compare-and-set‡. Fine for caching public fold states labelled with their position |
| R2 | Archive and export segments written under conditional PUT‡; fold-state snapshots; analytics files |
| Queues | At least once‡. The hand-off from a scope's outbox to consumers in other scopes; the wake-up for a Postgres drain (the role of the Postgres store's `onAppended` hook, PG:452-458) |
| Hyperdrive | Postgres from Workers, transaction-mode pooling‡. **Breaks:** `PostgresLiveDelivery` (LISTEN), `subscribe` and `safeFrontier` in `live: true`, session advisory-lock leases, the long-running projector runtime, the feed. **Still works:** the transaction-scoped append lock, and `CatchUp`'s `pg_try_advisory_xact_lock` with `SET LOCAL search_path` (`CatchUp.ts:388-394`). `Drain.ts:3-9` already states the drain needs no lease session and works behind a transaction-mode pooler |

## 3. Topologies

### A. One Durable Object per scope (recommended)

```
client ── HTTP / WebSocket ──> Worker (router: auth; scope = home(command input))
                                  │  stub = SCOPES.getByName(scopeId)
                                  ▼
                          ScopeObject (Durable Object, SQLite)
                            events · ancestors · meta(seq, epoch) · outbox · schedule
                            projection tables · checkpoints
                            ├─ command: prepare → transactionSync(commit) → push to sockets
                            ├─ alarm:   step projections, flush outbox → Queue / other scopes, R2 export
                            └─ /rpc:    sync hub for devices of this scope
```

- **Consistency.** Linearizable within a scope. Across scopes: only causal copies.
- **Cost shape**‡. Requests, time awake (hibernated sockets are free), rows read and written, storage. An idle
  scope costs storage only.
- **Limits**‡. 10 GB and 128 MB per scope; a soft ceiling near a thousand requests per second per object.

**Scope and the home rule (superseded: see the banner).** The registry declares scope roots and, per
tag, which backlink leads home:

```ts
.add("ProjectCreated", { …, scopeRoot: true })
.add("SurveyScheduled", { …, home: "project" })
```

An event's home is the root reached by following home backlinks; a parent precedes its child, so this is known at
append time. Root events live in a parent scope (a tenant, or one "identity" scope). **An event with backlinks
into two scopes** lives where its home key says; every parent outside the home is copied in with its ancestor
closure. Ids are content addresses, so a copy is idempotent and verifiable by re-hashing. This is why decision 1
of todo T01 (a missing parent fails with `MissingCausalParent`) matters here: that error is the trigger for the
router to copy the missing ancestors in and retry.

**Cross-scope reads**, in order of preference: a parent-scope object fed by outboxes; a bounded fan-out in the
Worker; read models in D1 or R2 fed through a Queue. **Cross-scope commands:** the parent scope writes when there
is one; otherwise a two-step protocol.

How A serves each concern:

| Concern | How |
|---|---|
| Commands | The router finds the home scope from the command's input ids. The object runs `CommandBuilder.execute` against its store; a retry on `OptimisticLockError` is local and cheap |
| Queries (the planned registry: sources and a fold) | Folds over the scope's events, served by the object, fold states cached per query and parameters and labelled with the head. "Advance, then answer" gives read-your-writes for free, because the object is the writer |
| Projections | Tables in the same SQLite, written through the intent algebra by a SQLite emitter. Interactive ones can step **inside the append's commit** (zero lag); the rest step from an alarm within a CPU budget, reusing the step contract of `CatchUp` without its lock |
| Live subscriptions | Hibernatable WebSockets; resume from the cursor on reconnect |
| Sync with offline clients | `SyncServer` inside the object (it needs `Sequenced`, which the object provides). The Worker splits a device's batch by home scope, which makes `B13` (results paired with the wrong chains) more dangerous: todo T12 first |
| Backfill and export | An alarm job writes segments to R2; import replays through `insertReplicatedEvent` (hash-checked) |

### B. One Durable Object for the whole log

The same code with one scope named `default`. One region, 10 GB‡. Right for a demo or a small tenant; no separate
package.

### C. D1 as the store, an object as sequencer and notifier

Works (an atomic batch with a guard), at the price of two hops per append, prepare-phase reads over HTTP, and the
10 GB cap on the whole log. Not recommended as the primary design; good as a read side.

### D. Hyperdrive to an external Postgres

```
Worker (commands and reads, live: false) ── Hyperdrive ──> Postgres
   └ onAppended → Queue → consumer Worker stepping projectors (Drain) through Hyperdrive
```

A global sequence and full SQL, and the existing store and drain unchanged. Live reads need polling or a small
notifier object. This is the bridge for a deployment that already has Postgres.

## 4. Platform limits that shape the design (all ‡)

| Limit | Consequence |
|---|---|
| Durable Object SQL: no `BEGIN` / `SAVEPOINT`; `transactionSync`; writes without an intervening await are coalesced; output gates hold responses until durable | **The decisive constraint.** The commit must be a synchronous function; Effect's `withTransaction` cannot be the mechanism |
| 10 GB per object; about 2 MB per row; about 100 KB per statement; 100 bound parameters | Scope granularity; high-volume tags need their own scopes; bind payloads; chunk `IN` lists; refuse payloads over the row limit at append |
| CPU time per request or alarm (30 s by default) | Steps and drains are bounded (they already are); `queryStream` on SQLite loads everything (SQ:649) and needs paging |
| 128 MB per isolate | Shrink caches: `getById` 10,000 entries (SQ:239), the Postgres parent cache 50,000 (PG:339), the unbounded backlink-migration cache, the feed's 64 MiB window. The key-value store's full index rules it out as a hub |
| Subrequests per invocation (50 free, 1,000 paid) | Ancestor copy-in must fetch a closure in one call; `replicateFromRemote` recurses one parent at a time today |
| No background work outside a request or an alarm | `subscribe` loops, the runtime's tenure loop, the feed and the sync worker cannot exist; push on commit, alarms and Queues replace them |
| One alarm per object, at least once | A keyed schedule table on top; handlers idempotent (steps already are) |
| WebSocket message size (about 1 MiB) | Page pushes; a backlog on connect is several frames |
| `Date.now()` does not advance during execution | `occurredAt` defaults to now (SQ:1453). Two identical commands in the same frozen millisecond hash to **the same id** and the second is skipped as already held. True of content addressing anywhere; likelier here. Decide whether that is intended |
| `crypto.subtle.digest` is asynchronous | Keep `@noble/hashes`: hashing must be synchronous to run in the commit |

## 5. What has to change

### 5.1 Existing todos that come first

| Todo | Why it matters here |
|---|---|
| T01 | The missing-parent rule drives ancestor copy-in |
| T09 | SQLite: notify after commit, no sequence reuse, cache fixes, bound parameters |
| T16 | Stores stop loading the sync client |
| T18 | `planAppend`: the split into asynchronous prepare and synchronous commit hangs on it |
| T19 | Shared `replicateFromRemote` and replicated-insert check, used by copy-in |
| T20 | One store instance per layer |
| T22, T23 | One filter rule; the SQLite filter compiler the ancestors table plugs into |
| T24 | SQLite decodes payloads |
| T26, T27 | Positions, per scope |
| T28 | Capabilities: the object's store declares `Sequenced`, `Frontier`, `Prunable`, `SyncInbox` |
| T36–T38 | Pure intents and a split emitter, so a SQLite emitter can exist |
| T39, T40 | No `process.env`; leases separable |
| T42–T46 | File and package splits; the conformance suite |

### 5.2 New todos (wave 6 in the plan)

| Id | Title | Size |
|---|---|---|
| C01 | Design note: scopes and the home rule | S |
| C02 | A two-function SQL port (`exec`, `transactionSync`) and a Node shim that enforces the object's refusals | S |
| C03 | A `SqlClient` over Durable Object SQLite (adopt upstream if it exists) | M |
| C04 | A synchronous commit for the SQLite store | L |
| C05 | A normalised ancestors table (option) | M |
| C06 | `graph-eventstore-do`: the scope store | L |
| C07 | Scope router and the `ScopeObject` class | XL |
| C08 | WebSocket subscription bridge | M |
| C09 | Keyed alarm scheduler | M |
| C10 | SQLite projection target and an alarm step host | XL |
| C11 | Sync hub on a Durable Object | L |
| C12 | Conformance under workerd | M |
| C13 | Postgres through Hyperdrive | M |
| C14 | R2 export and backfill | M |
| C15 | Workers hygiene (no import-time effects, parser out of Worker builds, size budget) | S |
| C16 | Deploy example (wrangler, and an Alchemy resource) | M |

Each is written out in [`../plans/2026-12-10-rebuild-todos.md`](../plans/2026-12-10-rebuild-todos.md), wave 6.
C02 and C15 can start now; C13 after wave 1; the rest after waves 2 and 3.

**What in `projector/Emit.ts` is Postgres-only** (for C10): the `unnest($n::type[])` and `jsonb_to_recordset`
carriers (`Emit.ts:191-201`) become `json_each(?)`; DML inside CTEs (`WITH w AS (INSERT … RETURNING 1)`,
`:312, 495, 513, 603`) is not valid SQLite, so use upsert and `changes()`; `GREATEST` (`:472`) becomes scalar
`max()`; `'-infinity'::timestamptz` (`:486`) becomes a sentinel; `::` casts go. In `Checkpoint.ts`: `GREATEST`,
`to_timestamp`, `clock_timestamp`, `pg_notify`. In `CatchUp.ts:388-394`: the advisory lock (not needed in an
object) and `SET LOCAL search_path` (a table prefix instead). Declarations come from typed table specs, not the
SQL parser.

## 6. Risks and open questions

1. **Scope is undefined in code.** Only `ScopeSelector` exists, for sync. Everything in topology A depends on
   C01. Too large a scope hits the storage and memory ceilings; too small makes most reads and commands
   cross-scope.
2. **Cross-scope commands.** A precondition spanning two scopes loses atomicity. Choose between a parent-scope
   writer, a two-step protocol, or refusing such commands.
3. **Memory.** Every per-object cache needs an explicit bound.
4. **Effect's transaction model against the object's.** C04 replaces `withTransaction` on one host. An upstream
   Durable Object `SqlClient`, if one exists for Effect 4, may make a different choice; read it first.
5. **Content addressing with a frozen clock** (section 4).
6. **Lock-in.** The store contract stays portable (the same conformance suite, the Node shim); routing, alarms and
   hibernation are Cloudflare's.
7. **RouteLab's deployment** is Lambda and RDS with `live: false` and the drain. Topology D is how it would touch
   Cloudflare. Topology A is a self-deploy profile for the open-source library, not a migration path for
   production data: it needs per-scope positions, and events stored with a missing parent repaired first.
8. **Pricing by rows**‡ makes the ancestors table's extra writes and `json_each` scans visible. Measure.
