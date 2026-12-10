> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-26-subscription-conflation-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Subscription conflation in the event store — design note

**Date:** 2026-09-26
**Status:** proposed — deferred follow-up, not built

deferred follow-up (do after the Field Ops attention projector,
and only if rebuild cost warrants it)
**Package:** `packages/graph-eventstore`

## Problem

High-frequency, state-like events — `UserLocationCaptured` above all — are
consumed by projectors that only need the *latest value per key* (latest
position per FR). Every subscriber still reads, decodes and hands over every
event. Live volume is small (~100 pings/min for 50 FRs); **replay** is not
(~1.8M pings/month re-read on every rebuild of every position consumer:
`location_history`, the Field Ops attention projector, future ones).

The first mitigation lives in the consumer: a `FreeRelationalProjector` can
conflate its own stream (`groupedWithin` + latest-per-key + commit the
chunk's last seq). That saves writes but not reads/decoding. This note
designs moving conflation into `subscribe`, so the database returns only the
surviving rows.

## Existing ground

- `GraphEventStoreClientPostgres.subscribe`: the live path already batches
  LISTEN notifications (`Stream.groupedWithin(100, 200ms)`) and fetches each
  batch as one `SELECT … WHERE sequence_number BETWEEN min AND max`. The
  backlog path pages by sequence. Both are single-query-per-range, so a
  conflating variant is a query swap, not a new pipeline.
- Projector checkpoints are a single high-water sequence number. The
  gap-filler (`RelationalProjector.ts`, `runGapFiller`) advances it only over
  tags the projector **ignores**.

## Design

### 1. Declaration — on the event, opt-in per subscription

Registry-level declaration (next to the schema, so every store agrees):

```ts
.add("UserLocationCaptured", {
  …,
  conflate: { key: ["backlinks", "userLogin"], bucket: Duration.seconds(30) },
})
```

Subscribers opt in: `subscribe(fromSeq, filters, { conflate: true })`.
Non-conflatable tags pass through untouched and in sequence order.

### 2. Deterministic buckets — by `occurred_at`, not by batch

"Latest per live batch" depends on arrival timing, so a rebuild would pick
different samples than live did. Bucket instead by
`(key, floor(occurred_at / bucket))` and keep the row with the greatest
`(occurred_at, sequence_number)` per bucket. Same input set ⇒ same samples,
live or replay.

Postgres shape (per fetched range; conflatable tags only, UNION ALL the rest):

```sql
SELECT … FROM (
  SELECT e.*, ROW_NUMBER() OVER (
    PARTITION BY <key expr>, floor(extract(epoch FROM occurred_at) / <bucket>)
    ORDER BY occurred_at DESC, sequence_number DESC) AS rn
  FROM events e
  WHERE sequence_number BETWEEN $min AND $max AND tag = ANY($conflatable)
) s WHERE rn = 1
```

Caveat: a bucket can straddle two ranges (live batches, backlog pages), so
the conflation is per-range and a bucket may emit twice. That is harmless for
latest-value folds but means "at most one per bucket" is not a guarantee —
document it as "at most one per (bucket, range)".

### 3. Watermark — the stream must say how far it consumed

With dropped rows, the last *emitted* event can be behind the last *consumed*
sequence. The checkpoint would stall behind head, the gap-filler would not
cover it (it subscribes to ignored tags only), lag would never reach zero,
and "act only when caught up" logic would never fire.

Change the element type to carry progress:

```ts
type SubscriptionItem<E> =
  | { _tag: "Event"; event: E }
  | { _tag: "Watermark"; throughSequence: number }
```

emitted as one `Watermark` after each range. `commitCheckpoint` accepts a
watermark; `RelationalProjector` (non-free) commits it automatically. Keep
the current plain-event stream as the default to avoid a breaking change;
the tagged stream only when `conflate` is requested.

### 4. Out-of-order arrival

Offline-first phones sync pings hours late. Late rows land in *old* buckets
and are emitted when they arrive. Consumers must still fold by greatest
`occurred_at`, never by arrival — the store does not (and cannot) suppress a
late row whose bucket already emitted in an earlier range.

### 5. Store parity

- Memory / KV stores (mobile): no sequence numbers in KV. Either implement
  the same bucketing over the query result, or fail fast on `conflate: true`.
  Mobile has no subscriber that needs it — failing fast is acceptable.
- SQLite: same query shape as Postgres.

## Consumers to migrate

- `location_history` (pg_trickle — separate question: its silver reads all
  pings by construction; conflation there would be an ST query change, not
  this API).
- Field Ops attention projector: drop its in-projector conflation, opt in.

## Open questions

- Bucket size per consumer vs per event (registry fixes one; a per-subscribe
  override may be needed — attention wants 30 s, a trail renderer wants all).
- Whether watermarks should be emitted on every range or only when the last
  emitted seq < range max (cheaper, same semantics).
- Metrics: count dropped rows per subscription for observability.
