# Effect 4.1.2 → 4.2.1: what it changes for graph-eventstore

**Date:** 2026-12-10. **Branch:** `chore/effect-4.2.1` (upgrade commit `d925c89`).
**Companion to:** [`effect-features.md`](effect-features.md) (the 4.1.1 review) and
[`../plans/2026-12-10-rebuild-todos.md`](../plans/2026-12-10-rebuild-todos.md).

**Read for this:** the upstream changelogs of `effect`, `@effect/sql-pg`, `@effect/sql-sqlite-node` and
`@effect/vitest`, sections 4.1.2 to 4.2.1 (about 525 entries), and the installed sources of both versions, which
sit side by side under `node_modules/.pnpm` and were diffed file by file. Paths: `E/` =
`node_modules/.pnpm/effect@4.2.1/node_modules/effect/src/`, `PG/` = the same for `@effect/sql-pg` 4.2.1; library
files are under `packages/graph-eventstore/src/`. PR numbers link to `github.com/Effect-TS/effect/pull/<n>`.

**How it was checked.** Every claim below was read in the 4.2.1 source. The whole suite was then run on 4.2.1
against a local Postgres 18 (`postgis/postgis:18-3.6`, already on the machine) with `PROJECTOR_IT=1`:
**55 test files, 658 tests pass, 3 skipped** (the `FEED_LOAD` load test); `json-logic-effect`: 186 pass.
Where a claim rests on reading only, the row says "read, not run".

## Summary

1. **Nothing in the library breaks on 4.2.1.** The one visible change stays `Result.Success` serialising as
   `success` (two snapshots, already updated). The integration suites, which the upgrade commit could not run,
   pass.
2. **`SqlClient.batch` now exists (4.2.0).** The 4.1.1 review said there is no SQL `batch`; there is one now. On
   Postgres it sends several statements in one round trip, atomically. The projector step commit costs N + 5 round
   trips today and could cost one or two (new todo **E02**). It does not replace `SqlResolver` (E01, T08).
3. **Two behaviour changes need work, neither is urgent.**
   - A query on a connection that was retired after an interrupted statement now fails with a `ConnectionError`
     that `isTransientError` does not recognise, so `retryTransient` would end the projector instead of retrying
     (4.2.0, #11208; new todo **E03**, small).
   - A statement issued by a fibre that outlives its transaction now fails with `SqlError` "the transaction has
     already ended" instead of running on the released connection (4.1.3, #10433). This turns the worst case of
     the event-cache hazard (T08) from a silent read on someone else's connection into an error, which the cache
     then keeps for five minutes. Scope note on T08.
4. **Hosts, not the library, must check one thing:** an array of plain strings is now bound untyped, not as
   `text[]` (4.2.0, #11073). Every array parameter in the library carries an explicit `::type[]` cast, so the
   library is safe; a handler in an application that writes `unnest(${ids})` with no cast now fails.
5. **One workaround is deleted on this branch** (`b7808d1`): the all-null half of `bindableArray`, which sql-pg
   4.2.0 covers itself.
6. **Still missing in 4.2.1:** `Schedule.resetAfter`, a `DateTime.Utc` parameter codec in sql-pg, a canonical
   JSON codec. The hand-written versions stay.

Verdicts: **adopt now** = done on this branch; **todo X** = scope added to that todo; **watch** = no work, know
it; **no action** = checked, does not touch us.

## 1. Behaviour changes that may affect us today

| Ver. | Entry | What changes | Where it touches us | Covered by a test? | Verdict | Why |
|---|---|---|---|---|---|---|
| 4.2.0 | [#11208](https://github.com/Effect-TS/effect/pull/11208) (sql-pg) | After a cancellation the backend does not confirm, the connection is retired: queued and later queries on it fail with `SqlError(ConnectionError)`, message "Connection retired after unconfirmed cancellation" (`PG/PgConnection.ts:1624`) | `TransientError.ts:73` `isTransientError` looks for a `code`, a node-postgres message (`:40`) or a `cause` chain. This error has no code and a new message, so it is **not** transient for us, although `error.isRetryable` is `true` (checked with a script). Reached when a statement inside a transaction is interrupted or timed out and the transaction carries on: the projector step (`projector/Runtime.ts:489`), `append` | **No.** What could break: a projector under `retryTransient` ends with "terminating" on an error that a retry would cure | **todo E03** (new) | A classification change is a behaviour change; it is small and should not wait for T40 |
| 4.1.3 | [#10433](https://github.com/Effect-TS/effect/pull/10433) | A statement or nested transaction from a fibre that outlives the transaction it was forked in fails with `SqlError(UnknownError)` "the transaction has already ended" (`E/sql/SqlClient.ts:377, 616`). Before, it ran on the connection the transaction had released | The Postgres event cache: `Cache.get` runs its lookup in a fibre made from the first caller's context (`E/Cache.ts:695`), and `RequestResolver.make` runs the batch in the first caller's context (`E/internal/request.ts`, unchanged). If that caller is inside a transaction and is interrupted while another caller waits on the same entry, the read now fails; `batchedResolver` (PG:251) fails every entry of the chunk with it, and the cache (PG:304, `timeToLive: "5 minutes"`, failures included) keeps the failure | **No** (read, not run). The common path, a caller that waits for its own read, is unchanged and covered by `PostgresBatchedLookup.test.ts` | **todo T08** (scope note) | An error is better than a read on a foreign connection, but a cached error for a valid id is new. T08 already replaces this resolver |
| 4.2.0 | [#11073](https://github.com/Effect-TS/effect/pull/11073) (sql-pg) | An array of only strings and nulls is bound as an untyped array literal (OID 0), not as `text[]` (`PG/PgConnection.ts:1193-1228`). `uuid_col = ANY(${ids})` now works; `unnest(${ids})` with no cast now fails ("could not determine polymorphic type") | All library array parameters are cast: PG:259, 2383-2408 (`$1::text[]`), `LeaseSession.ts:129`, `projector/Lookup.ts:102`, `projector/Emit.ts:199` (`unnest($n::type[])`). `sql.in` expands to scalars and is not affected | **Yes**: `Emit.pg.test.ts`, `RelationalProjectorDateTime.pg.test.ts`, `PostgresBatchedLookup.test.ts`, the lease tests, all green on 4.2.1 | **no action** in the library; **watch** in hosts | Old-builder handlers get the host's `sql`; a handler binding a string array with no cast breaks. Grep host projectors for `unnest(${` and `= ANY(${` without `::` |
| 4.1.5 | [#10663](https://github.com/Effect-TS/effect/pull/10663) | `Result.Success` serialises its field as `success`, not `value` | Two snapshots | **Yes** (updated in `d925c89`) | done | Known |
| 4.1.2 | [#10213](https://github.com/Effect-TS/effect/pull/10213) | `BEGIN`, `COMMIT`, `ROLLBACK` and savepoints are child spans of `sql.transaction`; the span events `effect.sql.transaction.commit / rollback / savepoint` are gone | No library code or test reads them. Every `append` and every projector step transaction now produces two more client spans when a tracer is installed | Not needed | **watch** | Trace volume per transaction goes from 1 to 3 spans plus statements; a dashboard built on the old events goes empty |
| 4.1.3, 4.2.0 | [#10500](https://github.com/Effect-TS/effect/pull/10500), [#11255](https://github.com/Effect-TS/effect/pull/11255) (sql-pg, sqlite) | Span names and `db.namespace`, `server.address`, `server.port` follow the connection `url`; `spanAttributes` given to the client override the defaults | None in the library (no test asserts SQL span names) | Not needed | **watch** | Hosts that connect by URL see different span names |
| 4.2.1 | [#11550](https://github.com/Effect-TS/effect/pull/11550) | `Cache.get` and `Cache.refresh`: an invalidation issued while a lookup starts was lost, and concurrent callers could start duplicate lookups. Rewritten as `runLookup` (`E/Cache.ts:637`) | PG:304, 1558 and SQ:238 (event and parent-meta caches); `Cache.invalidate` in `deleteEvents` (PG:2420) | Partly: `deleteContract.ts` passes. The race itself has no test | **no action** | A fix in our favour: a delete racing a `getById` could leave the deleted event cached |
| 4.1.5 | [#10606](https://github.com/Effect-TS/effect/pull/10606) | Cache entries did not expire when the first caller was interrupted during a shared lookup | Same caches | No | **no action** | Fix in our favour |
| 4.1.3 | [#10367](https://github.com/Effect-TS/effect/pull/10367), 4.1.5 [#10796](https://github.com/Effect-TS/effect/pull/10796) | `Effect.race`, `raceFirst`, `timeoutOption`: a loser could finish after the race settled and drop its result, such as an item taken from a queue | 13 `raceFirst`, 8 `timeoutOption`, among them the wake queues in `PostgresLiveDelivery.ts:244` and the projector mailboxes (`projector/Runtime.ts:360`) | Indirectly (feed and consumer tests) | **no action** | Fix in our favour: a lost wake was possible |
| 4.1.6 | [#10819](https://github.com/Effect-TS/effect/pull/10819), 4.1.5 [#10585](https://github.com/Effect-TS/effect/pull/10585), [#10737](https://github.com/Effect-TS/effect/pull/10737) | A fibre interrupted before it starts no longer runs; an interrupted fibre keeps its exit; the last item of a closing queue is delivered before its waiters are told | Forked producers and leases (`LeaseSession.ts`, `projector/Consumer.ts`) | Indirectly | **no action** | Fixes |
| 4.1.3 | [#10435](https://github.com/Effect-TS/effect/pull/10435), [#10508](https://github.com/Effect-TS/effect/pull/10508), [#10291](https://github.com/Effect-TS/effect/pull/10291) (sql-pg) | Nested `withTransaction` can be interrupted while it waits for a savepoint; no savepoint release after an ancestor ended; a session the server ends mid-transaction fails with the typed `SqlError`, not a defect | `append` nested in a caller's transaction (PG:2744 reads the depth); `retryTransient` | Indirectly | **no action** | The typed error is what `isTransientCause` already expects (it reads failures and defects alike) |
| 4.2.0 | sql-pg `isTransaction` (`PG/PgClient.ts`, part of [#10149](https://github.com/Effect-TS/effect/pull/10149)) | Once the server has ended the session, later statements in that `withTransaction` fail at once instead of being sent | Same sites | No | **no action** | Fails earlier with the same class of error |
| 4.2.1 | [#11423](https://github.com/Effect-TS/effect/pull/11423) | After SQLite rolls a transaction back by itself, later statements in `withTransaction` are rejected | None: the rule needs the driver's `isTransaction` hook, and `@effect/sql-sqlite-node` 4.2.1 does not pass one | n/a | **no action** now; **todo C03** | The Durable Object `SqlClient` (C03) should pass `isTransaction` |
| 4.1.3 | [#10387](https://github.com/Effect-TS/effect/pull/10387) | A driver client (`PgClient`, `SqliteClient`) is no longer a subtype of `SqlClient.SqlClient`; the layers provide both | PG:191 takes `PgClient.PgClient`; `projector/testing.ts:24` | **Yes**: typecheck is clean | **no action** | Type-level only |
| 4.1.3 | [#10454](https://github.com/Effect-TS/effect/pull/10454) | `withoutTransforms()` kept name transforms when no row transform was configured | We use the statement-level `.withoutTransform`, not the client-level call | Yes (suites) | **no action** | Different API |
| 4.1.6 | [#10869](https://github.com/Effect-TS/effect/pull/10869) (sql-pg), 4.1.5 [#10716](https://github.com/Effect-TS/effect/pull/10716) | Range and multirange columns decode as `PgTypes.Range` values, anonymous `record` values as arrays; both were strings or failures before | None in the library (no range column; `projector/Rows.ts` has no range mapping) | n/a | **watch** | A host projection with a `tstzrange` column reads a different value |
| 4.1.3 | [#10422](https://github.com/Effect-TS/effect/pull/10422) (sql-pg) | A row that cannot be decoded fails only its query, not the connection; the error names the column and OID | Read paths of the store and the feed | No | **no action** | Fix in our favour |
| 4.1.5 | [#10690](https://github.com/Effect-TS/effect/pull/10690), 4.2.1 [#11611](https://github.com/Effect-TS/effect/pull/11611), [#10562](https://github.com/Effect-TS/effect/pull/10562), [#10620](https://github.com/Effect-TS/effect/pull/10620) | `DateTime.make` reads more zoneless forms as UTC (`2024-1-15`, 12-hour times, `UT`/`PDT` suffixes) | `Schema.DateTimeUtcFromString` on store rows (PG:135, SQ:80) and the sync protocol | **Yes**, and compared directly: the six formats we store or receive parse identically in 4.1.1 and 4.2.1 | **no action** | We only write ISO strings with a zone |
| 4.2.1 | [#11358](https://github.com/Effect-TS/effect/pull/11358) | `Schedule.min`: a child schedule that has completed no longer shortens the delay | `TransientError.ts:126`, PG:2061, 2125: `min([exponential, spaced])` | Yes (`TransientError` tests) | **no action** | Neither child ever completes |
| 4.2.1 | [#11356](https://github.com/Effect-TS/effect/pull/11356) | `Schema.withDecodingDefaultKey` / `…TypeKey` apply only when the key is absent | SQ:85, 88 use `withDecodingDefaultType`, which is not one of them | Yes | **no action** | Different combinator |
| 4.1.3 | [#9612](https://github.com/Effect-TS/effect/pull/9612) | A `Schema.Struct` field named like an `Object.prototype` member (`toString`, `constructor`) needs an own property | Event payload schemas are the user's | No | **watch** | Only a payload field with such a name is affected |
| 4.1.6 | [#10925](https://github.com/Effect-TS/effect/pull/10925) | `Equal.equals` on plain objects and arrays skips uncached hashing; inherited properties of `Object.create({...})` objects now count | `json-logic-effect/src/evaluator.ts:146` (`==` on values) | Yes (186 tests) | **no action** | JSON values have no custom prototype |
| 4.1.3 | [#10425](https://github.com/Effect-TS/effect/pull/10425) | Requests with the same fields compare equal whatever the field order | `GetStoredEvent` (PG:182), `GetRow`, `GetEvent` (`projector/Lookup.ts:51, 58`) | Yes | **no action** | We build each request in one place |
| 4.2.1 | [#11529](https://github.com/Effect-TS/effect/pull/11529) | `Array.sort` honours the order for `undefined` elements | 27 `Arr.sort` calls, all over strings, numbers or records | Yes | **no action** | No array with holes is sorted |
| 4.1.5 | [#10604](https://github.com/Effect-TS/effect/pull/10604) | `Effect.tx` spun instead of waiting when its body recovered from `txRetry` | `RelationalProjector.ts:1037` (`awaitDrained`) | Yes | **no action** | The body does not recover |
| 4.1.3 | [#10312](https://github.com/Effect-TS/effect/pull/10312) | `Queue.sliding(0)` never woke takers | All four uses have capacity 1 | Yes | **no action** | |
| 4.1.3 | [#10382](https://github.com/Effect-TS/effect/pull/10382) | Schemas made by another copy of `effect` decode correctly, if both copies have the fix | A phone bundle that ends up with two copies of `effect` | No | **watch** | Still avoid two copies; this removes one symptom |

## 2. New APIs worth adopting

| Ver. | Entry | What it is | Where it would go | Verdict | Why |
|---|---|---|---|---|---|
| 4.2.0 | `SqlClient.batch` and `PgConnection.batch` ([#10149](https://github.com/Effect-TS/effect/pull/10149); `E/sql/SqlClient.ts:226`, `E/sql/Statement.ts:1715`, `PG/PgConnection.ts:322-331`) | `sql.batch([stmtA, stmtB, …])` returns each statement's rows as a typed tuple. On Postgres: one write closed by one `Sync`, one implicit transaction when outside `withTransaction`. Statements are unnamed, so they skip the prepared-statement cache and are never retried. Drivers without `Connection.executeBatch` (sqlite-node) run them one at a time | (a) the projector step commit: `SET LOCAL search_path`, N rendered statements (`projector/Emit.ts:816`), the checkpoint write and `pg_notify` (`projector/Runtime.ts:489-545`, `projector/Checkpoint.ts:176`); (b) the old builders' `makeSchemaSql` (`RelationalProjector.ts:231`), which wraps every handler statement in `BEGIN; SET LOCAL; stmt; COMMIT`; (c) `append`: the insert and the `MAX(sequence_number)` read (PG:2876, 2915) | **todo E02** (new) for (a) and (b); **todo T18** scope note for (c) | The largest new saving. It changes prepared-statement use and which statement an error is attributed to, so it is not a mechanical swap; measure first |
| 4.2.0 | `Connection.executeBatch` hook (`E/sql/SqlConnection.ts:66`) | What a driver implements to make `batch` one round trip | The Durable Object `SqlClient` (C03): a synchronous multi-statement commit is what C04 wants | **todo C03** scope note | One hook gives the DO store an atomic batch |
| 4.1.3 | `SqlClient.activeTransactionConnection` ([#10434](https://github.com/Effect-TS/effect/pull/10434); `E/sql/SqlClient.ts:645`) | Returns a transaction's connection or fails if that transaction has ended | `getInFiber` (PG:318) and the depth read at PG:2744 | **todo T08** scope note | The supported way to ask "am I in a live transaction" |
| 4.2.0 | `connectRetrySchedule` on `PgClient` / `PgPool` (`PG/PgClient.ts:269`) | Retries a checkout that fails to open a connection, before any statement is sent | The host's `PgClient.layer`; makes the connect half of `retryTransient` and the `ECONNREFUSED` list less important | **watch** (host setting); note in T40 | A library does not build the client |
| 4.2.0 | `acquiring` in `Pool.stats` / `PgClient.poolStats` | In-flight connection attempts, apart from waiting borrowers | A pool gauge next to the projector metrics. Pool exhaustion is the known silent failure of the projector hosts | **todo T39** scope note | Three numbers (`used`, `pending`, `acquiring`) tell exhaustion from a slow database |
| 4.2.0 | `onInvalidRequest` on `RpcServer.make` ([#11282](https://github.com/Effect-TS/effect/pull/11282)) | Observes requests rejected before dispatch (unknown tag, bad payload or headers) | The host that serves `EventSyncRpcs` (`SyncRpc.ts:71`) | **todo T12** scope note | A phone sending a payload the hub cannot decode is invisible today |
| 4.1.3 | Handlers may fail with their middleware's errors ([#10418](https://github.com/Effect-TS/effect/pull/10418)) | No need to repeat middleware errors in each RPC's `error` schema | `SyncRpc.ts:72-109`, `SyncRpcMiddleware.ts:33` | **todo T12** scope note | Removes duplication when the payloads are derived from `SyncProtocol.ts` |
| 4.2.0 | `Effect.fn(name, { captureStackTrace: false })` ([#11082](https://github.com/Effect-TS/effect/pull/11082); `E/Effect.ts:25175`) | Skips the call-site stack capture, keeps the span | Per-event functions such as `graph_eventstore.cache_lookup` (PG:197) | **watch** | Worth it only if a profile shows stack capture; T05 removes the larger per-row costs first |
| 4.2.0 | `Semaphore.withPermitsTraced` (`E/Semaphore.ts:651`) | A span for the time spent waiting for permits | `projector/TieredSemaphore.ts`, the batch permits (T39) | **watch** | Would show connection-permit waits per projector |
| 4.2.0, 4.2.1 | `Supervisor` and `FiberDiagnostics` (experimental; [#10149](https://github.com/Effect-TS/effect/pull/10149), [#11326](https://github.com/Effect-TS/effect/pull/11326)) | Observe fibre lifecycles; list live fibres and what they wait on | Diagnosing a stuck projector | **watch** | Experimental; a debugging tool, not a dependency |
| 4.2.0 | `TestClock.stateUnsafe` | Read the pending test sleeps | Lease and backoff tests | **watch** | |
| 4.2.0 | `Filter.map`, `Match.whenFilter` | Small combinators | 8 `Filter.fromPredicateOption` uses | **no action** | Nothing hand-written to replace |
| 4.1.7 | `Statement.SpanNameGenerator` ([#10961](https://github.com/Effect-TS/effect/pull/10961)) | Override SQL span names | Host | **watch** | |
| 4.1.6 | `PgClient.queryTextValues` ([#10904](https://github.com/Effect-TS/effect/pull/10904)) | Raw text results with field metadata, no codecs | `queryEncodedStream` and the feed read rows they re-encode | **watch**; note in T05 | Could remove a decode-then-encode pass on the feed; needs a benchmark |
| 4.2.0 | sql-pg binds decoded intervals ([#11003](https://github.com/Effect-TS/effect/pull/11003)) | No `PgTypes.interval` wrapper | None | **no action** | No interval parameter in the library |
| 4.2.1 | `@effect/sql-sqlite-do` is published for the Effect 4 line (npm `latest` 4.2.1, seen 2026-12-10; named in `E/sql/SqlClient.ts:965`) | A `SqlClient` over Durable Object SQLite | C03, which starts with "check whether it exists" | **todo C03** scope note | The check is answered: adopt it instead of writing one |
| 4.1.3 | Experimental Cloudflare cluster on Durable Objects ([#7322](https://github.com/Effect-TS/effect/pull/7322), `@effect/platform-cloudflare`) | Entities, workflows, queues and singletons on SQLite-backed Durable Objects | `cloudflare.md`, wave 6 | **watch**; note in C01 | It confirms the shape (one object per key, one alarm, SQLite), and is a second source for the Worker glue. The verdict "no cluster for leases" stands |

## 3. Fixes that let us delete workarounds

| Ver. | Entry | Workaround | Verdict | Why |
|---|---|---|---|---|
| 4.2.0 | [#11073](https://github.com/Effect-TS/effect/pull/11073) (sql-pg): an all-null array no longer throws | `bindableArray`'s all-null branch (`projector/Emit.ts:149`) | **adopt now** (`b7808d1`) | The driver sends the same untyped literal; covered by `RelationalProjectorDateTime.pg.test.ts` and `Emit.pg.test.ts` |
| 4.2.0 | Same entry: mixed `int4` / `float8` / `int8` arrays still throw (`PG/PgConnection.ts:1193-1228`) | The rest of `bindableArray` | **todo T38** (unchanged) | Typed parameters remain the fix |
| 4.2.1 | sql-pg `inferScalar` still has no `DateTime.Utc` case (`PG/PgConnection.ts:1140`) | `toSqlScalar` / `makeDateTimeSafeSql` (`RelationalProjector.ts:207, 220`) | **keep** | Not fixed upstream; comment updated |
| 4.2.1 | No `Schedule.resetAfter` | `resetAfter` in `TransientError.ts:137` | **keep** | Checked again |
| 4.1.6 | [#10834](https://github.com/Effect-TS/effect/pull/10834): `Migrator` skipped a migration with id `0`; 4.1.5 [#10688](https://github.com/Effect-TS/effect/pull/10688): a `Migrator.run` span | None yet | **todo T06 / T09** (if `Migrator` is taken) | Removes a trap for a `0000_baseline` migration |
| 4.2.1 | [#11525](https://github.com/Effect-TS/effect/pull/11525): `Arbitrary.checkEffect` got stuck at size zero on filtered inputs such as non-blank strings; 4.1.5 [#10639](https://github.com/Effect-TS/effect/pull/10639), [#10401](https://github.com/Effect-TS/effect/pull/10401): better diagnostics and shrinking | None yet | **todo T18, T46** | Event payloads are full of `NonEmptyTrimmedString`; on 4.1.1 the property tests those todos plan could have hung |
| 4.2.0 | [#11308](https://github.com/Effect-TS/effect/pull/11308) (vitest): unnamed `it.layer` ignored its `timeout`; nested blocks rebuilt or released the outer layer early | None | **no action** | Our `it.layer` blocks are named and not nested (`ContextReads.test.ts:238`, `SyncRpc.test.ts:135`) |

## 4. Performance

All of these arrive with the upgrade; none needs code.

| Ver. | Entry | Where we feel it |
|---|---|---|
| 4.1.6 | [#10872](https://github.com/Effect-TS/effect/pull/10872): transactions and savepoints no longer copy the caller's services | Every `append` and projector step |
| 4.2.0 | [#11057](https://github.com/Effect-TS/effect/pull/11057), [#11032](https://github.com/Effect-TS/effect/pull/11032): cheaper `Metric.update` and alternating `Metric.withAttributes` | 72 `Metric.update` sites, many per event with two attribute sets (`projector/Emit.ts:828`) |
| 4.2.0 | [#11069](https://github.com/Effect-TS/effect/pull/11069), [#11307](https://github.com/Effect-TS/effect/pull/11307), [#11035](https://github.com/Effect-TS/effect/pull/11035): less allocation in `Effect.fn` and `withSpan`, and when a failure crosses a traced call | 65 `withSpan`, 12 `Effect.fn`; the per-event lookup path |
| 4.2.0 | [#11067](https://github.com/Effect-TS/effect/pull/11067), [#11065](https://github.com/Effect-TS/effect/pull/11065), [#11063](https://github.com/Effect-TS/effect/pull/11063), [#11030](https://github.com/Effect-TS/effect/pull/11030), [#11031](https://github.com/Effect-TS/effect/pull/11031): sequential `forEach` / `all`, `provideService`, `Context.add` / `merge` | 163 `Effect.forEach` sites; every decode loop |
| 4.1.5 | [#10595](https://github.com/Effect-TS/effect/pull/10595): `Semaphore` no longer quadratic on a long queue of waiters | `TieredSemaphore` under a backlog |
| 4.1.6 | [#10828](https://github.com/Effect-TS/effect/pull/10828) (sql-pg): a multiplexed connection released completed queries only when the pipeline drained | Makes `multiplex: true` (shortlist item 2 in `effect-features.md`) safer to try |
| 4.2.1 | [#11449](https://github.com/Effect-TS/effect/pull/11449) (sql-pg): SCRAM salted passwords reused across connections | Connection storms after a restart; serverless cold starts |
| 4.1.3 | [#10407](https://github.com/Effect-TS/effect/pull/10407): type-checking of flat `RpcClient` calls about 5x fewer instantiations | `SyncClient.ts`; type-check time (T04 measures the registry, not this) |
| 4.2.1 | [#11525](https://github.com/Effect-TS/effect/pull/11525): faster `Arbitrary` for regex-constrained strings and large records | T18, T46 |

## 5. Deprecations and removals

None that touch us. The breaking renames in this range are in modules the library does not import:
`RpcServer.layerProtocolStdio` became a function (4.2.0), `Yaml.parse` returns a `Result` (4.2.0), `FileSystem.glob`
takes a `PathFilter` (4.2.0), `SchemaRepresentation.toCodeDocument` moved to `Codegen` (4.1.5), `Cookies.cookies`
is an array (4.2.0), `Pool.Stats` literals need `acquiring` (4.2.0; we build none).

One packaging point the upgrade exposes: `packages/graph-eventstore/package.json` declares the peer
`effect: ^4.0.0` while it depends on `@effect/sql-pg` 4.2.1 exactly. Once `sql.batch` is used (E02) the floor is
4.2.0 in fact. **todo T47** scope note: set the peer range to what is tested.

## 6. Skipped

Entries that touch nothing the library or `json-logic-effect` imports, by area (approximate counts from the
`effect` changelog's 501 entries): `effect/ui` and its kit about 144; AI and MCP 48; CLI 36; cluster, workflow and
persisted queues 36; encodings and formats (YAML, TOML, CSV, XML, protobuf, `SchemaBinary`, `Codegen`, JOSE,
passwords) 32; HTTP 21; OTLP and DevTools 11; platform (file system, child processes, workers) 10. Of the
remaining 163 or so core entries, about 60 were checked against our imports and appear above or were dropped
after a look (`Chunk.fromIterable`, `Stream.merge`, `Stream.groupBy`, `Stream.throttle`, `Match.type`,
`Order.clamp`, `Record.filter`, `Number.round`, `Iterable.map`, `HashMap` batch snapshots, `Pool`, `RcMap`,
`ScopedCache`, `LayerRef`, `ConfigProvider.fromEnv`, `Cron`, `Schedule.fixed`: not used, or not in the affected
form). The sql-pg changelog has 21 entries (14 above), sqlite-node 2, vitest 1.
