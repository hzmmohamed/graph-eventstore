> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-24-eventstore-subscription-attach.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event store subscriptions attach too late — handover brief

**Status:** superseded by [2026-09-27-event-store-subscribe-and-cursors.md](2026-09-27-event-store-subscribe-and-cursors.md) — bug folded into subscribe/cursor redesign

**Task:** make `subscribe` and `subscribeToLatestSequence` attach their pubsub
subscription *before* they return, without duplicating or dropping events across
the history/live seam.

**Audience:** an engineer or agent picking this up cold. Everything you need to
know is here; verify every API signature against `node_modules/effect` rather
than trusting this document's recollection of them.

---

## 1. The defect

An event store subscription is two things stitched together: a **history** query
(everything from `fromSequence` up to now) and a **live** stream (everything
after). The seam between them is the whole problem.

`Stream.fromPubSub` / `Stream.fromTPubSub` do not subscribe when the stream is
constructed. They subscribe on the stream's **first pull**. In a forked
consumer — which is what every projector is — the first pull happens some
arbitrary time after the effect that built the stream has returned. A pubsub
subscriber only receives messages published *after* it attaches, so **every
write landing in that window is lost**, permanently and silently.

The window is not theoretical: it spans the history query itself (a database
round trip), plus the fork, plus whatever the consumer does before its first
pull.

This is documented on the interface it violates. `EventStoreChanges`
(`packages/graph-eventstore/src/EventStoreChanges.ts:24-34`) spells out the
contract:

> Subscribing is an Effect rather than a bare Stream so that callers can order
> it: a Stream only attaches when it is first pulled, which in a forked fiber
> happens some time *after* the fork returns. Anything written in that window
> would be missed with no way to notice. Running this effect attaches before it
> returns, so the caller controls the cutoff.

`InMemoryProjector`'s `changes` mode relies on exactly that ordering
(`InMemoryProjector.ts:272-287`): attach, *then* re-fold, so a write in between
is notified rather than lost.

---

## 2. Which pubsub are we actually using? (both, inconsistently)

You asked. The answer is a genuine inconsistency worth deciding about:

| Store | Primitive | Where |
|---|---|---|
| Memory | **`TPubSub`** (STM) | `GraphEventStoreClientMemory.ts:284` — `TPubSub.unbounded<NotifyPayload>().pipe(STM.commit)` |
| Postgres | `PubSub` | `GraphEventStoreClientPostgres.ts:1186` — one PG `LISTEN` feeds one `PubSub.unbounded` |
| SQLite | `PubSub` | `GraphEventStoreClientSqlite.ts:313` |
| KV (MMKV) | `PubSub` | `GraphEventStoreClientKV.ts:1489` — fed by the MMKV value-changed listener |

Only the memory store uses `TPubSub`, and it does so because its writes commit
inside an STM transaction: publishing in the same transaction as the graph
mutation is what makes "the event exists" and "the event was announced" atomic
(see the `STM.tap(() => TPubSub.publish(...))` at `Memory:1319-1328`). That is a
real justification, not an accident — **do not "unify" it to `PubSub` without
replacing that atomicity guarantee.**

The practical consequence for this task: the memory store's fix uses STM
primitives (`STM.commit(TPubSub.subscribe(...))`, `Stream.fromTQueue`,
`TQueue.shutdown`) while the other two use the plain equivalents
(`PubSub.subscribe`, `Stream.fromQueue`, `Queue.shutdown`). Same shape, different
namespace.

---

## 3. Current state — what is already fixed

Do not redo these. Read them, because two are the pattern to copy.

| Method | Memory | Postgres | SQLite | KV |
|---|---|---|---|---|
| `EventStoreChanges.changes` | ✅ eager (`TPubSub.subscribeScoped`, `Memory:1354-1372`) | n/a | n/a | ✅ eager (`KV:1498`) |
| `subscribeToLatestSequence` | ✅ eager (`Memory:495-530`) | ❌ **lazy** (`Postgres`, `Stream.fromPubSub`) | ❌ **lazy** (`Sqlite:1945`) | dies — no sequence numbers (`KV:1449`) |
| `subscribe` | ❌ **lazy** (`Memory:441`, with a NOTE explaining why it was deferred) | ❌ **lazy** (`Postgres:1798`) | ❌ **lazy** (`Sqlite:1714`) | dies (`KV:1448`) |

The KV store implements neither `subscribe` nor `subscribeToLatestSequence` — it
has no sequence numbers at all, and deliberately dies on both. It is already
correct via `changes`. **No KV work is needed.**

### The pattern to copy — `Memory:495-530`

```ts
const subscribeToLatestSequence = Effect.gen(function* () {
  // Attach BEFORE reading the current sequence, and before returning.
  const dequeue = yield* STM.commit(TPubSub.subscribe(pubsub))
  const currentSequenceNumber = yield* getLatestSequenceNumber

  const liveSequenceStream = Stream.fromTQueue(dequeue).pipe(
    Stream.map((n) => n.sequence_number),
    Stream.mapError(/* … */)
  )

  return Stream.make(currentSequenceNumber).pipe(
    Stream.concat(liveSequenceStream),
    Stream.ensuring(STM.commit(TQueue.shutdown(dequeue)))
  )
})
```

Two properties to preserve when you port this to Postgres and SQLite:

1. **Attach, then read.** Ordering it this way can emit one sequence number
   twice if a write lands in between. That is the correct trade for *this*
   consumer: a repeated "latest sequence" costs a redundant re-read, a missed
   one stalls the projector until the next write.
2. **`Stream.ensuring(shutdown)`** releases the dequeue when the stream
   terminates. See §6 for why this is a compromise rather than the right answer.

---

## 4. Why `subscribe` is the hard one

`subscribeToLatestSequence` tolerates duplicates. `subscribe` does not: its
consumers are projectors, and not all projector handlers are idempotent.

So you cannot simply attach earlier — that turns a *silent data-loss* bug into a
*silent double-apply* bug, which is worse. Attaching early means the live stream
will re-deliver everything the history query also returned.

There is a second, pre-existing bug in the same lines that you should fix at the
same time. The live stream currently filters on the **caller's** cutoff:

```ts
// Memory:442 — and the same in Postgres:1799, Sqlite
Stream.filter((n) => n.sequence_number >= fromSequence)
```

`fromSequence` is where the *history* started, not where it ended. If history
returned events 50–100 and the subscription attached in time, everything from 50
to 100 would be delivered twice. The filter must be against the **highest
sequence the history page actually returned**, not `fromSequence`.

### Required shape

```
1. attach          → dequeue (nothing can be missed from this instant)
2. run history     → rows, and note historyMaxSeq (0 / fromSequence-1 if empty)
3. build live      → Stream.fromQueue(dequeue) filtered to seq > historyMaxSeq
4. return          → { subscriptionBacklogSize, subscriptionStream: history ++ live }
5. on stream end   → shut the dequeue down
```

Step 2 must run **after** step 1 and the filter in step 3 must derive from step
2's result. That ordering is the entire fix.

Watch the interaction with batching. Postgres pipes the live stream through
`Stream.groupedWithin(100, 200ms)` then re-queries the database by sequence range
(`Postgres:1798-1810`). Apply the `> historyMaxSeq` filter **before** the
grouping, or the range query will re-fetch rows the history page already
returned.

---

## 5. Who actually depends on this — read before judging risk

This is **not** dead code, and that is a correction to an earlier assessment.

- `packages/graph-eventstore/src/RelationalProjector.ts` calls `store.subscribe`
  in four places (lines 670, 753, 1602, 1704). That is the backbone of the
  read side — every projector in `apps/projectors-runner` runs through it,
  against **Postgres**, in production.
- `apps/projectors-runner/src/index.ts:939` uses `subscribeToLatestSequence` for
  lag calculation.
- `EventStoreChangesFromSequence` (`EventStoreChanges.ts:48-58`) derives
  `changes` from `subscribeToLatestSequence`, so fixing the latter in Postgres
  and SQLite fixes `changes` there too. (The memory store no longer uses this
  derivation — it has its own implementation.)
- The mobile app is unaffected either way: it runs on the KV store, whose
  `changes` is already eager.

**So the priority is Postgres.** A missed event there means a projection silently
diverges from the event log, which is the failure mode this architecture exists
to prevent. The memory store matters mainly for tests; SQLite is currently
unused by the mobile app but should not be left inconsistent.

---

## 6. The `Scope` question — pick one and say why

The dequeue must be acquired *before* the effect returns and released when the
*stream* ends. Those are different lifetimes, and that mismatch is the real
design decision.

**Option A — acquire in the effect, release via `Stream.ensuring`.**
What `Memory:495-530` already does. No signature change, no caller changes.
Flaw: if the caller obtains the stream and never runs it, the dequeue is never
shut down and leaks a pubsub subscriber that accumulates messages forever. In an
unbounded pubsub that is an unbounded memory leak. Acceptable only because every
current caller does run the stream.

**Option B — put `Scope` in the signature.**
```ts
readonly subscribe: (…) => Effect.Effect<{…}, PersistedStorageError, Scope.Scope>
```
Then use the already-scoped primitives (`PubSub.subscribe`,
`TPubSub.subscribeScoped`) and let the caller's scope own the dequeue.
Correct by construction and leak-free whether or not the stream is consumed.
Cost: the interface in `GraphEventStoreClient.ts:356-372`, three
implementations, the `EventStoreReader` projection in each store's layer
factory, and every call site — `RelationalProjector` (×4) and
`projectors-runner`. Those callers are already inside scoped effects, so in
practice this is mostly a type-level change.

**Recommendation: Option B for `subscribe`, and consider retrofitting
`subscribeToLatestSequence` to match.** The consumer set is small and known, the
callers are already scoped, and Option A's leak is exactly the kind of thing
that will not show up in tests and will show up in a long-running projector.

If you choose Option A for expedience, say so in a comment at each site and note
the leak condition explicitly — do not leave it implied.

---

## 7. Effect primitives you will want

Verify each against the installed version before use.

- `PubSub.subscribe(pubsub)` → `Effect<Dequeue<A>, never, Scope>`. **This is the
  eager primitive.** `Stream.fromPubSub` is essentially this wrapped in
  `unwrapScoped`, which is precisely what defers the attach.
- `TPubSub.subscribe(pubsub)` → `STM<TDequeue<A>>`; commit it with `STM.commit`.
- `TPubSub.subscribeScoped(pubsub)` → `Effect<TDequeue<A>, never, Scope>` — the
  STM equivalent of the above, used by the memory store's `changes`.
- `Stream.fromQueue(dequeue)` / `Stream.fromTQueue(tdequeue)` — build the live
  stream from an already-attached dequeue.
- `Queue.shutdown` / `TQueue.shutdown` — release.
- `Stream.ensuring(finalizer)` — Option A's release hook.
- `Stream.unwrapScoped` — if you want the stream itself to own the scope.
- `Effect.acquireRelease` — if you prefer an explicit resource pair.

---

## 8. Testing

Existing coverage lives at `packages/graph-eventstore/src/test/` —
`MemoryGraphEventStore.test.ts:282` and `KVGraphEventStore.test.ts:680` both
exercise `subscribe`. Neither currently tests the seam.

The test that proves this fix, and which must fail before it:

1. Append events 1–10.
2. Call `subscribe(0, filters)` and **do not pull the stream yet**.
3. Append events 11–15 *before* the first pull.
4. Now drain the stream.
5. Assert: events 1–15 each appear **exactly once**, in order.

Step 3 is the window; step 5 catches both failure modes — the current
drop (11–15 missing) and the naive fix's duplication (1–10 twice).

Add the mirror test for `subscribeToLatestSequence`, asserting no sequence number
is skipped (duplicates are permitted there by design — assert monotonic
non-decreasing coverage rather than uniqueness).

Run against the memory store for speed and against Postgres for truth; the
Postgres path has the batching interaction described in §4 and is the one that
matters in production.

---

## 9. Acceptance criteria

- [ ] `subscribe` attaches before returning in memory, Postgres and SQLite.
- [ ] The live filter derives from the history page's max sequence, not from
      `fromSequence`.
- [ ] No event is delivered twice across the seam; none is dropped.
- [ ] Postgres's `groupedWithin` batching filters *before* grouping.
- [ ] `subscribeToLatestSequence` attaches before returning in Postgres and
      SQLite (memory already does).
- [ ] The dequeue is released on stream termination — and, if Option B, on scope
      close regardless of whether the stream ran.
- [ ] The deferral NOTE at `Memory:433-441` is removed, since it describes a
      decision that no longer holds.
- [ ] The seam test in §8 exists and fails against the current code.
- [ ] KV is untouched.
