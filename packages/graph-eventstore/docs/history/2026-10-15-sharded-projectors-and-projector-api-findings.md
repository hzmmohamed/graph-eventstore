> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-sharded-projectors-and-projector-api-findings.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Sharded projectors and a declarative projector API: findings and suggestions

**Date:** 2026-10-15 · **Status:** research and design, nothing changed ·
**Subject:** `packages/graph-eventstore/src/RelationalProjector.ts` and the
projectors in `apps/projectors-runner/src/` · **Inputs:** the owner's ideas of
2026-10-15 (shard roots, Postgres partitioning, cardinality limits, a
single-statement table API, incrementality), `docs/architecture/roadmap.md`,
`docs/plans/2026-10-11-read-model-portability.md`,
`docs/plans/2026-10-15-read-model-query-performance.md`,
`docs/plans/2026-09-27-projector-runner-liveness-followup.md`, the pg_trickle
projector package, and the reference repos under `.repos/`.

Everything measured below was run on the dev database
(`routelab-monorepo-db-primary-1`, PostgreSQL 18.6, 61,666 events, 96 MB)
inside rolled-back transactions, or in a scratch schema `zz_lock_exp` that was
dropped at the end of the run. Nothing was committed to a real schema.

---

## Lead: what to build, and what not to build yet

1. **Shard logically, not physically.** Give every sharded table a `shard_id`
   column and a leading index, keep one checkpoint row per `(projector, shard)`,
   run one handler lane per shard off a shared feed, and replay or delete a
   shard by its column. That buys every property the owner wants (per-scope
   catch-up, per-shard replay, per-shard deletion, dynamic shards as root events
   arrive) without any DDL at runtime.
2. **Do not partition by default.** Declarative partitioning is premature at
   RouteLab's scale and hurts the read side: a partitioned table cannot have a
   unique key on `id` alone, so no `@foreignKey … references t (id)` and no
   by-id lookup can prune, and PostGraphile's generated SQL rarely carries the
   shard key. Measured on dev: a by-id read over 400 list partitions planned in
   4 ms and executed in 110 ms cold (400 index probes) against 0.1 ms + 0.02 ms
   on a plain table; 2,000 partitions planned in 23–67 ms. Keep
   partitioning as a per-table opt-in for the day a table passes ~10⁷ rows or
   needs drop-by-shard archival.
3. **Membership is cheap and already indexed.** An event belongs to shard P
   when P is in `flat_ids`. On the live feed that is `ancestorClosure ∩ roots`
   in JS (average closure 2.3 ids, max 20 on dev); at catch-up it is
   `flat_ids @> '[P]'` on the GIN index. Rebuild that index with
   `jsonb_path_ops` and `fastupdate = off`: the live index read 183 buffers for
   one cone, the rebuilt one 3.
4. **The new API is a declaration, not a setup block:** one `CREATE` statement
   per table, index and view, parsed by libpg_query (`pgsql-parser`), linted,
   diffed against the catalog at start, and exposed as metadata. Use
   `pgsql-ast-parser` only for capturing DML in tests; it cannot parse
   `GEOMETRY(Point, 4326)`, `PARTITION BY` or `EXCLUDE`, all of which the
   projectors use or will use.
5. **Make incremental aggregates first-class with three helpers** (LWW
   stamps, once-only deltas with a per-event applied log, undo from that
   log), and lint handlers at test time from the recorded SQL rather than at
   compile time. The compile-time guarantee worth having is the handler tag
   and the table name; shard reachability is a startup check, because the
   registry is already at TypeScript's depth limit.
6. **Handlers return intents, the runner batches them** (§8, added
   2026-10-15 after the owner's follow-up). A handler is
   `(event, ctx) => Effect<ReadonlyArray<Intent>>`; intents are `upsert`
   (LWW by stamp), `delta`, `delete`, `undo`, `restate` and `raw`. The runner
   combines them per key across a batch of events and emits one statement per
   table and kind, in the same transaction as the checkpoint. Measured on dev
   with the demand-periods shape: 1,000 events in **7.6 ms and 5 round trips**
   against 1,808 ms and 5,500 round trips for today's one-transaction-per-event
   path (238×), and 145 ms for per-event statements in one transaction (19×);
   WAL per event drops from ~700 B to ~190 B. Make intents the handler contract
   of phase 0 rather than a later rewrite.

Phases and effort are in §7. The measured numbers are collected in §2.4,
§1.1 and §8.6.

---

## 0. Where the machinery is today

A few facts the design leans on, with their locations:

- The events table has `flat_ids JSONB NOT NULL` (the ancestor closure) with a
  default-opclass GIN index `idx_lineage`
  (`GraphEventStoreClientPostgres.ts:325-347`). Lineage filters compile to
  `flat_ids @> $ids::jsonb` in `queryStream` (`:754`, `:860`), but
  **`subscribe` filters by tag and sequence only and matches lineage in JS**
  (history query around `:2178`, `liveStep` around `:2222`, the JS `matcher`
  at the end of `subscribe`). Each live node carries `ancestorClosure`
  (`GraphNode.ts:243`, filled from `flat_ids` at `:2585`).
- `RelationalProjector` subscribes once per projector with `tracesTo: {}`
  filters (`RelationalProjector.ts:659-661`, `:741`), plus a second "gap
  filler" subscription over every *other* tag to advance the checkpoint past
  ignored events (`:804-845`). One checkpoint row per projector
  (`CHECKPOINT_TABLE_DDL`, `:259-267`), fenced by `owner_epoch`
  (`advanceCheckpoint`, `:335-359`), under a session advisory-lock lease
  (`ProjectorLease.ts:51-128`, `runWhileLeased` `:135-150`).
- Setup is a free-form Effect whose **source text** is hashed to decide whether
  to re-run it (`runProjectorSetup`, `:277-308`; `ProjectorSetup.ts:31-45`),
  under a process-wide advisory lock and a 5 s `lock_timeout`
  (`ProjectorSetup.ts:19-28`, `:103-159`). The hash covers the function body
  only, so DDL in a helper is invisible to it (`:273-275`).
- The org id of an event is already derived from its closure: `resolveOrgId.ts`
  caches the set of `OrganizationCreated` ids for 60 s and does
  `ancestorClosure.includes(orgId)` per event. That is shard membership in
  miniature.
- The registry can answer "which tags can ever reach an anchor" at runtime:
  `tagsReaching(registry, anchor)` (`EventRegistry.ts:1313-1337`, memoised DFS
  over backlinks). The type-level counterpart exists too:
  `GetLineageTags<Events, Tag>` (`LineageEventFilter.ts:53-71`), recursive
  over the registry.
- pg_trickle's declarative layer (`packages/pg-trickle-projector`) has what the
  new API needs in shape: a plain-data declaration (`Declaration.ts`), a lint
  pass returning diagnostics (`Check.ts:9-26`, kinds such as
  `UNKNOWN_FK_TARGET`, `CYCLE`, `WINDOW_OVER_CTE`), keyed statements with a
  content hash (`Consolidate.ts:17-37`), and the lesson that a hash-skipped
  index is a lost index (`Deploy.ts:369-388`, the `st_idx:` fix in the
  2026-10-15 performance doc §1). Its silvers read `events` directly
  (`RenderSilver.ts:66`), never the imperative tables, so partitioning an
  imperative table does not touch a stream table's source.
- The runner's dashboard state is `ProjectorState` (`index.ts:211-222`: id,
  name, description, priority, checkpoint, lag, counts, status, last error),
  pushed over SSE from `/api/metrics` (`:594-596`).
- Dev holds 61,666 events, of which **60,044 are in no project or network
  cone** (59,919 are `UserLocationCaptured`; the rest are users, logins, org
  membership and the roots themselves). No event is in two project cones.
  Prod holds 1,318 events (event-design migration doc, slice 0). Scale is not
  the problem today; the shape of the work per event is.

---

## 1. Shard membership

### 1.1 Computing it per event

**Definition.** For a projection with root tag R (one of
`NetworkSurveyProjectCreated`, `NetworkModelCreated`, `OrganizationCreated`,
…), the shards of event *e* are
`S(e) = { p ∈ flat_ids(e) : tag(p) = R } ∪ { e.id if tag(e) = R }`. The root
event is a member of its own shard (its creation is the first event the shard
sees).

**Live (shared feed).** Keep a `ShardIndex` per root tag: a `HashSet` of root
ids, filled at start from `SELECT id FROM events WHERE tag = $R` (uses
`idx_tag`) and extended from the feed itself whenever an event with tag R
arrives. Causal order guarantees the root is delivered before any descendant
(`feedback_projectors_order_insensitive`: parents before children, enforced by
append and by `subscribe`'s backlog), so the set is never behind the events
that need it. Membership is then

```ts
const shardsOf = (e: LiveEventNode, roots: HashSet<string>, rootTag: string) =>
  pipe(
    e.ancestorClosure,
    Arr.filter((id) => HashSet.has(roots, id)),
    (own) => (e.tag === rootTag ? Arr.append(own, e.id) : own)
  )
```

Cost: O(|closure|) set lookups per event; on dev the closure averages 2.26
ids and peaks at 20. That is cheaper than the JSON decode of the payload the
feed already pays. It generalises `resolveOrgId.ts`, which should become one
instance of `ShardIndex` (and lose its 60 s staleness: today an event appended
less than a minute after its org is misattributed).

If membership ever has to be computed in SQL (for example to label a batch
before fan-out), the lateral form is the one to use. Measured on a 500-sequence
window (110 events, 8 roots): `jsonb_array_elements_text` ∩ root set ran in
0.16 ms / 36 buffers, against 5.3 ms / 397 buffers for the per-root
`flat_ids @> to_jsonb(ARRAY[r.id])` nested loop.

**Catch-up (one shard behind the feed).** The cone query:

```sql
SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
FROM events
WHERE flat_ids @> $1::jsonb            -- '["<root id>"]'
  AND tag = ANY($2)                    -- the projection's tags
  AND sequence_number > $3             -- the shard's checkpoint
ORDER BY sequence_number
LIMIT $4
```

This is what `queryStream` already emits (`:754`) and what `subscribe` should
push into its history query instead of matching lineage in JS (`:2178`). On
dev, for one project and three tags, it ran in 12 ms cold through the
*tag* index (the planner preferred `idx_tag` over the GIN, since the project
cone is only 184 rows); a count over the whole cone through the GIN took
11.4 ms cold and 0.5 ms warm. With a path-ops index (below) the GIN side drops
to 0.09 ms.

**The index.** `idx_lineage` is `GIN (flat_ids)` with the default `jsonb_ops`
opclass and the default `fastupdate = on`. Measured, same query, same data:

| Index | Size | Index buffers for one cone (`@>`) | Execution |
|---|---:|---:|---:|
| live `idx_lineage` (jsonb_ops, fastupdate on, 61,666 rows) | 7,104 kB | 183 | 11.4 ms cold / 0.5 ms warm |
| rebuilt `jsonb_ops`, `fastupdate = off` | 392 kB | — | — |
| rebuilt `jsonb_path_ops`, `fastupdate = off` | 304 kB | **3** | **0.09 ms** |

The 18× size and the 183 buffers for a single key are consistent with a GIN
pending list that every search scans linearly (PostgreSQL docs, *GIN Fast
Update Technique*: "pending entries … must be scanned by every search") and
with accumulated bloat; `pageinspect` is not installed on dev, so I could not
read the metapage. Either way, the store's only lineage operator is `@>`,
which is exactly what `jsonb_path_ops` supports (docs, *jsonb Indexing*:
"the jsonb_path_ops operator class supports indexing the @> operator only …
smaller and better-suited"). Suggestion, independent of sharding: in
`GraphEventStoreClientPostgres.ts:347`, declare
`USING GIN (flat_ids jsonb_path_ops) WITH (fastupdate = off)`, built
`CONCURRENTLY` like the sequence index (`:519-535`), and drop the old one once
valid.

### 1.2 Union backlinks and events in two cones

A union backlink fills **one** key with **one** id, so it never adds a second
root by itself: `ScheduledSurveyAssignedToFR.surveyScheduling` is one of four
scheduling tags (`events.ts:4154`), but one scheduling, hence one project.
`FieldResearcherDesignatedOnProject.projectCreation` is a union over the three
project kinds (`:3141`), again one project.

Two roots of the same kind in one closure need two *keys* (or one key that
reaches the root twice through different parents). Structurally that is
allowed by the registry and it is what a future "move this survey to that
project" or a cross-project comparison act would look like. On dev there are
none (`n = 1` for all 1,217 cone events; `n = 0` for the 60,449 outside).

Design rule: **a sharded handler is a function of `(event, shard)`** and runs
once per shard in `S(e)`; the row it writes carries that shard's id. The
projection therefore sees the event in both shards, which is the only reading
consistent with "shard = down-set closure". The startup check (§1.4) counts,
per subscribed tag, the number of backlink keys from which R is reachable; a
tag with more than one is reported, and the projector must opt in with
`onManyShards: "each"` or exclude the tag. The default is to refuse at build,
so a cross-project act cannot silently double-write a projection written with
one project in mind.

### 1.3 Reference data outside any root

Three classes of events do not reach a project root, and the dev numbers say
how much of the feed they are:

| Class | Example tags | Dev count | What a project-sharded projection needs from them |
|---|---|---:|---|
| Identity and org | `UserAccountCreated` (56), `OrganizationMemberJoined` (22), `UserLoggedIn*` (40) | 118 | actor names, membership |
| Network entities, when the root is a project | `TerminalDocumented`, `RouteDocumented`, `DirectionDocumented`, `StopAreaDocumented`, schematic drafts, demand periods | ~400 on dev | names, geometry, ends (`DispatchProjector`'s `terminals` / `routes` replicas; `CoverageTargetsProjector`'s `scope_*` tables) |
| Location pings | `UserLocationCaptured` | 59,919 | nothing, for the imperative projectors; W8 shards these by user × window |

This is the same finding as the portability report's §1 (13 read models need
the network cone, 11 the project cone), and the roadmap's open question "shard
unit: project cone or network-model cone". The owner's framing resolves it per
projection: **each projection names its root**, and what it reads that lies
outside the root's cone is declared as a **reference table**, fed by a
**global lane** with its own checkpoint. Concretely:

- `DispatchProjector` sharded by project: `scheduled_surveys`,
  `frequency_additional_routes`, `execution_orders` are sharded;
  `terminals`, `routes`, `zones` are reference tables (they are `@omit`
  replicas already, `DispatchProjector.ts:206-240`). `zones` is in the
  project cone (`QuestionnaireZoneCreated.projectCreation`) and could be
  sharded, but nothing is gained.
- `NetworkModelProjector` sharded by network: everything is in the cone except
  `projects` and `project_area_units` (projects backlink their network, so they
  *are* in the network cone) and users. Nothing is reference except actor
  names.
- `DemandPeriodsProjector` sharded by network: no reference tables at all.

Rules the API enforces for reference tables (§4): a reference handler may
write reference tables and may update sharded tables **by a key join** (that
is `refreshTargets`, `DispatchProjector.ts:~700-800`, which rewrites the
derived columns of every scheduling that names the terminal); a shard handler
may read reference tables and write only its shard's rows. Both lanes share
the projector's lease, so there is still one writer per projector.

Late reference data is the normal case here (memory:
`project_no_event_ordering_reference_after_surveys`). It is already handled by
"recompute derived columns from stored ids whenever either side changes"
(`DispatchProjector.ts:49-53`). Sharding does not change that; it does mean a
**shard replay** (§3.4) must re-run that derivation for the shard at the end
of catch-up, which the API should make a declared step rather than something
each projector remembers.

### 1.4 The startup check, and what the type level can carry

**Runtime check (do this).** In `build()`, for root tag R:

```ts
const reaching = new Set(tagsReaching(registry, R))        // EventRegistry.ts:1313
const sharded = eventTags.filter((t) => !referenceTags.has(t))
const unreachable = sharded.filter((t) => t !== R && !reaching.has(t))
if (unreachable.length > 0) throw new ProjectorDeclarationError({ projector, root: R, unreachable })
```

plus the multi-key count of §1.2 (walk each subscribed tag's backlink keys,
count those whose `backlinkTargets` reach R). `tagsReaching` is a memoised DFS
over 259 tags; it runs in microseconds. Put the same assertion in a unit test
per projector so a registry change that cuts a path fails CI, not the runner.

**Type level (keep it small).** `GetLineageTags<Reg["events"], Tag>` already
exists and is the exact predicate, but it recurses through the registry's
union backlinks, and the registry is at the depth where "another revision
would not compile" (event-design migration doc §2.2 on TS2589, and the
observer typecheck guardrail in the roadmap §5). Three options:

| Option | Guarantee | Cost |
|---|---|---|
| A. `handle<Tag extends EventTags[number]>` as today, reachability at runtime | handler tag is subscribed | none; this is the recommendation |
| B. `handle<Tag extends EventTags[number] & TagsReaching<Reg, Root>>` with `TagsReaching` = `GetLineageTags` inverted | reachability at compile time | recursive instantiation per `.handle`; across 40 handlers on `NetworkModelProjector` this is where TS2589 lives |
| C. Precompute reachability as a **non-recursive** generated type: a script runs `tagsReaching` for the four root tags and emits `packages/events/src/reachability.generated.ts` with `type Reaches = { NetworkModelCreated: "TerminalDocumented" \| … }`; `shardBy` then constrains `handle` by a flat lookup | reachability at compile time, O(1) instantiation | a generated file kept in sync by a check in CI (`pnpm run export:*` already does this kind of thing) |

C is the one to take if compile-time reachability is wanted; it also gives the
dashboard and the docs the same table. The error should read like
`DraftEventChain`'s `ChainTypeError<"…">` so the message says which tag and
which root.

What the type level *should* carry regardless: the subscribed tag set (as
now), the declared table names (§4.3), and the shard root as a member of a
closed union `ShardRoot` — which is also the cardinality guard (§3.1).

---

## 2. Partitioning design

### 2.1 The options

| | A. List partition per shard | B. Hash partitions, fixed count (16–64) | C. Fixed hash buckets + logical shard column inside | D. Plain table, `shard_id` column + leading index |
|---|---|---|---|---|
| Shards appear | `CREATE TABLE … PARTITION OF` (ACCESS EXCLUSIVE on parent, measured) or `ATTACH` (SHARE UPDATE EXCLUSIVE, measured) **at runtime, per root event** | never (fixed) | never | never |
| Delete / replay one shard | `DETACH … CONCURRENTLY` (two transactions, cannot run in a transaction block, measured) then `DROP`; instant | `DELETE WHERE shard_id = $1` inside one bucket | same | `DELETE WHERE shard_id = $1` |
| By-id read, FK traversal (`terminalById`, `scheduledSurvey → terminal`) | scans **every** partition: 400 → 4 ms plan + 110 ms cold; 2,000 → 67 ms plan | scans every bucket | scans every bucket | one index probe (0.1 ms plan, 0.02 ms exec) |
| Read with the shard key in `WHERE` | prunes to one partition (0.06 ms plan) | prunes | prunes | index range |
| `PRIMARY KEY (id)`; `@foreignKey … references t (id)` | **impossible**: "unique constraint on partitioned table must include all partitioning columns" (measured); FK to `(id)` refused (measured) | impossible | impossible | as today |
| `CREATE INDEX CONCURRENTLY` | not on the parent (PG docs, CREATE INDEX: concurrent builds on partitioned tables are not supported; build per partition, then attach) | same | same | yes |
| Planner cost at N | grows with N (measured) | fixed at bucket count | fixed | none |
| Hidden from PostGraphile | yes by default (§2.3) | yes | yes | n/a |

### 2.2 Keys, uniqueness, foreign keys, pruning

The constraint that decides it: on a partitioned table, every unique
constraint and primary key must include the partition column. So the key of
`scheduled_surveys` becomes `(project_id, id)`, and every `@foreignKey (…)
references dispatch.scheduled_surveys (id)` (e.g. `execution_orders`,
`DispatchProjector.ts:~185`) must become `(project_id, predecessor_id)
references … (project_id, id)`, with the child table carrying the shard
column too. PostGraphile v5's fake-constraint plugin refuses a `@foreignKey`
whose referenced columns are not unique (`PgFakeConstraintsPlugin.js:213-232`
in `apps/gql-api/node_modules/graphile-build-pg`), so this is not something a
smart tag can paper over. The `nodeId` / `byId` lookups PostGraphile generates
(`WHERE id = $1`) carry no shard column and scan all partitions.

Pruning only happens when the shard column is in the predicate. PostGraphile's
real query shapes, from the performance doc's 382 collected statements, are:
by id; by a foreign key column (`project_id = $1`, `network_model_id = $1`,
`survey_id = $1`); by `condition`/`filter` on exposed columns; and the views
in `network_workspace` / `survey_states`, which join by id. The second class
prunes **only if the shard column is that same column**, which is true for a
project-sharded `scheduled_surveys` (`project_id`) and a network-sharded
`terminals` (`network_model_id`), and false for everything joined by id.
Runtime pruning with parameters works (generic plan: "Subplans Removed: 399",
measured) but planning still visited all 400 (4.9 ms).

### 2.3 Hiding partitions from PostGraphile; other consumers

PostGraphile 5.1 knows about partitions: `PgTablesPlugin.js:186-217` records
`partitionParent` / `hasPartitions`, and `partitionExclude` (`:540-660`)
applies `pgDefaultPartitionedTableExpose ?? "parent"`: **children are excluded
and the parent is exposed by default**, with per-table `@partition parent|child|both`
overrides. So nothing extra is needed to hide partitions; the parent keeps its
smart comments.

Other consumers: pg_trickle silvers read `events`, not the imperative tables,
so they are unaffected. The read-time views (`network-workspace-views.ts`,
`survey-states-views.ts`) read the parents and keep working. Anything that
reads `pg_stat_user_tables` per relation (the metrics exporter, performance
doc "What else") gets one row per partition; the 3.5 s scrape would grow.
`pg_trickle`'s `block_source_ddl` event trigger rejects `ALTER TABLE` on a
stream table's source (memory `reference_pgtrickle_block_source_ddl_alter`);
no imperative table is a source today, and pg_trickle is being retired, so
`ATTACH` is not blocked, but the deploy would have to keep it that way.

### 2.4 DDL lock behaviour under live reads (measured, PG 18.6)

Locks held by the DDL statement's own transaction, from `pg_locks`, in a fresh
transaction against a committed parent with two partitions:

| Statement | Parent | Partition / index |
|---|---|---|
| `CREATE TABLE p3 PARTITION OF t FOR VALUES IN (…)` | **AccessExclusiveLock** | new table AccessExclusive |
| `ALTER TABLE t ATTACH PARTITION pre_created …` | **ShareUpdateExclusiveLock** | attached table AccessExclusive |
| `ALTER TABLE t DETACH PARTITION p` | AccessExclusiveLock | AccessExclusive |
| `ALTER TABLE t DETACH PARTITION p CONCURRENTLY` | SHARE UPDATE EXCLUSIVE (docs); "cannot run inside a transaction block" (measured) | — |
| `CREATE INDEX ON t (…)` | ShareLock on parent and every partition | new indexes AccessExclusive |
| `ALTER TABLE t ADD COLUMN c int` | AccessExclusiveLock on parent **and every partition** | — |

So a shard appearing at runtime is either an ACCESS EXCLUSIVE lock on the
logical table every reader is on (`CREATE … PARTITION OF`), which queues
behind any long read and then blocks every new one, or a two-step
"create standalone table with a matching CHECK, then ATTACH" (the PG docs'
recommended path, *Partition Maintenance*), which takes SHARE UPDATE EXCLUSIVE
and does not block readers but does conflict with autovacuum and other DDL.
The gated-setup pattern (`ProjectorSetup.ts`: short `lock_timeout`, retry with
backoff) applies to both. Adding a column to a partitioned table locks every
partition at once, so a migration on a 500-partition table is a 500-table lock
event.

### 2.5 Does it pay off at RouteLab's scale?

Honest answer: **no, not now, and probably not for the read-your-writes
tables ever.** The sizes: tens of organisations, hundreds of projects, a few
networks per organisation, read models of 10³–10⁵ rows per schema (the largest
imperative tables on dev are a few thousand rows; the performance doc's
synthetic tests went to 292 k rows and were served by btree indexes in
0.3–2 ms). What partitioning buys — instant `DROP` of a shard, per-partition
vacuum and bloat control, locality for scans of one shard — matters at 10⁷+
rows and only for scans, which are already served by `(shard_id, …)` indexes
at this scale. What it costs is paid on every by-id read, which is most of the
dashboard's reads.

The one table family that might qualify is W8's location data (59,919 of
61,666 dev events are pings), and that is sharded by user × time window with
its own store, where range partitioning by window is natural and reads always
carry the window. Make partitioning a per-table opt-in in the API
(`partitioned: "list" | "range"`), implement it last, and never for a table
that other tables reference by `id`.

---

## 3. Cardinality and dynamic shards

### 3.1 The runtime check

Two guards, one static and one dynamic:

- **Static:** `shardBy` accepts only `ShardRoot`, a closed union exported by
  `@routelab/events`: `"OrganizationCreated" | "NetworkModelCreated" |
  "NetworkSurveyProjectCreated" | "TrafficCountProjectCreated" |
  "CensusSurveyProjectCreated" | "UserAccountCreated"`. Sharding by
  `OnboardSurveyStarted` is a type error, which is the only place the registry
  can say "too many".
- **Dynamic:** at build and whenever a root event arrives,

  ```sql
  SELECT count(*) FROM events WHERE tag = ANY($1)   -- idx_tag; 3 + 1 + 1 rows on dev
  ```

  against `cardinality.max` (default 2,000 for logical shards, which costs a
  checkpoint row and a lane each; 200 for physical partitions, where the
  planner cost in §2.4 starts to show). On breach: the projector **stops with
  a declaration error** (dashboard status `error`, metric `projector_status =
  2`, the same path as a poison event), never a silent merge of shards and
  never a partial projection. The runner's other projectors keep running.
  Raising the limit is a code change, reviewed.

### 3.2 Shards appearing as root events arrive

With logical shards there is no DDL: the root event's handler (which runs in
the shard's own lane, as the first event of the shard) upserts
`projection_shards (projection_id, shard_id, root_tag, root_seq, state)` and
the checkpoint row. The `ShardIndex` (§1.1) learns the id from the same event.
Because the feed is causal, no descendant is seen before this.

With physical partitions the root handler must also create the partition in a
**separate, short transaction before** the row insert (ATTACH of a
pre-created table, `lock_timeout` 5 s, `retryTransient`), or the insert fails
with "no partition of relation found for row". A DEFAULT partition would
absorb early rows but makes every later ATTACH scan it under ACCESS EXCLUSIVE
(docs, ATTACH PARTITION); do not use one.

### 3.3 Rebalancing via bucket leases, and effect-cluster

Today: one lease per projector (`projector:<schema>.<id>`), one process does
all of that projector's work. The step up is **buckets**: `bucket =
hash(shard_id) mod B` with B fixed (64), one lease key per `(projector,
bucket)`, each runner instance tries to hold as many buckets as it can, and
each held bucket runs the lanes of the shards that hash into it. The
checkpoint row gains a `bucket` column; `owner_epoch` fences per row as today.
A bucket's holder dying frees its advisory lock and another instance picks it
up after `pollInterval` (`ProjectorLease.ts:21-28`).

This is effect-cluster's model exactly: `shardsPerGroup` (default 300,
`.repos/effect-v4/packages/effect/src/cluster/ShardingConfig.ts:73,183`),
`getShardId = hash(entityId) mod shardsPerGroup + 1` (`Sharding.ts:296-297`),
a `HashRing` of runners assigning shard ids (`:1338-1408`), and
`RunnerStorage.acquire/release` lock rows with advisory-lock support
(`RunnerStorage.ts:54-82`, `shardLockDisableAdvisory` in the config). Two
differences: it needs Effect 4 (approved, W0), and it brings message
storage and entity mailboxes that projectors do not need.

When it becomes worth it: when one process cannot keep up with the whole feed
for one projector, or when the heavy projectors (coverage solver, headway, OD
once they are imperative) need their own memory limit — the "scale-out by
subset" follow-up (liveness doc Part 4.5) covers the second case without
buckets at all. Recommendation: put `bucket` in the checkpoint schema now,
keep one lease per projector until there is a measured backlog, and when
multi-runner is needed adopt effect-cluster's `Sharding` for bucket
assignment after W0 rather than writing a second hash ring. Rejecting it for
*per-projector election* was right (memory `project_projector_leases`);
*bucket assignment* is the case it was built for.

### 3.4 Per-shard checkpoints, catch-up, joining the feed, replay, delete

**Schema.**

```sql
CREATE TABLE projection_checkpoints (
  projection_id        TEXT   NOT NULL,
  shard_id             TEXT   NOT NULL DEFAULT '',   -- '' = the global (reference) lane
  bucket               INT    NOT NULL DEFAULT 0,
  last_sequence_number BIGINT NOT NULL,
  owner_epoch          BIGINT NOT NULL DEFAULT 0,
  state                TEXT   NOT NULL DEFAULT 'LIVE', -- LIVE | CATCHING_UP | REPLAYING | DELETING
  PRIMARY KEY (projection_id, shard_id)
);
COMMENT ON TABLE projection_checkpoints IS E'@omit';
CREATE VIEW projection_frontier AS            -- what read-your-writes waits on
  SELECT projection_id, shard_id, last_sequence_number FROM projection_checkpoints;
```

**Lanes.** One feed subscription per process (the planned shared reader),
fanned out over a `PubSub`. Each projector forks: one global lane (reference
handlers), and one lane per shard, created on demand with a bounded
concurrency (`Effect.forEach … { concurrency: 8 }` over ready lanes, or a
`Semaphore`). Each lane is a `Queue` of events for its shard; a handler
transaction commits the rows and the shard's checkpoint together, exactly as
`advanceCheckpoint` does now, so fencing is unchanged. The gap filler
disappears: the feed tells every lane "I am at seq N" on a tick, and a lane
with nothing to do advances its checkpoint to N without a second subscription.

**Joining the feed.** A lane whose checkpoint is behind the feed's head
(a new projector, a reset shard, a shard that was paused) runs catch-up: it
subscribes to the PubSub first and buffers, runs the cone query of §1.1 from
its checkpoint to the subscription seq, applies it, then drains the buffer
dropping anything ≤ its checkpoint. This is the "attach first" rule of the
subscribe plan and the "join at checkpoint == head" rule of the substrate
addendum. Cost of catch-up is proportional to the shard's cone, not the log:
the young-org case the roadmap wants.

**Replay one shard.** `state := REPLAYING`; delete its rows from every sharded
table (`DELETE … WHERE shard_id = $1`, or DETACH CONCURRENTLY + DROP + recreate
when partitioned); checkpoint := 0; catch-up as above; then the projection's
declared `afterShardCatchUp(shard)` step (the derivation `refreshTargets` does
from reference tables, §1.3); `state := LIVE`. Other shards never pause.
Reference tables are not touched; a reference-lane replay is the whole
projection's and is the only one that needs the old "drop schema" path.

**Delete one shard** (a project archived and purged, or an org leaving):
`state := DELETING`, delete its rows, delete its checkpoint, mark the shard
tombstoned in `projection_shards` so a late event for it is dropped, not
re-created. This is also how a projection stops carrying a shard whose root
was `Retracted`.

**Read-your-writes.** The waiter in `apps/gql-api/src/consistency.ts` waits for
each consistency schema's single checkpoint to pass `x-required-event-seq`.
With per-shard checkpoints the honest translation is `min(last_sequence_number)
over the schema`, which preserves correctness and loses the point: the young
org waits for the big org's lane. The right change is small and belongs to
W2: the client sends the scope it wrote into (`x-required-scope: <project
id>`), gql-api's plugin resolves the schemas a query touches as today and
waits on `projection_frontier` for `(schema, shard)`; a query without a scope
header falls back to the minimum. `pg_notify('projection_checkpoint_advanced',
{schema, sequence})` (`RelationalProjector.ts:790-795`) gains `shard`.

---

## 4. API design

### 4.1 The builder

```ts
import { Projector, ddl } from "graph-eventstore/projector"

export const dispatchProjector = Projector.for(routeLabEventsRegistry)
  .withId("dispatch")
  .withSchema("dispatch")
  .withName("Dispatch Projector")
  .description("…")
  .version(3)                                             // bump = replay every shard (§4.4)
  .shardBy(["NetworkSurveyProjectCreated", "TrafficCountProjectCreated", "CensusSurveyProjectCreated"], {
    column: "project_id",                                 // the shard column's name on every sharded table
    cardinality: { max: 500 },
    onManyShards: "fail",                                 // default; "each" opts in (§1.2)
  })
  .withWideEventContext(resolveOrgContext)

  // One statement each. Parsed, linted, diffed against the catalog at start.
  .table("scheduled_surveys", ddl`
    CREATE TABLE scheduled_surveys (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      survey_type TEXT NOT NULL,
      scheduled_date DATE NOT NULL,
      …
    )`, {
    comment: "Scheduled surveys with dispatch state. status: …",
    tags: { omit: ["create", "update", "delete"],
            foreignKey: [{ columns: ["project_id"], references: "network_model.projects (id)" },
                         { columns: ["assignee_user_id"], references: "auth.user (id)", fieldName: "assignee" }] },
    columns: { survey_type: "ONBOARD | FREQUENCY | IDENTIFICATION | QUESTIONNAIRE", … },
  })
  .index(ddl`CREATE INDEX idx_dispatch_assignee_date ON scheduled_surveys (assignee_user_id, scheduled_date)`)
  // (shard_id, …) leading index is added by the builder for every sharded table)

  .reference("terminals", ddl`CREATE TABLE terminals (id TEXT PRIMARY KEY, name TEXT NOT NULL, centroid GEOMETRY(Point, 4326), name_set_at TIMESTAMPTZ)`,
             { comment: "Local terminal replica for target denormalisation. Not exposed.", tags: { omit: true } })
  .reference("routes", ddl`…`)
  .reference("zones",  ddl`…`)

  .view("upcoming", ddl`CREATE VIEW upcoming AS SELECT … FROM scheduled_surveys WHERE …`, { comment: "…" })

  // Shard handlers: (event, shard, db). `db` is scoped to the shard: every
  // write to a sharded table must carry shard.id, and `db.lww` / `db.delta`
  // fill it in.
  .on("OnboardSurveyScheduledForDirection", (event, shard, db) =>
    db.upsert("scheduled_surveys", { id: event.id, project_id: shard.id, … }, { onConflict: "id", doNothing: true })
  )
  .on("ScheduledSurveyAssignedToFR", (event, shard, db) =>
    db.lww("scheduled_surveys", { id: event.immediateBacklinkIds.surveyScheduling },
           { assignee_designation_id: …, assignee_user_id: …, assigned_at: event.occurredAt },
           { stamp: "assigned", at: event.occurredAt, event: event.id })
  )

  // Reference handlers: (event, db) in the global lane; may write reference
  // tables and update sharded tables by a key join.
  .onReference("TerminalDocumented", (event, db) =>
    Effect.andThen(db.lww("terminals", { id: event.id }, { name: …, centroid: … }, { stamp: "name", … }),
                   refreshTargets(db, { terminalId: event.id }))
  )

  // Runs once per shard after a catch-up or replay completes (§3.4).
  .afterShardCatchUp((shard, db) => refreshTargets(db, { projectId: shard.id }))

  .escape((sql, schemaSql, schema) => Effect.gen(function* () {   // §4.5
    yield* sql`CREATE EXTENSION IF NOT EXISTS postgis`
  }))
  .build()
```

`ddl` is a tagged template with **no interpolation** (a type error to
interpolate), so the statement is a literal the parser and the hash can see.
`db` is a thin wrapper over `SchemaSqlClient`: tagged-template SQL is still
available as `db.sql\`…\`` for anything the helpers do not cover (that is the
escape hatch inside a handler, and the recorded-SQL lint still sees it).

**Revised by §8:** `db.upsert`, `db.lww` and `db.delta` do not execute; they
construct `Intent` values, and a handler returns the array of them. The
examples above and in §4.7 read the same with `Effect.succeed([...])` around
the helpers, or by returning the helper results directly. `db.sql` becomes
`raw(sql)`, an unbatched intent (§8.1). The runner, not the handler, owns the
transaction.

### 4.2 What the parser verifies, per declaration

Parser: `pgsql-parser` (libpg_query compiled to WASM; the same grammar as the
server, the parser `constructive`'s pgpm uses). Tested in the scratchpad
against the projectors' real DDL shapes:

| Statement shape | `pgsql-ast-parser` 12 | `pgsql-parser` (libpg_query 17) |
|---|---|---|
| `demand_periods` table: `day_of_week[]`, `TIME`, `GENERATED ALWAYS AS (…) STORED`, enum columns | OK | OK |
| `GEOMETRY(Point, 4326)` column (dispatch, network_model, every spatial table) | **syntax error** | OK |
| `geography(Point, 4326)` | **syntax error** | OK |
| `… PARTITION BY LIST (shard_id)` | **syntax error** | OK (`partspec.strategy = LIST`) |
| `EXCLUDE USING gist (…)` | **syntax error** | OK |
| partial index, GIST expression index, unique expression index | OK | OK |
| `COMMENT ON TABLE … IS E'…'` | OK (comment text extracted) | OK |
| `CREATE OR REPLACE VIEW` with window functions | OK | OK |
| `ALTER TABLE … ADD COLUMN IF NOT EXISTS` | OK | OK |
| `DO $$ … $$` | OK (opaque) | OK (opaque) |

So `pgsql-ast-parser` is fine for what the atom-graphql plan chose it for
(capturing `INSERT/UPDATE/DELETE` targets from projector tests,
`2026-10-15-atom-graphql-engine-implementation.md:811`) and wrong for
declarations. One parser for both is simpler: `pgsql-parser` is async (WASM
init) which is harmless in tests and at startup, and it is what effect-qb's
`pull` path will not replace but can coexist with.

Lint rules (each a `Diagnostic` with a kind, as in `Check.ts:9-26`):

| Kind | Rule |
|---|---|
| `NOT_A_CREATE` | exactly one statement; `CREATE TABLE` for `.table`/`.reference`, `CREATE [UNIQUE] INDEX` for `.index`, `CREATE [MATERIALIZED] VIEW` for `.view`; no `IF NOT EXISTS`, no `OR REPLACE` (idempotence is the builder's job), no schema qualification |
| `NAME_MISMATCH` | the statement's relation name equals the declared name; an index names a declared table; a view references only declared tables (from the AST's range tables) — this is the no-cross-schema rule made mechanical |
| `MISSING_SHARD_COLUMN` | a sharded table has the shard column, `TEXT NOT NULL`; the builder adds `(shard_id, <pk>)` and `(shard_id, <each FK column>)` indexes unless an index already leads with them (the `lookupIndexColumns` prefix rule in `Consolidate.ts`) |
| `PARTITION_KEY` | when `partitioned`, PK and every unique include the shard column; no `@foreignKey` elsewhere references this table by `id` alone |
| `UNKNOWN_FK_TARGET` | smart-tag FK targets are declared tables or `knownExternalTables` (reused from pg_trickle) |
| `UNTYPED_COLUMN` | every column type maps to a known metadata type (for the dashboard and for the effect-qb port); unknown types are allowed with `unchecked` |
| `VIEW_ORDER` | views are sorted by their dependencies; a cycle is an error |
| `COMMENT_DRIFT` | the comment the builder will emit differs from the catalog's (re-applied every start, cheap; the smart-tag lesson from `Consolidate.ts:22-27`) |

### 4.3 Type-level guarantees

- **Handler tags:** `on<Tag extends ShardedTags>` and `onReference<Tag extends
  ReferenceTags>`, where the two sets are what `.events()` declared split by
  the `reference` list — a tag can be handled in only one lane. Keep the
  current `EventTags[number]` constraint; it is cheap.
- **Shard root reachability:** runtime at build (§1.4), with option C there
  if the owner wants it at compile time.
- **Table names:** `.table("scheduled_surveys", …)` adds the literal to a
  `Tables` type parameter; `db.upsert("scheduled_surveys", …)`, `db.lww`,
  `db.delta`, `.index` and `.afterShardCatchUp` take `keyof Tables`. Raw SQL
  in `db.sql` cannot be typed, and is not.
- **Row shapes:** out of scope on Effect 3; the parsed column list could
  generate a `Row<"scheduled_surveys">` type from a codegen step, which is
  exactly what effect-qb gives for free later (§4.6). Do not hand-write it.
- **Shard root:** `ShardRoot` closed union (§3.1).

### 4.4 Catalog diff and migrations: ALTER vs replay

At start, after the lease and before the lanes: parse the declaration into a
`TableModel` (name, columns with type/nullability/default/generated, PK,
uniques, indexes with predicate and opclass, comment), read the catalog
(`pg_attribute`, `pg_index`, `pg_constraint`, `pg_description`) for the
schema, and diff. This is `effect-qb`'s `packages/database/src/postgres/pull.ts`
(catalog → `TableModel`, with `normalizeDdlExpressionSql` for expression
equality) and `constructive`'s `pgpm diff` (identity-keyed semantic diff) in
miniature; neither can be used directly on Effect 3, but their models are the
reference for the shape.

| Change | Action at start | Lock | Replay? |
|---|---|---|---|
| new table / view / index | `CREATE …` (index `CONCURRENTLY` outside the setup transaction; not available on a partitioned parent) | SHARE for index; none for table | no |
| added nullable column, or with a constant default | `ALTER TABLE ADD COLUMN` | ACCESS EXCLUSIVE, brief; `lock_timeout` + retry as today | no, unless a handler fills it: then the **author** marks `since: 3` and the version bump replays |
| added `NOT NULL` column without default | `ADD COLUMN … NULL`, replay, then `SET NOT NULL` (as a scan with a `CHECK … NOT VALID` first to avoid a full lock) | ACCESS EXCLUSIVE twice, brief | **yes** |
| dropped column | `DROP COLUMN` (metadata only) | ACCESS EXCLUSIVE, brief | no |
| type change, dropped nullability, changed generated expression | `ALTER … TYPE` rewrites the table | ACCESS EXCLUSIVE for the rewrite | treat as **replay**: create the new shape beside, replay, swap |
| index change | `DROP INDEX CONCURRENTLY` + `CREATE INDEX CONCURRENTLY` | none blocking | no |
| view change | `CREATE OR REPLACE` when columns are only appended (the rule the projectors already follow, `NetworkModelProjector.ts:1453`); otherwise `DROP … CASCADE`-free rebuild in dependency order | ACCESS EXCLUSIVE on the view | no |
| comment / smart tag | `COMMENT ON` every start when different | SHARE UPDATE EXCLUSIVE on the relation (`COMMENT` takes it) | no |
| `.version(n)` bump | nothing in DDL | — | **yes**, every shard, in the background, lanes still live for new events after catch-up |

The important break with today: **handler changes are not detected by hashing
source text**. `setupFn.toString()` (`RelationalProjector.ts:297`) is brittle
(a helper change is invisible; a build change re-runs everything) and it
cannot say whether a replay is needed. `.version(n)` makes the author say it.
Every applied diff and version is recorded in `projection_setup` with the
model's hash, as now (`ProjectorSetup.ts:143-156`), so an unchanged
declaration costs one catalog read and no locks.

### 4.5 The escape hatch

Three, in order of preference:

1. `db.sql\`…\`` inside a handler: untyped, still recorded and linted at test
   time.
2. `.escape((sql, schemaSql, schema) => Effect)`: runs after the diff, inside
   the gated setup, for extensions, enum types shared across schemas
   (`DemandPeriodsProjector.ts:50-63`), `DO` blocks, PL/pgSQL functions, Martin
   tile functions (pg_trickle's `RawSqlBlock`, `Declaration.ts:17-21`). Hashed
   by text, as today; the dashboard shows it as "raw setup".
3. `.table(name, ddl, { unchecked: true })`: parsed for the name only, no
   lint, no diff; the author owns migrations with `.migration(from, to, sql)`
   steps recorded in `projection_setup`.

Nothing in the registry or the runner needs to know which path a projector
took; `build()` returns the same `BuiltRelationalProjector` plus a
`declaration` field.

### 4.6 Mapping onto effect-qb later

effect-qb (Effect 4 only) defines a table as `Table.make(name, { col:
Column.text().pipe(Column.primaryKey) })` with table-level `PrimaryKey.make`,
`Unique.make`, `ForeignKey.make`, `Check.make`, `Index.make`, and Postgres
inline `Pg.Column.index(...)` (README, "Defining Tables"); `Query.createTable`
renders DDL; `packages/database` pulls the catalog into the same `TableModel`
and diffs. The builder's internal model should be **the same shape** as
effect-qb's `TableModel` / `ColumnModel` / `TableOptionSpec`
(`effect-qb/postgres/metadata`), so that after W0:

- `.table("x", ddl\`…\`)` gains an overload `.table(Table.make("x", …))` and
  the parser step is skipped for it; the DDL-string form stays as the escape
  hatch;
- `db.upsert/lww/delta` become effect-qb plans (`Query.insert … onConflict`),
  and the tables an event writes come from the plan, not from recorded SQL
  (the atom-graphql plan's "On Effect 4" line);
- the catalog diff is `effect-db`'s pull + diff instead of the in-house one;
- `Row<"x">` is `Table.SelectOf<typeof x>`.

What effect-qb does not have and the builder keeps: smart-tag comments,
shards, lanes, checkpoints, PostGIS types (effect-qb has no PostGIS column
type; declare them as `Pg.Column.custom("geometry(Point,4326)")` or keep those
tables on the DDL-string path).

### 4.7 Three projectors in the proposed API

**DemandPeriodsProjector, sharded by network** (today
`apps/projectors-runner/src/DemandPeriodsProjector.ts`, 279 lines; the
order-insensitive LWW-per-attribute pattern becomes a helper):

```ts
export const demandPeriodsProjector = Projector.for(routeLabEventsRegistry)
  .withId("demand_periods").withSchema("demand_periods").withName("Demand Periods Projector")
  .description("Network-scoped demand periods with their basis.")
  .version(1)
  .shardBy("NetworkModelCreated", { column: "network_model_id" })
  .withWideEventContext(resolveOrgContext)
  .escape((sql) => sql`DO $$ BEGIN CREATE TYPE public.day_of_week AS ENUM ('SUN','MON','TUES','WED','THURS','FRI','SAT'); EXCEPTION WHEN duplicate_object THEN null; END $$`)
  .enum("demand_period_basis", ["STARTING_GUESS", "BACKED_BY_DATA", "REVISED_BY_DATA"], { comment: "…" })
  .table("demand_periods", ddl`
    CREATE TABLE demand_periods (
      id TEXT PRIMARY KEY,
      network_model_id TEXT NOT NULL,
      name TEXT NOT NULL,
      days_of_week day_of_week[] NOT NULL,
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      runs_past_midnight BOOLEAN GENERATED ALWAYS AS (end_time < start_time) STORED,
      basis demand_period_basis NOT NULL,
      basis_evidence_note TEXT,
      archived_at TIMESTAMPTZ,
      defined_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL
    )`, {
    lww: ["name", "schedule", "days", "basis", "archive"],      // adds <stamp>_at, <stamp>_event (@omit) columns
    tags: { omit: ["create","update","delete"], foreignKey: [{ columns: ["network_model_id"], references: "network_model.network_models (id)" }] },
    comment: "Network-scoped demand periods …",
    columns: { id: "Demand period identity (DemandPeriodDefined event ID).", … },
  })
  .index(ddl`CREATE INDEX idx_demand_periods_active ON demand_periods (network_model_id) WHERE archived_at IS NULL`)
  .events(["DemandPeriodDefined", "TransitPatternDefined", "DemandPeriodRenamed", "DemandPeriodScheduleRevised",
           "DemandPeriodDaysRevised", "DemandPeriodConfirmed", "DemandPeriodArchived", "DemandPeriodUnarchived"])
  .on("DemandPeriodDefined", (e, shard, db) => insertDefinition(db, shard, e, e.payload.basis))
  .on("TransitPatternDefined", (e, shard, db) => insertDefinition(db, shard, e, { kind: "STARTING_GUESS" }))
  .on("DemandPeriodRenamed", (e, _s, db) =>
    db.lww("demand_periods", { id: e.immediateBacklinkIds.periodDefinition }, { name: e.payload.newName },
           { stamp: "name", at: e.occurredAt, event: e.id, touch: "updated_at" }))
  .on("DemandPeriodScheduleRevised", (e, _s, db) => Effect.all([
    db.lww("demand_periods", { id: e.immediateBacklinkIds.periodDefinition },
           { start_time: timeToSql(e.payload.startTime), end_time: timeToSql(e.payload.endTime) },
           { stamp: "schedule", at: e.occurredAt, event: e.id, touch: "updated_at" }),
    basisUpdate(db, e),
  ]))
  … // the other five handlers follow the same two-line shape
  .build()
```

`db.lww(table, key, set, { stamp, at, event })` renders exactly the
`UPDATE … SET …, <stamp>_at = $at, <stamp>_event = $event WHERE <key> AND
(<stamp>_at, <stamp>_event) < ($at, $event)` the file writes by hand eight
times (`DemandPeriodsProjector.ts:147-155`), and adds `shard_id = $shard` to
the `WHERE` on a sharded table. Every row of this table is in exactly one
network, so the catch-up query for a new network is its own 1-row cone.

**DispatchProjector, sharded by project** is sketched in §4.1. Its shape:
three sharded tables, three reference tables, one `afterShardCatchUp`
(`refreshTargets` for the shard), handlers unchanged in substance. The one
thing that changes semantically: `refreshTargets` triggered from a reference
event updates rows in every shard (`WHERE r.origin_terminal_id = $terminalId`,
`DispatchProjector.ts:~735`); that is a key join across shards from the global
lane, which §1.3 allows. It commits with the global lane's checkpoint, not the
shards'. If a shard is mid-replay at that moment its `afterShardCatchUp`
re-derives, so no row is left stale.

**NetworkModelProjector, sharded by network** (3,903 lines today; the API
shrinks the setup by about a third but the handler count stays). Everything
hangs off `NetworkModelCreated` including projects
(`NetworkSurveyProjectCreated.networkModelCreation`), so there are no
reference tables beyond actor names; `shardBy("NetworkModelCreated",
{ column: "network_model_id" })`, 20-odd `.table` declarations, the nine
`project_snapshot_*` views unchanged (they join within the schema),
`route_direction_traces` and `stops` with their GIST indexes declared through
`.index`. Replaying one network's shard — the common reason to replay this
projector, after a network-domain fix — becomes a per-network operation
instead of a drop of the schema that every project in every network reads.

---

## 5. Incrementality

### 5.1 First-class incremental aggregates

Bounded work per event means a handler's cost must not grow with the shard's
history. The projectors already follow three patterns, and the API should
name them so the lint can see them:

| Pattern | Today | Helper | Idempotent under at-least-once? | Order-insensitive? |
|---|---|---|---|---|
| **LWW per attribute** with `(at, event)` stamps | DemandPeriods, Dispatch replicas | `db.lww(table, key, set, stamp)` | yes (the guard) | yes |
| **Insert-once** | `INSERT … ON CONFLICT (id) DO NOTHING` everywhere | `db.upsert(…, { doNothing: true })` | yes | yes |
| **Once-only delta** (counters, sums, time buckets) | not used imperatively; pg_trickle does these as FULL/DIFFERENTIAL refreshes | `db.delta(table, key, { n: +1, boardings: +k }, { event: e.id })` — inserts `(event_id)` into `<table>__applied` first, applies the delta only when that insert happened | **only with the applied log**: a blind `SET n = n + 1` double-counts a redelivered event (memory `feedback_projectors_order_insensitive`) | yes (addition commutes) |
| **Sufficient statistics** | headway fits, OD (pg_trickle) | `db.delta` on `(n, sum, sumsq, min, max)` columns; mean and variance in a view | as above | yes |
| **Retraction undo** | `CoverageAssertionRetracted` deletes rows by assertion id (`CoverageTargetsProjector.ts:952-985`), then re-solves | `db.undo(retractedEventId)`: reads the delta stored in `__applied(event_id, key, delta jsonb)` and applies its negation, once | yes (its own applied row) | yes: a retraction backlinks the assertion, so it is causally after it |
| **Bounded recompute of a key** | `refreshTargets`, the coverage solver per scope, stop sequences per direction | `db.recompute(scope, fn)` is just a handler; the lint checks the scope key is bound | yes if the recompute is a pure function of the key's rows | yes |

The applied log is the one new table shape, created by the builder next to
any table declared with `deltas: true`: `<table>__applied (event_id TEXT,
key JSONB, delta JSONB, PRIMARY KEY (event_id, key))`, `@omit`, sharded with
its table, and deleted with its shard. It is also the audit trail the
dashboard can show for "why is this number what it is". **Narrowed by §8.3:**
with intent batching the batch and the checkpoint commit atomically, so the
log is not needed for idempotence; it is kept only on tables that declare
`undo`, as the contribution log an undo reads.

### 5.2 Linting non-incremental handlers

Static analysis of a TypeScript handler's SQL is not available (the SQL is a
tagged template built at runtime), but the atom-graphql plan already decided
to wrap the projector **tests** in a recording `SqlClient` and parse what each
handler ran. Add the incrementality rules to that pass, as test failures or
warnings:

| Rule | Catches |
|---|---|
| `UNBOUNDED_AGGREGATE`: `count/sum/avg/min/max/array_agg/string_agg` over a declared table with no equality predicate on a PK, FK, shard or declared `scope` column | "recount everything after each event" |
| `UNBOUNDED_WRITE`: `UPDATE`/`DELETE` on a declared table with no `WHERE`, or a `WHERE` that binds no key column | a handler that rewrites a whole table |
| `SELF_INSERT_SELECT`: `INSERT INTO t … SELECT … FROM t` without a key bound | rebuild-from-self |
| `STATEMENTS_PER_EVENT > N` (say 20) | loops over rows in TypeScript |
| `BLIND_COUNTER`: `SET col = col + …` outside `db.delta` | double counting under redelivery |

And one runtime metric that is cheap and decisive: at the end of each handler
transaction read `pg_stat_xact_user_tables` (`n_tup_ins + n_tup_upd +
n_tup_del` for the schema, in the current transaction) and export a histogram
`projector_rows_touched_per_event{projector}`. A handler whose p95 grows with
the shard's age is the non-incremental one; the dashboard (§6) shows it per
projector and per tag.

---

## 6. Runner dashboard metadata

What to expose, and where it comes from:

| Field | Source |
|---|---|
| tables, columns (type, nullability, comment), indexes (columns, predicate, opclass), views and their dependency order, enums | the parsed declaration (`BuiltRelationalProjector.declaration`) |
| shard root tag(s), shard column, cardinality limit, current root count, lanes (global + N shards) | declaration + `projection_shards` |
| per shard: checkpoint, lag to feed head, state (LIVE / CATCHING_UP / REPLAYING / DELETING / STANDBY), last error, events/s, rows touched per event p50/p95 | `projection_checkpoints`, the lane's metrics, `pg_stat_xact_user_tables` sampling |
| per table: live rows (`pg_stat_user_tables.n_live_tup`), size (`pg_total_relation_size`), partitions if any, index validity (`pg_index.indisvalid`), **drift**: declared-but-missing index or constraint, comment differs | catalog, refreshed every 60 s; drift is the class of bug the 2026-10-15 performance doc found (73 lost constraints, 219 lost indexes) |
| lease holder (pid, since, epoch) and standbys | `pg_locks` for the lease key, `projection_checkpoints.owner_epoch` |
| version, last diff applied (what, when, how long, which locks waited) | `projection_setup` with a `details jsonb` column |
| declared → written tables per tag (from the recorded-SQL test pass) | `projector-writes.generated.ts` |
| the reachability table of §1.4 (which subscribed tags reach the root, via which keys) | `tagsReaching` at build |

Serve it as JSON on `/api/projectors` and `/api/projectors/:id`, keep the SSE
stream for the live numbers, and keep `ProjectorState`'s fields as a subset so
the existing page keeps working. The "standby" state the liveness doc asked
for (Part 4.2) falls out of the lane state.

---

## 7. Risks, phases, effort, open questions

### 7.1 Risks

| Risk | Where it bites | Mitigation |
|---|---|---|
| Cross-shard writes from the global lane (`refreshTargets`-style) interleave with a shard's replay | Dispatch, CoverageTargets `scope_*` | `afterShardCatchUp` re-derives; the lint flags a shard handler that writes without the shard column |
| An event in two shards of one projection | any future cross-project act | refuse at build unless opted in (§1.2) |
| Read-your-writes regression if the waiter takes the minimum over shards | every consistency schema | ship the scope header with W2; until then the minimum is correct, just slower for young scopes |
| `jsonb_path_ops` rebuild on prod `events` under load | one `CREATE INDEX CONCURRENTLY` | the store already does this for the sequence index; off-hours |
| pgsql-ast-parser already chosen for DML capture; two parsers in the tree | tooling | unify on `pgsql-parser` (WASM, async); keep the recorded-SQL pass's output format |
| pg_trickle oracle comparison: the dev oracle compares whole tables, sharded tables are the union of shards | conformance tests | compare on the logical table; the shard column is `@omit`-able |
| Partition opt-in used on a table referenced by id | any schema | lint `PARTITION_KEY` refuses it |
| Handler version bumps replay every shard at once | large deployments | replay lanes run at bounded concurrency, lowest-lag first, live lanes untouched |

### 7.2 Phases

| Phase | Scope | Depends on | Effort |
|---|---|---|---|
| **0. Declarative API, intents, no shards** | `Projector.for` with `.table/.index/.view/.reference/.escape`, `pgsql-parser` parse + lint, catalog diff (add column, add/drop index, comments; replay on `.version`), metadata endpoints. **Intent handlers** (§8): the algebra (`upsert/delta/delete/undo/restate/raw`), per-key combining, unnest emission, batch + checkpoint in one transaction, batched reads via `RequestResolver`, pure handler tests. Port DemandPeriods, Dispatch, CoverageTargets (the last two exercise `restate`). `RelationalProjector` stays for the rest. | nothing | 10–13 days (was 6–8; +4–5 for intents) |
| **1. Logical shards** | `shardBy`, `ShardIndex`, membership on the existing per-projector subscription, per-shard checkpoints and lanes with bounded concurrency (a lane's batch is the unit §8 combines), global lane, cardinality check, per-shard replay and delete, `afterShardCatchUp`, the `undo` contribution log, `ctx.pending` for read-your-own-batch. Port NetworkModel. | phase 0 | 9–11 days (was 8–10) |
| **2. Shared feed and scoped RYW** | one feed per process fanned out over PubSub, lanes join at their checkpoint, gap filler removed, cone catch-up pushed into the history query, `projection_frontier` and the scope header in gql-api | phase 1, the shared-feed work, W2 for the header | 5–7 days |
| **3. Opt-ins** | `partitioned:` per table with ATTACH-based creation; bucket leases, or effect-cluster `Sharding` after W0 | phase 2, W0 for cluster | 4–6 days each, only when a measurement asks for it |
| Independent, now | `jsonb_path_ops` + `fastupdate=off` for `idx_lineage` | nothing | half a day |

### 7.3 Open questions, with recommended answers

1. **Which root for the network projections: network or project?** Per
   projection, as the owner proposed; default to `NetworkModelCreated` for
   `network_model`, `demand_periods`, `stop_sequences`, `schematic_maps`,
   `identification_*`, and to the project kinds for `dispatch`,
   `coverage_targets`, `questionnaire`, `traffic_count_planning`,
   `*_validations`, `survey_forms`, `project_memberships`. This matches the
   portability report's option B and leaves the roadmap's "shard = project
   cone" as the sync/authz unit, which is a different question.
2. **Multi-shard events: deliver to each, or refuse?** Refuse at build by
   default; `onManyShards: "each"` to opt in. Nothing in prod or dev needs it.
3. **Partition anything in phases 0–2?** No. Keep the lint and the opt-in so
   the option is not lost.
4. **Parser.** `pgsql-parser` (libpg_query) for declarations; keep
   `pgsql-ast-parser` only if the DML-capture work has already landed on it,
   otherwise one parser.
5. **Replay trigger.** Explicit `.version(n)`, not a source hash; the diff
   handles DDL, the version handles semantics.
6. **Read-your-writes scope.** `x-required-scope` beside
   `x-required-event-seq`; minimum-over-shards as the fallback. Belongs to W2
   but can ship in phase 2 if W2 is not there yet.
7. **Where the cardinality threshold lives.** In the declaration, with a
   library default; breach stops the projector, never merges.
8. **Should `subscribe` push `flat_ids @>` into SQL for cone catch-up?** Yes
   (§1.1); it is a 20-line change in the history query and is what the
   per-shard lanes need. It does not change the live step, which stays by
   sequence.

---

## 8. Intent batching: handlers return writes as data

Added 2026-10-15 on the owner's follow-up. The idea: a handler stays one
function per event and returns its writes as values; the runner collects the
intents of a batch of events, combines them per key, and emits one statement
per table and kind. Handlers read like today's; the database sees unnest
upserts instead of one transaction per event.

**Headline:** adopt it as the phase 0 handler contract. The cost is a combiner
and an emitter (small, pure, testable); the gain on dev is 19–240× in wall
time and 3–4× in WAL for a plain LWW projector (§8.6), and the event → table
write map, incrementality, shard routing and database-free handler tests all
come for free (§8.5). What it does not cover — handlers that must read what an
earlier event in the same batch wrote — is a minority (§8.4) and has two named
escape routes.

### 8.1 The intent algebra

Six kinds. The first four are the data intents the combiner understands; the
last two are ordered and break a batch.

```ts
type Stamp = { readonly at: DateTime.Utc; readonly event: EventId }   // total order: (occurred_at, id)

type Intent<T extends TableName = TableName> =
  | { kind: "upsert";  table: T; key: Key<T>; set: Partial<Row<T>>; stamp: Stamp; group?: StampGroup<T>; insert?: InsertOnly<T> }
  | { kind: "delta";   table: T; key: Key<T>; add: Partial<Numeric<T>>; event: EventId }
  | { kind: "delete";  table: T; key: Key<T>; stamp: Stamp }
  | { kind: "undo";    table: T; key: Key<T>; of: EventId }                    // subtract what `of` contributed
  | { kind: "restate"; table: T; key: Key<T> | Scope<T>; run: (db) => Effect<ReadonlyArray<DataIntent>> } // after the batch's data, deduped by key
  | { kind: "raw";     sql: Statement; writes: ReadonlyArray<TableName>; flagged: true }   // unbatched, in event order

type Handler<Tag> = (event: LiveEventNode<Reg, Tag>, ctx: HandlerContext) =>
  Effect.Effect<ReadonlyArray<Intent>, E, R>
```

- **`upsert`** is last-writer-wins by stamp. `group` names the LWW attribute
  group (`name`, `schedule`, `basis`, … as `DemandPeriodsProjector` has them;
  each group has its `<g>_at, <g>_event` columns, declared on the table as
  `lww: [...]`, §4.7). Without `group` the whole row is one group.
  `insert` carries insert-only columns (`created_at`, `defined_by`) set on
  first creation and never updated.
- **`delta`** adds to numeric columns. Time buckets are deltas on a composite
  key `(…, bucket)`. Sufficient statistics are deltas on `(n, sum, sumsq)`.
- **`delete`** removes by key, stamped so it can be ordered against an upsert
  of the same key (§8.2).
- **`undo`** subtracts the contribution a previous event made to a key, read
  from the contribution log (§8.3).
- **`restate`** is the "recompute this key from the rows" pattern that most of
  today's read-modify handlers are (`refreshTargets`, `restateTerminal`,
  `resolveScope`, `restateShape`): it runs **after** the batch's data intents
  are applied, in the same transaction, deduped by key, and may read the
  database (it sees the batch's writes) and return more data intents. It is
  the structured form of read-your-own-batch for the recompute case.
- **`raw`** is the escape hatch: a SQL statement with its written tables
  declared (the lint checks the statement's targets match), executed in event
  order with the batch flushed before and after it. It is flagged in the
  metadata and the only intent the incrementality lint has to look at.

**Typing against the declarations.** `.table("x", ddl\`…\`)` yields, from the
parsed statement, `Row<"x">` (column → TS type by a fixed map of Postgres
types), `Key<"x">` (the PK columns), `Numeric<"x">` (the integer / numeric
columns a delta may touch) and `StampGroup<"x">` (the `lww` groups). The
helpers are typed constructors:

```ts
upsert("demand_periods", { id: e.id }, { name: e.payload.newName }, stamp(e), { group: "name" })
delta("stop_activity", { stop_area_id, direction_id, bucket }, { boardings: +k }, e.id)
del("active_assertions", { id: e.immediateBacklinkIds.assertion }, stamp(e))
undo("stop_activity", { stop_area_id, direction_id, bucket }, e.immediateBacklinkIds.observation)
restate("scheduled_surveys", { scope: "terminal", id: e.id }, refreshTargets)
raw(sql`…`, { writes: ["posts", "surveys"] })
```

On Effect 3 the `Row<"x">` type is produced by a small codegen over the parsed
declaration (the same script that emits `reachability.generated.ts`, §1.4
option C); on effect-qb it is `Table.SelectOf` for free (§4.6).

### 8.2 Combining per key before emission

Postgres rejects a multi-row `INSERT … ON CONFLICT DO UPDATE` whose rows hit
the same target row twice ("ON CONFLICT DO UPDATE command cannot affect row a
second time"), and an `UPDATE … FROM unnest(…)` with two source rows for one
target applies one of them arbitrarily. So within a batch every data intent
is combined per `(table, key)` before emission. The rules, and why each
equals applying the intents one by one:

| Kind | Combine rule for two intents on one key | Equals sequential application because |
|---|---|---|
| **upsert** (LWW) | per stamp group, keep the `set` with the greater stamp; insert-only columns from the defining event | Sequential: `v₂ = s₂ > v₁.stamp ? set₂ : v₁` where `v₁ = s₁ > v₀.stamp ? set₁ : v₀`, so the result holds the value with `max(v₀.stamp, s₁, s₂)`. Combined: `max(s₁, s₂)` first, then against `v₀`: `max(v₀.stamp, max(s₁, s₂))`. `max` over a total order is associative and commutative, and the emitted `WHERE excluded.stamp > t.stamp` is the same guard the sequential statement uses. Idempotent: re-applying a stamp ≤ the stored one changes nothing. |
| **delta** | sum the `add` vectors; the same event id twice counts once | `(v₀ + d₁) + d₂ = v₀ + (d₁ + d₂)`: addition on integers and numerics is associative and commutative. Idempotence does not come from the arithmetic: it comes from exactly-once application, §8.3. |
| **delete vs upsert** | the greater stamp wins; a surviving delete is emitted as a delete, a surviving upsert as an upsert | Sequential with stamped deletes (a tombstone that a later-stamped upsert overrides and an older one does not) gives the row's state as the intent with `max` stamp; combined picks the same `max`. Condition: deletes must be stamped, or **causal**: when the delete's event backlinks the row's creation (`CoverageAssertionRetracted.assertion`), the creation is always delivered first, the combined order is the only order, and a plain `DELETE` with no tombstone is exact. Every delete in today's projectors is causal. A non-causal delete (delete by a foreign key, e.g. `TrafficCountLocationRemoved`'s cascade) needs the tombstone column or is a `raw`. |
| **undo** | `undo(of = e)` meets `delta` from `e` in the same batch: both drop (net zero, the log records `e` as applied-and-undone); otherwise undo stands and reads `e`'s contribution from the log at emission | Subtraction is the inverse of the addition it undoes; the log holds exactly what was added. Condition: an undo is causally after the event it undoes (a retraction backlinks the assertion), so the contribution is either in this batch or already logged. A second undo of the same event finds it marked undone and is dropped. |
| **restate** | dedupe by key; order by the first event that asked | Each restate is a pure function of the rows at its run time; running it once after all the batch's data intents gives the rows the last sequential run would have seen. Condition: a restate must not depend on *intermediate* states (it never does: it is a recompute). |
| **raw** | never combined | — |

Conditions, stated once: the stamp is a total order (`(occurred_at, id)`,
which the projectors already use); LWW groups are independent (one group's
combine never reads another's); deltas touch only columns declared numeric;
deletes are causal or stamped; undo and restate are causally after what they
read. Replay safety: a replay resets the shard's rows and checkpoint, so
every batch is applied once in a fresh state; at-least-once delivery from the
feed is filtered by sequence against the lane's checkpoint before intents are
built, so no batch contains an event the lane has already committed.

### 8.3 Emission

One statement per `(table, kind)`, in this order inside one transaction:

1. `SET LOCAL search_path` (as today);
2. deletes, children before parents in declared FK order (smart-tag FKs are
   not real constraints, so this is defensive; nothing today needs it);
3. upserts, parents before children; deltas; each as **one** statement over
   `unnest` arrays — one array parameter per column, typed, so the statement
   text is constant and the server caches its plan;
4. restates, deduped, each in event order of its first requester (they may
   add data intents, which are emitted as a second round of 2–3);
5. the checkpoint advance (`advanceCheckpoint`, fenced by epoch) and
   `COMMIT`.

`raw` intents and sequential handlers split a batch: everything before is
emitted (steps 2–4), the raw statement runs, and a new sub-batch starts. The
checkpoint is written once, at the end, so the whole batch still commits
atomically.

The SQL per kind, as benchmarked (§8.6), for a table with LWW groups `name`
and `basis`:

```sql
-- upsert: rows that may not exist yet (a creation in the batch)
INSERT INTO demand_periods (id, network_model_id, name, …, created_at, name_at, name_event, basis_at, basis_event)
SELECT u.* FROM unnest($1::text[], $2::text[], $3::text[], …) AS u(id, network_model_id, name, …)
ON CONFLICT (id) DO UPDATE SET
  name       = CASE WHEN (EXCLUDED.name_at, EXCLUDED.name_event) > (t.name_at, t.name_event) THEN EXCLUDED.name ELSE t.name END,
  name_at    = GREATEST(EXCLUDED.name_at, t.name_at),
  name_event = CASE WHEN (EXCLUDED.name_at, EXCLUDED.name_event) > (t.name_at, t.name_event) THEN EXCLUDED.name_event ELSE t.name_event END,
  basis      = …,                                     -- same shape per group
  updated_at = GREATEST(EXCLUDED.updated_at, t.updated_at)
-- (t is the target alias; insert-only columns are not in the SET list)

-- upsert: rows known to exist (only non-creating events in the batch): no INSERT path, no dead tuples for misses
UPDATE demand_periods t SET name = CASE WHEN (u.name_at, u.name_event) > (t.name_at, t.name_event) THEN u.name ELSE t.name END, …
FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::text[], …) AS u(id, name, name_at, name_event, …)
WHERE t.id = u.id

-- delta
INSERT INTO stop_activity (stop_area_id, direction_id, bucket, boardings, alightings)
SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::int[], $5::int[])
ON CONFLICT (stop_area_id, direction_id, bucket) DO UPDATE
  SET boardings = t.boardings + EXCLUDED.boardings, alightings = t.alightings + EXCLUDED.alightings

-- delete (causal)
DELETE FROM active_assertions WHERE id = ANY($1::text[])

-- delete (stamped, tombstone column)
UPDATE t SET deleted_at = u.at, deleted_event = u.ev FROM unnest(…) u WHERE t.id = u.id AND (u.at, u.ev) > (t.stamp_at, t.stamp_event)
```

Composite keys use `ON CONFLICT (k1, k2)` and `WHERE (t.k1, t.k2) = (u.k1, u.k2)`;
`unnest` with several arrays is positional, so the emitter asserts equal
lengths.

**Does atomicity make the applied log unnecessary for deltas?** For
idempotence, yes: the batch and the checkpoint commit together, a lane drops
any delivered event at or below its checkpoint, and an event id has one
sequence number (`events.id` is the primary key), so a delta is applied
exactly once per shard per replay generation. The log is still needed where
an **undo must find the original contribution**: `<table>__applied(event_id,
key, delta jsonb, undone_at)` is written by the delta emission (`INSERT …
SELECT FROM unnest` alongside the delta, same transaction) and read by undo
emission. Tables without undo (`deltas: true`, `undo: false`) get no log.
This replaces §5.1's "applied log for every delta table" with "contribution
log for undoable delta tables".

### 8.4 Reads

**Lookups batch per resolver.** A handler's reads go through Effect
`Request` / `RequestResolver`: `ctx.lookup.terminal(id)`,
`ctx.lookup.row("scheduled_surveys", key)`, `ctx.lookup.event(id)` (the
store's `getById`, already cached), `ctx.lookup.ancestor(event, "RouteDocumented")`.
The lane runs `Effect.forEach(events, handler, { batching: true })` in one
fiber, so on Effect 3 every request a handler makes in the same "step" is
collected and each resolver receives its batch once: one `SELECT … WHERE id =
ANY($1)` per table per batch, one event-store fetch per batch. Resolvers read
the state **as of the batch start** (the transaction's snapshot) plus nothing
of the batch's own intents.

**Read-your-own-batch.** A handler that needs what an earlier event of the
same batch wrote has two routes:

- **fold in memory:** `ctx.pending(table, key)` returns the combined intent
  for that key so far, merged over the resolver's row by the same combine
  rules (§8.2); the handler sees the row as the sequential runner would. This
  covers "does the row exist / what is its current stamp" questions.
- **sequential:** `.on(tag, handler, { sequential: true })` flushes the batch
  before the handler runs and runs it alone in its own transaction, as today.
  It is the correct choice when the handler's read is a *search* (not a key
  lookup) over rows the batch may have changed.

**Inventory of today's imperative handlers** (the 15 enabled projectors in
`apps/projectors-runner/src`, plus `stop_heatmap`; read = a `SELECT` of
projection state before a write, or a write whose SQL reads other projection
rows):

| Projector | Handlers | Sites that read projection state | Pattern under intents |
|---|---:|---|---|
| demand_periods, survey_forms, schematic_maps, network_publications, onboard_survey_validations, frequency_survey_validations, identification_observations, stop_heatmap | 8 / 4 / 4 / 4 / 3 / 3 / 5 / 1 | none | **pure intents** (upsert / delete, all causal) |
| dispatch | 22 | `refreshTargets` (`UPDATE … FROM routes/terminals/zones`, `DispatchProjector.ts:~700-800`), called from 10 handlers | **restate** keyed by `{ terminalId \| routeId \| schedulingId \| zoneId }`; the replica upserts stay pure |
| coverage_targets | 20 | `loadAssertions` + `isDescoped` (`:109-126`) → TS solver → block rows; `resolveProjectAndRoutes` reads `scope_directions` (`:231-242`); `CoverageAssertionRetracted` reads the deleted rows' scope via `RETURNING` (`:958-966`) | **restate** by scope `(project, module, day, direction)`; the retraction's `RETURNING` becomes a `ctx.lookup.row("active_assertions", id)` before the `delete` |
| network_model | 72 | `restateTerminal/Agency/…` from `network_endings` (`:270-330`); `refreshRouteShape` after `RETURNING route_id` (`:303-312`); survey-acceptance standing count (`:246-262`); network timezone from projects (`:70-80`); `resolveOrganizationNetworkSlugs` (`:83-130`); project snapshots `INSERT INTO *_snapshots … SELECT FROM terminals/routes/…` (`:3943`, `:4061`) | **restate** by entity id (endings, shape, timezone, slugs by org, acceptance standing: 11 sites); **sequential** for the two snapshot handlers (they copy whole tables at a cutoff and must see every prior write) |
| identification_processing | 20 | `endDirection` `RETURNING route_id` → `restateShape` (`:185-212`); terminal-resolution clustering reads `unresolved_endpoint_names` | **restate** by route; the clustering is a view today, no change |
| display_aliases | 19 | `scopes` lookup by ancestor closure, own alias, held aliases with a prefix `LIKE` (`:75-96`) to allocate a unique short alias | **sequential**: allocation is a search over rows the batch may add; or fold in memory with a per-batch allocation set (`ctx.pending` over a prefix is not a key lookup, so sequential is the honest default) |
| project_memberships | 6 | `SELECT auth_system_id FROM accounts WHERE email` to match an invitation (`:168-170`) | **restate** by email (`UPDATE project_invitations … FROM accounts`), or `ctx.lookup.row("accounts", { email })` with `ctx.pending`; the account and the invitation are causally unrelated, so the restate is the order-insensitive form anyway |
| questionnaire | 36 | copies a schema row into a preset version (`:700-713`) | `ctx.lookup.row` + upsert; the source backlinks the publication, so it is causally earlier and never in the same batch |
| traffic_count_planning | 26 | cascade deletes by location through subselects (`:453-468`); `SELECT project_id FROM schemes` before `explodeSlots` (`:707-716`), which loops `Effect.forEach` over slots (`:71-125`) | cascades as **raw** (non-causal delete by FK) or as stamped deletes once the child rows carry `location_id`; `explodeSlots` as **restate** by scheme |
| stop_sequences | 0 `.handle` (a `FreeRelationalProjector` with a dirty set and a 5 s worker calling `recompute_stop_sequences`) | the worker | already a debounced **restate**; keep its worker, feed the dirty set from intents |

Totals: 8 projectors are pure; 5 need only `restate`; 2 need `sequential`
on a handful of handlers (`display_aliases` allocation, `network_model`
snapshots); 1 needs `raw` for non-causal cascades. No handler needs
`ctx.pending` strictly; it is a convenience that keeps `project_memberships`
and `questionnaire` as key lookups.

### 8.5 What it makes free

- **The event → tables write map.** Each intent names its table; the lane
  records `(tag → tables, kinds)` as it runs, and a pure "dry run" of each
  handler over a fixture event gives the static map without a database. The
  recorded-SQL capture planned in `2026-10-15-atom-graphql-engine-implementation.md:811`
  is no longer needed for intent handlers; it stays for `raw`.
- **Incrementality by construction.** `upsert`, `delta`, `delete`, `undo` are
  O(1) per key; `restate` is bounded by its key's rows; only `raw` can run an
  unbounded statement, so the §5.2 lint runs over `raw` statements only, and
  the dashboard lists them.
- **Routing by shard.** Every intent carries its key, and the shard column is
  part of the key of a sharded table (the builder adds it from `ctx.shard`),
  so a batch's intents split by shard without parsing anything; a handler that
  emits an intent for another shard is a lint error.
- **Pure handler tests.** `handler(event, ctxFromFixture)` returns intents;
  assert on them (`expect(intents).toContainEqual(upsert(…))`) with no
  database and no `SchemaSqlClient` mock. The combiner and emitter get their
  own property tests: for random intent sequences, `apply(combine(xs)) ==
  foldLeft(apply, xs)` on an in-memory table, which is the §8.2 proof as a
  test.
- **Observability.** Per batch: events, intents by kind, combined rows per
  table, statements, rows affected — all available before SQL runs, so the
  dashboard's "rows touched per event" (§5.2) becomes exact rather than
  sampled.

### 8.6 Benchmark on dev, measured

Setup: the `demand_periods` table shape (13 columns, two LWW groups, PK on
`id`, one secondary index) and a `projection_checkpoints` table, in a scratch
schema `zz_intent_bench` created and dropped by the driver (node + `pg`,
session scratchpad; nothing added to the repo). Each batch of N events is
N/2 `DemandPeriodDefined` (new ids) followed by N/2 `DemandPeriodRenamed`
targeting those ids with a later stamp, so every key is touched twice and the
combiner has work to do. Three strategies, three repetitions each, median
wall time, round trips counted as client queries, WAL from
`pg_wal_lsn_diff(pg_current_wal_lsn())` around the run (minimum of the three
repetitions; the per-event figure at N = 100 is inflated by full-page images
of first-touched pages and is not reported):

- **(a) today:** one transaction per event — `BEGIN`, `SET LOCAL
  search_path`, the handler's statement(s) (`INSERT … ON CONFLICT DO NOTHING`
  for a definition; two guarded `UPDATE`s for a rename), the fenced checkpoint
  upsert, `COMMIT` (`RelationalProjector.ts:919-934`).
- **(c) per-event statements, one transaction per batch:** the same
  statements, one `BEGIN`/checkpoint/`COMMIT` around the batch. Isolates the
  cost of per-event commits from the cost of per-event statements.
- **(b) combined intents:** the batch combined per key in memory and emitted
  as one `INSERT … SELECT FROM unnest(…) ON CONFLICT DO UPDATE` (rows with a
  definition in the batch) plus one `UPDATE … FROM unnest(…)` (rows without),
  then the checkpoint, in one transaction.

| N | Strategy | Wall (median) | Round trips | WAL / event |
|---:|---|---:|---:|---:|
| 100 | (a) per-event transactions | 185 ms | 550 | — |
| 100 | (c) per-event statements, one txn | 38 ms | 154 | — |
| 100 | **(b) combined unnest** | **3.3 ms** | **5** | — |
| 1,000 | (a) | 1,808 ms | 5,500 | 689 B |
| 1,000 | (c) | 145 ms | 1,504 | 486 B |
| 1,000 | **(b)** | **7.6 ms** | **5** | **188 B** |
| 10,000 | (a) | 14,395 ms | 55,000 | 846 B |
| 10,000 | (c) | 1,516 ms | 15,004 | 516 B |
| 10,000 | **(b)** | **57 ms** | **5** | **199 B** |

The final rows were identical across strategies for every N (checked by the
driver). Reading the table:

- Per event, (a) costs ~1.5–1.8 ms, almost all of it the five round trips and
  the commit; (c) ~0.15 ms, the statement round trips; (b) ~6 µs.
- (b) over (a): **56× at N = 100, 238× at N = 1,000, 252× at N = 10,000**.
  (b) over (c): 12×, 19×, 27×. The combiner's own cost (JS Map over N keys)
  is inside the (b) numbers.
- WAL: (b) writes 3.5–4.3× less than (a) per event, because one heap tuple
  per key replaces one tuple per statement (the rename's two `UPDATE`s each
  create a new tuple version) and there is one commit record per batch.
- The dev runner's live path is not the catch-up path: live batches are
  small (a chain append is 1–20 events), so the win at N = 100 is the one
  that matters for live, and it is still 56×. Catch-up and replay are where
  N = 1,000–10,000 batches happen, and they are the cases §3.4 wants cheap.

Caveat: the benchmark has no PostGIS columns and no `restate`; a projector
with a `restate` per event (dispatch's `refreshTargets`) keeps that cost, but
once per key per batch rather than once per event.

### 8.7 Phasing and effort

It belongs in **phase 0**, as the handler contract from the start. The
alternative — port three projectors to `db.lww/db.upsert` that execute, then
port them again to intents — pays the port twice and leaves `RelationalProjector`
semantics (one transaction per event) in the new API. Concretely:

- Phase 0 gains: the `Intent` types and constructors, the per-key combiner
  (pure, property-tested), the unnest emitter per kind, the batch runner
  (`Effect.forEach … { batching: true }`, flush on `raw`/`sequential`,
  checkpoint in the batch transaction), the `RequestResolver`s for row,
  reference and event lookups, and `restate`. +4–5 days → **10–13 days**.
- Phase 1 gains: the contribution log and `undo` emission (`delta` tables are
  phase 1 material anyway), `ctx.pending`, and intents keyed by shard
  (`ctx.shard` in the key). +1 day → **9–11 days**.
- Phase 2 is unchanged: the shared feed hands each lane its batch; batch size
  is the lane's queue length at wake-up, capped (1,000 is a reasonable cap
  from §8.6: 7.6 ms per batch).

No change to phase 3. The one migration-order change: port
`CoverageTargetsProjector` in phase 0 (it was already listed) because its
solver is the canonical `restate`, and keep `NetworkModelProjector` in phase 1
where `sequential` for its snapshots is exercised.

---

## Sources

- Code: `packages/graph-eventstore/src/RelationalProjector.ts`,
  `ProjectorSetup.ts`, `ProjectorLease.ts`, `PostgresLiveDelivery.ts`,
  `LineageEventFilter.ts`, `GraphEventStoreClientPostgres.ts`,
  `EventRegistry.ts`, `InMemoryProjector.ts`;
  `apps/projectors-runner/src/{index,DemandPeriodsProjector,DispatchProjector,NetworkModelProjector,CoverageTargetsProjector,resolveOrgId}.ts`;
  `packages/pg-trickle-projector/src/{Declaration,Check,Consolidate,Deploy,SmartTags,STProjector,RenderSilver}.ts`;
  `apps/gql-api/{schemas.ts,src/consistency.ts}`;
  `apps/gql-api/node_modules/graphile-build-pg/dist/plugins/{PgTablesPlugin,PgFakeConstraintsPlugin}.js` (PostGraphile 5.1.5 / graphile-build-pg 5.1.4).
- Plans and notes: `docs/architecture/roadmap.md` (decisions of 2026-10-10/11,
  open question "shard unit"), `docs/plans/2026-10-11-read-model-portability.md`
  §1, `docs/plans/2026-10-14-event-design-migration.md` (§2.2 on TS2589, slice
  0 counts), `docs/plans/2026-10-15-read-model-query-performance.md` (lost
  indexes, query shapes, measurement method),
  `docs/plans/2026-09-27-projector-runner-liveness-followup.md`,
  `docs/plans/2026-10-15-atom-graphql-engine-implementation.md:809-814`
  (pgsql-ast-parser for recorded writes); memory notes
  `project_projector_architecture_direction`, `project_projector_leases`,
  `feedback_projectors_order_insensitive`,
  `project_no_event_ordering_reference_after_surveys`,
  `project_query_layer_scoped_frontiers`.
- References: `.repos/effect-qb` (README "Defining Tables",
  `packages/querybuilder/src/postgres/{table,schema-management}.ts`,
  `packages/querybuilder/src/postgres/internal/schema-ddl.ts`,
  `packages/database/src/postgres/pull.ts`); `.repos/constructive`
  (`pgpm/diff/README.md`, `pgpm/ast/README.md`);
  `.repos/effect-v4/packages/effect/src/cluster/{Sharding,ShardingConfig,RunnerStorage}.ts`.
- PostgreSQL 18 documentation: *Table Partitioning* (declarative partitioning
  limitations: unique constraints must include the partition key; partition
  maintenance: `CREATE TABLE … PARTITION OF` takes ACCESS EXCLUSIVE on the
  parent, `ATTACH` takes SHARE UPDATE EXCLUSIVE; `DETACH … CONCURRENTLY` runs
  in two transactions; planning cost with many partitions), *CREATE INDEX*
  (`CONCURRENTLY` not supported on partitioned tables), *jsonb Indexing*
  (`jsonb_path_ops`), *GIN Fast Update Technique*, *Explicit Locking* (lock
  modes). Each claim marked "measured" was reproduced on dev as described.
- Parser checks: `pgsql-ast-parser` 12 and `pgsql-parser` (libpg_query 17)
  installed in the session scratchpad and run against the DDL shapes listed
  in §4.2.
- Intent benchmark (§8.6): a node + `pg` driver in the session scratchpad
  against the dev database, scratch schema `zz_intent_bench` created and
  dropped by the driver; Effect 3 request batching per
  `Effect.forEach(…, { batching: true })` and `RequestResolver`; PostgreSQL
  docs, *INSERT* ("ON CONFLICT DO UPDATE command cannot affect row a second
  time").
