# Deploying graph-eventstore: the design space

**Date:** 2026-12-11. **Status:** research for the owner. A map to decide from, not a decision. No library code
was changed.

> **Superseded on placement (2026-12-11).** The owner rejected declared scopes, scope roots and a home rule
> ("aggregates by another name"). Placement is derived from command footprints and query heat
> ([`dynamic-placement.md`](dynamic-placement.md)); the only placement declaration in the registry is the horizon
> tag. Sections 2–12 stay as analysis. In section 13, decisions **DS-1, DS-3 and DS-4** and recommendation items
> **1 and 8** are superseded (they declare scopes and make commands carry them); DS-5 ("a lane per write class") is
> superseded by free tags needing no authority (placement P14); DS-8 is the open decision DR-32 of the register.
> Spike-1 is now P19 and spike-2 is P04. Ids on this page: topologies `topo-N`, spikes `spike-N`, decisions
> `DS-N` (renamed from T, S and D numbers in review round 1).

**How it was produced.** The axes and forces (sections 2 and 3) were written from the library's contract before
any earlier deployment document was read; the earlier proposals were then placed on that map (section 12). The
recommendation is last (section 13) and separate from the map.

**Marks.** ✓ = a platform fact read from the vendor's documentation on 2026-12-11 (URL in section 14).
‡ = from the author's memory, **not verified**; check before relying on it. Unmarked statements about the
library come from code or documents in this repository, cited by path. `PG:` is
`packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`; `history/` and `concepts/` are under
`packages/graph-eventstore/docs/`. Cost figures are order-of-magnitude estimates from the listed prices.

---

## 1. Summary

1. **Two things are being partitioned, and they are separate axes.** *Authority*: who orders the events a
   command's filters can match, so that "nothing matching arrived since I read" can be decided. *Copies*: where
   events are held for reading. Content addressing makes copies free and idempotent; it does nothing for
   authority. So the answer to "sharded, or replicated partially by query?" is **both, on different axes**:
   every event has one home that orders it (sharding), and any number of query-shaped copies (replication).
2. **A partitioning of authority is legal only if every command's filters land in one partition** (or the
   command pays for a cross-partition protocol). That is checkable from the registry and the command
   definitions. Nobody has run that check yet. It is the cheapest and most decisive measurement available
   (spike-1).
3. **Volume and contention sit in different write classes.** Observations (location pings: 97% of RouteLab's
   events) declare no filters, so they commute with everything and can be written anywhere. Commands with
   filters are rare and need an authority. Splitting by write class solves a different problem from splitting
   by key, and for RouteLab it is the only split the numbers call for.
4. **There are eight serious topologies**, not one: (topo-1) one store; (topo-2) one logical store on a distributed
   transactional database, with a frontier row per scope; (topo-3) a store per tenant; (topo-4) a unit per scope
   (cone), the earlier documents' proposal; (topo-5) a unit per entity (Alchemy's shape); (topo-6) a separate lane for
   observations; (topo-7) a log first, with an index beside it; (topo-8) devices as the stores and the server as relay.
   Query-keyed replicas (R3) and client replicas (R4) are read-side overlays that combine with any of them.
5. **"How many units?" has two different answers.** On name-addressed platforms (Durable Objects, Rivet,
   Effect Cluster entities) nothing is allocated; the count is the number of keys, and the real cost is fan-out
   per event and work per unit at backfill and deploy. On fixed-partition platforms (Kafka, Cluster's shard
   count, hash buckets) N is chosen up front and changing it is expensive.
6. **No serverless platform reshards data for you.** Platforms rebalance *compute* (which machine runs a unit).
   A unit that outgrows its limits (10 GB ✓ and about 1,000 requests a second ✓ on a Durable Object) is split by
   the library. The DAG gives three clean split lines: by sub-root, by sealed time window, and by write class;
   and one property that makes moves safe: a cone can be copied, re-hashed and verified before the old home
   lets go.
7. **Two real costs of the DAG**: ids are not routable (a hash does not say where its event lives, so commands
   must carry a scope or a directory must exist), and shared ancestors (users, organisations, a network model
   referenced by many projects) cross every partition finer than "everything", so each finer partition holds
   copies of reference data that can be stale for precondition checks.
8. **RouteLab is three orders of magnitude below one Postgres's write ceiling.** Its pressure is size (pings),
   not rate. Nothing in its numbers requires sharding the domain.
9. **Recommendation, in one line** (section 13): make scope a *logical* concept in the library first (declared
   in the registry, enforced in every store, physical placement left to a profile), split observations by class
   before splitting anything by key, start any physical partitioning at the tenant and split finer only on
   evidence, and treat a unit per entity or per query key as read-side options, not the write model.

---

## 2. Forces: what the library's contract imposes on any deployment

**F1. A conditional append needs one ordering authority for its filters.** A command reads through filters
(tags, `tracesTo` lineage, payload predicates), and its append fails if a matching event arrived after the
position it read (`docs/decisions/2026-12-contract-rules.md`, rule 3: "a command's consistency boundary is
exactly what it read"). Whoever evaluates that check must see, in one order, every event that could match.
Today that is one lock for the whole table: `pg_advisory_xact_lock(hashtext('graph_eventstore.append:<table>'))`
(PG:1736, 2373, 2650).

**F2. A missing parent is refused, and the closure is complete** (contract rule 1). A store that holds an event
holds its whole ancestor closure. On RouteLab's dev data the closure averages 2.26 ids and peaks at 20
(`history/2026-10-15-sharded-projectors-and-projector-api-findings.md` §1.1).

**F3. Identity is global; position is local.** An id is the SHA-256 of tag, payload, `occurredAt` and backlinks
(`src/EventHash.ts`), so the same event has the same id everywhere and a second copy is a no-op. A position is
opaque and belongs to one store (contract rule 2). A cursor does not travel between stores.

**F4. A reader of a log needs that log's order and a safe frontier.** Projectors checkpoint a position. With
concurrent writers the store needs a gap tracker (`src/PostgresLiveDelivery.ts`); with one writer the frontier
is the head. A read model over several stores needs one checkpoint per source.

**F5. Devices are already partitions.** Phones hold a partial copy in a key-value store, write offline, and
converge later (`src/SyncClient.ts`, `src/Replicator.ts`, `src/ReplicationStream.ts`). The server-side design
space is the same problem with better connectivity.

**F6. Two write classes.** An append with no filters commutes with every other append: the set of such events
is a grow-only set, and any replica may accept them in any order. An append with filters does not. Location
pings "pass no preconditions" and are 59,919 of 61,666 events in RouteLab's dev store (same document, §1.3).

**F7. Cones overlap.** "Everything that traces to X" is an up-set in the DAG. Up-sets of different root kinds
intersect: nearly every event has an actor backlink to a `UserAccountCreated`, so a user's cone cuts across
every project. Cones become a *partition* only after choosing one root kind and a rule for the events that
reach two roots or none. Projects backlink their network model, so a project's cone does not contain the
network it surveys; 13 of RouteLab's read models need the network cone and 11 the project cone
(`concepts/architecture-roadmap-2026-10.md`, open questions).

### Where the DAG is a real advantage

| Property | Why it helps deployment |
|---|---|
| Home is a pure function of the event | Given a root kind, an event's home is the root of that kind in its closure, known at append time from the event alone. No hash ring, no lookup, for *writes that carry their parents* |
| Copies are idempotent and verifiable | Moving, replicating or re-delivering an event cannot fork identity; the receiver re-hashes. At-least-once delivery needs no dedupe table: the id is the dedupe key |
| An exact independence relation | Two appends are independent when neither's filters match the other's events. That is derivable from declarations, so "which commands can run in different partitions" is a static question (spike S1) |
| Conflict checks look only forward | "Anything matching since position P" touches the recent tail. Old events can be sealed, archived or moved without affecting checks; only parent-existence and lineage reads still need them |
| Parents before children | A sealed prefix of a cone is self-contained (a down-set). A split or an archive segment never dangles |

### Where the DAG is a real cost

| Property | Why it hurts |
|---|---|
| Ids are not routable | A stream key such as `tenant/order-17` says where it lives; a hash does not. A command naming an entity id needs either the scope alongside it or a directory from id to home |
| Shared ancestors | Any partition finer than the whole store holds copies of users, organisations and reference entities. Copies are safe to *have* (F3) but a precondition evaluated on a copy is evaluated on possibly stale data |
| Unbounded fan-in to shared roots | `tracesTo(organisation)` or `tracesTo(user)` matches events in every partition below it. A command or a query with such a filter is global with respect to that partitioning |
| Closure rows | Lineage has to be indexed per (ancestor, tag). On platforms that bill per row written, each append costs one row per ancestor on top of the event |
| No stream to hand to a stream store | Stores built around "stream + expected revision" (KurrentDB) or "partition + offset" (Kafka) have no place for a filter-defined consistency check; the DAG index has to live elsewhere |

---

## 3. The axes

| Axis | Options |
|---|---|
| **A. Authority (write partitioning)** | A0 none (one store) · A1 by tenant · A2 by scope (the cone of a chosen root kind, with a home rule) · A3 by entity (a scope whose root is every entity's creation event) · A4 by hash of id · A5 by time window · A6 by tag or write class · hybrids (A1 + A6 is common) |
| **B. Read placement** | R1 with the writer · R2 one central read store fed by every writer · R3 a replica per query key, fed by the writers that hold its sources · R4 on the client |
| **C. Cross-partition commands** | X0 not needed (the partitioning makes every footprint local) · X1 refused · X2 reference data copied in, checks on it advisory · X3 the coarser authority writes (parent scope) · X4 prepare and commit across partitions · X5 saga with compensation · X6 commute (no filters, or provably disjoint filters) |
| **D. Unit count** | named on demand (unbounded) · fixed N chosen up front · directory-mapped ranges |
| **E. Resharding** | none · split by sub-root · seal by time · split a hash range · split by class; each with or without a directory and epochs |
| **F. Sync to devices** | whole store · cone · query-shaped; through a hub or peer to peer |
| **G. Consistency offered** | linearizable append per authority; read-your-writes by position per store; across stores only causal order (a child never precedes its parent) |
| **H. Substrate family** | one SQL database · distributed transactional database · database per tenant · actor with storage · partitioned log · log on object storage · dedicated event store · sync engine · peer to peer |

Axis A is the one with one-way doors; B is freely changeable because copies are free; C is determined by how
well A matches the command footprints.

**What "A4 by hash" and "A5 by time" cannot do alone.** Hashing ids spreads load evenly and destroys F1: the
events matching any lineage filter are scattered over all partitions, so every conditional append is
cross-partition. It is usable only for filter-free events. Time windows alone have the same defect for anything
whose filters span windows. Both are sound *within* a class of filter-free events (A6), which is why A6 + A5
(observations, windowed) is a real option and A4 alone is not.

---

## 4. Reference workloads

**RouteLab** (numbers from the repository's history unless marked):

| Fact | Value | Source |
|---|---|---|
| Field researchers | about 50 | `history/2026-09-26-subscription-conflation-design.md` |
| Location pings | about 1.8 M a month; about 100 a minute live (mean 0.7 a second) | same |
| Share of pings in the log | 97% (dev) | `history/2026-10-15-…findings.md` §1.3 |
| Events other than pings | about 60,000 a month (derived: 3% of 1.86 M) | derived |
| Closure size | mean 2.26, max 20 | same §1.1 |
| Tenancy | tens of organisations, hundreds of projects, a few networks per organisation | same §2.5 |
| Production database | 39 GB; restore wrote about 8 GB of WAL per 5 minutes | `history/2026-10-28-tiered-event-storage.md` |
| Ping size on disk | about 2.8 KB including indexes (derived from "10 GB in about two months") | `concepts/architecture-roadmap-2026-10.md` |
| Registry | 259 event tags, about 168 commands, about 50 preconditions | RouteLab repository notes (private) |
| Deployment today | Lambda + RDS, `live: false`, a drain woken by SQS | `docs/architecture/cloudflare.md` §6.7 |

**Generic S: a small SaaS with many small tenants.** 10,000 tenants, 10,000 events each over their life, 1% of
tenants active in any hour, almost no cross-tenant behaviour except sign-in. Idle cost per tenant and
one-command deployment dominate.

**Generic H: a SaaS with a few huge tenants.** 5 tenants, each peaking at 1,000 events a second and holding a
billion events a year. Per-unit ceilings, hot keys and resharding dominate.

---

## 5. The topologies

Each is placed on the axes, then answers the owner's three questions: **Q1** how events are sharded or
replicated; **Q2** what happens with high-cardinality queries and how many units exist; **Q3** how resharding
works and how the option evolves.

### topo-1. One store, no partitioning (A0, R1 or R2, X0)

One Postgres (RouteLab today), or one SQLite file, or one Durable Object for the whole log (topology B of
`docs/architecture/cloudflare.md`).

- **Fit.** Every command is local; one global order; every read model is one feed. The ceiling is the append
  lock: one append transaction at a time for the whole table (PG:1736). At 1 to 3 ms per transaction ‡ that is
  several hundred appends a second; RouteLab averages under one.
- **topo-1b, a variant nobody has written down: finer locks inside one store.** Replace the table-wide lock with a
  lock per footprint (per scope root, plus one per globally-filtered tag). Writers in different scopes then
  run concurrently in the same database; the gap tracker that concurrent writers need already exists
  (`src/PostgresLiveDelivery.ts`). This raises the write ceiling without moving any data, and it is the same
  logical concept every physical partitioning needs.
- **Q1.** Not sharded. Reads are projections in the same database (R1) or a second one (R2).
- **Q2.** Cardinality is rows, not units: a query with a million keys is a table with a million rows and a
  leading key index. The earlier guard of 2,000 *logical* shards (`…findings.md` §3.1) is about checkpoint rows
  and lanes per projector, not about storage.
- **Q3.** No resharding. Growth is handled by partitioning the events table by tag group (invisible to the
  API; option F of `history/2026-10-28-tiered-event-storage.md`), then by sealing old windows to object
  storage (option G there). Evolves into every other topology, because nothing has been committed to.
- **Costs.** Idle: a database that is always on (RDS), or one that suspends (Neon suspends after 5 minutes idle
  and resumes in "a few hundred milliseconds" ✓; Aurora Serverless v2 pauses at zero capacity and resumes in
  seconds ‡). SQLite on a volume costs a small machine. One region. Tenants share a lock and a buffer pool, so
  one tenant's burst delays the others.
- **Self-hosting.** The simplest there is: one container and a database, or one process and one file.

### topo-2. One logical store on a distributed transactional database (A2 logically, physical placement by the database)

The application does not partition. The database scales out, and the *check* is partitioned by making it a
write conflict the database can detect.

- **Mechanism.** Under snapshot isolation with optimistic concurrency (Aurora DSQL ‡) a predicate read is not
  protected, so "nothing matching since P" must be turned into a row both writers touch: each append updates a
  **frontier row** per footprint key (scope root, or tag for global filters) in the same transaction. Two
  appends with overlapping footprints then conflict; disjoint ones commit in parallel on different nodes. On
  DynamoDB the same thing is a conditional write on the scope's head item inside `TransactWriteItems`, which
  takes up to 100 actions and 4 MB ✓ and may span tables ✓. On a FoundationDB-style store with conflict ranges
  the check needs no frontier row at all: with an index keyed `(ancestor, tag, version)`, a read-conflict range
  over the prefix `(X, tag)` *is* "no event of this tag tracing to X committed since I read" ‡.
- **Fit.** The best theoretical match for per-command consistency: the boundary is per command, not per
  pre-chosen unit, and cross-scope commands are ordinary transactions touching two frontier rows (X0). The DAG
  costs nothing extra; closure rows are ordinary index rows.
- **Limits.** DSQL: 3,000 rows and 10 MiB per transaction ✓ (a large sync batch must be chunked), 5 minutes per
  transaction ✓, 10 TiB per cluster by default ✓; no advisory locks, no LISTEN/NOTIFY, restricted JSONB and
  index types ‡, so the Postgres store would need a variant, not a connection string. DynamoDB: no secondary
  index inside a transaction ✓, so closure and tag lookups are hand-built items; payload predicates do not
  push down. FoundationDB: 5-second, 10 MB transactions ‡ and no managed serverless offering ‡.
- **Q1.** Sharded by the database's own key ranges, invisibly. The logical unit is the frontier row.
- **Q2.** Read models are tables in the same database (R1) with keys as rows; no unit count. There is no single
  global sequence unless the database provides a commit timestamp or versionstamp usable as a position ‡; a
  feed across scopes otherwise needs one checkpoint per scope.
- **Q3.** The database splits and moves ranges itself; positions survive because they are per frontier row,
  not per machine. This is the only family where the owner's "dynamic resharding" is someone else's code.
- **Costs.** DSQL and DynamoDB on demand are near zero at idle ‡ and multi-region ‡. Lock-in to one cloud;
  no local equivalent beyond emulators; self-hosting is "have an AWS account". Citus or declaratively
  partitioned Postgres belongs here too but keeps the single-node append lock unless topo-1b is done, and a
  partitioned table cannot have a unique key on `id` alone (measured costs in `…findings.md` §2).

### topo-3. A store per tenant (A1, R1, cross-tenant by X2/R2)

One database per tenant: a Durable Object per tenant, a D1 database per tenant, a Turso/libSQL database, a
SQLite file on a volume or in object storage, a Neon project or branch.

- **Fit.** Tenants are the partition that most command footprints respect by construction; what crosses is
  identity (a user in two tenants) and operator analytics. Isolation, residency per tenant and deletion of a
  tenant (drop the unit) come free. Inside a tenant it is topo-1, with topo-1's ceiling per tenant.
- **Platform caps.** D1: 10 GB per database, "cannot be further increased" ✓; 1,000,000 databases per account,
  the first 100,000 included ✓; single-threaded, about 1,000 queries a second at 1 ms each ✓. Durable Objects:
  10 GB per object ✓, unlimited objects ✓, soft limit 1,000 requests a second per object ✓. Neon: 100 projects
  on the lower plans, 1,000 on Scale, up to 5,000 branches per project ✓, which caps workload S unless tenants
  share a project. Turso markets many small databases; plan counts were not on the page read ‡.
- **Q1.** Sharded by tenant. Reference data from outside (the user account) is copied in.
- **Q2.** As topo-1 inside the tenant: keys are rows. Units = tenants.
- **Q3.** A tenant that outgrows its unit is split by sub-root into topo-4 for that tenant only, or its
  observations are moved to a lane (topo-6). Tenants never merge. Moving a tenant between regions is a copy of a
  self-contained cone.
- **Costs.** Workload S on Durable Objects: an idle tenant costs storage only (hibernating objects are not
  billed duration ✓). On always-on databases the per-tenant floor rules it out.
- **Failure modes.** Schema or layout migration runs once per unit, so a deploy is a fleet operation with
  stragglers; cross-tenant read models lag independently per tenant.

### topo-4. A unit per scope: the cone of a chosen root kind (A2, R1, X2/X3/X4)

The earlier documents' proposal with the root kind fixed at "project" (`docs/architecture/cloudflare.md` §3
topology A; `concepts/architecture-roadmap-2026-10.md` decision 2026-10-10). The registry declares scope roots
and, per tag, which backlink leads home. Hosts: Durable Objects (SQLite, synchronous commit), Rivet actors
(each has its own SQLite database, sleeps when idle and can be self-hosted ✓), Effect Cluster entities (routing
and single-writer mailboxes only; storage is yours), Restate virtual objects ‡.

- **Fit.** Good when most commands' filters trace to one root of the chosen kind. The single-threaded unit
  makes the lock, the frontier and sequence allocation trivial. Everything hinges on the root kind:
  **too fine and most commands and reads cross scopes; too coarse and it is topo-3.** topo-3 is topo-4 with the root kind
  "tenant".
- **What crosses.** (a) Reference parents outside the scope are copied in with their closure (X2): safe to
  hold, stale to check against. A precondition such as "the terminal is still in the network" evaluated in a
  project scope reads a copy of network events. (b) Commands whose filters span scopes need the parent to
  write (X3) or a prepare/commit protocol (X4). Alchemy shipped X4 and measured it: a few calls per instance,
  the instance's other commands wait while it is held, timeouts of 13 to 20 seconds in the bad cases
  (`origin/docs/alchemy-comparison:docs/evaluation/2026-12-10-alchemy-domain-comparison.md` §4.1). Here the
  hold can be narrower: only appends matching the pinned filters. (c) X3 is not free either: if the parent
  scope orders events that live in children, there are two authorities over the same events. Either the event
  is *homed* in the parent (then the parent is the hot spot), or the parent locks the children (which is X4).
- **Routing.** A write that carries its parents routes itself (section 2). A command that names only an entity
  id does not: the client must send the scope, or a directory must map ids to homes. Screens already know
  their scope ("route scope owns data scope", roadmap decision 2026-10-11), so requiring it is cheap, but it
  is a contract change.
- **Q1.** Sharded by scope for authority; ancestors replicated in; read models inside the unit.
- **Q2.** Units = roots of the chosen kind (hundreds of projects for RouteLab). Queries keyed *inside* a scope
  are rows in the unit's SQLite, however many keys. Queries keyed *across* scopes go to R2 or R3. On Effect
  Cluster the entity count is unbounded but entities hash into a fixed number of shards (300 by default,
  `…findings.md` §3.3), and that N governs rebalancing granularity, not capacity.
- **Q3.** The platform places units; it never splits one. See section 8. Evolution: a hot scope splits by
  sub-root (a survey leaves its project) or sheds a class (topo-6).
- **Costs (Durable Objects ✓ prices).** Requests $0.15 per million; rows written $1.00 per million after 50
  million included; storage $0.20 per GB-month; duration only while awake. RouteLab's 60,000 non-ping events a
  month at about 8 rows written each (event, two or three closure rows, index entries ‡) is half a million row
  writes: inside the included amounts. All of RouteLab including pings is about 15 million row writes a month:
  still included. Workload H at 1,000 events a second per tenant is 2.6 billion events a month per tenant:
  about $20,000 a month in row writes alone, and at the per-object request ceiling ✓.
- **Failure modes.** A copy-in that fetched part of a closure; an outbox that stops draining; stale reference
  preconditions; objects on different code versions during a deploy; point-in-time restore of one object
  rewinding its positions (the cursor's instance id must change, `cloudflare.md` §2.1); lock-in of routing,
  alarms and hibernation to the host.

### topo-5. A unit per entity (A3, R3, X4/X5)

Alchemy's shape: one object per aggregate instance, per view key, per projection key
(`history/2026-10-28-alchemy-domain-serverless-mechanics.md` §2). Here an "entity" is a creation event and its
cone, so topo-5 is topo-4 with every creation tag declared a root.

- **Fit.** Maximum parallelism and the smallest units. It fits when commands are entity-local. This library's
  commands are deliberately not: a uniqueness rule ("the name is unique in the project") filters across
  sibling entities, so its authority is the parent. With per-entity units every such command is X4, and
  Alchemy's own costs for X4 apply to the common case instead of the rare one. The DAG also makes units
  overlap far more than aggregates do: an entity's cone contains events that also trace to its siblings'
  parents.
- **Q1.** Sharded by entity; read models are separate units fed by deliveries.
- **Q2.** Units = entities + view keys: millions, by design. Nothing spans keys, so lists and searches are a
  projection into a store you own.
- **Q3.** Nothing to reshard below an entity; an entity that grows without bound (a device's ping stream) needs
  time sealing anyway.
- **Verdict.** A real fit for a domain remodelled around aggregates; a poor fit for per-command boundaries,
  because it fixes the boundary per entity and the library's point is not to.

### topo-6. A lane per write class (A6, usually with A5 inside the lane)

Not an alternative to topo-1–topo-5 but an overlay: filter-free, high-volume tags get their own placement. Because
they commute with everything (F6), the lane needs no authority, only durability and an index by time.

- **Options for the lane.** A separate table partition in the same Postgres (tiered-storage option F); a unit
  per user per time window (roadmap decision 2026-10-11, with splits when a window grows and archival to
  object storage); a queue into object storage as content-addressed segments (Cloudflare Queues to R2, SQS or
  Firehose to S3 ‡); a Kafka or Redpanda topic. The owner's earlier constraint stands: no second API and no
  "location store" concept; tiering is a registry property of the tag
  (`history/2026-10-28-tiered-event-storage.md` §2.2).
- **The catch.** A ping's parents (user, device, optionally a survey) live in the control store. The lane must
  check they exist (F2) from a cache of ids, or accept and park. And project-scoped readers must find pings:
  by a survey backlink or by time window (open question in the roadmap).
- **Q1.** Sharded by class, then by producer and time. **Q2.** Per-key reads over pings (latest position per
  researcher) are conflated folds (`history/2026-09-26-subscription-conflation-design.md`), not units.
  **Q3.** Windows seal, never rebalance; a hot window splits by time; sealed windows are immutable files.
- **Why it matters.** It removes 97% of RouteLab's volume from whatever the control plane runs on, with no
  effect on any command.

### topo-7. Log first, index beside it (A6 or A1 for the log, R2)

Kafka, Redpanda, WarpStream, or a manifest-and-segments log on object storage (S3 supports `If-None-Match` and
`If-Match` on `PutObject` ✓, so a manifest can be advanced by compare-and-swap).

- **Fit.** A log orders and stores; it cannot evaluate "nothing matching these filters since P". Kafka has no
  conditional produce ‡. So the log cannot be the authority for commands unless a single writer per partition
  sits in front of it holding the index, at which point the writer is a topo-1/topo-4 unit and the log is its storage.
  Fit as: the observation lane (topo-6), the fan-out bus between units and read stores, the archive tier. Poor fit
  as the store.
- **Object-storage log as a unit's storage.** One SQLite file or one segment log per scope in a bucket, opened
  by a stateless function, fenced by a conditional write on its manifest. Zero idle cost, nothing to operate,
  portable to any S3-compatible store, and self-hosting is "a bucket and a function". The price is commit
  latency (one or two object writes per commit, tens of milliseconds ‡) and cold opens proportional to the
  unit's size. SlateDB-style LSM-on-object-storage libraries package this ‡. Nobody has measured it for this
  library (spike-6).
- **Q1.** By topic partition or by manifest. **Q2.** Not applicable to the log; read stores as R2.
  **Q3.** Kafka partition counts only grow, and growing breaks key-to-partition order ‡: a one-way door. A
  manifest log reshards by writing a new manifest.

### topo-8. Devices as stores, server as relay and archive (A = per device, R4)

The phones already work this way. Pushed to its end: every participant holds the cones it works on, exchanges
events peer to peer, and a server exists for backup, discovery and the commands that need an authority.

- **Fit.** Observations and any filter-free command work fully offline and peer to peer; the design history has
  the protocol (`history/2026-08-03-p2p-replication-streams-design.md`). A command with filters has no
  authority to run against: an absence claim cannot be decided without coordination, which the history
  already concluded (`history/2026-08-06-ditto-comparison-and-hardening-roadmap.md` §15: conflicts are
  detected at merge, not prevented). Hypercore gives signed single-writer logs and replication, and has no
  multi-writer conditional append ‡.
- **Q1.** Replicated by scope to whoever needs it; no shards. **Q2.** Queries are folds on the device over its
  copy; cardinality is bounded by what the device holds. **Q3.** Nothing to rebalance.
- **Verdict.** A complement for field work, not a server topology. It already exists as F5.

### Read-side overlays

**R2. A central read store.** Every writer's outbox feeds one analytics database (Postgres, D1, DuckDB over
Parquet). Needs one checkpoint per source, and its read-your-writes is "wait for source S to reach P".
Sync engines sit here: ElectricSQL and PowerSync stream rows of a Postgres read store to clients and do not
handle the write path (`history/2026-08-19-read-fabric-sync-engines.md` §1); Zero syncs by query ‡, which is
literally "replicated partially based on the queries", for *state*, from a Postgres. They add a service to
operate and tie the read side to Postgres. Jazz, Ditto and LiveStore are different: each brings its own
write model (CRDT values, a proprietary mesh, a linear event log with rebase ‡) and would replace the store,
not complement it.

**R3. A replica per query key.** A unit per (query, key) holding a fold state and the checkpoints of its
sources, fed by deliveries routed at commit. It is a *copy*, never an authority: if a query-key unit had to
order the events it matches, an event matching k keys would need k units to agree, which is X4 for every
append. So query-driven replication answers reads only. Its costs are the subject of section 7.

**R4. On the client.** The device folds its own copy; `ReplicationStream` descriptors are query-shaped
replication already (`history/2026-09-14-replication-streams-over-rpc-design.md` §2).

---

## 6. Substrates: fit and misfit

| Substrate | Role it can play | Verdict | Why |
|---|---|---|---|
| One Postgres | topo-1 whole system | **Fit** (runs RouteLab) | Full SQL for filters and lineage; ceiling is the table-wide append lock |
| Partitioned Postgres, Citus | topo-1 for size; topo-2 with topo-1b | Partial | Partitioning helps size and archival, not the lock; by-id reads over many partitions are slow (measured, `…findings.md` §2) |
| Aurora DSQL | topo-2 | **Fit, needs a store variant** | Frontier rows make the check a write conflict; no advisory locks or LISTEN ‡; 3,000 rows per transaction ✓ |
| DynamoDB (+ Lambda) | topo-2 or topo-4 storage | Partial | Conditional transactions fit the check ✓; lineage, tag and payload predicates become hand-built items; three services replace one actor (`…serverless-mechanics.md` §10) |
| FoundationDB-style ordered KV | topo-2 | Best theoretical fit, weakest self-host story | Conflict ranges express the check directly ‡; no managed serverless offering ‡ |
| Neon | topo-1; topo-3 for few tenants | Fit for topo-1 | Scale to zero ✓; project and branch caps limit database-per-tenant ✓ |
| Turso / libSQL, SQLite files | topo-1 single node; topo-3 | **Fit** | The SQLite store exists; embedded replicas sync whole databases, not cones ‡ |
| Durable Objects, SQLite storage | topo-3, topo-4, R3 | **Fit** for units under 10 GB and 1,000 rps ✓ | Single writer and synchronous storage make F1 and F4 trivial; needs the synchronous commit (`cloudflare.md` §2.1) |
| Durable Objects per entity | topo-5 | Poor fit | Fixes the boundary per entity; common commands become two-phase |
| Durable Objects per query key | R3 | Fit for reads, with a fan-out budget | Section 7 |
| D1 | R2; topo-3 | Fit as a read store; possible per-tenant log | No interactive transactions ‡, a network hop per statement, 10 GB hard cap ✓; 1 M databases ✓ makes per-tenant plausible |
| R2 / S3 | Archive, segments, snapshots; topo-7 unit storage | **Fit** as a tier | Conditional writes ✓; content-addressed segments are verifiable |
| Cloudflare Queues, SQS | Outbox transport, observation ingest, drain wake-up | Fit | At least once is harmless: ids dedupe |
| Hyperdrive | topo-1 from Workers | Fit with `live: false` | No LISTEN through a pooler ‡; the drain already works this way (`src/projector/Drain.ts:3-9`) |
| Rivet actors | topo-3, topo-4 | **Fit; the portable actor host** | SQLite per actor, sleeps when idle, self-hostable ✓; storage limits not read |
| Fly Machines with volumes | topo-1, topo-3 | Fit for SQLite single node | Machines stop when idle ‡; a volume pins a machine to a host ‡ |
| Effect Cluster entities | Compute placement for topo-1b/topo-4 lanes | Partial | Gives routing, single-writer mailboxes and automatic shard rebalancing over a hash ring; gives no storage; needs runners that stay up, apart from an experimental Durable Object backend (`origin/chore/effect-4.2.1:docs/architecture/effect-4.2-changelog.md`) |
| Lambda + Aurora / RDS | topo-1 | **Fit** (RouteLab today) | `live: false` + drain; database idle cost |
| Kafka / Redpanda / WarpStream | topo-6 lane, bus | Poor fit as the store | No conditional append ‡; fixed partitions |
| KurrentDB / EventStoreDB | Storage for a topo-4 unit | Poor fit | Consistency is "expected revision of one stream"; a scope would be one stream and the DAG index would live outside |
| Axon Server | topo-1/topo-2 | Unknown, worth a look | Reported to support tag-based dynamic consistency boundaries ‡; an event's closure ids could be its tags. JVM and licence weigh against self-hosting |
| Restate | Host for topo-4; cross-scope protocol | Partial | Keyed virtual objects with state, durable execution for X4/X5, single binary ‡; state is key-value, so the key-value store adapter applies |
| Electric, PowerSync, Zero | R2 to clients | Fit only with a Postgres read store | Read path only |
| Jazz, Ditto, LiveStore | — | Not a backend | Each replaces the write model |
| Hypercore | topo-8 transport | Niche | Per-writer logs; no conditional append ‡ |
| `effect/eventlog` | — | Not a backend | A linear journal per store (`effect-features.md`, "do not adopt") |

---

## 7. Cardinality, unit counts and hot spots

**Units are not allocated on name-addressed hosts; they are named.** A Durable Object, a Rivet actor or a
Cluster entity exists when first addressed and costs storage when idle. "How many to allocate" is the wrong
question there. The right ones:

1. **Fan-out per event.** If an event feeds k keyed replicas (R3), each commit makes k deliveries, each a
   request and several row writes. RouteLab's 1.8 M pings feeding 5 per-key views is 9 M deliveries a month:
   about $1.35 in requests and 30 to 45 M row writes, around the included 50 M ✓. Workload H at 1,000 events
   a second and k = 5 is 13 billion deliveries a month per tenant: about $2,000 in requests and $40,000 or
   more in row writes. **Per-key units are cheap at low volume and a cost cliff at high volume.**
2. **Work per unit.** Backfilling a new query, or upgrading a stored layout, visits every unit. Alchemy
   reports 1,000,000 accounts and 10,000,000 events filled in 8 minutes by a fan-out of relay objects
   (`…alchemy-domain-comparison.md` §1.5): possible, and a system of its own.
3. **Nothing spans keys.** A list, a sort or a join over a keyed family is another projection.

**So where should a high-cardinality query live?** Three placements, in order of preference:

| Placement | When | Unit count |
|---|---|---|
| Rows in the writer's own store (R1) | The key lies inside one scope: per stop, per survey, per hour within a project or tenant | The scope count; cardinality costs rows only |
| Rows in a central read store (R2) | The key crosses scopes: per user across projects, per organisation | One store |
| A unit per key (R3) | The key is watched live by many clients, or needs isolation or its own residency | The key count, with a budget on k and a materialisation policy |

Materialisation policy bounds the third: `ALWAYS_WARM`, `WARM_ON_ACTIVITY`, `LAZY` per query and scope
(roadmap decision 2026-10-11). `LAZY` units exist only for keys someone read. A **cardinality guard** belongs
at declaration time: a query declares its key's root kind, and only kinds from a closed list of bounded roots
may be keyed as units (the static half of `…findings.md` §3.1; that document's dynamic limit was 2,000 logical
shards per projector, chosen for checkpoint rows and lanes).

**Fixed-N systems.** Kafka partitions, Cluster's shards per group, hash buckets (`bucket = hash(shard) mod 64`
in `…findings.md` §3.3): N is chosen before the load is known. Too low limits parallelism; too high costs
metadata. Changing it re-maps keys. Use them for *compute lanes* (who runs which scope's projector steps),
where re-mapping is harmless because the data does not move.

**Hot spots, by cause.**

| Cause | Symptom | Remedy |
|---|---|---|
| A shared root homes many writers' events (organisation, network model) | One unit near its request ceiling | Home fewer tags there; make reference checks advisory (X2); or go coarser so it stops being "shared" |
| A filter-free firehose in a unit | Storage cap, row costs | topo-6 |
| A uniqueness rule over a large family | Every create serialises on the family | Inherent to the rule; narrow the rule's filter or accept the serialisation |
| One big tenant | topo-3 unit at its limits | Split that tenant by sub-root (topo-4) |
| A user's cone (F7) | Per-user queries touch every scope | R2; never an authority |

---

## 8. Resharding and rebalancing

**Two different things.** *Compute rebalancing*: which machine runs a unit or a projector lane. Platforms do
this: Durable Objects are placed by the platform; Effect Cluster moves shards across runners on a hash ring;
the earlier bucket-lease design (`…findings.md` §3.3) is this kind, for projector lanes over one Postgres.
*Data resharding*: which unit is the authority for an event, and where it is stored. Only topo-2 substrates do
this for you. The owner's earlier documents explored both under one word: the bucket leases are compute; the
ping windows that split when they grow (roadmap, 2026-10-11) are data.

**The serverless picture today.** A named unit never moves and never splits by itself. So in topo-3, topo-4 and topo-5
resharding is avoided by construction where possible and done by the library where not:

| Mechanism | What it is | Positions and cursors | Reversible? |
|---|---|---|---|
| **Bound by lifecycle** | Choose roots whose cones stop growing (a project completes) | Unaffected | n/a |
| **Shed a class (topo-6)** | A registry `storage` or lane policy moves a tag's events out | The lane has its own positions; the unit's are untouched | Yes: copy back |
| **Seal by time** | A window of a unit becomes an immutable, content-addressed segment; the unit keeps an id index for parent checks | Old positions stay valid, served from the segment (the Kafka tiered-storage model) | Yes |
| **Split by sub-root** | A sub-cone (a survey, a sub-project) gets its own unit: copy its events and their closure, verify hashes, write a forwarding record at the old home, bump the old home's epoch | A cursor is (unit, epoch, position). The old unit's log ends that sub-cone with a marker naming the new unit; consumers finish the old range, then follow, as with Kinesis or DynamoDB stream shard splits ‡ | Merge back is the same procedure |
| **Split a hash range** | Only for filter-free lanes | New ranges start new positions | Yes |
| **Directory with epochs** | A map from root (or id range) to unit, versioned; needed only for exceptions, since the default home is computed from the event | The epoch fences stale writers | — |

**During a move** the old home must refuse appends that match the moving filters, which is the conflict check
the store already has, pointed at a "moving" marker. Readers lose nothing: any consumer can also re-converge
by content (have/want over ids, the existing `probe` of
`history/2026-09-14-replication-streams-over-rpc-design.md` §3.3) instead of by position. This is the DAG's
best property for operations: **a cursor is an optimisation; the id set is the truth.**

**What does not survive any move:** a bare sequence number held by an old client. Contract rule 2 (opaque
positions) is what makes resharding possible later; a core API that took numbers would foreclose it.

**How it can evolve.** (1) Logical scopes with per-scope positions inside one store: no moves at all, only
checkpoints per scope. (2) Physical units per coarse root. (3) Split by sub-root on evidence. (4) If the
library ever runs on a topo-2 substrate, steps 2 and 3 are unnecessary there, and step 1's frontier rows are the
whole mechanism.

---

## 9. Consistency, regions, isolation, self-hosting

| Concern | topo-1 | topo-2 | topo-3 / topo-4 | topo-5 |
|---|---|---|---|---|
| Append | Linearizable, global | Linearizable per footprint | Linearizable per unit | Per entity |
| Read-your-writes | Wait for a projector to reach a position; or step it at read time (`ReadFreshness`) | Same, per scope | Free inside the unit (the reader is the writer); across units wait per source | Poll or wait per view unit |
| Cross-unit order | Total | Per scope; global only with a database timestamp | Causal only | Causal only |
| Regions and residency | One region | Multi-region by the database ‡ | Per unit; Durable Objects take a location hint or jurisdiction at creation ‡ | Per unit |
| Tenant isolation | Logical (RLS, lineage filters); shared lock | Logical; no shared lock | Physical | Physical |
| Delete a tenant | Delete by lineage (table scan today) | Same | Drop the unit | Many units |
| One-command self-host | `docker compose` with Postgres; or one binary and a SQLite file | A cloud account | Cloudflare account + `alchemy deploy`; or self-hosted Rivet | As topo-4 |
| Runs fully offline in dev | Yes | Emulators | Yes (workerd, Rivet, memory) ‡ | Yes |
| Idle cost | A database or a small machine; zero with a suspending database | Near zero ‡ | Storage only | Storage only |

---

## 10. Comparison against the reference workloads

Scale: ++ strong fit, + fits, 0 workable with caveats, − poor, −− does not work. Reasons in the sections above.

| Topology | RouteLab | S: many small tenants | H: few huge tenants | Main reason |
|---|---|---|---|---|
| topo-1 one Postgres | ++ | + (idle cost of one database, shared lock) | − (lock, size) | RouteLab is far under the ceiling |
| topo-1 one SQLite / one object | + (size: 39 GB exceeds a 10 GB object; fine on a volume) | 0 | −− | Single node |
| topo-1b finer locks in one store | ++ | + | 0 | Removes the lock; size remains |
| topo-2 frontier rows on DSQL / DynamoDB | + (a new store variant for no present need) | + | ++ | The database reshards |
| topo-3 unit per tenant on actors | + | ++ | − (a tenant exceeds a unit) | Idle cost and isolation |
| topo-3 database per tenant on Neon / RDS | − | − (caps and floors) | + | Per-tenant floor |
| topo-4 unit per project-like scope | 0 (network model crosses projects; 13 read models cross-scope) | + | + (if the hot tenants have sub-roots) | Depends wholly on the footprint check |
| topo-5 unit per entity | − | 0 | 0 | Boundaries fixed per entity |
| topo-6 observation lane (overlay) | ++ | 0 (little to shed) | ++ | Removes the volume |
| topo-7 object-storage log per scope | 0 (unmeasured) | + (zero idle, bucket only) | − | Commit latency |
| topo-8 device-first | + (already used in the field) | − | − | No authority for commands |
| R3 unit per query key (overlay) | + at this volume | + | − without a fan-out budget | Section 7 |

---

## 11. How the options compose and evolve

```
                 (declare scopes in the registry; per-scope positions; footprint check)
                                            │
  topo-1 one store ──► topo-1b finer locks ─────────┤
       │                                    ├──► topo-2 frontier rows on a distributed database
       ├──► + topo-6 observation lane           │
       │                                    └──► topo-3 unit per tenant ──► topo-4 split hot tenants by sub-root
       └──► partition by tag group ──► seal windows to object storage (tiers)
```

**Cheap, reversible steps.**

- topo-1 → topo-1b: a lock key change plus per-scope positions; no data moves.
- Adding topo-6 to anything: filter-free events can be copied back.
- topo-1 → topo-3 or topo-4: export each cone (a lineage query), import by replicated insert with re-hash. topo-3/topo-4 → topo-1 is
  the reverse and loses only the per-unit positions.
- Any change of read placement (R1 ↔ R2 ↔ R3 ↔ R4): read models are rebuilt from events.
- topo-3 → topo-4 for one tenant: a split by sub-root.

**One-way doors, or expensive to reverse.**

| Door | What it forecloses |
|---|---|
| Sequence numbers in a public API or in stored client cursors | Every move, split and multi-store topology. Contract rule 2 has closed this door the right way; it must stay closed in generated surfaces |
| The home rule, once events are stored by it | Changing an event's home is a migration of every affected unit. Choosing the *root kind* too fine is the costly direction; too coarse is repaired by splitting |
| Commands without a scope in their input | Forces a global id directory later |
| Remodelling around aggregates to fit topo-5 | Gives up per-command boundaries, the library's reason to exist |
| A fixed partition count on a log (Kafka) | Key order across a resize ‡ |
| Host-specific features in the core (alarms, hibernating sockets, `transactionSync`) | Portability; keep them in a host package behind the store contract and the conformance suite |
| Per-unit stored layouts without a version stamp | Fleet upgrades; every unit needs a layout version from day one |
| A substrate without SQL for a unit's storage (DynamoDB, KV) | Payload predicates and lineage as index queries; they become hand-built keys |

---

## 12. The earlier proposals, placed on this map

| Document | What it proposed | Where it sits | Assessment |
|---|---|---|---|
| `concepts/architecture-roadmap-2026-10.md` | Project is the shard and scope unit; three profiles (Postgres, Cloudflare, local); materialisation policies; pings sharded by user and time window | topo-4 with root = project; topo-6 + A5 for pings; R1 with policies | Sound as far as it goes. It records the network-model problem as an open question and never resolves it. It fixes one root kind for authorisation, sync, caching *and* placement; those need not coincide |
| `history/2026-10-15-…findings.md` §1–3 | Shard logically, not physically; per-shard checkpoints and lanes; cardinality guard; bucket leases; Effect Cluster for bucket assignment later | topo-1 with logical scopes on the *read* side; compute rebalancing only | The best-evidenced document (measured). Its "logical first" conclusion was reached for projections and was not carried over to the write side, where it applies equally (topo-1b) |
| `history/2026-10-28-tiered-event-storage.md` | Keep pings in the store's API; partition by tag group, then tier to object storage | topo-6 as a storage policy | Agrees with this map. It supersedes the roadmap's separate "location shards" |
| `history/2026-10-28-alchemy-domain-serverless-mechanics.md` | Scope object = Durable Object with commit + outbox, callbacks, hibernating pushes | topo-4 mechanics | The mechanisms are right and reusable. It assumes topo-4 and does not ask whether the scope should be the tenant |
| `docs/architecture/cloudflare.md` | Recommends one Durable Object per scope; Hyperdrive as bridge; D1 for cross-scope reads | topo-4 (and topo-1 through Hyperdrive) | Thorough on *how*; treats *whether* as settled. Its limits were from memory; corrections in section 14 |
| `…alchemy-domain-comparison.md` §4, todos C01–C20 | Home rule in the registry; pinned filters in one scope first, two-phase second; parent scope as directory and writer | topo-4 with X2/X3 then X4 | The "pinned filters must lie in one scope" rule is exactly the legality condition of section 1, stated as a restriction instead of a check to run |

**What the earlier work missed.**

1. **The footprint check.** Every proposal assumes most commands are scope-local for the chosen root. It is
   derivable from the registry and about 168 command definitions, and nobody derived it.
2. **topo-1b**: finer authority inside one store, the write-side twin of "shard logically, not physically".
3. **topo-2**: letting a transactional database carry the partitioning through frontier rows. The AWS profile
   sketched DynamoDB items per scope but as an emulation of an actor, not as a different point on the axis.
4. **Root kind as a profile parameter.** Tenant-first (topo-3) was never compared with project-first. For
   RouteLab, tenant-level units would contain both the network model and its projects, which dissolves the
   open "project cone or network cone" question for placement.
5. **Ids are not routable.** The router "finds the home scope from the command's input ids"
   (`cloudflare.md` §3) without saying how an id reveals its home.
6. **Parent-as-writer is not free** (two authorities over the same events), and **advisory checks on copied
   reference data are a semantic change** that command authors must see, not an implementation detail.
7. **Single-node SQLite as a production profile** for small self-hosters, and **object-storage-backed units**
   (topo-7) as a zero-idle option outside Cloudflare.
8. **Fan-out cost as the limit on per-key units**, rather than unit count.

**Where the earlier work was right and this map agrees:** logical before physical; opaque positions; missing
parent refused as the trigger for copy-in; observations out of the scope units; projections as rebuildable
caches; the Postgres profile stays.

---

## 13. Decisions for the owner, unknowns, and a recommendation

### 13.1 Decisions

| # | Decision | Options | What each forecloses |
|---|---|---|---|
| DS-1 | Is scope a library concept or a deployment detail? | (a) Declared in the registry, enforced logically by every store, placement per profile · (b) Exists only in the Cloudflare host · (c) No scopes; one store or a topo-2 database | (b) makes hosts diverge in semantics and conformance; (c) forecloses actor hosts and scale-to-zero per tenant; (a) costs registry surface and a law to check |
| DS-2 | The root kind for physical placement | (a) Tenant first, split finer on evidence · (b) Project (the earlier choice) · (c) Entity | (b) and (c) make more commands and reads cross-scope and are hard to coarsen; (a) leaves big tenants to a later split |
| DS-3 | Cross-scope commands in the first cut | (a) Refused unless the footprint is in one scope; reference checks advisory and marked as such · (b) Parent writes · (c) Prepare/commit from the start | (a) may reject real commands (spike-1 says which); (b) concentrates load and blurs authority; (c) is the most machinery before any evidence |
| DS-4 | Do commands carry their scope? | (a) Yes, in the input · (b) A directory from id to home · (c) Both, directory for exceptions | (a) is a contract change now; (b) is a global lookup on every command |
| DS-5 | Observations | (a) A registry lane or storage policy per tag, same API · (b) Stay in scope units · (c) A separate store | (b) makes unit caps bind within months at RouteLab's rate; (c) was rejected by the owner on 2026-10-28 |
| DS-6 | Which profiles the project commits to maintaining | Postgres · single-node SQLite · actor host (Durable Objects, Rivet, or both through one host port) · topo-2 | Each maintained profile is a conformance target and a deploy example; unmaintained ones rot |
| DS-7 | Where cross-scope read models live | (a) Central read store (R2) · (b) Units per query key (R3) · (c) Parent-scope unit | (b) needs a fan-out budget; (c) makes the parent hot |
| DS-8 | Host port: Alchemy's `ObjectHost` (key-value) or the SQLite path | (I1) portable, key-value store's weaknesses apply · (I2) fast, Cloudflare-specific | I1 ties to a fortnightly beta; I2 ties to one vendor |

### 13.2 Unknowns and cheap ways to resolve them

| # | Unknown | Spike | Cost |
|---|---|---|---|
| spike-1 | **Which partitionings are legal for RouteLab's commands?** | A script over the registry and command definitions: for each command, the set of (tag, root kinds its filters trace to); report, per candidate root kind (organisation, network, project), the commands whose footprint is not contained in one scope | Hours; no infrastructure. **Run first; it gates DS-2 and DS-3** |
| spike-2 | Overlap in real data: events reaching two roots of a kind, or none | Three SQL counts over the production `flat_ids` | Minutes |
| spike-3 | Rows written per append and commit latency in a Durable Object, with the closure table versus `flat_ids` | One object, 100,000 synthetic appends with real closure shapes, read the billing counters | A day; needs agreement to install tooling |
| spike-4 | Does topo-1b hold? Throughput with per-scope locks and the existing gap tracker | A branch of the Postgres store behind a flag; the existing benchmark | Days |
| spike-5 | Can the check be a write conflict on DSQL? | A frontier-row prototype of `append` only: two tables, no projectors | A day |
| spike-6 | Commit latency and cold open of a SQLite-per-scope file in object storage | A function, a bucket, conditional writes | A day |
| spike-7 | Size of copy-in: how much reference data does a project-sized or tenant-sized unit pull? | From spike-2's data: closure of each candidate unit minus its own cone | Hours |
| spike-8 | Platform facts still marked ‡ | Read the pages when a decision depends on one | Minutes each |

### 13.3 Recommendation

*This is the author's judgement, separate from the map above.*

1. **Make scope logical and declared before making it physical** (DS-1a). Add the home rule and scope roots to
   the registry, give every store per-scope positions and a per-scope lock (topo-1b), and add the footprint check
   as a static law. Every topology on the map except topo-5 and topo-8 needs exactly this, on every substrate, and it
   moves no data. It is the "shard logically, not physically" finding applied to writes.
2. **Run spike-1 and spike-2 before choosing a root kind.** They cost hours and they decide DS-2 and DS-3 with evidence.
3. **Split by write class before splitting by key** (DS-5a). For RouteLab this is the only pressure that exists,
   and the tiered-storage note already says how without a second API.
4. **For physical units, start at the tenant** (DS-2a) and split by sub-root when a tenant approaches a limit.
   Too coarse is repaired by a split; too fine is repaired by a migration of every unit. For RouteLab a tenant
   unit holds the network model and its projects together.
5. **Profiles to maintain** (DS-6): Postgres (RouteLab's production; nothing in its numbers argues for leaving),
   single-node SQLite (the smallest self-host), and one actor host for scale-to-zero. Build the actor host
   behind the store contract so Durable Objects and Rivet are two bindings of one design; do spike-3 before
   committing to the closure-table layout.
6. **Do not build units per entity** as the write model, and treat units per query key as an opt-in read
   optimisation with a declared fan-out budget (DS-7a first).
7. **Keep topo-2 as the answer for a few huge tenants.** It needs only step 1 plus a store variant; spike-5 says how
   hard the variant is.
8. **First-cut cross-scope rule** (DS-3a, DS-4a): commands carry their scope; a command's pinned filters must lie
   in one scope; checks against copied reference data are declared advisory in the command definition so the
   weakening is visible. Add prepare/commit only for commands spike-1 shows need it.

**Evidence that would change this.**

| If… | then… |
|---|---|
| spike-1 shows many commands with organisation-wide or global footprints | Physical scopes lose most of their value; prefer topo-1b and topo-2 |
| spike-1 shows nearly all footprints are project-local and spike-7 shows small copy-in | Project-level units (the earlier proposal) are justified from the start |
| spike-3 shows closure rows or commit latency make Durable Objects costly at modest volume | Prefer `flat_ids`, or the key-value host path, or Rivet |
| spike-4 shows the gap tracker cannot keep order cheaply under concurrent scope writers | Skip topo-1b; logical scopes still give positions and routing |
| A user arrives with workload H | topo-2 or topo-4 with sub-root splits moves from "later" to "now" |
| The owner wants AWS-only one-command self-hosting with zero idle cost | spike-6, then topo-7-backed units or DSQL, ahead of the Cloudflare host |
| Cross-tenant, read-your-writes analytics becomes a product requirement | A central read store with per-source waits (R2) must exist before any physical split |

---

## 14. Sources

**This repository.** `docs/decisions/2026-12-contract-rules.md`; `docs/architecture/cloudflare.md`;
`docs/plans/2026-12-10-rebuild-todos.md` (wave 6, C01–C16; consolidated into `docs/plans/2026-12-11-rebuild-plan.md`);
`origin/chore/effect-4.2.1:docs/architecture/effect-features.md` and `…/effect-4.2-changelog.md`;
`origin/docs/alchemy-comparison:docs/evaluation/2026-12-10-alchemy-domain-comparison.md` (§1.5, §4, C17–C20);
under `packages/graph-eventstore/docs/`: `concepts/architecture-roadmap-2026-10.md`,
`history/2026-10-15-sharded-projectors-and-projector-api-findings.md` (§1–3),
`history/2026-10-28-alchemy-domain-serverless-mechanics.md`, `history/2026-10-28-tiered-event-storage.md`,
`history/2026-09-26-subscription-conflation-design.md`, `history/2026-08-03-p2p-replication-streams-design.md`,
`history/2026-09-14-replication-streams-over-rpc-design.md`,
`history/2026-10-11-one-replication-api-implementation.md` (headings only),
`history/2026-08-19-read-fabric-sync-engines.md` (§1), `history/2026-08-06-ditto-comparison-and-hardening-roadmap.md`
(§15; the rest by headings). Code: `src/GraphEventStoreClientPostgres.ts` (append lock at 1736, 2373, 2650;
`flat_ids` and the lineage index), `src/GraphEventStoreClient.ts:193` (`ScopeSelector`),
`src/Commutativity.ts` (enforces that two backlink paths reach the same event; it is not operation
commutativity and does not bear on partitioning), `src/projector/Drain.ts`, `src/PostgresLiveDelivery.ts`.

**Vendor documentation read on 2026-12-11 (✓).**

- Durable Object limits: <https://developers.cloudflare.com/durable-objects/platform/limits/>. 10 GB per
  SQLite-backed object; unlimited objects; 500 classes (paid), 100 (free); 8 MB per string, BLOB or row;
  100 KB per statement; 100 bound parameters; 30 s CPU by default, configurable to 5 minutes; soft limit of
  1,000 requests a second per object; 32 MiB per received WebSocket message.
- Durable Object pricing: <https://developers.cloudflare.com/durable-objects/platform/pricing/>. Requests
  $0.15 per million after 1 million; duration $12.50 per million GB-s after 400,000; rows read $0.001 per
  million after 25 billion; rows written $1.00 per million after 50 million; storage $0.20 per GB-month after
  5 GB; hibernating objects are not billed duration.
- D1 limits: <https://developers.cloudflare.com/d1/platform/limits/>. 10 GB per database, not raisable;
  1,000,000 databases per account; 2 MB per row; single-threaded.
- Aurora DSQL quotas: <https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html>. 3,000 rows
  and 10 MiB per transaction; 5-minute transactions; 10 TiB per cluster by default.
- S3 conditional writes: <https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html>.
- DynamoDB transactions: <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html>.
- Neon: <https://neon.com/docs/introduction/scale-to-zero>, <https://neon.com/docs/introduction/plans>.
- Rivet actors: <https://www.rivet.dev/docs/actors/>.
- Turso billing: <https://docs.turso.tech/help/usage-and-billing> (limits are by rows read, rows written and
  storage; database counts per plan were not on the page).

**Corrections to `docs/architecture/cloudflare.md` from these pages.** Durable Object rows may be 8 MB, not
"about 2 MB" (2 MB is D1's limit). Received WebSocket messages may be 32 MiB, not "about 1 MiB". The class
limit is 500 on the paid plan and 100 on the free plan. The 10 GB per object, 100 KB per statement, 100 bound
parameters and 1,000 requests a second were right.

**Not verified (‡), and what depends on each.** DSQL's concurrency model and unsupported Postgres features
(topo-2, spike-5). FoundationDB limits and conflict ranges (topo-2). Kafka's lack of conditional produce and partition
resizing behaviour (topo-7). Axon's dynamic consistency boundary support (section 6). Kinesis and DynamoDB stream
shard lineage as prior art for split markers (section 8). Rows written per index entry on Durable Objects
(cost estimates in topo-4 and section 7; spike-3 measures it). Durable Object location hints and jurisdictions
(section 9). Aurora Serverless v2 pause and resume times (topo-1). Restate, Fly, SlateDB, Zero, LiveStore and
Hypercore characteristics (section 6). The Effect pull request for the Durable Object cluster backend could
not be fetched (gateway timeout); the claim rests on this repository's changelog note.
