> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-shared-feed-pubsub-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Shared event feed in projectors-runner — implementation plan

**Date:** 2026-10-15
**Status:** T1–T6 built; **on by default since release step 2 (2026-10-16)**: `PROJECTOR_FEED=0` runs the old path, kept one release for the owner's measurement, then deleted with the flag (T9), with T9's benchmark; T7 moot (billing off), T8 after the release. Decisions D1–D4, D6, D9, D10 as recommended; D5 not now. Built 2026-10-15; results in §11. The SLA's runtime hooks (freshness plan T1–T4) landed with it. Supersedes the sketch of P2.1–P2.3 in [2026-10-15-projector-runtime-implementation.md](2026-10-15-projector-runtime-implementation.md) (§"Phase 2") where the two differ (§3 says where).
**Inputs:** `packages/graph-eventstore/src/{GraphEventStoreClientPostgres,PostgresLiveDelivery,ProjectorLease,RelationalProjector}.ts`, `src/projector/{Runtime,Checkpoint}.ts`, `apps/projectors-runner/src/index.ts`, `apps/gql-api/src/consistency.ts`, `packages/billing/src/BillingProjector.ts`; `effect@3.21.0` (`internal/pubsub.js`), `@effect/sql-pg@0.52.1` (`PgClient.js`), `pg@8.16.3`; the gitops chart `gitops/charts/routelab` (values and `templates/services/projectors.yaml`); [2026-09-27-projector-runner-liveness-followup.md](2026-09-27-projector-runner-liveness-followup.md); [2026-10-15-sharded-projectors-and-projector-api-findings.md](2026-10-15-sharded-projectors-and-projector-api-findings.md) §3.4; [2026-10-15-projector-dashboard-ux-sre-audit.md](2026-10-15-projector-dashboard-ux-sre-audit.md) §4.0.3.
**Dev facts** below were read from `routelab-monorepo-db-primary-1`, database `routelab`, with SELECTs only, on 2026-10-15 (the store was reseeded today: 4,219 events).

---

## 0. Summary

- **The problem is not "3 connections per projector".** On dev the runner holds **24** connections for 18 projectors + billing: 18 are **lease sessions** (one reserved target connection per projector, held for the whole tenure, standby included), 4 are idle event-store pool connections, 1 is the dedicated `LISTEN` client, 1 the frontier tracker's. Live delivery already works as "NOTIFY wakes a frontier tracker; each subscriber reads by sequence from the DB" (`PostgresLiveDelivery.ts`); no subscriber holds a connection while idle. What scales badly with 35 projectors is (a) **one lease connection per projector**, (b) **35 subscriptions each re-reading and re-decoding the same rows** on every frontier move, (c) the old builder's **gap filler**, a second subscription over every tag the projector ignores, and (d) **unbounded per-projector queues** in memory.
- **Recommendation: a shared read window, not a PubSub of events.** One reader fills a bounded, sequence-indexed window of decoded events `(lo, hi]` from the safe frontier; every projector is a **cursor** (its checkpoint) that pulls `(cursor, position]` from the window when the window covers that range and from the database when it does not. There is no fan-out queue, no "attach first", no detach-and-reattach: the handover between database and window is a comparison of two sequence numbers, so no gap and no duplicate is possible by construction (§4.4). Effect's `PubSub` is used only for wake-ups (`SubscriptionRef.changes` on the position), never to carry events (§5 says why, from the source).
- **One lease session per process** holding every projector's advisory lock (§2.2) cuts 35 reserved connections to 1.
- **Target budget per runner process: ~30 connections** (today 96 configured, 24 measured idle; 35 projectors on today's design would be ~45 idle and 96+ at peak). Formula in §2.3.
- Eight tasks, about **8 days**; the five that matter for the fast track's release are about **5 days** (§10). The gap filler goes last.

---

## 1. What exists (read on 2026-10-15)

**Live delivery in the store** (`GraphEventStoreClientPostgres.ts:1568-1680`, `PostgresLiveDelivery.ts`).
- One dedicated **`pg.Client`** per store instance does `LISTEN event_updates` (`runListenSession`): outside the pool, built from `PgClient.config`, `application_name` suffixed `:listen`, pinged every 30 s (10 s timeout), cycled every 30 min, reconnecting with exponential backoff (1 s → 30 s, jittered). The notification **payload is ignored**; a NOTIFY only wakes the frontier tracker (`Queue.sliding(1)`, so a storm coalesces to one scan).
- The **safe frontier** tracker (`makeLiveFrontier`) scans `sequence_number` after the frontier (index-only, `LIMIT 5000`), advances through contiguous numbers, and at a hole waits for the `RowExclusiveLock` holders on the events table seen in `pg_locks` to end (skipping at once when none is open; `gapTimeout` 10 s as the last resort). It also scans every `livePollInterval` (5 s). The frontier is a `SubscriptionRef<number>`.
- **`subscribe`** (`:2269-2432`): a backlog query `(start, cutoff]` by `tag IN (...)` streamed on a pool connection, then a live loop: wait for the frontier to pass the high-water mark, `SELECT … WHERE seq > hwm AND seq <= frontier AND tag IN (...) LIMIT 1000` on a pool connection, decode (`decodeEntry` → schema decode → `migrator.apply`, producing the `ancestorClosure`), filter in JS, deliver. A `watchSubscription` fiber warns when the subscription or the frontier stalls for 2 min. Per subscriber: **no connection while idle**; one query per frontier move.
- **`safeFrontier`** is exposed on `EventStoreReader` as an `Effect<number>` (a read of the ref), not as a stream.

**The declared runtime** (`projector/Runtime.ts:776-812`): per projector, one `store.subscribe` whose stream is forked into a **`Queue.unbounded<LaneItem>`**; the lane takes up to `batchSize`, runs handlers, commits one transaction (`sql.withTransaction` → one target-pool connection per batch) with the fenced `advanceCheckpoint` and `pg_notify('projection_checkpoint_advanced', {schema, sequence})`. When idle it reads `safeFrontier` every second and, if the frontier is above its checkpoint, runs **`queryCount`** of its tags over the range (one event-store query per idle projector per second while behind) and advances without processing. `process` drops items at or below `committedRef` (`Runtime.ts:704-713`), so the lane already de-duplicates by sequence.

**The old builder** (`RelationalProjector.ts:1640-1870`): the same producer plus a **gap filler**: when the queue empties it opens a second `store.subscribe` over every tag the projector does *not* handle (about 240 of 259 tags) from its checkpoint, advancing the checkpoint in batches of 1,000, raced against the next interesting event. That is a second backlog stream (a pool connection for its duration) and a second live query per frontier move, for each of the 14 old-builder projectors.

**Leases** (`ProjectorLease.ts`): `withProjectorLease` reserves **one target-pool connection per projector** (`sql.reserve`), sets TCP keepalives on it, takes `pg_try_advisory_lock(hashtextextended(key, 0))`, heartbeats on that session every 10 s, and holds it for the tenure, standby included. Writes are fenced by `owner_epoch` on the checkpoint row (`Checkpoint.ts`).

**The runner** (`index.ts:795-814, 1066-1090`): two `PgClient` pools to the same database: event store `maxConnections` 56 (comment: "17 × 3 + LISTEN + headroom"), target 40. 18 enabled projectors + billing. Deployed with `strategy: Recreate`, 1 replica, requests 768 Mi / limit 1,536 Mi, no `NODE_OPTIONS` (the chart passes only `*_PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD`, so both pool sizes are the code defaults).

**The billing projector** (`BillingProjector.ts:86-150`): its own `store.subscribe` from a sequence it reads back from FlexPrice; no lease, no checkpoint table; `getCheckpoint` returns 0.

**gql-api's waiter** (`consistency.ts`): a separate `pg.Pool` of 5. A request that must wait takes one pool connection, runs `LISTEN projection_checkpoint_advanced` **on that pooled connection**, waits up to 2 s, then `UNLISTEN` and release. So at most 5 requests can wait at once (the 6th queues on `pool.connect`), and it is incompatible with a transaction-mode pooler.

**Measured on dev** (`pg_stat_activity`, `backend_type = 'client backend'`, 39 in all):

| `application_name` | state | n | what |
|---|---|---:|---|
| `projectors-runner:target` | idle | 18 | one lease session per enabled projector |
| `projectors-runner:eventstore` | idle | 4 | pool idle (frontier scans, live reads, lookups) |
| `projectors-runner:eventstore:listen` | idle | 1 | the dedicated LISTEN client |
| `event-sync-server`, `…:listen` | idle | 2 | its store's pool + LISTEN |
| `postgres.js` | idle | 3 | gql-api (PostGraphile) |
| (empty) | idle | 10 | `tiles` 6, `gql_read` 2, `postgres` 1, psql 1 |

`max_connections` is **700** on dev (compose), **500** in the chart (`parameters.max_connections`); `superuser_reserved_connections` 3. PG 18.6. No CNPG `Pooler` in the chart.

**Events on dev (reseeded today):** 4,219 rows, 74 tags, table 5.6 MB. Average row (`pg_column_size(events.*)`) **1,083 B**, max 7,495 B (`OnboardSurveyTraceMapMatched`, payload 2,656 B); average payload 127 B, average `flat_ids` 251 B (max 1,208 B). `UserLocationCaptured` is 77% of the rows at 707 B each. No payload above 7 kB. Peak write rate during the seed: **1,916 rows in one second, 4,184 in one minute**; production holds about 1,318 events in all (runtime plan). Indexes: `events_pkey` 480 kB, `events_sequence_number_idx` 112 kB, `events_lineage_pathops_idx` 72 kB, `idx_tag` 56 kB.

---

## 2. Connection budget

### 2.1 Today, per runner process

| Holder | Pool | Idle | Peak |
|---|---|---:|---:|
| Lease session, one per projector (18; billing has none) | target | 18 | 18 |
| Handler transactions (one per batch in flight; one lane per projector, so ≤ projectors) | target | 0 | 18 |
| Catalog refresh, views, HTTP api reads | target | 0 | 2–3 |
| LISTEN client (dedicated `pg.Client`) | — | 1 | 1 |
| Frontier tracker scan | eventstore | 0–1 | 1 |
| Backlog streams at start (one per subscription; old builders also one for the gap filler) | eventstore | 0 | 18 + 14 |
| Live reads (one query per subscription per frontier move; gap-filler live reads too) | eventstore | 0 | up to 32 |
| Idle `queryCount` (declared projectors behind the frontier) | eventstore | 0 | 4 |
| Lookups before a batch (`ctx.lookup.event/ancestor` → eventstore; `row` → target) | both | 0 | ≤ lanes |
| **Total** | | **24 measured** | **≈ 96 configured (56 + 40) and reachable at startup** |

At 35 projectors on this design: 35 lease sessions idle, and a startup peak of roughly 35 backlog + 14 gap-filler streams on a pool of 56 — the pool blocks, the backlog streams hold connections while they wait for lanes that are themselves waiting for a transaction connection: the "silent deadlock" of CLAUDE.md gotcha 7.

### 2.2 Leases: one session can hold many locks

Advisory session locks belong to the **session**, not to a statement, and a session may hold any number of keys (`pg_try_advisory_lock(k1)`, `pg_try_advisory_lock(k2)`, … on the same connection; `pg_advisory_unlock(k)` releases one). The heartbeat (`SELECT EXISTS … FROM pg_locks WHERE locktype='advisory' AND pid = pg_backend_pid() AND granted`) becomes one query returning the set of granted keys. So the runner needs **one reserved lease connection per process**, not one per projector:

- `LeaseSession` (new, `ProjectorLease.ts`): a scoped service that reserves one target connection, sets the TCP keepalives once, and offers `acquire(key): Effect<boolean>`, `release(key)`, and `held: Effect<HashSet<string>>` (the heartbeat's read). `withProjectorLease(key, body)` keeps its signature and takes the session from context; standby polling and the per-key heartbeat check are unchanged in meaning, with the heartbeat shared (one query per 10 s instead of 35).
- Failure semantics change in one way: if the lease session dies, **every** projector in the process loses its lease at once and goes to standby together. That is already what happens when the process dies, and the epoch fence still protects each checkpoint row; it is acceptable. The `PROJECTORS=<id,…>` subset (liveness Part 4.5) is unaffected: each process has its own session.
- The pg_trickle deploy lock (`pg_trickle:deploy`, P2.3) uses the same session while it exists.

### 2.3 Target, per runner process

With the feed (§4) and the lease session:

```
target      = 1 (lease session)
            + B (handler transactions in flight; a process-wide semaphore, default 8)
            + 3 (catalog refresh, views, HTTP api)
eventstore  = 1 (frontier tracker)
            + 1 (feed reader)
            + K (consumers in database catch-up; a semaphore, default 4)
            + L (lookups before a batch; ≤ B)
listen      = 1 (dedicated client, outside both pools)
```

For 35 projectors with B = 8, K = 4: target **12** (set `TARGET_MAX_CONNECTIONS=16`), eventstore **≤ 14** (set `EVENTSTORE_MAX_CONNECTIONS=16`), plus the LISTEN client: **≈ 33 at peak, 4 idle** (lease, LISTEN, tracker, feed). The number of projectors drops out of the formula; only the two semaphores and the lookups scale it. Keep `connectTimeout` at 30 s so exhaustion fails loudly.

**CNPG headroom** (`max_connections` 500 in the chart): runner ≈ 33; gql-api: PostGraphile's `pg.Pool` (default max 10 per pool; it has read and write pools, plus the write runtime's store pool and its `:listen`) + the waiter pool 5 → about 30; event-sync-server ≈ 12; Martin ≈ 10; pg_trickle's 8 workers until it is removed; the grants job, the geo loader, psql — **under 120 at peak, with `Recreate` on the runner so no overlap**. 500 is more than enough; do not raise it. The runner's two semaphores are the knobs if the DB ever needs protecting from the runner; nothing else in it grows with the projector count.

---

## 3. Where this differs from P2.1–P2.3 of the runtime plan

| P2.x said | This plan says | Why |
|---|---|---|
| one `store.subscribe` fanned out over a **bounded `PubSub` with backpressure** (`PROJECTOR_FEED_BUFFER` 10,000) | one reader fills a **sequence-indexed window**; projectors are cursors; no PubSub of events | a bounded PubSub stalls every consumer on the slowest (§5.2); a window needs no attach/detach protocol (§4.4) |
| lanes "subscribe first and buffer, catch up by query, drain the buffer dropping ≤ checkpoint" | a cursor compares its position with the window's `lo` and reads from the window or the database; nothing is buffered per lane | the handover is a comparison, not a protocol; memory is one window, not 35 buffers |
| `FeedPosition` ticks every 5 s and after every batch | the position is a `SubscriptionRef<number>`; consumers await `changes` above their cursor | the frontier tracker already ticks (5 s) and wakes on NOTIFY; nothing new to schedule |
| the idle advance uses the tick | the idle advance reads the window: "no event of my tags in `(cursor, position]`" costs no query when the window covers the range | removes the per-projector idle `queryCount` |
| `maxConnections ≥ laneConcurrency × projectors + 3` | the formula of §2.3; the projector count drops out | leases consolidated; one reader |
| P2.2's cone catch-up with `tracesTo` | unchanged, used by sharded lanes when phase 1 lands; the global catch-up here is by tag | — |

P2.3 (liveness leftovers) stands; the two metrics it asks for are in §7.

---

## 4. Feed architecture

### 4.1 Components

```
                  LISTEN client (pg.Client, dedicated)  ──wake──┐
                                                                 ▼
  events ──scan──► safe-frontier tracker (exists) ──SubscriptionRef<frontier>
                                                                 │ changes
                                                                 ▼
                                   FeedReader: SELECT (hi, frontier] ORDER BY seq LIMIT 1000
                                   decode once ─► Window (lo, hi], bounded ─► position := hi
                                                                 │
                 ┌───────────────────────────────┬───────────────┴──────────────┐
                 ▼                               ▼                              ▼
   Consumer A (cursor = checkpoint)   Consumer B (cursor)            Consumer C (cursor, far behind)
   takes (cursor, position] ∩ tags    same                          window.lo > cursor → reads the
   from the window                                                  database (catch-up semaphore)
                 │                               │                              │
          batch → handlers → 1 transaction (semaphore B) → fenced checkpoint → notify
```

**`EventFeed`** (service, `packages/graph-eventstore/src/projector/Feed.ts`): built once per process over `EventStoreReader`.
- `position: SubscriptionRef<number>` — the highest sequence the window holds; equals the safe frontier after each fill (the frontier may be ahead by one fill).
- `window: Effect<WindowSnapshot>` — an immutable snapshot `{ lo, hi, items: Chunk<FeedItem> }` where `FeedItem = AnyEvent | UndecodableEvent`, contiguous in the sense "every stored row with `lo < seq ≤ hi` is present (decoded, or as an undecodable marker)". Rows of tags the registry does not know are left out of `items` and reported through `unregisteredTagsBetween` as today.
- `take(cursor, tags, upTo, limit): Effect<FeedTake>` — the consumer's one call (§4.3).
- `run: Effect<never>` — the reader loop, forked in the feed's scope.

**`FeedConsumer`** (`projector/Consumer.ts`): `make(feed, { id, tags, cursor: Effect<number>, catchUp: Semaphore })` returns `pull: Effect<FeedBatch>` that blocks until at least one item of `tags` exists above the cursor or the position passed it with none (the idle advance), and a `mode: SubscriptionRef<"window" | "catching_up" | "idle">` for the console.

The **reader** is the only writer of the window. On every frontier change (and on a 5 s tick, which the tracker already provides), it reads `(hi, frontier]` in batches of `liveBatchSize` (1,000) with the same decode path as `subscribe` (`decodeRow` with `onUndecodable` producing markers), appends them, sets `hi := frontier` even when the range held no row of a known tag (the position must advance over burned numbers and unregistered tags, or idle consumers never advance), and trims `lo` by the window's bounds (§4.2). The fill of a range is one query on the event-store pool. A reader failure (SQL error) is logged, retried with the existing `liveQueryRetrySchedule`, and the position simply stops moving meanwhile; consumers wait (and the stall watchdog says so).

### 4.2 Bounds and memory

The window is bounded **twice**: `FEED_WINDOW_EVENTS` (default 5,000) and `FEED_WINDOW_BYTES` (default 64 MB) of *estimated* size, where an item's estimate is the raw text length of `payload + backlinks + flat_ids` from the row × 3 (decoded objects are larger than their JSON; the factor is checked in T2's test with `process.memoryUsage` over 10,000 decoded events). Trimming drops from `lo` upwards until both hold. A fill larger than the whole window (a 100k-event restore) passes through: the window holds the last 5,000, and consumers behind it read the database. On dev's rows (1,083 B average, ≈ 3–4 kB decoded) 5,000 events are ≈ 20 MB; the pings-only worst case is smaller (707 B rows); the byte cap is what matters when payloads grow (the location batch codec, map-matched traces at 7.5 kB).

Per consumer there is **no queue**: `pull` returns a batch of at most `batchSize` (1,000) items which the lane processes before pulling again. Peak memory for the runner's feed is therefore `window + B × batchSize × item` ≈ 20 MB + 8 × 1,000 × 4 kB ≈ 52 MB, under the 768 Mi request. Today's `Queue.unbounded` per lane has no bound at all (a 1,900 events/s burst into a lane whose batch takes seconds grows without limit); replacing it is the main memory win. Add `NODE_OPTIONS=--max-old-space-size=1024` to the chart so V8 sizes its heap from the limit, not the node's RAM.

Items in the window are **shared by reference**: one decoded object serves every consumer; a consumer's batch is a `Chunk` slice of the snapshot, and the only per-consumer allocation is the filtered chunk. The window itself is an immutable `Chunk` in a `Ref`, replaced on each fill (`Chunk.appendAll` + `Chunk.drop`); GC pressure is the fill's new objects and the dropped prefix — the same rows `subscribe` decodes today, once instead of per subscriber.

### 4.3 `take`: the consumer's read

```
take(cursor, tags, upTo, limit):
  snap ← window snapshot; upTo ← min(upTo, snap.hi)
  if upTo ≤ cursor               → Empty                                  (nothing new)
  if snap.lo ≤ cursor            → Window: items with cursor < seq ≤ upTo and (tag ∈ tags or undecodable marker of tag ∈ tags), first `limit`;
                                   result.upTo = seq of the last item taken, or upTo when fewer than `limit` matched
  else                           → Database (under the catch-up semaphore):
                                   SELECT … WHERE seq > cursor AND seq <= upTo AND tag IN tags ORDER BY seq LIMIT limit,
                                   decoded as the reader decodes; result.upTo = last row's seq, or upTo when fewer than `limit` rows
```

`upTo` is always the feed position at the time of the call, never the raw frontier or `MAX(sequence_number)`: everything at or below the position is committed or will never appear (the safe-frontier property the store already guarantees), so a database read of `(cursor, upTo]` is complete, and advancing the cursor to `upTo` after an empty or short read is sound. The idle advance is the `Empty`/short case with `result.upTo = upTo`: the lane writes the checkpoint without processing, as `idleStep` does today, but without `queryCount` when the window covered the range.

Order per consumer is sequence order: both branches return items ascending by sequence, and the lane's `process` keeps dropping anything at or below `committedRef`. A lane never reads two batches concurrently.

### 4.4 Handover: no gap, no duplicate

State per consumer: `cursor` (the tenure's committed checkpoint, in `committedRef`). Invariant of the window: for every stored row with `lo < seq ≤ hi`, the window holds it or its marker. Invariant of the feed position: `hi ≤ safe frontier`.

Loop:

```
1. P ← current position; if P ≤ cursor: await position.changes > cursor; goto 1
2. r ← take(cursor, tags, P, batchSize)
3. process r.items (drops seq ≤ committed; handlers; one transaction with checkpoint := r.upTo)
4. cursor ← r.upTo; goto 1
```

- **No gap.** Step 2 reads `(cursor, P]`. If `lo ≤ cursor`, the window covers `(cursor, P]` entirely (it is contiguous up to `hi ≥ P`), so nothing in that range is missed. Otherwise the database read covers it, and every row of the range is visible because `P ≤` safe frontier. The reader trims `lo` concurrently, but `take` works on an immutable snapshot taken once, and the decision `lo ≤ cursor` is made on that snapshot: a trim after the snapshot cannot remove items from the chunk the consumer holds.
- **No duplicate.** The cursor only moves forward, to `r.upTo`, which is the sequence of the last item delivered (or `P`, above every item delivered); the next `take` starts strictly above it. Restarts and lease loss re-read the checkpoint, which is `≤ cursor`; `process` drops items at or below `committedRef` for the in-process case, and across tenures the checkpoint write is idempotent with respect to the handlers (at-least-once, idempotent handlers: the fast track's rule 1).
- **Switching between sources** is implicit: a consumer that fell behind the window (a slow batch, a poison bisect, a replay from 0) reads the database until a `take` finds `lo ≤ cursor` again, which happens as soon as its cursor enters the window — the transition needs no signal. A consumer never influences the window: the window is bounded by the reader, not by the slowest consumer.
- **Concurrent appends during catch-up** are covered because `P` is fixed per iteration and the next iteration re-reads the position.

What this does **not** give: a lineage-filtered catch-up is a database read with `flat_ids @> …` (P2.2), and a window take for a sharded lane filters by `ancestorClosure` in JS — same as the subscribe's `matcher` today, so phase 1's lanes plug in without changing the feed.

### 4.5 Slow consumers, overflow, fairness

- A slow consumer costs nothing to others: it holds no slot anywhere. When it falls behind `lo` it reads the database, under the catch-up semaphore (`FEED_CATCHUP_CONCURRENCY`, default 4), so 35 consumers waking after an outage issue at most 4 catch-up queries at a time; the rest of them wait on the semaphore, and the window serves whichever has caught up to it. The semaphore is FIFO.
- **Head of line:** none across consumers. Within one consumer a `sequential` handler or a poison bisect delays only that consumer, as today.
- **Handler transactions** take a target-pool connection each under a process-wide semaphore `BATCH_CONCURRENCY` (default 8, `Effect.makeSemaphore`), held from `withTransaction` to commit. This is the bound that sizes the target pool (§2.3). A projector never holds two.
- **Fairness** between consumers is the Effect scheduler's; a consumer whose batch of 1,000 events takes 10 s yields between batches. Starvation of the reader is impossible: it is its own fiber and does no handler work.

### 4.6 Catch-up storms and restarts

After a long outage all 35 consumers are behind. Each wakes, finds `lo > cursor` (the window starts at the min checkpoint only if the reader was told to; see below) and reads the database under the semaphore: at most 4 queries at a time, each `tag IN (…) AND seq > c AND seq <= P ORDER BY seq LIMIT 1000` — a range scan on `events_sequence_number_idx` filtered by tag. On a store of 10⁶ rows that scan is proportional to the range, not to the matches; a composite `(tag, sequence_number)` index makes it proportional to the matches. Decide (D5); not needed at today's size.

**Initial window:** the reader starts the window at `min(checkpoint over enabled projectors)` when that is within `FEED_WINDOW_EVENTS` of the frontier (one fill, so a fresh restart with everyone near the head serves all of them from memory), else at the frontier (everyone catches up from the database). The reader does not wait for consumers: the window is a cache.

---

## 5. Trade-offs and issues of an in-memory PubSub (asked by the owner)

### 5.1 Memory

What would be held between the reader and the consumers in a PubSub-of-events design: **decoded** events — the payload object, the backlinks, the `flat_ids` array and the `ancestorClosure` derived from it (`migrator.apply`), the DateTime fields. Measured raw rows on dev average 1,083 B with 251 B of `flat_ids`; decoded, 3–4× that. The heavy tags are GPS: `UserLocationCaptured` (707 B rows, 77% of dev's rows; a 1,900 rows/s burst during the seed), and the fat ones are traces (`OnboardSurveyTraceMapMatched`, 7.5 kB rows). With Effect's `PubSub` one copy is shared: the ring holds one reference per slot, and a subscription holds an index — so memory is `capacity × decoded size` regardless of the subscriber count, **plus** the Stream chunks each subscriber polled but has not processed, and the per-lane `Queue.unbounded` they are drained into today (that queue is the real unbounded part). Worst case with 35 consumers at different positions in a bounded PubSub of 10,000: the ring is full (≈ 40 MB), and 35 lanes each hold whatever they drained — unbounded as written. Capacity is in **events, not bytes**: a run of 7.5 kB traces is 10× the memory of pings for the same capacity. GC: every publish allocates nothing new (references), but the ring keeps every object alive until the **slowest** subscriber has polled it, so a slow consumer pins the oldest objects and the old generation grows; with a window keyed by sequence the pinned set is the window, period. The runner's limit is 1,536 Mi (request 768 Mi) and the heap is unsized (no `NODE_OPTIONS`).

The window design (§4.2) holds the same decoded objects once, bounded in events **and** bytes, and holds nothing per consumer beyond the batch in flight.

### 5.2 Backpressure with several consumers — what Effect 3.21.0's `PubSub` does (from `internal/pubsub.js`)

One `PubSub` is **one ring buffer shared by all subscribers**, not one queue per subscriber. `BoundedPubSubArb` keeps `array[capacity]`, `subscribers[capacity]` (per slot, the count of subscribers that have not yet polled it), a `publisherIndex` and a `subscribersIndex` (the oldest slot still unread by someone). `publish` writes a slot only when `subscriberCount !== 0`, stamps it with the current subscriber count, and returns `false` when `publisherIndex === subscribersIndex + capacity` — full means *the slowest subscriber* has not polled the oldest slot. A subscription's `poll` decrements the slot's count and frees it (`subscribersIndex += 1`) only when the count reaches 0.

- **`bounded(n)`** — `BackPressureStrategy`: a rejected publish parks the publisher in a `publishers` queue on a `Deferred` and resumes it from `unsafeOnPubSubEmptySpace` when a slot frees. So **one slow subscriber stalls the publisher**, and therefore every other subscriber, which drains to the head and then waits on its pollers. For a feed this means the slowest projector sets the pace for all 35.
- **`dropping(n)`** — `DroppingStrategy.handleSurplus` returns `false`: new messages are **dropped for every subscriber**, not just the slow one. A fast projector loses events because a slow one is behind. Unusable for a feed.
- **`sliding(n)`** — `SlidingStrategy.unsafeSlidingPublish` calls `slide()`, which overwrites the **oldest unread** slot: the slow subscriber silently loses it; fast subscribers already past it are unaffected. Silent loss for the slow one; a projector would skip events and advance its checkpoint over them. Unusable without a per-subscriber "you lost something" signal, which the API does not give (a subscription's `size()` is the only hint).
- **`unbounded()`** — a linked structure that grows to `publisherIndex − slowest subscriber`; memory bounded only by the slowest consumer.
- **Capacity is shared**, as above; there is no per-subscriber capacity in the API.
- **A late subscriber** starts at `subscriberIndex = publisherIndex` (`subscribe()`): it sees only what is published after it subscribes, unless the hub was built with `replay: n`, which keeps a separate `ReplayBuffer` of the last `n` for new subscribers (another copy of the references, and still by count, not by sequence).
- **Scope and interruption:** `PubSub.subscribe` is scoped; the finalizer calls `unsubscribe()`, which walks the unread slots and decrements their counts (freeing them). `Stream.fromPubSub` wraps `scoped(PubSub.subscribe(pubsub))` and `fromQueue` (chunks of up to `maxChunkSize`); interrupting the consuming fiber runs the finalizer, so a detached consumer stops holding the ring. `shutdown: true` on the stream shuts the hub down when the stream ends — never what a shared feed wants.

**What the design uses:** `PubSub` only indirectly, for the wake-up: `SubscriptionRef.changes` on the position (built on an unbounded PubSub of **numbers**, where coalescing does not matter and a slow waker costs a few integers). Events never go through a PubSub. The "small bounded hub plus detach-on-overflow" the owner expected is a legitimate design, but it needs: a per-consumer overflow detector (the API gives none; it would have to be a per-consumer bounded queue fed by a fan-out fiber, which is the `dropping` problem moved one level), a detach, a database catch-up to the hub's current position, and a re-attach with the "attach first" buffer-and-drop rule. The window gives the same guarantees with none of that machinery, because a consumer's position is a sequence number and the hub's content is addressed by sequence (§4.4 is the proof). The cost of the window over a PubSub: a consumer that is in the window still filters its tags out of a snapshot by scanning the chunk (`Chunk.filter` over at most the slice above its cursor; at 5,000 items and 35 consumers per fill this is 175k predicate calls per 5,000 events — trivial next to decoding).

### 5.3 Failure modes this introduces that do not exist today

| Failure | Effect | Mitigation |
|---|---|---|
| **One reader is a single point of failure** | the position stops; every consumer waits | the reader loop retries SQL errors with backoff and is restarted by its supervisor (`Effect.retry` + `Effect.forever` inside the feed's scope, like the LISTEN loop); the existing stall watchdog (`watchSubscription`) is attached to the position instead of per subscription, so the log says "the feed has not advanced for N s while the store moved" and the console shows `feed_stalled`; `projector_feed_position` on Grafana (§7) |
| **A crash loses the window** | nothing: every checkpoint is in the database; consumers resume from them and the window refills | state the obvious in the code's header |
| **Head-of-line** | none across consumers (no shared queue); the reader never does handler work | §4.5 |
| **Fairness** | catch-up semaphore is FIFO; a projector that is always behind always reads from the database (cheap, bounded) | `projector_feed_reads_total{source=database}` per projector shows it |
| **Burst after a long outage / catch-up storm** | 35 consumers read the database at once | semaphore of 4; the initial window at `min(checkpoint)` when near the head |
| **Debugging** | "who has which event" is no longer a stream per projector | the console shows per projector: mode (`window` / `catching_up` / `idle`), cursor, lag to the position, the window's `[lo, hi]` and byte size; `PROJECTOR_TRACE` (exists) traces `take` with `source`, `cursor`, `upTo`, `count` |
| **A bug in the window invariant** (a trim that removes an item still above some `lo`, an off-by-one at `hi`) | silent gaps for every consumer at once — worse than one subscription being wrong | the invariant is one function (`fill`) with property tests over random fills and trims (T2), and the no-gap IT test runs under concurrent appends (T6) |
| **Memory estimation is wrong** (the ×3 factor) | the byte cap under-counts | T2 measures the factor; `projector_feed_window_bytes` is the estimate, `process.memoryUsage().heapUsed` is already logged every 60 s |

### 5.4 Alternatives

- **No in-memory fan-out at all** (each consumer reads the database by sequence on a shared wake-up): this is *today's* `subscribe` minus the gap filler. It is correct and simple; its cost is 35 reads and 35 decodes of the same rows per frontier move, and 35 idle `queryCount`s per second when behind. At production's rate (≈ 1,300 events in all) it would be fine; at the seed's burst (1,900 rows/s) it is 35 × 1,000-row decodes per second. **It wins when the process runs few consumers** (a `PROJECTORS=` subset deployment with 2–3 projectors) — and the window design degrades to it gracefully: `FEED_WINDOW_EVENTS=0` makes every `take` a database read. Ship the cursor loop first (T3), the window second (T2 can land after T3 behind the same flag).
- **A per-consumer cursor over a shared read cache** — this plan's recommendation (§4).
- **Logical decoding** (`pgoutput`/`wal2json` on a replication slot): exactly-once-ish delivery with commit order, no safe-frontier logic, no NOTIFY; but it needs the `REPLICATION` attribute on the login (the projectors login is deliberately least-privilege), a slot per runner (a slot retains WAL while the runner is down — a disk risk with `Recreate` and long outages), a WAL-level decoder in Node (no Effect integration; `pg-logical-replication` is unmaintained), and it delivers rows in **commit** order, which differs from sequence order under concurrent appends — the projectors' checkpoints are sequence numbers, so a commit-ordered feed needs its own reordering buffer. It wins only when the store's write rate makes polling the frontier the bottleneck (not before 10⁴ rows/s). Not now.
- **A bounded `PubSub` of events with detach** — §5.2; more machinery for the same guarantees.

**Recommendation:** the window (B). "NOTIFY wakes, each consumer reads from the database" is what the store does today and stays the fallback inside the same code path; the window is a bounded cache over it, and the PubSub-of-events design is dominated.

---

## 6. Correctness

- **Order per projector:** sequence order from both sources; one batch in flight per lane; `process` drops `≤ committed`.
- **At-least-once:** a lane may re-process events after a restart or a rolled-back batch; handlers are idempotent (insert-once facts keyed by event id, `restate` per scope).
- **Sequence holes / out-of-order commit visibility:** the feed never reads past the safe frontier, which waits for open writers at a hole (`pg_locks` `RowExclusiveLock` holders) and skips after `gapTimeout` (10 s). The risk that exists today and stays: an append transaction open for longer than `gapTimeout` is passed over; its rows become visible below every cursor and are never delivered live, and a restart does not revisit them either (the checkpoint is past). Decide (D6): raise `gapTimeout` to 60 s — `holders` is read from `pg_locks`, so the wait is only ever as long as a real writer is open.
- **Restart and replay:** cursor = checkpoint on tenure open; `.version(n)` replay sets checkpoint 0 and the consumer reads the database from 0 under the semaphore; the window is untouched.
- **Lease loss mid-batch:** `raceFirst(body, heartbeat)` interrupts the lane; `withTransaction`'s finalizer rolls the open transaction back; the epoch fence rejects a late checkpoint write; the consumer's cursor dies with the tenure. The feed holds no per-tenure state. With the shared lease session, every lane in the process is interrupted together.
- **The billing projector:** becomes a consumer with a lease (`projector:billing.billing`, no checkpoint table: its cursor comes from `findResumeSequence` as today) and the same loop; its `groupedWithin` batching stays inside the handler. It stops using `store.subscribe`.
- **NOTIFY storm:** the tracker's `Queue.sliding(1)` coalesces wake-ups; the reader fills in 1,000-row pages; a 1,916 rows/s burst is two fills per second. The notify trigger's payload is id + sequence (< 100 B), far under pg_notify's 8 kB limit; the feed never depends on payloads.
- **Payload size:** rows up to 7.5 kB today; the byte cap handles growth; a single row larger than the byte cap still fits (the cap is on the sum, enforced after appending).
- **Unregistered tags:** rows whose tag the registry does not know are not in the window; the position passes them; `Undecodable.warnUnregistered` stays as the lane's report on advance.

---

## 7. Effect design

**Services and layers** (`graph-eventstore/projector`):
- `EventFeed` — `Context.Tag`; `layer: Layer<EventFeed, never, EventStoreReader | Scope>`; built from `EventStoreReader` plus two small additions to the reader interface (T1): `safeFrontierChanges: Stream<number>` (the tracker's `SubscriptionRef.changes`) and `readRange(after, upTo, tags | undefined, limit, onUndecodable): Effect<ReadonlyArray<FeedItem>>` (the subscribe's live query factored out, with `tags` optional for the reader). The reader fiber is `forkScoped` in the layer's scope; the stall watchdog likewise.
- `LeaseSession` — `Context.Tag`; `layer: Layer<LeaseSession, SqlError, SqlClient | Scope>`; reserves the connection in `acquireRelease`.
- `FeedConsumer.make` is a plain function used inside `Runtime.ts`'s `runLeased` (replacing `store.subscribe` + `Queue.unbounded`) and inside the old builder's producer (T6b).
- Semaphores: `BatchConcurrency` and `CatchUpConcurrency` as `Context.Tag<Semaphore>`s provided by the runner from env (`BATCH_CONCURRENCY`, `FEED_CATCHUP_CONCURRENCY`).

**`@effect/sql` APIs:** `sql.withTransaction` for batches (unchanged), `sql.reserve` for the lease session (unchanged), `sql\`…\`.withoutTransform` for the feed's range read and `stream` nowhere new (the window reads pages with a plain query, so no connection outlives a page). **Raw driver:** the LISTEN client stays a dedicated `pg.Client` in `runListenSession` — `@effect/sql-pg`'s `listen` keeps its client in an `RcRef` with `onListenClientError = _ => {}` (`PgClient.js:214-230`): a dead socket is silence, not an error; ours pings and cycles. No `postgres.js`: it is not a dependency of the runner, and a second driver for one LISTEN buys nothing.

**Scopes and interruption:** the feed lives in the runner's main scope (the whole process); consumers live in a tenure's scope (`runLeased`'s `Effect.scoped`), so a lost lease or a stopped projector releases its cursor and nothing else; interrupting a consumer between `take` and `process` leaves the cursor unchanged (the checkpoint moves only on commit).

**Tracing:** spans `feed.fill` (`feed.from`, `feed.to`, `feed.rows`, `feed.window_events`, `feed.window_bytes`), `feed.take` (`projector.id`, `feed.source` = `window` | `database` | `empty`, `feed.cursor`, `feed.up_to`, `feed.items`), and the existing batch spans under `take`'s parent.

**Metrics** (names as Effect metrics render them; they extend the audit's §4.0.3 table, where `projector_feed_position` and `projector_feed_buffer_fill_ratio` were placeholders):

| Metric | Type · labels | Meaning |
|---|---|---|
| `projector_feed_position` | gauge | the window's `hi` |
| `projector_feed_window_events`, `projector_feed_window_bytes` | gauges | the window's size; `fill_ratio` is derived in PromQL from the caps, exported as `projector_feed_window_capacity_*` |
| `projector_feed_fill_duration_seconds` | histogram | one fill (query + decode) |
| `projector_feed_reads_total` | counter `{projector, source}` | `take`s by source; a projector always on `database` is permanently behind |
| `projector_consumer_mode` | gauge 0/1 `{projector, mode}` | `window` · `catching_up` · `idle` (the audit's `projector_state` keeps its words; this is finer) |
| `projector_consumer_lag` | gauge `{projector}` | position − cursor (replaces `projector_lag`'s "head − checkpoint" for the declared runtime; keep both for a release) |
| `projector_catchup_waiting` | gauge | consumers waiting on the catch-up semaphore |
| `projector_batch_waiting` | gauge | lanes waiting on the batch semaphore (the target pool's pressure) |
| `eventstore_listen_reconnects_total`, `eventstore_live_tick_deliveries_total` | counters | P2.3's two; the second counts fills triggered by the 5 s tick rather than a NOTIFY |
| `projector_lease_session_up` | gauge 0/1 | the shared lease session's heartbeat |

The console (audit §4.2) gets, per projector, `mode`, `cursor`, `lag`, `source` of the last take; and a feed line: position, `[lo, hi]`, events/bytes, catch-up waiters, lease session state.

---

## 8. gql-api's waiter

Yes, the same pattern, and it is a separate small task (T8) that can ship after the release: **one dedicated LISTEN client per gql-api process** (the store's `runListenSession` with channel `projection_checkpoint_advanced`, or a `pg.Client` with the same ping/cycle), feeding an in-memory `SubscriptionRef<HashMap<schema, number>>` of the latest notified checkpoint per schema. A request's wait becomes: one pooled query for the initial check (as today), then an in-memory await on `changes` (with the 2 s timeout), then the final re-check on timeout. The waiter stops pinning a pool connection per waiting request (today: 5 max, so the 6th waiter queues behind the first five for up to 2 s), stops issuing `LISTEN`/`UNLISTEN` per request, and works through a transaction-mode pooler if one is ever put in front of gql-api's pools (the LISTEN client bypasses it). P2.4's scoped frontier changes only the key of the map (`schema` → `(schema, shard)`) and the notification payload; it does not change the pattern. The notification is sent inside the batch transaction (`notifyAdvanced` runs before commit), so it is delivered on commit and never before the rows are visible — unchanged.

---

## 9. PgBouncer and deployment

- **No pooler today** (the chart has none; every service connects to `<db-host>`). Keep it so. The runner needs session semantics for the lease session and the LISTEN client, and gql-api's waiter for its LISTEN; a transaction-mode pooler breaks both silently, and session mode pools nothing worth having at these counts (CLAUDE.md gotcha 8).
- If a CNPG `Pooler` is ever added for gql-api's PostGraphile read pool (the only pool with real churn), the runner, the sync server, every `:listen` client and the lease session **bypass it** (connect to `-rw` directly). Document this in CLAUDE.md gotcha 8 with the budget of §2.3 in gotcha 7.
- Chart changes (gitops, the owner's): `EVENTSTORE_MAX_CONNECTIONS=16`, `TARGET_MAX_CONNECTIONS=16`, `NODE_OPTIONS=--max-old-space-size=1024`, `FEED_WINDOW_EVENTS`, `FEED_WINDOW_BYTES`, `FEED_CATCHUP_CONCURRENCY`, `BATCH_CONCURRENCY` with the defaults above; `max_connections` stays 500.
- `strategy: Recreate` stays: with the shared lease session, an overlapping rollout would only mean the new pod standing by on every lease until the old one exits.

---

## 10. Migration: small, independently shippable tasks

Every task has Files, Write, Tests, Exit, Effort. Order is the landing order; T1–T5 and T7 are the fast track's minimum.

**T1 — Reader additions (0.5 d).** Files: `GraphEventStoreClient.ts` (`EventStoreReader`), `GraphEventStoreClientPostgres.ts`, `memory.ts`/`sqlite.ts`/`kv.ts` (the optional members absent, as `safeFrontier` is). Write: `safeFrontierChanges` (the tracker's `frontier.changes`) and `readRange(after, upTo, tags?, limit, onUndecodable?)` factored out of `subscribe`'s live query (same decode path, `tags` optional). Tests: contract test — `readRange` over a range with an undecodable row returns the marker in order; `safeFrontierChanges` emits after an append. Exit: `subscribe` uses `readRange` internally; no behaviour change.

**T2 — `Feed.ts` (1.5 d).** Files: `projector/Feed.ts`, `projector/index.ts`. Write: the window (`fill`, `trim`, the two caps), the reader loop on `safeFrontierChanges` + tick, `take`, the stall watchdog on the position, metrics, spans. Tests (`@effect/vitest`): property test of the window invariant over random fills and trims (every `seq` in `(lo, hi]` present or marked; `hi` monotone; caps respected); `take` on each branch; the byte-estimate factor measured over 10,000 decoded dev-shaped events (`heapUsed` delta / estimate, asserted within [1, 3]). Exit: the feed runs in the runner behind `PROJECTOR_FEED=1` with no consumer yet, and its metrics show on the console.

**T3 — `Consumer.ts` and the declared runtime on the feed (1 d).** Files: `projector/Consumer.ts`, `projector/Runtime.ts` (`runLeased`, `idleStep`), `apps/projectors-runner/src/index.ts` (the semaphores, the flag). Write: the loop of §4.4; `idleStep` reads the window; `Queue.unbounded` and `store.subscribe` go from `Runtime.ts` when the flag is on (both paths compiled for one release). Tests (`Runtime.pg.test.ts`, `PROJECTOR_IT=1`): two projectors on one feed catch up and stay live; a projector started late (checkpoint behind `lo`) catches up from the database and switches to the window **while appends continue** (a writer fiber appends 2,000 events during the catch-up; assert exactly-once per lane by counting rows keyed by event id); a slow lane (handler sleeps) does not delay the other's checkpoint; lease loss mid-batch (bump the epoch from another connection) rolls the batch back and the next tenure re-processes it once. Exit: dev runs the two declared-only and two ported projectors on the feed for a day; `pg_stat_activity` shows no `tag IN` live reads from them.

**T4 — `LeaseSession` (0.5 d).** Files: `ProjectorLease.ts`, `index.ts`, `Runtime.ts` (takes the session from context). Write: §2.2. Tests: two keys on one session, one released, heartbeat sees the other; killing the session's backend (`pg_terminate_backend` from a superuser test connection) fails every lease in the process. Exit: `projectors-runner:target` idle connections on dev drop from 18 to 1.

**T5 — Budget, metrics, docs (0.5 d).** Files: `index.ts` (pool defaults 16/16, `application_name` `projectors-runner:feed` for the reader's queries via a second small pool, or the span attribute if a second pool is not worth it), CLAUDE.md gotchas 7 and 8, the chart values (owner). Write: §2.3 and §9. Exit: the formula in CLAUDE.md matches the code's defaults.

**T6 — Old builders on the feed; gap filler removed (1 d).** Files: `RelationalProjector.ts` (the producer at `:1664-1700` and the gap-filler worker `:1719-1870`, both variants). Write: the producer becomes a `FeedConsumer` loop feeding the existing watched queue in batches, and the gap filler is replaced by the idle advance from the window (same `updateCheckpoint`). Tests: the existing old-builder tests pass on the feed; the "ignored events advance the checkpoint" test passes without the gap filler. Exit: no `store.subscribe` call remains in the runner's projectors; the gap filler's code is deleted. (If phase 1 ports every old builder first, this task lapses; it is here because the fast track keeps 14 old builders in the same process.)

**T7 — Billing on the feed with a lease (0.5 d).** Files: `packages/billing/src/BillingProjector.ts`, `index.ts`. Write: §6; `runWhileLeased("projector:billing.billing", …)`; `getCheckpoint` returns the cursor. Exit: the console shows billing in standby when another instance holds it.

**T8 — gql-api waiter on one LISTEN client (1 d, may ship after the release).** Files: `apps/gql-api/src/consistency.ts`, its tests (fake pool). Write: §8. Tests: a waiter resolves on an in-memory update; five+1 concurrent waiters all resolve without queuing on the pool; timeout path unchanged. Exit: `pg_stat_activity` shows one `gql-api:listen` and no `LISTEN` on pooled connections.

**T9 — Load test and the flag's removal (1 d).** Files: `apps/projectors-runner/test/feed-load.pg.test.ts` (`PROJECTOR_IT=1`, skipped unless `FEED_LOAD=1`). Write: 35 synthetic declared projectors (each a subset of tags; insert-once handlers) on one feed; 100,000 events appended by 4 concurrent writers in batches of 50 with random `sleep` inside transactions (so the frontier sees holes and open writers); assert every projector's row count = its tag count, checkpoints = head, **`pg_stat_activity` for the test's `application_name`s never above 1 + 1 + 4 + 8 + 3 + 1 = 18 during the run** (sampled every 500 ms by a side connection), `heapUsed` under 400 MB, and no `database`-source take after the first minute. Then: flag default on; one release later the `store.subscribe` path in `Runtime.ts` and the flag are deleted. Exit: numbers in this doc's §11.

Total ≈ **7.5–8 days**; T1–T5 + T7 ≈ **4.5–5 days** for the fast track's release, T6 if the old builders stay in the process (they do), T8/T9 after.

---

## 11. Measured numbers (dev, 2026-10-15; to be extended by T9)

- Connections: §1's table (24 for the runner; 39 client backends in all; `max_connections` 700 dev / 500 prod).
- Event sizes: §1 (`pg_column_size`): 1,083 B average row, 7,495 B max; `flat_ids` 251 B average, 1,208 B max; 74 tags; 77% pings.
- Rates: seed burst 1,916 rows/s, 4,184 rows/min; steady production ≈ 0 (1,318 events total); the frontier tracker's scan limit is 5,000, the live page 1,000.
- Window at the defaults: 5,000 events ≈ 5.4 MB raw, ≈ 20 MB decoded (estimate; T2 measures).

---

### 11.1 What was built (2026-10-15)

- **T1** `EventStoreReader.readRange` and `safeFrontierChanges` (optional members; Postgres only). `subscribe` was *not* refactored onto `readRange`, so the old path is unchanged.
- **T2** `projector/Feed.ts`: the window (`fill`, `trim`, `takeFromWindow`, pure), the reader (it reads every registered tag, D10), and `take`. Also the stall watchdog and the metrics. Trace spans exist only for `feed.fill` and for database takes. With `FEED_WINDOW_EVENTS=0`, every take reads the database. When a range is longer than the window, as on a restore, the reader restarts the window `windowEvents` below the frontier instead of reading rows only to trim them.
- **T3** `projector/Consumer.ts` and the declared lane on the feed (`Runtime.ts`, `runLeasedOnFeed`), chosen by `Effect.serviceOption(EventFeed)`. The lane has no queue and no `queryCount`. The idle advance is throttled to once per `idleTick`.
- **T4** `LeaseSession.ts`: one reserved connection holds every advisory lock. One heartbeat per key set uses `pg_locks` with the bigint key rebuilt from `classid`/`objid`. Ending a generation runs `pg_advisory_unlock_all()` before the connection goes back to the pool, and a key is never granted twice in one process. `withProjectorLease` uses the session when one is in context; otherwise it reserves its own connection, as before.
- **T5** The runner (`apps/projectors-runner/src/feed.ts`, small hooks in `index.ts`):
  - pools default to 16/16 and gapTimeout to 60 s (D6), only with the flag;
  - the env overrides are listed in the file's header;
  - gauges for heap, RSS and pool connections by application and state, in both modes;
  - a one-line `[feed]` summary every 60 s with the flag on.
- **T6** Both old builders run on the feed with the flag (`runQueueProducer`): one batch is queued at a time, and an idle advance replaces the gap filler. Without the flag, their producers and gap filler are untouched.
- **Tests:**
  - `Feed.test.ts`: property tests of the window invariant and of `takeFromWindow`, plus the memory-store branches;
  - `Feed.pg.test.ts` (`PROJECTOR_IT=1`, a throwaway database): late join under concurrent appends with writers holding transactions open, exactly once by event id and in order; slow-lane isolation; lease loss mid-batch on the shared session; two keys on one session and a killed backend; the old builders without a gap filler; the byte estimate.
  - `FeedLoad.pg.test.ts` (T9).

### 11.2 T9: 35 projectors × 100,000 events

The benchmark ran in a throwaway database (`zz_feed_bench_*`, created and dropped by the test) on the dev server, with 4 writers appending transactions of 50 events, each held open 0–100 ms. Every projector handles 3 of 20 tags (490,000 handled events), with insert-once handlers. Phase "live": the projectors run while the writers append. Phase "cold": every checkpoint is reset to 0 and the projectors restart. Connections were sampled every 500 ms from `pg_stat_activity` by application name. The machine was shared (load average ≈ 7 on 20 cores, other builds running), so the write time varies between runs; compare within a run.

| | old run 1 | feed run 1 | old run 2 | feed run 2 |
|---|---:|---:|---:|---:|
| live: peak connections (target / eventstore / listen) | **77** (40 / 36 / 1) | **25** (16 / 8 / 1) | 77 | 22 (16 / 5 / 1) |
| live: idle connections afterwards | 77 | 18 | 77 | 12 |
| live: writers' duration | 79 s | 65 s | 71 s | 93 s |
| live: caught up after the last write | 1.1 s | 1.2 s | 1.2 s | 1.1 s |
| live: events/s (handled/s) | 1,243 (6,092) | 1,510 (7,400) | 1,395 (6,836) | 1,057 (5,179) |
| live: heap peak / RSS peak | 386 / 607 MB | 417 / 663 MB | 400 / 657 MB | 459 / 697 MB |
| live: apply latency p50 / p99 / max (bucket bounds) | ≤0.64 / ≤1.28 / 1.04 s | ≤0.16 / ≤0.32 / 0.50 s | ≤0.5 / ≤1 / 0.69 s | ≤1 / ≤2.5 / 2.40 s |
| live: takes from the window / database | — | 36,614 / 0 | — | 5,952 / 0 |
| cold: catch-up time | 25.2 s | **18.8 s** | 23.4 s | **20.4 s** |
| cold: events/s | 3,976 | 5,332 | 4,268 | 4,911 |
| cold: peak connections (active) | 77 (40) | 24 (9) | 77 (40) | 22 (5) |
| cold: heap peak / RSS peak | **1,058 / 1,455 MB** | **503 / 788 MB** | 1,117 / 1,481 MB | 545 / 838 MB |

- **Run 1** used the hooks before the SLA landed: one batch pool of 8, with apply latency on the local clock.
- **Run 2** is the final code: the SLA's tiered batch permits `[2,2,1]+3`, and apply latency on the database clock (`clock_timestamp()` at the checkpoint write).
- **Run 3** (feed, permits `0,0,0` + 8 shared) ran on a busier machine: writers 124 s, p99 ≤2.5 s, cold 20.0 s, peak 25.

Findings:
- **Connections:** 77 → 22–25, and 77 → 12–18 idle. The feed path stays under the plan's budget of 1 + 1 + 4 + 8 + 3 + 1 = 18 plus the pool's idle slack (the pool keeps up to 16 per side open once used).
- **Cold catch-up:** the feed needs half the heap (1.1 GB → 0.5 GB) and is 15–25 % faster. The old path's unbounded per-projector queues are the difference.
- **Live heap** is about the same (≈ 0.4 GB, mostly the harness and 35 runtimes; the window itself is ≈ 15 MB).
- **Apply latency in the live phase depends on the permits.** With all 35 synthetic projectors at the default priority (ANALYTIC, 2), the D5 shape gives them only 4 of the 8 permits: their own reserve of 1 plus the 3 shared. Their batches queue, and p99 rose from ≤0.32 s (run 1, 8 shared) to ≤2.5 s. The old path gives every projector its own connection (40), so it does not queue. On the runner the mix has 17 INTERACTIVE projectors with their reserve, so this is the worst case of the D5 shape. **Revisit D5 (or `BATCH_CONCURRENCY`) with the owner if analytic-heavy bursts matter.** The knobs are `BATCH_CONCURRENCY` and `BATCH_RESERVED`.
- **Byte estimate:** with forced GC (`--expose-gc`), a decoded event of about 100 stored bytes costs ≈ 1.4 kB of heap, a factor of ≈ 14 per stored byte (2.4–5.2 kB without GC). The ×3 factor of §4.2 under-counts by an order of magnitude. The estimate is now `FEED_EVENT_OVERHEAD_BYTES` (2,048) + 3 × stored. At 5,000 events that is ≈ 10–15 MB, so the event cap binds and the 64 MB byte cap does not.

### 11.3 The runner on dev

**Flag off (measured):**
- **After a reset of `located_pings`' checkpoint and a `tilt trigger`:** 28 connections steady (target 26, eventstore 1, listen 1). The start-up peak was target 40 and eventstore 12 (backlog streams), with RSS ≈ 600 MB. `located_pings` went from 0 to the head (4,220) in about 2 s once started; start-up itself (pg_trickle deploy, setups) takes about 25 s.
- **During a restart,** the old and new processes overlap for about 20 s (60 target connections, 1.5 GB RSS on the host).

**Flag on: not measured.** The runner started on the feed (`feed: started at 4220`, `Lease session 1 opened`). But the previous flag-off process had been orphaned (ppid 1) by the restart, kept every advisory lock, and the feed runner stood by on all of them. Killing the orphan needs the operator. See issues.

## 12. Risks

| Risk | Where | Mitigation |
|---|---|---|
| The window invariant has a bug and every projector skips the same events | §5.3 | property tests; the IT test under concurrent appends; `projector_feed_reads_total{source}` and the parity checks (audit D3) catch a silent skip after the fact |
| The reader decodes every tag, including ones no projector handles | §4.1 | the union of handled tags is nearly all tags today; if a heavy unhandled tag appears, `readRange(tags = union)` restricts the fill (the position still advances over the rest) |
| Old builders and declared projectors on different paths for a release | T3/T6 | both compiled, the flag chooses; dev runs the flag on for a day before the release |
| The shared lease session drops every lease at once | §2.2 | same blast radius as a pod restart; `Recreate` means no second holder races; alert on `projector_lease_session_up` |
| `gapTimeout` 10 s passes over a long writer (exists today) | §6 | D6 |
| Memory estimate wrong by more than ×3 | §4.2 | T2 measures; the heap cap in the chart makes an overrun an OOM restart, not a node eviction |

---

## 13. Decide

- **D1 — Window hub (cursors over a shared bounded window) instead of a `PubSub` of events.** *Recommended:* the window (§5). It changes P2.1's text.
- **D2 — One lease session per process.** *Recommended:* yes (§2.2); accept the all-at-once lease loss.
- **D3 — Defaults:** `FEED_WINDOW_EVENTS=5000`, `FEED_WINDOW_BYTES=64MB`, `FEED_CATCHUP_CONCURRENCY=4`, `BATCH_CONCURRENCY=8`, pools 16/16. *Recommended:* as listed; T9 revisits.
- **D4 — Old builders on the feed in this release (T6) or at phase 1.** *Recommended:* T6 now — otherwise 14 gap fillers stay in the 35-projector process, and the budget of §2.3 does not hold.
- **D5 — `(tag, sequence_number)` index on `events` for catch-up.** *Recommended:* not now (112 kB index, 4k rows); add when a catch-up of one projector on production takes over a second (`feed.take` span with `source=database`).
- **D6 — `gapTimeout` 10 s → 60 s.** *Recommended:* yes; the wait is bounded by real open writers, and a skipped writer is a lost event.
- **D7 — gql-api waiter rewrite (T8) in the fast track's release or after.** *Recommended:* after; it is independent and the runner's change does not touch the notification.
- **D8 — Billing's checkpoint: keep FlexPrice as the resume source or give it a checkpoint table.** *Recommended:* keep FlexPrice for this release (T7 adds only the lease and the cursor); a table when billing joins the declared runtime.
- **D9 — Heap cap in the chart (`NODE_OPTIONS=--max-old-space-size=1024`).** *Recommended:* yes, with the pool and feed env vars (owner's gitops change).
- **D10 — Whether the reader restricts the fill to the union of handled tags.** *Recommended:* no restriction now (the union is nearly everything, and the position must pass unhandled rows anyway); keep the option in `readRange`.
