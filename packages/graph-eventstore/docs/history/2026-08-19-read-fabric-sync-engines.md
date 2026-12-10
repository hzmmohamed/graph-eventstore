> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-19-read-fabric-sync-engines.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Read-fabric redesign — relational sync engines, pg_trickle, and the storage carve

**Date:** 2026-08-19 (discussion 2026-08-18/19)
**Status:** accepted — synthesis informed pg-trickle-ts-api design, which was implemented
**Trigger:** PowerSync / ElectricSQL maturing; pg_trickle (efficient IVM inside Postgres,
materialized as REAL tables); the standing "what do I synchronize?" grappling on every
mobile feature.
**Companions:** `2026-08-17-entity-identity-regimes.md` (P11–P13 trilogy),
`2026-08-07-sync-design-index.md` (the deferred sync arc — Problem A corpus),
domain-modeling principles P15 (granularity/negative space), §11 judgment grammar
(guarded negation / watermarks), §14 Ditto (visible staleness).

---

## 1. Two sync problems, only one of which is ours

The whole prior sync arc carried two different problems under one word:

- **Problem A — chronicle ingestion (mobile → hub).** Multi-writer, causally
  structured, needs admission checks, invariants, eventually witnesses. The
  down-set/cone structure (order ideals over the event DAG) exists because a
  *writer's* events must arrive with their causal closure or they are unverifiable.
  Nothing off the shelf does this. This is what ReplicationStreams / the scope
  grammar / the trust machinery were designed for.
- **Problem B — state fan-out (hub → any client).** Single-writer: the hub authors
  every projection row. No causal structure to preserve; no trust question beyond
  ordinary row-level authorization — **a JWT is honestly sufficient here**, precisely
  because this path carries no multi-writer claims. Commodity problem; PowerSync and
  Electric are commodity solutions to it.

The proposal is NOT a retreat from the event store. The write path (events, admission,
the DAG) is untouched. It replaces the **read delivery** stack: Postgraphile + mesh +
codegen + request-response → sync engine + local queries. Current Electric is
read-path-only and PowerSync routes uploads through our backend anyway — the engines
structurally *cannot* eat Problem A, which is reassuring rather than limiting.

The elegance transfers rather than dies: a PowerSync bucket / Electric shape **is** a
declarative sync scope with a lifecycle — the replication-scope concept on the
relational substrate, minus the causal-closure requirement that substrate doesn't need.

## 2. The what-to-synchronize rule

**Sync the chronicle where the client writes or solves; sync state where the client
only reads.** (P13 applied to transport.)

- **Mobile:** own observations are chronicle — local by construction. Consumed
  context splits into two piles with different transports:
  1. **The authoring cone** — anything the FR will *backlink* (terminals, routes,
     assignments, own history) must exist locally as events regardless (you need the
     ancestry to author). Local SQLite projections over the replicated cone are free;
     syncing the same entities again as PowerSync rows would be redundant.
  2. **Hub-computed aggregates the device can't derive** — other FRs' progress,
     project-wide quota status, folds over events outside the cone. Pure Problem-B
     reads → PowerSync rows or plain fetches.
  PowerSync on mobile is therefore narrower than "replace GraphQL": it covers pile 2
  only; pile 1 was never GraphQL's job — it's the event-sync path.
- **Web:** pure reader, aggregator, online-assumed → Problem B entirely. No events
  cross that wire.

This dissolves the per-feature grappling: we were forced to choose events-vs-state per
feature because one pipe carried both audiences.

## 3. pg_trickle as the projector backend

Stream tables are **real tables**: sync engines (and Postgraphile) cannot distinguish
a projection from a mutated entity table — projections become sync-transparent. The
docs map onto our machinery nearly point-for-point:

| pg_trickle | ours today |
| --- | --- |
| tiered refresh (hot/warm/cold), per-table schedules | per-projector cadence tuning, hand-rolled |
| `schedule => 'calculated'` chained STs | dirty-trigger propagation (incl. the class of bug where analytics forgot reference events) |
| Pattern 2 + `append_only => true` | projector over the append-only events table |
| medallion bronze/silver/gold | events / per-tag typed tables / projections |

**The registry→silver compiler:** the EventRegistry already knows every tag's payload
schema and backlinks — a small compiler can emit one typed stream table per event tag
(payload fields and backlink ids as real columns). Gold projections become plain SQL
over typed columns instead of JSONB extraction. This is the bilingual registry gaining
a third compilation target.

**Portability triage of the 18 projectors:** the list/current-state family ports
(planning, memberships, devices, campaigns — `DISTINCT ON` latest-per-key is exactly
the changelog-dialect LWW fold). What does NOT port: stop-sequence reconstruction, the
identification pipeline, map-matching, IPF OD analytics, probably the coverage solver
(interval union + specificity-wins would be GROUP_RESCAN-grade). End state: the boring
two-thirds become declarative SQL; the surviving code projectors are the ones *earning*
their process. Both write tables; readers don't care.

**pg_trickle is "the arrow":** it materializes whichever side is derived, per
subdomain. Chronicle points log→state (events primary, STs derive the relational
face); changelog points state→log (tables primary, CDC STs derive the audit shadow).
One extension, both arrow directions — P12's "arrow of derivation" becomes per-subdomain
configuration instead of an architecture war.

**Watch-items:** trigger-based CDC taxes the event-append transaction — the
load-bearing benchmark before migrating busy projectors (`append_only` halves it; WAL
CDC mode exists). PgBouncer: `pooler_compatibility_mode` joins our existing
LISTEN/NOTIFY pooling gotchas — same DB hosts both.

**PORTING DISCIPLINE (learned on the first ported projector, 2026-08-19): port the
PROJECTION, not the PROJECTOR.** pg_trickle takes a materialized-view DEFINITION and
makes it incremental; the JS projector code IS hand-rolled incremental computation —
transliterating handler logic imports its bugs. Author the desired STATE as a query
over the chronicle. Corollary: **projection schema ≠ event ids** — relationships get
composite natural keys ((project_id, user_id) for memberships, (project_id, email)
for invitations), not event-id PKs. The declarative rewrite of
ProjectMembershipsProjector dissolved two latent bugs the event-id PK caused:
(a) entity ALIASING (a membership named by both its plan and its upgrading
designation event; a removal referencing the "wrong" alias silently missed the row —
made worse by the fact that no command emits FieldResearcherRemovedFromProject yet,
so the referencing convention is still unwritten), and (b) DUPLICATE ROWS
(re-designation after removal inserts under a new event id). Latest-event-wins per
relationship key makes both impossible. Experiment:
`experiments/pg_trickle/01-project-memberships.sql`.

**Scheduling facts confirmed from the pg_trickle reference (2026-08-19):**
`'calculated'` = intermediate nodes inherit the TIGHTEST cadence of downstream
dependents; explicit intervals go on consumer-facing STs only; within a pass the
scheduler refreshes dependencies first, so end-to-end staleness ≈ the consumer ST's
schedule, NOT additive across layers. (PATTERNS.md shows the opposite layout —
docs contradict; experiment adjudicates.) IMMEDIATE bypasses the scheduler and does
NOT propagate: cascading IMMEDIATE is supported but must be declared per ST — the
"silver is IMMEDIATE iff any dependent is IMMEDIATE" inference is OURS to implement
in the registry→silver compiler. CDC numbers: trigger mode ~2–15 µs/row on the
write path (much smaller than feared), WAL mode zero write-path cost with ≤~1 s lag
(`wal_level=logical` + slot); default `auto` starts on triggers and upgrades to WAL —
adopted. `temporal => true` = SCD-2 validity columns (`__pgt_valid_from/to`),
as-of by plain predicate — a memoized as-of / mechanical audit shadow for
changelog-grade subdomains; young feature, deferred. Sidecar migration of
is_synced/is_replicated off the events table (append-only unblock): implemented
(WIP commit).

## 4. The three rungs and the storage carve

The discussion kept circling three distinct propositions:

1. **pg_trickle as projector backend** — events stay primary; projections become
   stream tables. (Adopt now.)
2. **Per-subdomain storage** — some subdomains become real mutable tables + CDC, some
   draft/publish tables, observations stay event rows. (Where this converges.)
3. **Full relational overhaul** — everything becomes tables; ES retired as
   architecture, kept as modeling discipline. (Overshoots.)

**Rung 3 is wrong for the same reason "event-source everything" was: uniformity was
the sin both times.** ES-everywhere forced chronicle vocabulary onto construction
subdomains (P11); relational-everywhere would force mutable-entity semantics onto the
chronicle subdomains — the ones where the product actually lives (retroactive
reinterpretation, rebuild-with-different-logic, audit-as-product). P13's allocation
rule cuts both ways.

**The carve criterion (sharpening P13): who authors the base writes, and from
where.**

- Offline / mobile-authored → event rows (chronicle pipe, admission, cones).
- Online / web-authored construction → real tables + FKs + pg_trickle CDC shadow.

Subdomain walkthrough (the trilogy predicts each):

- **Network model** (terminals, stops, routes): curated on web, online, by analysts —
  P11 *construction* regime, where entity models are correct, not a compromise.
  Mobile never mutates it directly (identification *observations* stay events; the
  pipeline feeds curation). → tables + CDC. No loss.
- **Questionnaire schemas:** drafted online, punctuated by publish → draft table +
  versions table + publish act. The "versioning framework core" = the trilingual
  registry's versioned dialect arriving via SQL: framework owns mechanics
  (draft/version tables, snapshot freezing, as-of views); domain declares the
  **crossing trigger** (explicit publish command, CDC predicate, column change…).
  The network-model-per-project observation confirms the abstraction: same mechanics,
  different crossing (project archival as implicit publish).
- **Observations** (locations, survey events, counting runs): mobile, offline,
  append-only, chronicle audience → event rows. Relational conversion buys nothing:
  an immutable insert-only row *is* an event; only the substrate question remains.
- **Assertions / regime C** (coverage): ports cleanly to ANY substrate — assertion =
  insert-only row; retraction = row with FK to the assertion; solver = view. The
  OR-set property came from retraction targeting the assertion *id*; an FK does that.
  (Honest concession: regime C is substrate-independent.)

**Derive, don't explode.** Resist per-tag event tables with FKs at the *base* layer —
the silver compiler provides full relational modeling (joins, indexes, spatial) at the
*derived* layer, while the uniform events table keeps: one sync pipe for everything
mobile-authored; one admission point; the registry as single source of truth (schemas,
domain-docs, silver DDL); and **content-addressed ids as PKs even in a row world** —
client-generated deterministic ids make PowerSync's at-least-once upload idempotent
for free (convergence doctrine paying rent in commodity clothing).

**What honestly gets simpler relationally:** `CampaignNameUniqueInProject` — the
precondition, two filters, the archival dance, plus the §15 conflict declaration —
becomes `UNIQUE (project_id, normalized_name) WHERE NOT archived`. Transactional,
race-free, one line. The invariant/conflict machinery is a reimplementation of what
Postgres constraints give centrally-admitted writes for free; it still earns its keep
for offline multi-writer subdomains (constraints can't reach a disconnected phone),
but for web-authored construction subdomains it is pure tax. Rung 2 refunds that tax
where safe. Rule of placement: **the Postgres constraint is the backstop, not the
policy** — commands remain the agile rule layer on top.

## 5. Write-path authority — how the engines actually handle writes

Neither engine solves distributed constraint enforcement, **because both refused the
problem — deliberately**:

- The PK-required / LWW-register / rich-CRDT design was the *old* Electric
  (2022–23), abandoned in the rewrite. Current Electric is read-path only; writes go
  through your API into Postgres where constraints enforce transactionally; results
  sync back down. TanStack DB is built around exactly this loop (optimistic overlay →
  your API → authoritative synced state replaces or rolls back).
- PowerSync: local writes land optimistically in SQLite and enter an ordered **upload
  queue** → your `uploadData` callback → your backend validates and writes; server
  state overwrites local on next sync. **Operational sharp edge:** the queue is
  ordered and blocking — a rejected write you don't explicitly discard/transform
  stalls that device's sync entirely. Rejection handling is our code.

Uniqueness on a client without the whole table: enforced nowhere, by anyone — CALM
again (uniqueness is non-monotone; needs coordination). Every honest local-first stack
converges on our own two options: (1) global enforcement = server-side admission (the
command runs where all the data is), (2) multi-writer semantics = admit locally,
surface and repair (the engines implement exactly this as server-rejection +
sync-back). The "constraints are rigid data-modeling, not agile app code" worry
resolves: rigidity at the hub is the *feature* (the one unbypassable enforcement
point); flexibility lives in commands above it.

**Structural consequence for the ladder: the command/write API survives every rung,
including the last.** Both engines assume the backend owns writes. "Removing GraphQL"
only ever removes the read stack; the mutation side (auto-generated from the registry)
is never on the chopping block — it may eventually become plain RPC if GraphQL stops
earning its place there.

## 6. The migration ladder

1. **pg_trickle inside the event-store DB.** Migrate some/all projections to stream
   tables in the same database; delete the separate read DB; **repoint Postgraphile**
   (STs are real tables — it serves them without knowing anything changed). Isolates
   the pg_trickle variable completely. Benchmarks first: CDC trigger overhead on the
   append path; differential refresh over JSONB extraction; one LWW projection
   (ProjectMemberships-shaped) + one silver-style typed table for a busy tag.
2. **Electric on the web.** Deploy Electric; migrate read queries incrementally
   GraphQL → TanStack DB (or PGlite) collections; when the last read query moves,
   delete Postgraphile + mesh + GraphQL codegen. Still fully event-sourced.
3. **Mobile.** Remove GraphQL reads via the two-pile split (§2): authoring cone via
   event replication (needed anyway for ancestry), hub aggregates via PowerSync
   (schema-as-views: data lands in a schemaless JSON store, schema applied as views —
   schema evolution without re-sync) or plain fetches.
4. **Per-subdomain de-event-sourcing** (the §4 carve), **optional and per-subdomain —
   the ladder is never forced to finish.** Network model → tables while observations
   stay chronicle indefinitely.

Rung 1 stands alone and prices rung 2. Rungs are order-independent on the read path
(see §9 — the closure-tracked client contract makes the transport swappable).

## 7. The client tier — replicas, caches, and soundness

### 7.1 The spectrum

- **remote request** — pay per query
- **remote LIVE query** — pay per query, stay coherent (Electric Circuits, §8)
- **ephemeral synced replica** — pay per session (initial shape sync)
- **persistent synced replica** — pay once, deltas thereafter

**Ephemeral in-memory is PGlite's default** (`new PGlite()` with no dataDir;
persistence via IndexedDB/OPFS is opt-in), and TanStack DB collections are in-memory
by default — the ephemeral pattern is mainstream usage, not a workaround. For the web
(online-assumed; the offline-web premise is fragile — you needed the network to open
the tab), **persistence buys only cold-start delta sync**: a later opt-in optimization
(OPFS), not an architecture decision. The UX payoff — no skeletons, instant search,
pagination becoming unnecessary — comes from completeness + liveness, which ephemeral
delivers. Caveats: multi-tab = copy per tab or PGlite shared-worker mode; WASM memory
ceiling in the hundreds of MB — working sets only, another reason the GPS corpus stays
server-side behind gold tables.

**A synced replica is a cache that comes with a coherence protocol.** The hard part of
caching was never storage; it was invalidation — and invalidation is the sync engine's
whole job.

### 7.2 Three tiers of predicates: build / ship / show

- **Build** (server, pg_trickle gold): what exists for ALL users — tailored view,
  exactly the needed columns.
- **Ship** (shape/scope): what THIS SESSION needs — identity-parameterized, complete
  within its predicate.
- **Show** (local query): what THIS INSTANT renders — search/filter/sort/paginate,
  sound because tier 2 guaranteed completeness.

Corollary: **parameterize shapes by identity, not by intent.** Project id, user id =
stable session facts → long-lived shapes. Search strings, filters = volatile intent →
local evaluation. A search-string-parameterized shape is a category error: it rebuilds
question-keyed partiality on top of a sync engine and re-loses negative answers.

Tension worth noting: the better the tailored gold tables, the thinner the local
engine needs to be — server-side shaping and client-side SQL richness trade off. At
session-scope volumes, TanStack DB (no WASM weight, incremental live queries)
satisfies the architecture; PGlite earns its multi-MB when local SQL semantics
actually matter (multi-shape joins, spatial on map views, the isomorphic-SQL idiom).
Let the map views decide. **Verify PostGIS-in-PGlite before load-bearing plans**
(pgvector is solid; PostGIS was still maturing as of early 2026).

### 7.3 Memo of answers vs store of facts

**A GraphQL cache is a memo of answers (keyed by question). A synced replica is a
store of facts (keyed by scope, with a completeness contract).** The contract is the
invariant — not persistence, not the query engine.

The sharpest diagnostic: **negative answers.** Searching a partial cache and finding
nothing means "none among what I happened to fetch." Searching a complete synced scope
and finding nothing is sound: "none in the project, as of the sync frontier."
Completeness is what lets absence carry information — P15's attested-interval
principle (empty array inside an attested interval = "watched, saw none") applied to
the read path.

**Apollo / normalized caches:** normalization solves *coherence among answers* (one
entity per `__typename:id`; updates propagate to every rendered query) — not
*completeness against the world*. Normalization applies to NODES, never to
MEMBERSHIP: a list field is cached under field+arguments; membership stays
question-keyed; differently-parameterized lists don't compose; no third list is
derivable locally. Entities are field-partial besides (only fields some past selection
requested). The deficiency is inherited from the **protocol**: GraphQL transports
answers to questions; shape sync transports a predicate's worth of facts plus deltas.
The ladder of read-path designs:

1. **Response cache** — memo of answers; repeated entities drift.
2. **Normalized cache** — memo of answers + shared identity map; coherent among its
   answers, partial at both grains, invalidation is heuristics (TTL/refetch).
3. **Synced scope replica** — store of facts; complete membership, whole tailored
   rows, sync = invalidation protocol.

Each rung fixes the previous rung's characteristic bug (2: update propagation;
3: soundness + staleness). The `writeFragment`/refetchQueries/evict boilerplate in the
current web app is a running measure of what rung 2 costs over rung 3 — the genre of
code that disappears when a new row entering the shape IS the list update.

Apollo does **not** share resolvers between server and client — `@client` fields and
field policies are for local state; running an executable schema in the browser
against the cache is possible but off the paved road, and yields the same *language*,
not the same *answers*.

## 8. Electric Circuits — projection tier vs live-query tier

(electric.ax blog 2026-07-17; research preview.) Server-side DBSP over Z-sets,
tailing Postgres **logical replication** (zero overhead on the write transaction —
vs pg_trickle's trigger CDC taxing the append path). Circuits hold **membership
only** — keys + signed counts in Roaring bitmaps (7–9 KiB/live query; 10k concurrent
queries demonstrated); rows stay in Postgres and are fetched on membership flips;
deltas stream to clients over Durable Streams via the shape-compatible API.

**Not a competitor to pg_trickle — a different tier:**

| | pg_trickle stream tables | Electric Circuits |
| --- | --- | --- |
| defines | developer DDL, named, few | app-registered at runtime, thousands |
| artifact kind | domain projection | UI view |
| stores | full result set, durable, indexed, queryable/joinable/chainable | ephemeral membership; not a substrate — terminates at a client |
| freshness | scheduled batched differential (a feature for expensive folds) | per-commit push (a feature for on-screen views) |
| CDC cost | triggers on the write path | replication tail — free for writers |

Circuits = the "hub IVM for domain projections / client IVM for view queries"
discipline with the view-query half moved server-side and deduplicated across
identical queries. It adds the **remote live query** spectrum point and attacks
exactly the cases previously consigned to remote fetching: dynamic-filter views over
unsyncable corpora (3,000-survey list with ad-hoc filters — membership maintained
server-side, flips streamed) and live aggregates over huge data (sum/min/max over
millions of GPS rows — only aggregate deltas cross the wire). It also softens shape
churn (ad-hoc registration vs semi-static shape definitions). Amendment to the
"reads move to the client" claim: reads move to the client *or to the replication
tail* — Postgres still serves indexed lookups on membership flips.

Slot it at the END of the ladder: research preview, narrow SQL subset, most likely
piece to change shape.

**Web app layering:** (1) base + projections in Postgres; (2) ephemeral
PGlite/TanStack-DB replica for the hot working set; (3) Circuits for live views over
the long tail and big corpora.

## 9. Semantic caching — closure bookkeeping over GraphQL (the corrected verdict)

Initial verdict ("don't build a query engine over the graph cache") was WRONG as
stated — it collapsed two libraries:

- **Unsound:** query engine over an unlabeled entity soup. Answers membership queries
  from partial data; computes wrong answers fast. Still no.
- **Sound and valuable: closure bookkeeping.** A successful untruncated query over a
  scope predicate IS a completeness proof for that predicate at that frontier — and
  the query text says which predicate was closed. Walking a connection to
  `hasNextPage: false` closes a predicate the same way (Relay's range coalescing is a
  degenerate version). This is **semantic caching** (Dar/Franklin/Jónsson, VLDB 1996):
  cache keyed by *predicates* ("full extension of P as of frontier T"); each new query
  decomposed into a **probe** (subsumed by closed predicates → answered locally,
  soundly) and a **remainder** (shipped to the server).

**The hard core is containment** — NP-hard for general conjunctive queries,
undecidable with negation. The design move: restrict the *closure-eligible* grammar to
predicates with decidable containment; everything outside falls through to the network
uncached. This is the SAME move as the SyncGate down-set grammar (containment chosen
to compile to cheap checks) and the same reason shapes are deliberately impoverished
predicate languages.

**The guarded-negation law reappears at the cache tier:** membership within a closed
scope is monotone — safe, final. Negative answers ("no matches", "doesn't exist") are
sound only *under a closure guard with a frontier* — "no assignments matching X in
project P, as of 14:32." Same stratified-negation/watermark structure as §11, one
layer up; the UX is §14's visible-staleness principle (display the frontier of what
you can vouch for).

**What it lacks vs a sync engine — exactly one thing: closure decay.** Without a
change feed, a closed predicate rots the moment another writer touches its extension;
own mutations fold in, the world's can't; freshness degrades to polling/TTL with the
frontier label doing the honest work. Reframing: **this library is the PULL HALF of a
sync engine** (same closure ledger, subsumption, local soundness); a sync engine = the
same + push-maintained frontiers.

**Two strategic niches:**

1. **Where you can't deploy the sync service** — third-party / federated GraphQL APIs
   (Electric requires owning the Postgres). There it's the destination, not a bridge.
2. **The migration bridge for RouteLab:** the client contract — "closure-tracked
   collections, locally queryable, frontier-labeled" — can be built TODAY over the
   existing mesh gateway (immediate instant-search/sound-negatives UX), then rebased
   from pull-closure (GraphQL + bookkeeping) onto push-closure (Electric shapes) as a
   transport swap under a stable interface. This is what makes the ladder's read-path
   rungs order-independent.

**Prior art:** Meteor (2012) is the existence proof of the sound architecture —
Minimongo (same query language both sides) was sound *only because* publications
provided the completeness contract; publications = shapes, subscriptions = scope sync.
Relay is the disciplined refusal — answers only when the store proves resolution, else
declares missing data and fetches; soundness by refusing incompleteness (and most of
Relay's complexity budget is exactly this closure-tracking). Honest degraded modes
(offline "search what we have, labeled incomplete"; optimistic-result projection) are
fine because they surrender the soundness claim up front.

## 10. Decisions and open items

**Adopted positions:**
- Rung 1 now (pg_trickle projector backend), rung 2 as convergence target
  (per-subdomain carve), rung 3 rejected (uniformity-sin symmetry).
- The command/write API survives every rung; enforcement doctrine unchanged
  (backstop constraints + agile commands; surface-and-repair for offline writers).
- Web read fabric: ephemeral synced scopes, identity-parameterized; build/ship/show
  predicate tiers; persistence deferred as cold-start optimization.
- Content-addressed ids remain PKs under any substrate (idempotent upload).

**Load-bearing experiments before commitment:**
1. CDC trigger overhead on the event append path (rung 1 benchmark; `append_only`,
   WAL mode as fallbacks).
2. Differential-refresh behavior over JSONB extraction; one LWW ST + one silver ST.
3. Verify PostGIS-in-PGlite if map views drive the PGlite-vs-TanStack-DB choice.

**Open questions:**
- Registry→silver compiler scope (all tags vs busy tags first).
- Versioning framework core API (crossing-trigger declaration surface).
- Electric Circuits maturity tracking (end-of-ladder candidate; research preview).
- Whether the closure-tracked client library is worth building pre-Electric as the
  migration bridge (§9 niche 2) or whether rung 2 arrives fast enough to skip it.

---

## Appendix A — Dependency-aware parallel upload queues (tangent, 2026-08-19)

**Question:** PowerSync's upload queue is strictly FIFO and blocking. Has anyone
statically analyzed the Postgres schema (FK-graph reachability) to prove two tables
independent and parallelize the upload across them?

**Answer: yes — one layer down the stack.** The idea is thoroughly explored in
database replication appliers, essentially unshipped in local-first sync products.

### Prior art lineage

- **MySQL multi-threaded replication (`WRITESET`)** — the closest hit: per
  transaction, hashes of touched rows, *explicitly including foreign-key columns*;
  two transactions apply in parallel unless writesets intersect. **Galera
  certification** does the same (parallel applying constrained precisely by
  FK-dependent writesets).
- **Postgres**: PG 16 logical-replication parallel apply; `pg_restore --jobs` is the
  purest form of the static proposal — a dependency graph of dump objects (FKs
  included), topologically scheduled over parallel workers.
- **Theory**: **transaction chopping** (Shasha et al., early '90s) — static conflict
  analysis proving safe reordering/interleaving; descendants: EPaxos/Calvin
  interference relations ("commands conflict unless provably independent").
- **Bayou (1995)** — the local-first ancestor: an explicit *dependency check*
  attached to every write. Declared dependencies, not inferred.

### Two design lessons

1. **The industry converged on dynamic row-level writesets, not static table-level
   reachability.** Forcing reason: same-table ops on the same row must be ordered
   anyway, so row identity is tracked regardless — and row identity + FK-column
   values yields the finer per-row happens-before for free, parallelizing far more
   (ops on FK-*related* tables are still independent unless the child references
   *that* parent row). Static schema reachability survives as the sound
   over-approximation for planners that can't see rows (pg_restore, migration
   schedulers). For an upload queue: each queued op records written row ids +FK
   values referenced; B depends on A iff B references or overwrites what A wrote — a
   reachability query on a *data* graph seeded by the schema graph.
2. **The FK graph is not the conflict relation.** Unique constraints, triggers, RLS,
   and application invariants create orderings invisible to the schema ("create
   assignment" then "record progress against quota" may be FK-unrelated and still
   semantically ordered). FKs capture *structural precedence*; invariants live in
   commands (our own doctrine, mirrored). A sound implementation needs declared
   extra edges — at which point you have rebuilt Bayou.

### Why sync products haven't shipped it — and the honest reframe

**Batching dominates parallelism at mobile scale.** WatermelonDB pushes the whole
diff as one request applied in one server transaction (server topologically sorts
internally — nothing to parallelize on the wire); PowerSync's guidance is to batch
ops per `uploadData` call. The real prize of dependency-aware upload is not
throughput but **failure isolation**: the head-of-line blocking hazard (§5) shrinks
from "one rejected write stalls the device" to "one rejected write stalls only its
dependency chain," independent chains keep flowing, per-chain dead-letter handling
becomes possible. A genuinely good feature nobody ships.

### The punchline

Writesets, FK-column hashing, inferred happens-before — the relational world
laboriously *reconstructing* what the event DAG carries as first-class data.
Backlinks are declared dependencies; upload of an event log parallelizes across
independent cones by construction, and any linear extension per chain is valid.
MySQL's WRITESET is an inference engine for the partial order our substrate simply
*has*. The proposed static analysis is sound and useful — and on the chronicle side
of the house, already implemented by the domain model itself.
