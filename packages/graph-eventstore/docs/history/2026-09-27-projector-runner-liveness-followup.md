> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-27-projector-runner-liveness-followup.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Runner Liveness: Follow-up Plan

**Status:** done — gap-filler replaced with latch + sync stream (Part 1)

**Already done (2026-09-27, not part of this plan):** single-writer projector leases.
- [`ProjectorLease.ts`](../../packages/graph-eventstore/src/ProjectorLease.ts): a session advisory lock on a reserved target-DB connection, with a heartbeat and a standby/re-acquire loop.
- In both builders in [`RelationalProjector.ts`](../../packages/graph-eventstore/src/RelationalProjector.ts): an `owner_epoch` fencing column on `projection_checkpoints`. `RelationalProjector` handlers now commit their writes and the fenced checkpoint in one transaction. Producer, main loop and gap filler are now child fibers, so a lost lease stops them.
- `TARGET_MAX_CONNECTIONS` default raised from 20 to 40.

The sections below are what that change deliberately left alone.

---

## Part 1: The live tail skips events it was never notified about (high severity)

### The bug

The Postgres live tail is driven by notification contents. For each batch of `event_updates` notifications, it fetches only `[minSeq, maxSeq]` of that batch (`GraphEventStoreClientPostgres.ts`, `liveStream` in `subscribeFromSequence`, around line 1836). Nothing records the last sequence it delivered. So any notification the process never receives means that event is never fetched. That happens in three cases:

1. **During every LISTEN cycle.** The shared LISTEN connection is closed and reopened every `listenCycleInterval` (30 min). NOTIFYs sent while no session is listening are dropped by Postgres.
2. **While the LISTEN connection is silently dead** (see Part 2), for up to one cycle interval.
3. **At the history/live seam.** The PubSub is subscribed only when the live stream starts, after history is drained. Subscribe plan C5 fixes this one ("attach first").

The projectors make it permanent. The checkpoint upsert uses `GREATEST`, so the next event that is delivered moves the checkpoint past the skipped one, and a restart resumes after it. The skipped event is lost from that projection for good, not just delayed.

The comment above the cycling loop ("no notifications are lost because subscribers always resume from their persisted checkpoint sequence number") is wrong. Resuming from the checkpoint happens only when the subscription restarts, and a cycle doesn't restart it.

### Why it waits

Subscribe plan C5 rewrites Postgres `subscribe` and explicitly reuses the old live batch fetch. C6 then moves every server consumer onto it and deletes `subscribeFromSequence`. Fixing the old method now would conflict with C5 and be deleted by C6. Fix it in the new `subscribe` once both have landed.

### The fix: notifications wake the tail; a query delivers the events

In the new Postgres `subscribe`:

1. Keep `lastDelivered` (initialised to the backlog cutoff, which C5 already computes).
2. The wake signal is a merge of the notification PubSub and a periodic tick (5–10 s, configurable). Coalesce wakes so each pull runs once, not once per notification. `groupedWithin` over the notifications does this today.
3. On each wake, loop: `SELECT … WHERE sequence_number > $lastDelivered ORDER BY sequence_number LIMIT $n`, deliver the rows, advance `lastDelivered`, and stop when a page comes back short.
4. Notification contents become irrelevant: a notification means only "something happened".

**This depends on subscribe plan Task A1 (appends serialised by an advisory lock).** Without it, sequence numbers are allocated before commit, and concurrent appends can commit out of sequence order. A `> lastDelivered` pull that sees seq 11 before seq 10 commits would skip 10, which is the same bug in a new place. Confirm that A1 covers every append path that assigns a sequence number (append, `insertReplicatedEvent`) before relying on it.

Then:
- Rewrite the misleading comment above the cycling loop.
- The `Stream.filter((n) => n.sequence_number >= fromSequence)` on the PubSub becomes unnecessary.

### Test (add to the subscribe contract suite, Postgres only)

"An event whose notification never arrives is still delivered." Insert an event without the NOTIFY firing: a raw insert with the notify trigger disabled for that transaction, or the equivalent for however `event_updates` is emitted (see around `GraphEventStoreClientPostgres.ts:398`). Assert it is delivered within one tick. This is exactly the failure that exists today, and nothing covers it.

---

## Part 2: A silently dead LISTEN connection

### What we know

`@effect/sql-pg` runs `listen` on a dedicated `pg.Client` held in an `RcRef` and registers a no-op error handler on it (`onListenClientError = _ => {}` in `@effect/sql-pg` `PgClient.js`). A connection that errors or is terminated server-side (idle timeouts, `pg_terminate_backend`, a proxy or load balancer dropping it) doesn't end or fail the stream. It just stops emitting.

Our only mitigation is the 30-minute proactive cycle: `Effect.timeout` ends each session and a new one starts.

**Hint, not researched:** this may be handled differently in Effect v4's SQL packages. Don't rely on it. Re-check when migrating.

### What to do after Part 1

Once the tail is pulled by a tick, a dead LISTEN costs latency (at most one tick), not correctness. The remaining work is observability and faster recovery:

1. **Watchdog.** If `getLatestSequenceNumber` has moved past what LISTEN last reported for longer than N seconds (say 3 ticks), log a warning and restart the LISTEN session immediately rather than waiting for the cycle. The shared loop already tracks `sharedLastNotificationTime`.
2. **Metric.** Export notification-silence seconds and "events delivered by tick rather than by notification" as a counter. A non-zero rate of the latter means LISTEN is dropping notifications.
3. **Keep the cycle.** It becomes belt-and-braces. The interval can grow.

---

## Part 3: `BillingProjector` has no lease

`packages/billing/src/BillingProjector.ts` has its own `execute`, not the relational builders, so it isn't leased. Subscribe plan C6 edits its subscription site, so do this after C6:

- Wrap its run in `runWhileLeased(\`projector:${schema}.${id}\`, …)`, or move it onto `FreeRelationalProjector` if that fits.
- Fence its checkpoint write the same way `advanceCheckpoint` does in `RelationalProjector.ts`.
- Check it for `forkDaemon`, which would survive a lost lease.

Separately, `packages/billing` doesn't typecheck on the current tree: `.narrow` on `BaseGhostNode` at `BillingProjector.ts:349` and `:369`. This isn't caused by the lease change; `packages/graph-eventstore/src/GraphNode.ts` is unmodified.

---

## Part 4: Independent follow-ups (no dependency on the subscribe plan)

Not done in the lease change, to keep it small. Each can be picked up any time.

1. **StopSequences fences only its checkpoint, not its writes.** Its handler commits outside a transaction. A background worker recomputes sequences from in-memory "pending" state after the handler signals it. Wrapping each event's writes and `commitCheckpoint` in `withSchemaTransaction` would move the signal before the commit, so the worker could recompute from pre-commit data.

   The fix needs the signal to fire after commit: collect the route and stop ids inside the transaction and queue them after it. Its worker is now a child fiber (it was a daemon), so a lost lease does stop it.

2. **The dashboard can't show "standby".** A projector waiting for its lease emits nothing on `checkpointStream`, so the dashboard shows `processing` with checkpoint 0. Add a lease status, for example a `SubscriptionRef` on the built projector set by `runWhileLeased`, and a `standby` state in `ProjectorState`.

3. **A fatally failed projector stays dead until the pod restarts.** In `apps/projectors-runner/src/index.ts`, `Effect.retry(projectorRetrySchedule)` is commented out. Before the lease change it wouldn't have mattered, because `execute` returned immediately after forking daemons. Now `execute` runs for the projector's whole life, so the retry would work.

   To turn it on: `cpMailbox.failCause` ends the checkpoint stream permanently, so the dashboard consumer needs to resubscribe, or status needs to come from somewhere other than stream failure. With leases, a failed projector releases its lock, so a second replica would take over and likely hit the same poison event.

4. **pg_trickle deploy runs in both pods during a rollout.** `deploy(analyticsProjections, …)` runs at every startup, before readiness. Two pods starting together (not the usual rollout order, where the old pod is long past its deploy) would run the same DDL concurrently. Serialise it with `withProjectorLease("pg_trickle:deploy", deploy(…))`, which takes the lock, runs the deploy and releases.

5. **Scale-out by subset.** `enabledProjectorsById` is a compile-time list. Add an env override (for example `PROJECTORS=network_model,dispatch`) so heavy projectors (coverage solver, headway, OD) can run in their own deployment with their own memory limit. The leases make overlapping subsets safe: an overlap becomes a hot standby, never a double writer.

6. **Connection budget.** Each relational projector holds one target-DB connection permanently for its lease, whether holding it or on standby. During a rollout both pods hold them. If target and event store share one Postgres, check `max_connections` against 2 × (target pool + event-store pool) at peak. Add the lease connection to the pool-sizing gotcha in `CLAUDE.md`.

7. **PgBouncer.** Lease sessions must reach Postgres directly or through PgBouncer in session mode. In transaction mode, advisory session locks are meaningless. Document this next to the existing LISTEN/PgBouncer gotcha in `CLAUDE.md`.

---

## Merge note

The lease change edited `RelationalProjector.ts` in both builders' `execute`: checkpoint table creation, the epoch claim that replaced the checkpoint read, `updateCheckpoint`, the mailbox, and `forkDaemon` → `fork`/`forkScoped`. Subscribe plan C6's line numbers ("near lines 670, 753, 1602, 1704") no longer match. Find the `store.subscribe(` call sites by search instead.

Each builder's main subscription now resumes from the value returned by `claimCheckpointEpoch`. The variable name is still `initialCheckpoint`, and the old inclusive/exclusive semantics are unchanged.
