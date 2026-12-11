# Storage classes

**Date:** 2026-12-11. **Status:** research and proposal. Nothing here is decided or built. Milestone: later, on
evidence (`../decisions/2026-12-review-round-1.md` item 3); todo SC01 (the batched replicated insert) is the
exception and lands with sync in 0.2.

> **Revised after review round 1 (2026-12-11).** (1) The two narrowings are **derived, not declared**: a
> *terminal* tag is one nothing backlinks, read from the registry; a *free* tag is one no command pins, read from
> the command footprints (P03). A class *requires* them and `seal()` refuses a class on a tag that lacks them;
> nothing else is declared. The words `traits`, `leaf: true` and `contexts: "never"` below are kept only where
> they describe that requirement. (2) There is no group (domain) default: the domain is never read at run time. A
> shared class is a plain value spread into each `.add`, or a per-store override. (3) The class's wire unit is a
> **columnar batch**; "frame" now means a feed-protocol message. (4) Todo ids are `SC00`–`SC11`; the consolidated
> plan ([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)) governs ids, order and
> dependencies. (5) Retention words are `retain` for stores and `device: { retain }` for devices. (6) A class
> clusters by a backlink named `clusterBy` (was `anchor`).

**Question.** RouteLab stores every GPS fix as a `UserLocationCaptured` event in the same table, with the same
indexes, hashing and sync pipe as "assignment started". Is that right, and how can the library let one tag be
stored, indexed, encoded and synchronised differently from another while staying one event model?

**Reading guide.** Section 1 is the answer in one page. Section 2 holds the measurements, section 3 compares the
alternatives, sections 4 and 5 are the design, section 6 the todos, section 7 the recommendation and what would
change it. Paths starting `packages/graph-eventstore/` are in this repository; paths starting `routelab:` are in
the private RouteLab monorepo the library came from. Platform facts are marked **(verified)** when a
documentation page was read on 2026-12-11, and **(unverified)** when they are from memory.

---

## 1. Summary

1. **The model is right; the physical form is wasteful; one write path is a defect today.** A ping is correctly
   an event: a leaf with one backlink, content-addressed, appended and synced like everything else. But a ping
   that carries about 10 bytes of information occupies **873 bytes in the events table** (539 of row, 334 of
   indexes), plus **639 bytes in the read model** RouteLab keeps beside it, and writes about 2.3 KB of
   write-ahead log. The sync hub persists each ping **in its own transaction under the store's global append
   lock**: 340 to 480 pings a second on the test machine, against 24,000 to 32,000 a second when the same rows
   go in 500 to a transaction. At RouteLab's volume (1.8 M pings a month, 0.7 a second) none of this hurts yet.
   At 10 times it is a size and restore problem (about 330 GB a year); at 100 times the append lock saturates.
2. **Keep pings in the event store.** Moving observations to a time-series or columnar store (alternative c)
   would be cheaper per byte and is what most teams would build, but it breaks the six things that make the
   system one system: one append, one identity, one lineage query, one feed, one sync pipe, one conformance
   suite. Measured against a storage class inside the store, it buys nothing the class cannot reach.
3. **The saving comes from the encoding, not from a separate table.** Giving pings their own partitioned table
   with the same columns saves 5% (832 bytes a ping). A compact leaf layout (binary id, the parent as a 4-byte
   reference, no stored ancestor closure, payload in typed columns) is **188 bytes a ping, indexes included**,
   answers "one researcher, one hour" in 0.6 ms (the events table: 95 ms and growing with history; the read
   model: 0.7 ms), and ingests 55,000 pings a second in batches. Its cold form (the wire codec) is about
   **11 bytes a ping**.
4. **A storage class is a declared physical policy for a tag, interpreted by each store as far as it can.** One
   invariant: a class may change where bytes live, how they are indexed and how they travel; it never changes
   what any API returns. A store that does not know a class stores the tag the default way, so the memory store
   is the reference and every class is opt-in. Two narrowings are allowed, both **required by the class
   and derived** from the registry and the command footprints, never declared: terminal (nothing may backlink the
   tag) and free (no command reads or pins it); `seal()` refuses a class whose requirement does not hold.
5. **One layout, three uses.** A columnar layout derived from the tag's schema (the 2026-09-13 batch codec,
   generalised) is the columnar batch for sync, the typed-column row for a SQL store, and the segment format for an
   archive tier. Ids are never stored redundantly where they can be recomputed, and never sent.
6. **Build order.** First the hub's batched insert (no class needed, 50 to 100 times the ingest rate). Then the
   contract decision, the layout derivation, the traits, the driver port in the Postgres store, the `series`
   class, columnar batches, the phone drivers. The archive tier waits for evidence.

---

## 2. Is the current storage of location data right?

### 2.1 What a ping is today

```ts
// routelab:packages/events/src/events.ts:4590-4600
.add("UserLocationCaptured", {
  group: "DataCollection",
  payload: S.Struct({ gps: GpsReadingSchema }),   // coordinates, accuracy, altitude?, heading?, speed? (:405-411)
  backlinks: { userLogin: ["UserLoggedInOnDevice", "UserLoggedInOnUnknownDevice"] },
})
```

- **Lineage:** ping → login → `UserAccountCreated`. The ancestor closure of a ping is two ids. Nothing
  backlinks a ping, and no command reads one (`routelab:packages/commands/src` never mentions the tag).
- **Capture:** 10 s / 10 m while surveying, 30 s while commuting
  (`routelab:apps/observer/core/location/background-tracking-atom.ts:57-58`). The background task appends one
  chain of N pings per operating-system batch straight into the phone's key-value store
  (`routelab:apps/observer/core/location/service.ts:160-177`, `event-builder.ts:45-62`).
- **Phone retention:** hand-written application rules delete synced fixes older than 14 days in batches of 250
  (`routelab:apps/observer/core/store-pruning/rules.ts:8-15`, `job.ts`).
- **Sync:** pings have their own replication stream with a 15-minute standing window
  (`routelab:apps/observer/core/replication/streams.ts:343-360`); they travel as JSON through `SubmitBatch`.
- **Hub:** `persistChain` loops over a chain's events and calls `insertReplicatedEvent` once per event
  (`packages/graph-eventstore/src/SyncServer.ts:355-373`). Each call is its own transaction: take the global
  advisory lock, read the parents' closures, insert one row
  (`packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts:1730-1833`, lock at `:1736`). A per-row
  trigger sends one `NOTIFY` per event (`:642-664`).
- **Reads:** nothing reads pings from the events table except the projector feed. `LocatedPingsProjector`
  copies every ping into `located_pings.pings` with two more indexes
  (`routelab:packages/projections/src/LocatedPingsProjector.ts:434-457`), and every query (by researcher and
  time, by time across a project, the one spatial check, the trace line per survey) runs on that copy
  (`routelab:packages/projections/src/location-history-views.ts`). RouteLab's own comments record a 3.2 to
  3.5 s read for the latest fix per researcher and call the ping count "the database's largest physical read"
  (`location-history-views.ts:116-117`, `platform-stats-views.ts:28-31`).

So today a ping is stored twice (source and read model), and the queries a ping gets (by time, by user, by
space) are served only by the second copy.

### 2.2 Method

A throwaway PostgreSQL 18.6 container (the `postgis/postgis:18-3.6` image already on the machine,
`shared_buffers` 2 GB, on an encrypted NVMe laptop disk; removed afterwards). Scripts were kept outside the
repositories; in outline:

- **Table A, as today:** the exact DDL and index set the store creates (`GraphEventStoreClientPostgres.ts`
  `:573-583` table, `:587` and `:591` `idx_tag` and `idx_synced_at`, `:787` sequence index, `:863` the
  `(tag, ancestor)` GIN, `:963` `(tag, sequence_number)`, `:642-664` the notify trigger).
- **Data:** 50 accounts and logins, 60,000 other events (3%, eight ancestors each), then 2,000,000 synthetic
  pings (one month at RouteLab's rate: 50 researchers, 10 s apart, 5 hours a day), inserted in time order with
  ids of the real length (56 characters) and the real payload and closure shape. Rows were generated in SQL,
  not appended through the library, so library CPU is not in these numbers.
- **Ingest:** `pgbench` scripts reproducing the statements of `insertReplicatedEvent` (lock, parent read,
  insert, commit), one ping per transaction and 500 per transaction.
- **Alternatives:** the same 2 M pings copied into three candidate layouts (section 2.5) and into the read
  model's table.
- **Wire:** a Python script encoding a synthetic one-hour trace as today's JSON, compressed JSON, and the
  delta-varint columns of the 2026-09-13 codec design. Hashing: `@noble/hashes` SHA-256 over a ping's canonical
  preimage in Node 24.

Limits: one machine, synthetic data, warm cache, no concurrent readers. Sizes are reliable; rates are relative,
not absolute.

### 2.3 The cost of one ping today

| What | Bytes per ping | Note |
|---|---|---|
| **Events table, total** | **873** | 1,715 MB for 2.06 M events |
| Heap row | 539 | id 57, payload 186, backlinks 78, `flat_ids` 125, tag 21, three timestamps, sequence, header |
| Primary key (id, text) | 113 | the largest index; random insert position |
| `(tag, sequence_number)` | 89 | |
| `idx_synced_at` | 39 | no query uses it (rebuild todo T06 drops it) |
| `sequence_number` | 22 | |
| `(tag, ancestor)` GIN | 7 | two keys per ping; posting lists compress well |
| `idx_tag` | 7 | covered by `(tag, sequence_number)` (T06 drops it) |
| **Read model `located_pings.pings`** | **639** | heap 248; primary key 113; two `(owner, time)` indexes 278 |
| **Total on disk** | **1,512** | before `survey_readings`, traces and other projections |
| Write-ahead log, events table | 1,280 to 1,400 | steady state; 4,500 to 6,800 just after a checkpoint (full-page images of random primary-key pages) |
| Write-ahead log, read model | 1,015 | |
| Wire, JSON as sent today | 452 | 63 gzipped: the 56-character ids do not compress |
| Canonical hash preimage | 257 | SHA-256 in 2.5 µs (400,000 a second in Node); not a cost |
| Information content | about 10 | delta-encoded columns, section 2.6 |

The earlier estimate of "about 2.8 KB including indexes" (derived from 10 GB in two months,
`deployment-design-space.md`, the RouteLab facts table)
is consistent: 1.5 KB measured for the two largest tables, the rest in further projections and dead space.

Two side findings:

- **The lineage index is not the problem.** The 2026-11 change to a `(tag, ancestor)` GIN made it 7 bytes a
  ping. The id index and the heap row are the bulk.
- **The sync side table costs pings nothing on the hub.** `_sync_status` rows are written only by a local
  `append` (`GraphEventStoreClientPostgres.ts:2901-2908`), not by `insertReplicatedEvent` (`:1816-1828`).

### 2.4 Ingest

| Path | Pings a second | WAL per ping |
|---|---|---|
| Today: one transaction per ping, durable commit | 340 to 480 | 1.3 KB (up to 6.8 KB after a checkpoint) |
| Same, four clients | 310 | the append lock serialises them |
| Same, without waiting for the disk (`synchronous_commit = off`) | 6,200 | |
| Table A, 500 pings in one transaction | 24,000 to 32,000 | 1.3 to 2.0 KB |
| Compact class table (B3 below), 500 in one transaction | 55,000 | 320 bytes |
| Compact class table, one per transaction | 725 | 360 bytes |

The per-ping path is bound by one disk flush per event, and the lock is held across the flush, so **every other
append in the system waits behind each ping's commit**. A phone returning from four hours offline brings up to
1,440 pings (`routelab:apps/observer/core/store-pruning/job.ts:22-23`): three to four seconds of append-lock
time, interleaved with commands. This is independent of storage classes and is the first todo (SC01).

### 2.5 Three layouts inside the store

| Layout | What changes | Heap | Indexes | **Bytes per ping** |
|---|---|---|---|---|
| **A. Today** | | 539 | 334 | **873** |
| **B1. Own table, same columns** | per-tag table, monthly partitions on `occurred_at`; no GIN; btree on `(backlinks->>'userLogin', occurred_at)`, on `sequence_number`; primary key `(id, occurred_at)` | 512 | 320 | **832** |
| **B2. Leaf layout** | id as 32 raw bytes; the one parent as a column; **no stored closure** (it is the parent's closure plus the parent); payload still JSONB; btree `(parent, occurred_at)`, hash index on id, BRIN on sequence and on time | 327 | 161 | **488** |
| **B3. Leaf layout, typed** | B2, with the parent as a 4-byte reference into a small dictionary table and the payload as integer columns on the quantisation grid (microdegrees, tenths) | 117 | 71 | **188** |

B1 is the tiered-storage note's option F (partition by tag group,
`packages/graph-eventstore/docs/history/2026-10-28-tiered-event-storage.md` §3) plus a useful index. It buys
partition pruning and detachable months, and almost no space. The space is in the encoding: text ids (57 →
33 bytes, and 113 → 38 for the index as a hash), the stored closure and backlinks (203 → 4 bytes), the JSON
payload (186 → 16 bytes).

Queries, 2 M pings, warm cache, second run:

| Query | A (events table) | B3 (class table) | Read model |
|---|---|---|---|
| One researcher, one hour (lineage and window), 360 rows | 95 ms: the GIN returns all 40,000 to 60,000 of the researcher's pings, then filters by time; **grows with the researcher's history** | 0.6 ms | 0.7 ms |
| Everyone, one hour, 18,000 rows | 188 ms: no index on time, a parallel scan of the table; **grows with the table** | 2.3 ms (BRIN on time) | 3.0 ms |
| Feed page: 5,000 events after a position | 1.0 ms | 2.0 ms (BRIN on sequence) | |
| One event by id | 0.02 ms | 0.03 ms (hash index, twelve partitions probed) | |
| Count one researcher's pings | 70 ms | 3.0 ms (index only) | |
| Scan every ping (a projector rebuild) | 188 ms | 68 ms | |

The class table answers the read model's queries at the read model's speed. That is the second saving: for a tag
whose read model is a located copy of the event, the class table (through a view that joins the login to its
account) can *be* the read model, and the 639-byte copy goes away.

### 2.6 Wire and cold encoding

A 360-ping trace (one hour at 10 s, a vehicle with stops), per ping:

| Encoding | Bytes per ping |
|---|---|
| JSON as sent today (id, tag, payload, backlinks, `occurredAt`, closure) | 452 |
| The same, gzip or zstd | 63 |
| Delta-varint columns, ids not sent (the 2026-09-13 codec), batch of 360 or 500 | 10.6 |
| The same, batch of 50 / of 10 | 12.1 / 19.2 |
| The same with zstd over the columns | 9.0 |
| The same with 32-byte ids kept | 42.6 |

The ids are the incompressible part. Because an id is a function of the content, a batch (or a cold segment)
that reproduces the content bit for bit never needs to carry them. This matches the codec design's estimate of
9 to 10 bytes (`routelab:docs/plans/2026-09-13-location-batch-codec-design.md`, "Encoding sketch"). One
prerequisite is not in place: the quantisation helpers exist (`routelab:packages/events/src/events.ts:413-433`)
but are not applied at capture (only `quantize.test.ts` calls them), so today's pings are off-grid floats and
would take the codec's float fallback.

### 2.7 At RouteLab's volume, 10 times, 100 times

Per year, 21.6 M pings at 1× (1.8 M a month).

| | 1× (50 researchers) | 10× | 100× |
|---|---|---|---|
| Pings a second, mean (field hours are about 4× the mean) | 0.7 | 7 | 70 |
| **A + read model**, 1,512 bytes | 33 GB a year | 330 GB | 3.3 TB |
| A alone, 873 bytes | 19 GB | 190 GB | 1.9 TB |
| B3 alone (also serving the reads), 188 bytes | 4.1 GB | 41 GB | 410 GB |
| B3 for 90 days hot, the rest as segments at 11 bytes | 1.2 GB | 12 GB | 120 GB |
| WAL written, A + read model, 2.3 KB a ping | 50 GB a year | 500 GB | 5 TB |
| Share of the serial append path used, today's per-ping commit (about 400 a second) | 0.2% | 2% mean, 7% in field hours, bursts on reconnect | 18% mean, **70% in field hours: close to saturation, before any burst** |
| The same with a batched insert (about 25,000 a second) | nil | nil | under 1% |
| "One researcher, one hour" on A | 0.1 s after a month, about 1 s after a year | the same per researcher | the same |
| "Everyone, one hour" on A | 2 s after a year | 20 s | minutes |

Storage money is not the argument (about $0.12 a GB-month on RDS gp3 and $0.023 on S3 **(unverified)**: 33 GB
is a few dollars). The costs that arrive first are the ones RouteLab already met: restore time and WAL bursts
(the 39 GB production restore wrote 8 GB of WAL per five minutes,
`packages/graph-eventstore/docs/history/2026-10-28-tiered-event-storage.md` "Why now"), vacuum and backup size,
and the lock.

### 2.8 Verdict

| Aspect | Right today? |
|---|---|
| Pings are events, leaves with one backlink, content-addressed | **Yes.** Keep the name and the shape |
| One append API, one sync pipe | **Yes** |
| One transaction and one lock acquisition per replicated event | **No**, at any scale. Fix now (SC01) |
| 873-byte rows with a stored closure, text ids and four general indexes, for a tag nothing links to | Tolerable at 1×; wrong from about 10× |
| No access path by time, by owner and time, or by space on the source; a full second copy to get them | Works; doubles the cost; the copy's own reads are already slow in production |
| JSON on the wire, 452 bytes, ids included | Tolerable at 1× on Wi-Fi; wasteful on mobile data |
| Hashing, the lineage index, the sync side table | **Fine.** Not costs |
| Retention on the phone as application code | Works; it is storage policy living in the wrong layer |

---

## 3. The alternatives, compared

- **(a) As today.**
- **(b) A storage class inside the store:** a per-tag physical layout (own table or key prefix, partitioning,
  chosen indexes, compact encoding), same append, ids, hashing and lineage semantics.
- **(c) Observations outside the event store:** pings in a time-series or columnar store (TimescaleDB,
  ClickHouse, Parquet on object storage), with `LocationCaptureStarted`/`Ended` episode events in the store
  pointing at them.
- **(d) Hybrid:** hot in a storage class, sealed windows archived as content-addressed segments in the layout
  codec, still addressable by id (the tiered note's option G on top of b).
- **(e) Coarser events:** one event per flush or per minute holding an array of fixes. Named here because it
  needs no library work.

### 3.1 What each does to the unified model

| Property | (a) today | (b) class in store | (c) outside | (d) class + archive | (e) batch events |
|---|---|---|---|---|---|
| **Content addressing** | holds | holds: the class must reproduce the canonical payload bit for bit (round-trip law, 4.3) | can hold if the external store keeps canonical content; in practice lost (floats re-rounded, no ids) | holds: a segment's key is the hash of its event ids | holds, but the id is of a batch; a re-flush with different boundaries is a different event, so duplicates unless boundaries are deterministic |
| **`getById`** | index probe | index probe in the class table; a filter with no tag probes each class | not possible through the store | hot as (b); cold through a per-segment id filter, slower | per batch only |
| **Lineage (`tracesTo`)** | GIN over a stored closure | same answers; the closure is derived through the parent, and the compiler rewrites the probe (4.6) | lost: a second query language | as (b); cold segments pruned by an ancestor summary | holds per batch |
| **Command contexts** | possible, never used for pings | required by the class, derived from the footprints: a command that pins the tag fails `seal()`; without the class, as today | impossible | never cold (contexts read recent positions) | possible |
| **Sync convergence** | holds | holds: same ids, so same convergence | a second pipe on the phone: its own queue, retry, dedupe and auth. This is the parallel subsystem | holds; segments double as bulk catch-up units | holds |
| **Projector feed order** | one sequence | one sequence shared by the class tables, same commit lock; the feed merges by position | projectors need a second source and a second checkpoint; replay across both is unordered | hot as (b); replays stream cold segments first | one sequence |
| **Contract rule 1** (missing parent refused) | holds | holds: checked once per parent per batch | not applicable; the episode reference can dangle | holds | holds |
| **Rule 2** (opaque positions) | holds | holds; makes a later per-class lane possible | no positions | holds; a segment records its position range | holds |
| **Rule 3** (explicit filter combinators) | holds | holds: every leaf names a tag, so routing is static; the reference matcher stays the oracle | not applicable | holds | holds |
| **Rule 4** (decode through the registry, upcasts) | holds | holds: a layout is tied to a payload revision and recorded per partition (4.8) | lost: schema evolution is the other store's | holds | holds |
| **Atomic chains** (a ping and a survey event in one chain) | holds | holds: class tables are in the same transactional store | lost | holds (appends are always hot) | holds |
| **Portability** (memory, phone KV, SQLite, Postgres, Durable Objects) | all | all: a store without the driver uses the default layout | Postgres or cloud only; the phone and tests have nothing | archive is an optional port; absent on phones and in tests | all |
| **One conformance suite** | yes | yes, run once per class as well (4.4) | no | yes | yes |

Rule numbers refer to `docs/decisions/2026-12-contract-rules.md`.

### 3.2 Cost and speed

| | (a) | (b) | (c) | (d) | (e), 30 fixes a batch |
|---|---|---|---|---|---|
| Bytes per ping, source of truth | 873 | 188 (typed) to 488 (JSON payload) | 10 to 30 (columnar, compressed; estimate) | 188 hot, about 11 cold | about 120 (estimate: one default row plus a 30-element JSON array, divided by 30) |
| Read model copy still needed | yes, 639 | no, for by-owner-and-time and by-time reads | no | no, for hot ranges | yes |
| Ingest ceiling (measured here for a, b; estimate for c) | 400/s per event; 25,000/s batched | 55,000/s batched | higher still: append-only files | as (b) | as (a), counted in batches |
| Owner and window | 95 ms and growing | 0.6 ms | milliseconds (estimate) | 0.6 ms hot; one or two range reads cold | read model only |
| Analytics over all pings | poor | adequate (68 ms per 2 M row scan) | best | adequate hot; segments or a Parquet projection cold | poor |
| New moving parts | none | a driver port and a router in each SQL store | a second store, API, client module, auth path, backup, schema | (b) plus an archive port, an archiver and a catalog | none |
| Library work | none | large, once, reusable for every heavy tag | none in the library; all in every application | (b) plus a medium piece | none |

### 3.3 Does location data belong in the event store at all?

The honest case against: pings are sensor samples, not decisions; nothing links to them; no command reads them;
they are 97% of the volume and almost none of the meaning; every mainstream stack would route them to a
time-series table or object storage.

The case for, tested against RouteLab's code:

1. **The phone needs exactly what the event pipe already is.** A fix captured offline must survive a crash, be
   sent once, be retried safely and be deduplicated. RouteLab built a separate queue for this, found it was a
   second pipe with its own failure modes, and deleted it for a direct append
   (`routelab:apps/observer/core/location/service.ts:4-16`). Alternative (c) rebuilds that queue.
2. **Pings are evidence for acts.** A survey's trace, a route's geometry and a geofence check are derived from
   them. `LocatedPingsProjector` is at version 3 and binds pings to survey windows by time; each rewrite was a
   replay from the source events. With (c) the replay crosses two systems with no common order.
3. **One identity and one authority path.** Who may read a researcher's trail is decided the same way as for any
   event of that researcher. (c) needs a second authorisation model for the most sensitive data in the system.
4. **Every number that makes (c) attractive is reachable by (b) and (d):** 188 bytes hot, 11 cold, millisecond
   reads by owner and time, 55,000 a second.

What (c) keeps over (b): a real columnar engine for scans over billions of rows, and zero library work. The
first is answered by a Parquet *projection* when analytics needs it (the tiered note's option E: rebuildable,
disposable, not the source of truth). The second is real and is the reason the todos start with the pieces that
pay off alone.

**Conclusion: unify, with (b) growing into (d).** Location data belongs in the event store as long as the store
can give a tag a physical form that fits it. (e) stays the fallback if classes are never built: it is cheap,
but it gives up "this user was here at this time" as an addressable fact and makes live tracking wait for a
batch to close. That is not a strong enough reason to change the event's name or grain.

---

## 4. Storage classes as a library concept

### 4.1 The idea

```
              registry (shared by every peer)                     each store
  ┌───────────────────────────────────────────────┐    ┌────────────────────────────────┐
  │ tag ─ payload schema ─ backlinks              │    │ driver for class "series"      │
  │     ─ traits   { leaf, contexts }  ← meaning  │    │   Postgres: partitioned table  │
  │     ─ storage  StorageClass.series({...})     │───▶│   SQLite:   clustered table    │
  │                  ↑ a description (pure data)  │    │   KV:       bucketed values    │
  └───────────────────────────────────────────────┘    │   memory:   (none → default)   │
                       │                               └────────────────────────────────┘
                       ▼
        Layout.derive(schema)  ──▶  columnar batch  ·  typed row  ·  archive segment
```

- A **trait** is part of what the tag means to the rest of the model. It narrows what other definitions may do
  with the tag, and is checked when the registry is sealed.
- A **storage class** is a description, in the registry, of how the tag would like to be stored, indexed, kept
  and sent. It is data, not code: the core package never imports a store.
- A **driver** is one store's implementation of one class. A store uses a driver if it has one for the class
  and the tag has the traits the class requires; otherwise it stores the tag the default way.
- A **layout** is derived from the payload schema and is shared by the wire, the row and the archive.

The precedent is already in the library: `localOnlyTags` is a per-tag store option whose leaf rule is checked
against the registry when the store layer is built
(`packages/graph-eventstore/src/LocalOnly.ts:7-30`). Storage classes generalise it and move the declaration
into the registry.

### 4.2 The invariant and the contract

**Invariant.** For every registry, every sequence of appends and every read, a store with storage classes
returns what the same store returns with every tag on the default class. A class changes cost, never answers.

What every store honours for every class:

| # | Rule |
|---|---|
| K1 | **Identity.** An event's id is the hash of its canonical content. A class stores content in any shape it likes but must return the canonical encoded payload bit for bit (the round-trip law, 4.3). |
| K2 | **Append.** Idempotent on id; a missing parent is refused with `MissingCausalParent` (contract rule 1; a copy follows rule 1′); the parent's tag is checked; a chain commits atomically whatever classes its events have. So a class's **append** commits in one transactional store; sealed windows may later move to an archive port with the same read contract (`ColdRangeUnavailable`, SC09). |
| K3 | **Reads.** `getById`, `queryStream`, `queryCount`, `subscribe` and the feed return the same events, decoded through the registry with upcasts (rule 4), parents before children, in position order. |
| K4 | **Filters.** Every leaf filter (tag, window, ids, payload predicate, `tracesTo`) works on every class (rule 3). A class may offer a faster access path; it may not refuse a filter. The reference matcher is the oracle. |
| K5 | **Positions.** One position space per store (rule 2), whose shape is decided in `queries.md` §4. A class never gets its own (4.11). |
| K6 | **Replication.** Any event of any class can be fetched, pushed and verified with the generic encoding. A class's wire format is an optional acceleration, negotiated per connection (section 5). |
| K7 | **Deletion and pruning** behave as for the default class. |
| K8 | **Ignorable.** A store with no driver for a class uses the default layout and logs it once. The memory store has no drivers. |

Two derived narrowings that a class may require (review round 1: derived, not declared):

- **Terminal.** No tag backlinks this one, read from the registry. A class that requires it is refused at
  `seal()` on a tag something backlinks, naming the offending tags (a type error, with a runtime check behind it;
  the type is one mapped type and a union, sketched in the tiered note §2.8). It lets a class derive the closure
  from the parents and drop the per-event closure and the id's place in any lineage index.
- **Free.** No command reads or pins this tag in its context, read from the command footprints (P03). A class
  that requires it is refused when the command registry is merged if a command pins the tag.
  It makes appends of the tag filter-free in the sense of the deployment note's F6 ("an append with no filters
  commutes with every other append",
  `deployment-design-space.md`), so a store may skip the
  conflict check, commit batches as a unit and later move the tag to its own lane.

Reading an archived range in an environment with no archive bound fails with a typed `ColdRangeUnavailable`,
never with a silently shorter answer.

### 4.3 What a class may decide

| Area | Choices | Needs |
|---|---|---|
| **Placement** | shared table (default), or own table / key prefix; partitioning by time window, optionally by anchor | |
| **Id form** | text (default) or raw digest; unique btree, or hash index plus an existence check under the append lock | |
| **Anchors** | which backlinks become columns; stored as ids or as references into a small per-store dictionary | |
| **Closure** | stored (default) or derived from the parents | `leaf` to be free; without it, descendants must expand it |
| **Payload** | document (JSON) or typed columns from the layout | fields on a declared grid, or a fallback column for rows that are not |
| **Access paths** | indexes over anchors, `occurredAt`, position, payload fields, a point field (spatial) | the store's index types; unsupported ones are skipped |
| **Consistency** | conflict check on (default) or off | `contexts: "never"` |
| **Retention** | hot window, then archive or (for local copies of synced events) delete | an archive port; `Prunable` |
| **Device retention** | how long a synced event stays on a device | terminal, so nothing local depends on it; never a negating event (`authorization.md` §4.4); only below the hub's backup-safe watermark (`operations.md` §1) |
| **Wire** | generic (default) or a columnar batch with a batch size | the layout |
| **Wake-up** | per event (default) or one per committed batch | |

**The round-trip law.** For a class that does not store the payload document, with `enc` and `dec` its row
codec and `canon` the canonical encoded payload:

```
dec(enc(canon)) ≡ canon   byte for byte, hence   hashEvent(tag, dec(enc(canon)), occurredAt, backlinks) = id
```

A row that would break the law (an off-grid float, a field the layout does not know) goes to the fallback
document column of the same table, flagged. The law is a property test per layout, and a store can verify it on
read at a sampling rate.

### 4.4 Declaring classes

On the tag, with a per-store override (no domain default: the domain is never read at run time):

```ts
import { EventRegistry, StorageClass, Index, Wire } from "graph-eventstore"

export const registry = EventRegistry.make()
  // ...
  .add("UserLocationCaptured", {
    domain: "DataCollection",                                           // a label only
    payload: S.Struct({ gps: GpsReadingSchema }),                       // fields carry their grid (5.2)
    backlinks: { userLogin: ["UserLoggedInOnDevice", "UserLoggedInOnUnknownDevice"] },
    // `series` requires a terminal, free tag; both are derived and checked at seal() and at command merge.
    storage: StorageClass.series({
      clusterBy: "userLogin",                 // rows cluster and index by this backlink
      time: "occurredAt",
      window: "month",                        // partition size where the store partitions
      payload: "columns",                     // typed columns from the layout; "document" keeps JSON
      indexes: [
        Index.anchorTime(),                   // this login's fixes in a window
        Index.time(),                         // everyone's fixes in a window
        Index.point("gps.coordinates"),       // within a box; skipped where the store has no spatial index
      ],
      retain: { hot: "90 days", then: "archive" },      // stores with an archive bound
      device: { retain: "14 days" },                     // devices: drop synced fixes older than this
      wire: Wire.columnar({ maxBatch: 500 }),
      wake: "batch",
    }),
  })
  .seal()
```

```ts
// A deployment may override or switch classes off without touching the registry:
PostgresEventStore.layer({
  registry,
  drivers: [SeriesPostgres],                                  // the classes this store implements
  storage: { UserLocationCaptured: { retain: { hot: "30 days", then: "archive" } } },
})
MemoryEventStore.layer({ registry })                          // ignores every class: the reference
```

Why the registry, when placement is a deployment matter: the terminal check needs the whole registry; the layout
and the columnar batch must be derivable by both ends of a connection from the same declaration; and one place
answers "how is this tag stored" for every runtime. What is truly local (window size, hot duration, whether the
driver is installed) is the override. A class declaration is not part of any event's content, so changing it
never changes an id and needs no event revision.

**Conformance.** The suite of todo T03 runs three times per store: with no classes; with every fixture tag on a
trivial "own table, same columns" class (this tests the router); and with each shipped class on the fixture tags
that qualify. The answers must be identical to the memory store's. A driver package exports
`runClassConformance(driver)` for third-party classes.

### 4.5 A second example: package scans

A shipping company. A scan backlinks the courier, the device and the package; there are hundreds of millions a
year; they are read by package (a short list), by courier and day, and by depot and hour.

```ts
.add("PackageScanned", {
  payload: S.Struct({
    depot: DepotCode,
    kind: S.Literals(["PICKUP", "IN", "OUT", "DELIVERY", "EXCEPTION"]),
    at: QuantizedPosition2D(5),
    note: S.optional(S.String),               // free text: not on a grid
  }),
  backlinks: { package: "PackageRegistered", courier: "CourierOnboarded", device: "ScannerEnrolled" },
  // terminal (derived: nothing backlinks it); not free: the class keeps its conflict check, since "deliver" checks the last scan was OUT
  storage: StorageClass.series({
    clusterBy: "package",
    time: "occurredAt",
    window: "week",
    payload: "document",                      // a free-text field: keep JSON
    indexes: [
      Index.anchorTime(),                     // a package's history
      Index.anchorTime("courier"),            // a courier's day
      Index.payload("depot", { then: "occurredAt" }),
    ],
    retain: { hot: "13 months", then: "archive" },
    wire: Wire.columnar({ maxBatch: 200, shared: ["courier", "device"] }),   // package varies per row
  }),
})
```

Differences from pings that the design has to carry: three anchors, of which one varies per row inside a batch
(the columnar batch hoists the constant ones and sends the varying one as a column of references); a payload that
is not fully on a grid (so the document form); and commands that do read the tag (so the conflict check stays
and the class may not use a lane). If the company later adds `ScanDisputed` with a backlink to a scan, `seal()`
fails and names the choice: drop `leaf` from `PackageScanned` (the class then keeps an id index suitable for
lineage and expands closures through scans) or model the dispute against the package.

A bank's `TransactionPosted` is the opposite case and shows the floor: reversals backlink it and every
withdrawal's context reads it, so neither trait applies. A class can still give it monthly partitions, an
`Index.anchorTime("account")` and an archive tier with exact ancestor summaries; it cannot drop the closure or
the conflict check.

### 4.6 Drivers, per store

```ts
// In a store package. Core knows only the description.
export interface StorageDriver<Store extends "postgres" | "sqlite" | "kv"> {
  readonly className: string
  readonly requires: ReadonlyArray<"leaf" | "contexts:never">
  /** Objects to create for this tag (tables, partitions, indexes), from the description and the layout. */
  readonly plan: (tag: TagDefinition, layout: Layout) => PhysicalPlan<Store>
  readonly insert: (rows: NonEmptyReadonlyArray<EncodedEvent>) => Effect<InsertResult, StorageError, Tx<Store>>
  readonly getById: (id: EventId) => Effect<Option<EncodedEvent>, StorageError, Tx<Store>>
  /** A faster way to answer this leaf filter, or none: the router then scans through `read`. */
  readonly accessPath: (leaf: LeafFilter) => Option<AccessPath<Store>>
  readonly read: (range: PositionRange, leaf: Option<LeafFilter>) => Stream<EncodedEvent, StorageError, Tx<Store>>
  readonly delete: (ids: ReadonlyArray<EventId>) => Effect<void, StorageError, Tx<Store>>
  /** Periodic work: create partitions ahead, enforce retention, archive sealed windows. */
  readonly maintain?: (now: DateTime.Utc) => Effect<MaintenanceReport, StorageError, Tx<Store>>
}
```

| Store | `series` class | Notes |
|---|---|---|
| **Postgres** | A table per tag, range-partitioned on `occurred_at`; layout B3 of section 2.5; `sequence_number` drawn from the events table's sequence under the same append lock, so positions stay one total order; hash index on the raw id; btree `(anchor_ref, occurred_at)`; BRIN on sequence and time; a **default partition** for timestamps outside the created windows (`occurredAt` is set by the client and can be anything); partitions created ahead by `maintain` | A unique constraint on a partitioned table must include the partition key **(verified:** <https://www.postgresql.org/docs/current/ddl-partitioning.html>**)**, so id uniqueness is `(id, occurred_at)` or a hash index plus an existence check under the lock; both are sound because the id commits to `occurredAt`. Partitions detach individually, also concurrently **(verified, same page)**, which is the hand-over to the archive. BRIN suits columns that follow insertion order **(unverified;** the documentation page was not reachable**)**; measured here at 24 to 40 kB per 2 M rows |
| **SQLite, Durable Objects** | A `WITHOUT ROWID` table keyed `(anchor_ref, occurred_at, id)`, typed columns; a small index on position. No partitions: retention deletes a key range | Fits the Cloudflare wave's scope store (C06) and the normalised-ancestors option (C05): a leaf class adds no ancestor rows at all |
| **Key-value (phones)** | One value per `(anchor, hour)` bucket holding a columnar batch, appended to; one index entry per bucket instead of two keys and a closure per event | The port has `getAllKeys` but no ordered range scan (`packages/graph-eventstore/src/ListenableKeyValueStore.ts:21-29`), and the store keeps a per-event metadata index "dominated by flatIds" (`GraphEventStoreClientKV.ts:331`). Pending-sync state is per bucket. `device.retain` replaces RouteLab's hand-written pruning job. A design sketch: it has to be checked against the atomicity work of T31 |
| **Memory** | None | The reference for the invariant |

**The router.** In each SQL store, one small module sits between the store's API and its tables: it maps a tag
to its driver (or the default), splits an append's rows by driver inside the one transaction, sends `getById`
to the default table first and then to each class table, and hands each leaf filter to its tag's driver. The
feed and any multi-tag read merge the per-driver streams by position. This is the piece the tiered note feared
in its scrapped option B ("routing lives in the API's hot path"). It is acceptable here for three reasons that
did not hold then: routing is by tag and static (rule 3 makes every leaf name its tag), every table is in the
same database and transaction, and positions come from one sequence, so no query spans backends.

**Lineage through a derived closure.** For a leaf with anchors, "events of tag T that trace to X" is rewritten
per anchor key `k` with parent tags `P_k`:

```
anchor_k = X   OR   anchor_k IN (events of tags P_k that trace to X)
```

For pings under an account, the inner set is that account's logins: a handful of ids, then an index range scan
per login. The reference matcher still evaluates the plain definition on the full closure, and the differential
test of T23 runs per class.

### 4.7 Queries and the query registry

- **Today's filters.** The SQL filter compiler (T23) asks the driver for an access path for each leaf and falls
  back to the driver's scan. `explain(filter)` returns the chosen path per leaf, so a test can assert that a
  query a product depends on is not a scan.
- **The planned query registry** (the roadmap's W2; stage 2 after wave 5). A query built `fromEvents` names a
  tag and a shape: by anchor and window, by window, by box and window, latest per anchor. The class's declared
  indexes are the access paths the registry may plan with. Two additions: `Query.requireIndexed` fails at
  registration when no declared index serves the shape; and a class with typed columns can publish a stable
  SQL view of the tag, so a read model that is only "the event, located" becomes a view over the source instead
  of a projector and a copy (section 2.5).
- **Conflated subscriptions** (`packages/graph-eventstore/docs/history/2026-09-26-subscription-conflation-design.md`)
  are a delivery policy of the same per-tag kind. They can be declared beside `storage` and need nothing from
  the class.

### 4.8 Changing a tag's class, and changing a layout

A class never changes meaning, so a change is a physical move with no event revision:

1. A store meta table records, per tag, the class, the layout fingerprint and a state: `ACTIVE`, or
   `MOVING_FROM <previous>`.
2. New appends go to the new layout at once. Reads of the tag take the union of both places; an event is in
   exactly one, because step 3 moves it in one transaction.
3. A mover copies in id-idempotent batches **keeping each event's position**, deleting from the old place in
   the same transaction, so projector checkpoints and subscriptions stay valid.
4. When the old place is empty the state becomes `ACTIVE` and the old objects are dropped.

A payload revision (`revisePayload`) changes the layout. The fingerprint is recorded per partition (per bucket
in the key-value store): old partitions keep their layout and are upcast on read like any stored payload; new
partitions use the new one. Rewriting old partitions is optional and uses the same mover.

Losing a trait is the hard direction. A tag that stops being a leaf must leave any class that requires `leaf`
first; `seal()` says so. This is why the derivations (terminal and free tags, P03's footprint) land before the
classes.

### 4.9 Adding a class

1. `StorageClass.make({ name: "ledger", requires: [], options: S.Struct({...}) })` in the application or a
   package: a description constructor.
2. A `StorageDriver` for each store it should affect.
3. `runClassConformance(driver)` in that package's tests.
4. Pass the driver to the store layer. Stores without it keep the default (K8).

The library ships `default` and `series`. `series` covers pings, scans, sensor readings, audit trails and
similar tags: many small immutable rows, read by owner and time. A `partitioned` class (time partitions and
declared indexes over the default row; no traits) is the same driver with the compact options off, and is what
the bank example uses.

### 4.10 Prior art

| System | What it does | What this design takes or avoids |
|---|---|---|
| **Postgres table access methods and partitioning** | Access methods are pluggable **(verified:** <https://www.postgresql.org/docs/current/tableam.html>**)** and chosen per table (`CREATE TABLE … USING`, **unverified**); declarative partitions prune by the partition key and detach **(verified)** | The model: one SQL surface, per-table physical choice. Our router is the same idea one level up, per tag. We do not write an access method: an ordinary partitioned table reaches 188 bytes |
| **TimescaleDB** | Hypertables partition a Postgres table into chunks by time automatically **(verified:** <https://www.tigerdata.com/docs/use-timescale/latest/hypertables>**)**; a columnar form per chunk with `segmentby` and `orderby` **(unverified)** | `anchor` is `segmentby`, `time` is `orderby`. Not a dependency: the store must run where extensions cannot be installed |
| **ClickHouse MergeTree** | Per table: `ORDER BY` with a sparse primary index, `PARTITION BY`, `TTL` rules that delete or move parts to another disk or volume, a codec per column **(verified:** <https://clickhouse.com/docs/engines/table-engines/mergetree-family/mergetree>**)**, for example `CODEC(Delta, ZSTD)` **(verified:** <https://clickhouse.com/docs/sql-reference/statements/create/table>**)** | The closest declaration shape: order key, partition, TTL-to-tier and column codecs in one table definition. Our layout is the per-column codec list, derived from the schema instead of written by hand |
| **Kafka** | Per topic: `cleanup.policy` (delete, compact), `retention.ms`, tiered storage **(unverified;** the configuration page did not load**)** | Per-stream retention behind an unchanged API is the tiered note's model for (d). Compaction has no place here: events are never superseded in the log |
| **KurrentDB (EventStoreDB)** | Per-stream metadata `$maxAge`, `$maxCount`, `$tb`, `$cacheControl` **(verified:** <https://docs.kurrent.io/server/latest/features/streams.html>**)** | Evidence that event stores need per-stream physical policy. Theirs deletes; ours tiers, because an id may always be asked for |
| **Datomic** | A fixed set of covering indexes (EAVT, AEVT, AVET, VAET), with AVET per attribute by opt-in **(unverified)** | The opposite stance: every fact in every index. Our default class is that stance (id, sequence, tag, lineage); a class opts a tag out of the indexes it cannot use |
| **SlateDB and LSM tiering** | An embedded LSM engine whose files live in object storage **(verified:** <https://slatedb.io/>**)** | The archive tier is one LSM idea applied per tag: immutable sorted runs (segments) with a small catalog. A SlateDB-backed store would be a fifth store, not a class |

### 4.11 Later: a lane per class

A separate position sequence per class (the deployment note's topo-6, "a lane per write class") is **not** a
library concept (review round 1, finding A-12). Free tags need no authority at all (placement P14), and positions
are what `queries.md` §4 decides. What remains of the idea is a measurement: the append rate at which the shared
append lock becomes the bottleneck for free tags. SC11 is reduced to that measurement, cited by P14; the batched
insert already takes the lock from 400 to 25,000 or more pings a second, and RouteLab is at 0.7.

---

## 5. Sync with storage classes

### 5.1 Three encodings, one identity

| Level | What | When |
|---|---|---|
| **Generic** | One event as a record: tag, payload, backlinks, `occurredAt`, id. JSON today; a binary serialisation (ids as 34 raw bytes, not 56 characters) is the codec design's tier 1 | Always available. Every peer and every class speaks it (K6) |
| **Columnar batch** | A run of events of one tag with a class wire: header (tag, layout fingerprint, shared backlinks, count, digest), then columns. No ids | When both ends hold the same layout |
| **Segment** | A sealed window of one tag: columnar batches plus a footer (sorted id digests with offsets, offsets by anchor). Keyed by the hash of its event ids | Archive, and bulk catch-up of a new replica |

A columnar batch is the unit a class contributes; a segment is a container of columnar batches. Both hold the canonical content
and nothing else, so an event's id is the same whether it arrived alone as JSON, in a columnar batch or from a segment.

### 5.2 The layout

`Layout.derive(registry, tag)` walks the payload schema and the backlinks and returns a layout or a typed
refusal (as `deriveBatchLayout` in the 2026-09-13 design). It lists every field that takes part in the hash:

- tag → header;
- backlinks → header when constant across the run (pings: the login); a dictionary-coded column when they vary
  (a scan's package);
- `occurredAt` → epoch milliseconds, zigzag delta varint (clocks step backwards);
- payload → one column per field: fixed-point delta varint for numbers on a declared grid, a presence bitmap
  for optionals (two bits for a field that is both optional and nullable, since absent, `null` and a value hash
  differently; finding B-21), tuple expansion for positions, dictionary for literals; anything else makes the tag ineligible
  for `"columns"` and for the columnar wire, and it stays on the generic encoding.

The grid is declared in the schema (the quantising transform of the codec design: values are snapped at local
append, before hashing), which is what makes delta coding exact and the round-trip law hold. The layout's
**fingerprint** is a hash of the tag, the column descriptors, the scales, the payload revision and the codec
version.

### 5.3 Convergence

Content-addressed convergence rests on one thing: the receiver computes the id from what it decoded and gets
the id the sender computed. Three guards, in order of cost:

1. **Fingerprint.** A columnar batch whose fingerprint the receiver does not hold is refused before decoding; the sender
   falls back to the generic encoding for that run. Version skew costs compression, never correctness.
2. **Digest.** The columnar batch header carries the SHA-256 of the concatenated ids of its events, computed by the
   sender. The receiver recomputes every id from the decoded content and compares the digest: one mismatch
   refuses the columnar batch. This is stronger than the codec design's last-id check for the price of one hash over
   32·n bytes, and the same value is the segment key of the tiered note (§2.4), so one definition serves both.
3. **Parents.** The columnar batch's shared backlinks are checked once per columnar batch (existence and tag, rule 1), not once
   per event.

A refused columnar batch leaves its events pending on the sender; they retry as generic events. Nothing in the columnar batch
path can produce an event the generic path would not.

### 5.4 In the protocol

- **Negotiation.** The device learns which fingerprints the hub accepts from one cheap call per connection (or
  from the first refusal). No registry versioning scheme is needed: the fingerprint is the agreement.
- **Push.** Beside `SubmitBatch` (`packages/graph-eventstore/src/SyncRpc.ts:72`), the batch request's chain list
  gains a second member kind: a columnar batch, which stands for one chain of independent leaf events with the same
  shared backlinks. The device already builds exactly that chain
  (`routelab:apps/observer/core/location/event-builder.ts:45-62`). The pending-chain builder emits a columnar batch when
  a chain is homogeneous, its tag has a columnar wire and the hub holds the fingerprint. Columnar batches respect the
  existing budgets (`maxEventsPerBatch` 500, 4 MiB; `SyncClient.ts:289-294`, `SyncProtocol.ts:199`) and the
  scheduler's tiers unchanged.
- **Hub.** Decode, recompute ids, verify the digest, then one transaction: one lock acquisition, one parent
  read, one multi-row insert through the tag's driver, one wake-up. With the class table this was 55,000 pings
  a second; with the default table, 24,000 to 32,000.
- **Pull.** `FetchByFilter` may answer with columnar batches when the requester advertises fingerprints. Below the
  `RemoteSource` port (`packages/graph-eventstore/docs/history/2026-09-14-replication-streams-over-rpc-design.md`
  "a second `RemoteSource`-shaped thing") columnar batches are decoded to events, so `Replicator` and stream descriptors
  do not change: a class changes the bytes of a stream, not its identity or its convergence check.
- **Bulk.** A replica that needs a sealed window downloads the segment and verifies it by key.

### 5.5 What a class does not change in sync

Stream descriptors, frontiers, scopes, parking of children that arrive before parents, authorisation per chain,
and the rule that an event is acknowledged only when durably stored. A columnar batch is acknowledged or refused as one
chain.

---

## 6. Todos

The bodies below are the detail; ids, milestones, dependencies and sizes are governed by
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which wins where they differ (its
"For every todo" block applies). Short names as there: PG, SQ, KV, Mem. Numbered `SC…` (was `S…`, which collided
with the surface todos). The table below is the original placement against the waves, kept for its reasoning.

### Placement against the waves

| Todo | Wave | After | Can run with |
|---|---|---|---|
| SC00 benchmark harness | 0 | T02 | anything |
| SC01 batched replicated insert | 1 | none (rebase with T12) | wave 1 |
| SC02 decision note | 0 | T01 | anything |
| SC03 layout derivation and codec | any | SC02 | waves 1–2 |
| SC04 the `storage` slot and derived requirements | 2 | T11, SC02, P03 | T16–T25 |
| SC05 driver port and router, Postgres | after 3, with or after T41 | T03, T18, T23, T27, SC04 | wave 4 |
| SC06 `series` driver, Postgres, and the mover | after SC05 | SC03, SC05 | |
| SC07 columnar batches | after P08 | SC01, SC03, P08, SP01 | SC05, SC06 |
| SC08 `series` on SQLite and the key-value store | 5 | SC05, SC03, T31, T42 | C-wave |
| SC09 archive tier | after SC06; on evidence | SC06, SC07 | C14 |
| SC10 access paths in the query registry | stage 2 | SC05, the query registry | |
| SC11 measurement: the append lock under free tags | on evidence | SC00, SC01 | anything |

### SC00. A storage benchmark in the repository

- **Goal:** the measurements of section 2 can be re-run and compared after each later todo.
- **Files:** new `packages/graph-eventstore/bench/storage/` (`seed.sql` generating N accounts, logins, other
  events and pings; `ingest-single.pgbench`, `ingest-batch.pgbench`; `queries.sql` for the six queries of 2.5;
  `sizes.sql`; `wire-size.ts` for the encodings of 2.6; a runner writing `RESULTS.md`).
- **In scope:** runs against `GES_PG_URL` (T02); a neutral fixture (devices and readings, not RouteLab's tags);
  the as-today table created by the store itself, not by copied DDL.
- **Out of scope:** CI gating on the numbers.
- **Depends on:** T02.
- **Done when:** one command prints bytes per event (heap, each index), WAL per event, events a second for both
  ingest scripts and the six query times, for 2 M rows.
- **Size:** S. **Risk:** low.

### SC01. The hub persists a chain in one transaction

- **Goal:** a replicated chain of N events costs one lock acquisition, one parent lookup per distinct parent,
  one multi-row insert and one commit. No storage class involved.
- **Files:** PG (`insertReplicatedEvent` near 1730-1845 gains a sibling `insertReplicatedEvents(events)`; the
  single form calls it); SQ, KV, Mem (same member; trivially a loop inside the store's one transaction);
  `SyncServer.ts` (`persistChain` near 355-445 calls it once per chain); `GraphEventStoreClient.ts` (the member);
  `src/test/DistributedSync.test.ts`, the Postgres store test.
- **In scope:** in-chain parents resolve inside the batch, in order; closures computed in memory from one
  `WHERE id IN (…)` read; `ON CONFLICT (id) DO NOTHING` kept; the per-event checks (`MissingCausalParent`,
  `InvalidBacklinkTag`) report the first failing event and persist nothing of that chain.
- **Out of scope:** the notify trigger (still per row; note the count in the benchmark); columnar batches (SC07); the
  result-order and duplicate fixes of T12 (same file: rebase).
- **Depends on:** nothing. **Parallel with:** wave 1.
- **Done when:** a test with a counting `SqlClient` shows one transaction for a 500-event chain; a chain whose
  third event has a missing parent stores none of it; SC00's ingest numbers (or a one-off run) show at least
  20 times today's rate for chains of 500; the sync tests pass unchanged.
- **Size:** M. **Risk:** medium (the append lock is now held for a batch: cap the batch by the existing
  `maxEventsPerBatch`).

### SC02. Decision note: the storage-class contract

- **Goal:** the owner's decisions, written down as the four contract rules were.
- **Files:** new `docs/decisions/2026-12-storage-classes.md`. No code.
- **Decisions needed:** (1) the invariant and K1–K8 of section 4.2; (2) a class states the derived properties it
  needs (terminal, free) and `seal()` refuses a violation (not warns); (3) declaration on the tag, with a store
  override, and no domain default; (4) an unknown class falls back to default; (5) columnar batches carry a digest
  of ids and never ids; (6) the names (`storage`, `StorageClass.series`, `Layout`, `clusterBy`, `retain`).
- **Depends on:** T01. **Blocks:** SC03, SC04, SC05.
- **Done when:** each decision is one paragraph with an example and "decided by the owner on <date>".
- **Size:** S. **Risk:** low; the owner's decision is DR-61.

### SC03. Layout derivation and the columnar codec

- **Goal:** one derived layout per tag, with an exact codec, usable by the wire and by typed rows.
- **Files:** new `src/Layout.ts` (`Layout.derive(registry, tag)`, `Layout.fingerprint`, `encodeFrame`,
  `decodeFrame`, the typed refusal), new `src/Quantized.ts` (`Quantized.number(decimals)`,
  `Quantized.position(decimals)` schema transforms carrying the grid annotation), `src/test/Layout.test.ts`.
- **In scope:** the column kinds of 5.2, with two presence bits for optional nullable fields or a refusal of that
  shape (finding B-21); the float fallback column for off-grid values; the digest of ids; property tests that
  generate `null` as well as absent values: `decodeFrame(encodeFrame(events))` reproduces canonical content bit for bit and every id;
  generated edge cases from the codec design's testing section; fingerprints stable across runs and changed by
  any descriptor change.
- **Out of scope:** any transport or store; dictionary-coded varying backlinks may ship as a refusal first.
- **Depends on:** SC02. Pure code: can start in wave 1.
- **Done when:** the property suite passes; a 360-event synthetic trace encodes to under 12 bytes an event;
  a tag with a free-text field is refused with a message naming the field.
- **Size:** M. **Risk:** medium (silent divergence is the failure mode; the id property test is the guard).

### SC04. The `storage` slot in the registry, and the derived requirements

- **Goal:** a class description can be attached to a tag; a class's requirements (terminal, free) are checked
  against what the registry and the command footprints derive.
- **Files:** `EventRegistry.ts` (`.add` option `storage`; `seal()` checks with a `ChainTypeError`-style type error
  and a runtime check; `isTerminal(registry, tag)`); new `src/StorageClass.ts` (`StorageClass.make`,
  `StorageClass.default`, the `series` description with `requires: ["terminal", "free"]`, `Index.*`, `Wire.*` as
  data); the command-registry merge (refuses a command that pins a tag whose class requires "free", using P03's
  footprints); `LocalOnly.ts` (its leaf check calls `isTerminal`); type tests.
- **In scope:** descriptions are plain data and are ignored by every store until SC05.
- **Out of scope:** any store behaviour; the typed command registry of T35 (a runtime check now, the type
  later).
- **Depends on:** T11 (a real `seal`), SC02, P03. **Blocks:** SC05.
- **Done when:** type tests show a backlink to a tag whose class requires "terminal" fails at `seal()` naming both
  tags; a command pinning a tag whose class requires "free" fails at merge; T04's type-cost benchmark, re-run with
  classes on 10% of 300 events, stays within 5%.
- **Size:** M. **Risk:** medium (type cost of the terminal check; it is one mapped type and a union).

### SC05. The driver port and the router in the Postgres store

- **Goal:** the Postgres store can route a tag to a driver, with no change to any answer.
- **Files:** new `src/store-postgres/StorageDriver.ts` (the interface of 4.6), `Router.ts` (tag → driver;
  append split inside the transaction; `getById` across tables; position-merged reads), `LayoutMeta.ts` (the
  per-tag meta table of 4.8); the filter compiler from T23 (asks the driver for an access path per leaf;
  `explain`); the feed's range read; `PostgresStoreOptions.drivers` and `.storage` (overrides); a test-only
  `SameColumns` driver (own table, default row); the conformance suite (second pass with `SameColumns` on every
  fixture tag).
- **In scope:** one shared sequence and the existing append lock; conflict checks through the driver's `read`;
  the default table remains for tags without a driver.
- **Out of scope:** the `series` driver (SC06); other stores (SC08); archive (SC09).
- **Depends on:** T03, T18 (one append plan), T23 (one filter compiler), T27 (positions), SC04; best after T41
  (the Postgres file is split).
- **Done when:** the conformance suite passes with `SameColumns` on every tag, with identical results to the
  memory store; the T23 differential test passes per driver; with no drivers configured the compiled SQL is
  byte-identical to before (a snapshot test).
- **Size:** L. **Risk:** high (every read and write path gains a branch; the snapshot test and the second
  conformance pass are the guard).

### SC06. The `series` driver for Postgres, and the mover

- **Goal:** pings-like tags at about 200 bytes an event with by-anchor-and-time and by-time access paths.
- **Files:** new `src/store-postgres/SeriesDriver.ts` (layout B3: raw id, anchor dictionary, typed columns from
  `Layout`, fallback document column, partitions and a default partition, hash/btree/BRIN indexes, `maintain`
  creating partitions ahead), `Mover.ts` (4.8: move a tag between layouts in batches, positions kept),
  `runClassConformance`, bench additions.
- **In scope:** the lineage rewrite of 4.6; `Index.anchorTime`, `Index.time`, `Index.payload`; `Index.point`
  only where PostGIS is present, otherwise skipped with a log line; `wake: "batch"`.
- **Out of scope:** retention and archive (SC09); a view for read models (SC10).
- **Depends on:** SC03, SC05.
- **Done when:** the conformance suite passes with `series` on the qualifying fixture tags; SC00 shows under
  250 bytes an event and the owner-and-window query under 2 ms at 2 M rows; a test moves 100,000 events from
  the default class to `series` and back while a projector reads, and the projector sees each event once, in
  position order.
- **Size:** L. **Risk:** high (a move on RouteLab's production table; re-runnable and resumable by design).

### SC07. Columnar batches in the sync protocol

- **Goal:** a homogeneous chain of a tag with a columnar wire travels as a columnar batch and is persisted in one
  transaction.
- **Files:** `SyncProtocol.ts` (the columnar batch member of a batch; the accepted-fingerprints response), `SyncRpc.ts`,
  `SyncServer.ts` (decode, recompute, digest check, `insertReplicatedEvents`), `SyncClient.ts` and
  `PendingChains.ts` (emit a columnar batch when eligible; fall back on refusal), `src/test/SyncRpc.test.ts`,
  `DistributedSync.test.ts`.
- **In scope:** push only; fingerprint refusal and digest refusal each leave the chain pending and retried as
  generic events; old clients and old hubs interoperate (the member is optional on decode).
- **Out of scope:** pull columnar batches and segments (SC09); a binary generic serialisation (a deployment choice of RPC
  serialisation, noted in the docs).
- **Depends on:** SC01, SC03, P08 (columnar batches travel in the feed protocol; an interim path on today's protocol
  only if P08 is later than needed), SP01 (the protocol spec and version). 
- **Done when:** a device with 1,000 pending eligible events pushes two columnar batches and the hub stores 1,000 events
  with the ids the device computed; a hub with a different fingerprint receives them as generic chains; a
  corrupted column is refused by the digest; the bytes sent per event are under 15 for the fixture trace.
- **Size:** M to L. **Risk:** medium.

### SC08. `series` on SQLite and the key-value store

- **Goal:** the phone and Durable Object stores honour the class: fewer keys and less memory per event, and
  device retention from the declaration.
- **Files:** `src/store-sqlite/` (router and `SeriesDriver`: a `WITHOUT ROWID` table), `src/store-kv/` (router;
  bucketed columnar batch values; per-bucket pending state; the in-memory index holds one entry per bucket),
  `device.retain` in the `Prunable` capability, conformance.
- **In scope:** device retention never removes a negating event while its target is held, and removes only
  events below the hub's backup-safe watermark (T50, T51); crash safety of a bucket rewrite (write the new value under a new key, then switch the index
  entry, as the store's commit-record rule does for `m:` keys).
- **Out of scope:** removing RouteLab's pruning job (an application change, noted for the changelog).
- **Depends on:** SC03, SC05 (the port's shape), T31 (atomic chains on the key-value store), T42.
- **Done when:** conformance passes on both stores with `series`; a test with 20,000 events shows the key count
  and the index's memory at under a tenth of the default; events older than `device.retain` and synced are gone
  after `maintain`, pending ones are not.
- **Size:** L. **Risk:** high (the phone's store; ship behind the override, default off, for one release).

### SC09. The archive tier

- **Goal:** sealed windows of a class leave the hot store as segments and remain readable by every API.
- **Files:** new `src/SegmentArchive.ts` (the port of the tiered note §2.3), `Segment.ts` (columnar batches plus footer;
  key = digest of ids), `src/store-postgres/Archiver.ts` and `Catalog.ts` (one row per segment: tag, position
  range, time range, exact anchor set, id filter), cold paths in `SeriesDriver` (`getById`, filtered reads,
  replays), `ColdRangeUnavailable`.
- **In scope:** sealing rule: a window is archived when older than `hot`; late events for it go to the default
  partition and are merged at read (the tiered note's open question 1, answered by the default partition SC06
  already has); archive and delete in one transaction after an idempotent put.
- **Out of scope:** Parquet (a projection, if analytics needs it); rehydration tooling beyond the mover.
- **Depends on:** SC06, SC07. Align the segment format with C14 (the Cloudflare export writes NDJSON segments;
  one format is better than two).
- **Done when:** conformance passes with a window archived to an in-memory `SegmentArchive`; without the port
  bound, a read into the cold range fails with `ColdRangeUnavailable`; export, wipe and import of a segment
  yields the same ids.
- **Size:** L. **Risk:** medium. **Start only on evidence** (section 7).

### SC10. Access paths in the query registry

- **Goal:** a registered query over a classed tag is planned on the class's indexes, and a missing index is a
  registration error when asked for.
- **Files:** the query registry (stage 2); `explain` from SC05; a published view per `series` tag with typed
  columns.
- **Depends on:** SC05, SC06, the query registry's first cut.
- **Done when:** `Query.requireIndexed` rejects a by-box query on a tag without `Index.point`; a read model
  declared as "the event, located" is served by the view with no projector.
- **Size:** S to M. **Risk:** low.

### SC11. Measurement: the append lock under free tags (was "a lane per class")

- **Goal:** the append rate of free tags at which the shared append lock becomes the bottleneck, measured, so P14
  can cite it. Lanes are not a library concept (section 4.11).
- **Files:** an addition to SC00's benchmark. No design note.
- **Depends on:** SC00, SC01.
- **Done when:** `RESULTS.md` states the rate and the hardware.
- **Size:** S. **Risk:** low.

---

## 7. Recommendation

1. **Do SC01 now**, in the library and in RouteLab's deployed copy. It removes the only part of today's design
   that is wrong at any scale, and it is the prerequisite of every faster ingest path.
2. **Adopt storage classes as (b), designed so that (d) is the same class with a retention line.** Do not build
   a location store (c). Do not change the event's name or grain (e).
3. **Sequence:** SC00 and SC02 with wave 0; SC03 as soon as SC02 is signed (it is pure code, and quantising at
   capture is a prerequisite RouteLab can adopt at once); SC04 with the registry work of wave 2; SC05 and SC06
   after the store contract of wave 3; SC07 in parallel with them; SC08 after the phone store's own repairs; SC09
   and SC11 only on evidence.
4. **For RouteLab meanwhile:** apply quantisation at capture (the helpers exist and are unused), take T06 (it
   drops two indexes worth 46 bytes a ping), and keep the read model until SC06 can replace it.

**Evidence that would change this.**

| If we learn that | Then |
|---|---|
| Production stays under about 5 M pings a month for the next year, and restore and backup times are acceptable | Stop after SC01, SC03, SC07 (wire) and T06. Classes for storage wait; the wire saving and the ingest fix stand alone |
| The router of SC05 cannot be kept small (it leaks into more than the append plan, `getById`, the filter compiler and the feed read), or the snapshot test cannot hold | Fall back to partitioning the one events table by tag (the tiered note's option F). It gives pruning and detachable months, and, as measured, about 5% of the space: accept the size |
| A command needs to read pings (a geofence check as a precondition) | Pings lose `contexts: "never"`; the `series` class still applies with the conflict check on; SC11 no longer applies to pings |
| A tag starts to backlink pings (a flag on a specific fix) | Pings lose `leaf`. Prefer modelling the flag against the login and a time; otherwise the class keeps a lineage-capable id index and the archive tier gets harder |
| Real pings are far from a grid even after quantising (many optional fields absent, irregular timing) and columnar batches exceed about 40 bytes an event | Keep `payload: "document"` (488 bytes measured) and the generic wire with compression; SC03's value drops |
| Analytics over all pings becomes a product need at 100× (scans over billions of rows) | Add a Parquet projection read with a columnar engine. Still not (c): the source stays in the store |
| The hub's append rate passes a few thousand events a second sustained, after SC01 | Revisit P14 with SC11's measurement |
| Measured phone storage or memory is a problem before SC08 | Bring SC08's key-value part forward; it depends only on SC03 and T31 |

The numbers to collect from production before SC05 starts: pings a month per organisation; the events table's
size by tag; restore time; the size of `located_pings`; bytes sent per phone per day; and the share of columnar batches'
values that are on the grid once quantisation ships.
