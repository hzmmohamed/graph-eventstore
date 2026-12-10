> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-tiered-event-storage.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Tiered event storage (W8, reframed)

**Status:** ideas, 2026-10-28, from a design conversation with the owner. Nothing decided or built; to revisit.
Replaces the framing of roadmap W8 ("Location data store").

**Why now.** The A5 rehearsal copy (docs/plans/2026-10-28-phase-a-routelab-off-kubernetes.md) restored the 39 GB
production database into RDS and filled storage at ~8 GB per 5 minutes, mostly write-ahead log, faster than RDS
autoscaling could react (storage was raised 100 → 200 GB by hand). Most of the database's size and write volume is GPS
pings (`UserLocationCaptured`; 59,919 of 61,666 events in dev, per
`2026-10-15-sharded-projectors-and-projector-api-findings.md`). At ~1.8 M pings a month for 50 field researchers this is
tolerable; at a couple of thousand it is tens of millions a month, and restores, backups, WAL peaks and the lineage
index grow with them.

**The owner's constraints.**
- The graph event store's API is the lean, unified core: the same on the phone and the server, portable across the
  four stores (memory, KV, SQLite, Postgres). It stays that way.
- No concrete "location store" concept in the system.
- Elegance and unification over ultimate performance: a dedicated ping service would be faster, and is not the goal.
  Pluggability is wanted, with the fewest moving parts and the thinnest adapter layer.

---

## 1. Options considered

| Option | What it is | Verdict |
|---|---|---|
| **A. A location store** (the roadmap's W8 wording: "pings in their own shards… read from the location store, not the event-store tables") | Pings leave the event store for a dedicated store | **No.** A second concept and API for one tag; the event store stops being the whole truth |
| **B. A storage adapter per tag** (the owner's earlier, scrapped idea) | The store routes reads and writes of chosen tags to another backend behind the same API | **Scrapped:** routing lives in the API's hot path; lineage queries, `captureContext` and the feed's global order would have to span backends on every call |
| **C. Archive old pings to Parquet** | Detach old ping data, export to Parquet, drop it from the store | **No:** source-of-truth events would then be readable only outside the event store's API, in another format. That is a leak, not a tier |
| **D. Keep everything in Postgres** | Do nothing | **Fine for a long time** at today's scale. The cost is restore time and WAL peaks, not correctness |
| **E. Project pings to Parquet** | An ordinary projector writes time/user-partitioned Parquet to S3, read with DuckDB | **Yes, for reads.** A projection is exactly the same facts re-shaped for a read scenario: rebuildable, disposable, no change to the event model. It does nothing for the event store's size |
| **F. Partition `public.events` by tag group** | Postgres declarative partitioning; pings in their own partition, sub-partitioned by month | **Yes, when the size starts to hurt.** Invisible to the API (§3) |
| **G. Tiered event storage** | Sealed windows of chosen tags move to object storage as segments in the store's own encoding; the API returns them as before | **Yes, the elegant end state** if the hot size itself becomes the problem (§2) |

E is independent of F and G: it answers "how do we read pings efficiently", F and G answer "where do the events
live".

## 2. Tiered event storage (G)

Prior art: Kafka's tiered storage. The log's API does not change; old segments move to object storage; a consumer
reading an old offset fetches the segment transparently. "Where the bytes live" is a property of the store, not a
concept of the domain.

### 2.1 One invariant

The API's meaning never changes. `append`, lineage queries, `captureContext`, the shared feed and replication return
exactly the same events whether a range is hot or cold; cold is only slower. Consequences:
- conformance (W3) stays simple: memory, SQLite and KV have no cold tier, and their answers are identical because the
  semantics are;
- nothing in commands, projectors or clients knows about tiers.

### 2.2 The policy is a registry property

The registry already carries per-tag metadata (group, backlinks, revisions). Tiering is one more declarative fact:

```ts
.add("UserLocationCaptured", { …, storage: { hot: "90 days" } })
```

Each store interprets it as far as it can:
- the server's Postgres store moves sealed windows older than `hot` to object storage (§2.4);
- the phone's store, given the same declaration, keeps only the last `hot` of **synced** pings locally (the server
  holds the rest);
- memory and test stores ignore it.

One declaration, interpreted per runtime. This is why B felt heavy and this does not: B put routing in the API; this
puts a retention fact in the registry, and the mechanism behind one optional port.

Open: whether `storage` belongs on the tag, on the event group, or as a registry revision (it changes how existing
events are stored, not what they mean, so it should not need an event revision).

### 2.3 One optional port

```ts
interface SegmentArchive {
  readonly put: (segment: Segment) => Effect<SegmentKey>
  readonly get: (key: SegmentKey) => Effect<Segment>
  readonly list: (range: SegmentRange) => Stream<SegmentRef>
}
```

S3 or R2 on the server; absent elsewhere. Alchemy binds it in the deployment (bucket + read/write binding), the store
receives it as a Layer.

### 2.4 Segments in the store's own encoding

A segment is an immutable batch of events of one tag (or group) over one window, in the **canonical sync encoding**,
not Parquet:
- content-addressed: its key is the hash of its event ids, so it is verifiable on read and idempotent to write;
- each event keeps its `id`, `sequence_number`, `occurredAt`, backlinks and `flat_ids`.

So the archive is event-store data, nothing translated. Parquet stays a projection (E).

Segmenting: by tag × lineage root × time window (for pings: user or device × month) so a lineage query maps to few
segments. Window size can adapt to volume (the roadmap's original W8 idea of user × window, kept here as the segment
layout rather than a separate store).

### 2.5 A coarse cold index, kept hot

Each archived segment leaves one row in the hot store: tag, sequence range, time range, and an ancestor summary (the
set of lineage roots it touches, or a bloom filter over its `flat_ids`).
- A lineage query whose window reaches past the hot horizon prunes segments by these rows and fetches only those that
  can match, then filters their events exactly.
- A projector replay (reads everything) merges the hot stream and the cold segments by `sequence_number`.
- `captureContext` over a tiered tag reads cold segments like any other range. No command reads pings today; if one
  ever does over a long range, that is the cost it pays, visibly.

### 2.5a Answering the event store's queries from the cold tier

The invariant (§2.1) means the cold tier must answer every query the store's API supports, not just "give me a
segment". The API's read surface (`GraphEventStoreClient.ts`) is small:

| API | What it asks | Cold-tier answer | Index it needs |
|---|---|---|---|
| `queryStream` / `queryCount` | events of tag T, `tracesTo` ancestors (AND), optional `payloadPredicate` (JSON Logic), optional `occurredAt` window, optional sequence range | split the filter at the hot horizon; the cold part prunes segments, fetches the survivors' matching rows, filters exactly, merges with hot by `sequence_number` | **catalog**: per segment, tag, sequence range, time range, ancestor summary, payload zone maps; **footer**: per segment, offsets by lineage root |
| `getById` | one event by its content-addressed id | look up the segment holding the id | a per-segment **id filter** (bloom over the segment's ids) in the catalog, plus **sorted ids** in the footer |
| `captureContext` (the append's conflict check) | any event matching the filters **after** a recent sequence | never cold: archived windows are sealed below the horizon, so "after a recent sequence" is always hot. Late appends into a sealed window land in a hot overflow (open question 1), which is hot too | none |
| `subscribe`, `subscribeToLatestSequence` | live events | never cold | none |
| the shared feed's catch-up, projector replay | everything of some tags from a sequence on | stream cold segments in sequence order, then hot | catalog sequence ranges |
| replication (W1) | events by id, chains, scopes | by id as `getById`; bulk catch-up downloads whole segments | as above |

**Two levels of index**, the same shape as Iceberg's manifests over Parquet row groups, or Kafka tiered storage's
per-segment offset and time indexes:

1. **The catalog**, one row per segment, kept in the hot store and written in the archiver's transaction (§2.6), so it
   is never stale:
   - tag, sequence range, `occurredAt` range;
   - **ancestor summary:** the exact set of lineage roots the segment's events trace to, when small (for pings: users,
     devices, assignments, surveys, projects), else a bloom filter over the union of their `flat_ids`. It is the coarse
     form of the hot GIN index on `flat_ids`: `tracesTo` X prunes every segment whose summary can't contain X;
   - **id filter:** a bloom filter over the segment's event ids, for `getById`;
   - **zone maps:** min/max per indexed payload field, for `payloadPredicate` pruning.
2. **The footer**, inside each segment (a fixed-layout trailer, like Parquet's or PMTiles' directory): event ids sorted
   with offsets, and offsets grouped by lineage root. A reader fetches the footer with one HTTP range request, then
   only the byte ranges it needs. A query touching one user's month of pings reads that user's slice, not the whole
   segment.

**The registry declares what to index**, as it declares the policy: lineage roots come from the tag's backlinks (the
registry already knows them); indexed payload fields are listed with the `storage` property, e.g.
`storage: { hot: "90 days", index: ["capturedAt"] }`. Nothing is configured outside the registry, and every store
derives the same indexes from the same declaration.

**Planning a query** is mechanical: the store splits it at the horizon (by sequence, or by `occurredAt` when the filter
has a window and the tag is time-segmented), sends the hot part to its usual SQL, plans the cold part against the
catalog, and merges the two streams by sequence number. A JSON Logic predicate the zone maps can't prune is evaluated
exactly on the fetched rows.

**Why pings are the easy case:** they are leaves (no event backlinks to `UserLocationCaptured`), so nothing ever asks
for descendants of a ping, and `getById` on a ping is rare (the sync protocol's missing-parent lookups ask for parents,
which are users and devices). Their queries are almost always "this person's or this survey's pings in this window",
which is exactly what segments by lineage root × time answer with one or two range reads. A tag with descendants
(something other events backlink to) would make `getById` and `tracesTo` into it hot paths; that is a reason to keep
such tags hot, and could be checked mechanically from the registry before a `storage` policy is accepted.

### 2.6 The archiver

Appends always go hot; the write path never changes. A background archiver (one job, per store):
1. selects a sealed window (older than `hot`, and synced from every device that could still send into it; see open
   questions);
2. writes the segment to the archive (idempotent, by content key);
3. in **one transaction**: inserts the cold-index row and deletes the hot rows (with F, detaches the partition).

A crash anywhere leaves a correct state: at worst an orphan object, never a lost or doubled event.

### 2.7 Replication for free

Segments are a natural bulk unit for W1 (one replication API): a new device, a new region or an analytics consumer
catching up downloads segments instead of paging the API, and verifies them by hash.

### 2.8 Weaving it in: the registry drives the types and the infrastructure

The registry is the single source of the policy (§2.2) and of the indexes (§2.5a). Two consequences make the design
leaner, not heavier.

**The leaf rule, checked by the compiler.** A tag is a leaf when no tag backlinks to it. The runtime already derives
the inverse of the backlinks: `tagsReaching(registry, anchor)` (`packages/graph-eventstore/src/EventRegistry.ts`,
"Reachability") returns every tag that could descend from `anchor`, and is how push scopes find a survey's events. The
same fact is cheap at the type level, because it is one mapped type and a union, not a recursion (the registry's
type-depth limits come from recursive closures, `reference_event_registry_type_depth`):

```ts
// backlink values are a tag or a tuple of tags (union backlinks)
type BacklinkTargets<E> = {
  [K in keyof E["backlinks"]]: E["backlinks"][K] extends readonly (infer S)[] ? S : E["backlinks"][K]
}[keyof E["backlinks"]]
type ReferencedTags<Events> = { [T in keyof Events]: BacklinkTargets<Events[T]> }[keyof Events]
type IsLeaf<Events, T extends keyof Events> = [T] extends [ReferencedTags<Events>] ? false : true
```

The check belongs at `.seal()`, not at `.add()`: a later `.add(…)` or `addBacklink` revision can make a leaf
non-leaf. `seal()` returns a type error (the `ChainTypeError<"…">` pattern of `DraftEventChain`) naming every tag that
declares `storage` but is referenced, and a runtime check backstops it, as `DraftEventChain` does. The type also
documents itself: hovering `IsLeaf<Events, "UserLocationCaptured">` in an editor answers the question.

**The infrastructure, derived by Alchemy.** Alchemy's Layers can own resources and bindings
(`infrastructure-as-effects/layers`). A tiering Layer built from the registry declares, at plan time, exactly what the
policies need and nothing when no tag declares `storage`:
- the archive bucket (or a prefix per tag), with lifecycle rules that keep tiering inside S3 (old segments to
  Intelligent-Tiering or Glacier Instant Retrieval: the segment format doesn't change);
- the catalog table, through the `Postgres.Script` provider (`infra/stack/src/postgres`);
- the archiver: a Lambda on `Scheduler.every("1 hour")` (or a Cloudflare cron Worker in the Cloudflare profile) with
  least-privilege bindings: `S3.PutObject` on the bucket, the database login;
- the store's runtime `SegmentArchive`, implemented with the `S3.GetObject` (range reads for footers and slices) and
  `S3.ListObjectsV2` bindings, handed to the gql-api, projector and sync runtimes that read cold ranges.

Add `storage: { hot: "90 days", index: [...] }` to a tag, and the next `alchemy deploy` creates the archive, the
catalog and the archiver, while the compiler has already checked the tag is a leaf. Removing it stops archiving but
must keep the read path: cold segments hold source-of-truth events, so the bucket, the catalog and the runtime
`SegmentArchive` binding stay as long as any segment of that tag exists (the Layer derives them from the catalog's
contents as well as the policy), and the bucket is never deleted with the stack. Moving segments back into the hot
store is a separate, deliberate rehydration job. The stack imports the same registry the runtimes do;
both are on Effect 4, so this needs no adapter between them.

### 2.9 Beyond tiering: the event store as a deployable unit

§2.8's tiering Layer is one case of a wider idea: **the event store itself is an Alchemy-deployable unit**, one Layer
per backend that declares the resources, the bindings and the runtime store implementation together, from the same
registry. This is the serverless direction's principle 5 ("ports first, profiles second") and roadmap W7 made
concrete: a profile is a set of port implementations, and Alchemy deploys each one.

**The ports a deployment needs** (today's Postgres stack implements each implicitly):

| Port | What it provides | Postgres today |
|---|---|---|
| `EventLog` | transactional append with the conflict check (`captureContext`), a global monotonic `sequence_number`, lineage queries | `public.events`, `pg_advisory_xact_lock`, GIN on `flat_ids` |
| `WakeUp` | "new events" signal to consumers | `LISTEN/NOTIFY` |
| `Lease` | one projector run at a time | session advisory locks |
| `SegmentArchive` | the cold tier (§2.3) | none yet |
| `ReadStore` | projections | the projection schemas |

**What Alchemy can deploy them on** (backends with an Alchemy package in `.repos/alchemy/packages`, 2026-10-28;
capabilities marked *verify* are from general knowledge, not checked):

| Backend | `EventLog` | `WakeUp` | `Lease` | Notes |
|---|---|---|---|---|
| AWS RDS / Aurora, GCP Cloud SQL | yes | `LISTEN` | advisory locks | today's design as is |
| Neon | yes | `LISTEN` on the direct endpoint only (the pooled one is transaction-mode PgBouncer) | advisory locks (direct) | scale to zero; Neon now also has buckets, functions and cron in Alchemy (`neon/src`) |
| PlanetScale Postgres, Prisma Postgres | yes | *verify* (`LISTEN` through their poolers) | *verify* | |
| Fly / Railway / Hetzner + Docker / Kubernetes (CNPG) | yes | `LISTEN` | advisory locks | self-managed Postgres |
| AWS Aurora DSQL | *verify; likely partial*: Postgres-compatible but optimistic concurrency, no `LISTEN`, no advisory locks, limited extensions | queue or schedule | per-invocation | would need the conflict check re-expressed |
| Cloudflare Durable Objects (SQLite) | yes, **per shard** (W7): one writer per object makes serialisation free | the object itself (it pushes) | the object itself | the fifth store; lineage by a closure table, as the SQLite store does |
| Cloudflare D1, Turso (libSQL) | yes, single-writer database | queue / cron | single writer | size limits (D1 10 GB per database); Turso's embedded replicas suit read fan-out |
| Cloudflare KV | **no**: eventually consistent, no transactions | | | only for caches, never the log |
| S3, R2, GCS (`gcp/src/Storage`), Neon buckets | | | | `SegmentArchive` |

**What makes it safe to offer many backends:**
- **The conformance suite (W3) is the gate.** A backend becomes a profile when its `EventLog` passes the same fixture
  suite the four stores share: missing parents, commutation, error typing, the conflict check. No suite, no profile.
- **Capabilities are typed.** A profile states which capabilities it has (live subscription, session leases, cross-shard
  transactions). Code that needs one says so in its type, the way Effect services do, so pairing the shared feed's
  "run forever" mode with a backend that has no `LISTEN` is a compile error, not a production surprise; the alternative
  ("run until caught up" + the `WakeUp` port, serverless direction §5) is chosen instead.
- **The registry drives everything a backend needs:** the schema and indexes each store creates at init, the lineage
  representation (GIN on Postgres, closure table on SQLite), the tiering policy and its catalog, and the roles
  (`Postgres.Login`-style providers per backend).

**What it is not:** a promise that every backend is equal. Cross-scope queries and analytics stay best on Postgres; a
per-shard Durable Object profile (W7) changes what a "global" query means. The value is that choosing a backend is a
deployment decision with a typed contract, instead of a rewrite.

## 3. Partitioning by tag group (F)

Partition `public.events` by tag group; pings in their own partition, sub-partitioned by month. The graph-eventstore
API and the SQL it sends stay as they are; routing happens inside Postgres.
- **Uniqueness holds:** the primary key of a partitioned table must include the partition key. Event ids hash the tag,
  so one id never appears under two tags, and `(tag, id)` is as unique as `id`.
- **Pruning:** every lineage filter names a tag, so queries about other tags never touch the ping partitions.
- **Indexes:** the GIN `flat_ids` index becomes per partition; ping entries stop bloating the index everything else
  uses. Vacuum and analyze run per partition.
- **The bridge to G:** a sealed monthly ping partition is exactly a tiering window; the archiver detaches it.

Costs to check: global `sequence_number` across partitions (an identity on the parent works), the append path's
conflict checks (`check_conflicts` filters by tag, so pruning applies), and the migration of a live 39 GB table
(build the partitioned table, copy, swap, under a write freeze; or at the next restore).

## 4. The ladder

| Step | When | What changes |
|---|---|---|
| 0. Keep it in Postgres | now | nothing |
| 1. Ping projection to Parquet (E) | when analytics over pings needs it (location history, field ops, OD) | one projector; DuckDB readers |
| 2. Partition by tag group (F) | when restores, vacuum or the lineage index feel the ping volume | the events table's physical layout only |
| 3. Tiered segments (G) | when the hot size itself is the problem | the registry property, the port, the archiver, the cold index |

Each step stands alone; none introduces a "location store".

## 5. Open questions

1. **Sealing:** when is a window safe to archive? An offline phone can sync a month-old ping; the archiver must either
   wait for every device's sync frontier to pass the window, or the store must accept late appends into an archived
   window (a small hot overflow merged at read, re-sealed later).
2. **Where the policy lives** in the registry (tag, group, revision), and whether retention on the phone is the same
   property or a separate one.
3. **The ancestor summary:** exact root sets (small for pings: user, device, assignment, survey, project) or a bloom
   filter; measured on real data.
4. **Restore and backup:** with G, a database restore carries only the hot tier; the cold tier is already durable in
   object storage. Document that a point-in-time restore of the hot tier must not outlive segments it references.
5. **Index cost versus benefit:** the bloom filters' false-positive rates, the footer's size, and whether zone maps on
   payload fields pay for themselves, measured on a month of production pings.
6. **The leaf rule:** should the registry refuse a `storage` policy on a tag that other events backlink to (§2.5a), or
   only warn?
7. **Other heavy tags** worth the same policy (traffic count observations? questionnaire responses?), measured by tag
   size once production telemetry exists.

## Related

- Roadmap W8 (`docs/architecture/roadmap.md`), W1 (replication), W3 (store conformance), W7 (deployment profiles).
- `2026-10-15-sharded-projectors-and-projector-api-findings.md` (ping share), `2026-10-11-read-model-portability.md` §4–5
  (pings without a project backlink, sizes), `2026-09-13-location-batch-codec-design.md`,
  `2026-10-28-a5-tiling-exploration.md` (equal-area cells as a secondary sort key in segments or the Parquet projection),
  `2026-10-28-phase-a-routelab-off-kubernetes.md` (the restore that motivated this).
