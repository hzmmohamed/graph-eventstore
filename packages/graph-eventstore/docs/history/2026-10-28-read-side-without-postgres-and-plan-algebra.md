> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-read-side-without-postgres-and-plan-algebra.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# The read side without Postgres, and a plan algebra of our own

**Status:** exploration, 2026-10-28, part two. Nothing decided or built. Follows
[the lean read side and Grafast](2026-10-28-lean-read-side-grafast-exploration.md) (part one) and answers five questions
the owner asked on it:

1. Where does the analysis go if we may not rely on Postgres at all?
2. Does "lazy for small folds, eager for large folds and filtered lists" mean interactive fields run on in-memory folds
   and the rest on Postgres?
3. Is Postgres then an implementation detail behind the resolvers (a cache), or do we keep Grafast's native Postgres
   handling for some fields and plug other resolvers into others?
4. Is caching resolver results a good idea?
5. If we redesigned Grafast's API and internals while keeping the ideas that matter, what would it look like?

The short answers are in §0; the rest is the reasoning.

---

## 0. Summary

1. **Without Postgres, the architecture becomes scope-shaped.** Postgres did six jobs for us in one box: serialising
   conflicting commands, the lineage index, a global sequence, projections with a planner, PostGIS, and search. Each
   can be re-homed, and the pattern is always the same: *the unit is a scope* (a network model's cone, a project's
   cone, an organisation). One writer per scope, one log segment per scope, folds and caches per scope, a frontier
   per scope. The global case, which Postgres made cheap, becomes an explicit merge over scopes. A log on object
   storage with conditional writes can even be the event store itself, with no database anywhere (§1.4). What's lost
   is the ad-hoc planner: every read becomes a named query, which our closed read set already is.
2. **The split isn't interactive vs analytic; it's bounded vs unbounded input.** A read whose input is bounded by its
   scope (a network's entities, a project's assignments, even a network's stop-activity aggregate) can be a lazy,
   cached fold, however expensive, because the work is proportional to that scope. Only reads whose input is "all of
   it" (global search, platform stats, cross-organisation analytics) must be eager. Freshness class is a separate
   knob: it says how stale a cached state may be, not where it lives.
3. **Postgres as a cache behind the query layer is the target; Grafast's native Postgres handling is transitional.**
   Two architectures were conflated in part one. (a) PostGraphile fields over tables, where Grafast fuses SQL and the
   table shape is the API shape. (b) Registry queries resolved by folds, where the storage behind a key is any
   key-value engine, Postgres included. (b) makes storage swappable; (a) is kept only for the eager class and only
   while Postgres exists.
4. **Cache fold states at a frontier, never answers.** Three things get called "caching". Response caches and
   per-field result caches are memos of answers: they need invalidation, break read-your-writes and can leak across
   viewers. A fold state at a frontier is a checkpoint of a deterministic computation: it needs no invalidation, only
   advancement, and authorisation is applied after it. That kind of cache *is* a projection, filled on demand. So
   "should we cache resolver results?" becomes "yes, if the result is a function of the log up to a frontier and
   nothing else".
5. **A Grafast of our own would be a plan algebra: a free applicative of batched loads with explicit buckets, rewritten
   by rules and interpreted over columns.** Grafast's lasting ideas are: plan once, execute by layer over columns,
   deduplicate structurally, rewrite before running, keep the output shape apart from the data flow. Its accidents
   are the GraphQL walk, the class-based mutable steps, the per-entry flag system and the promise-avoidance tricks.
   In Effect, the plan is data (hash-consed for deduplication, rewritten by `Plan → Plan` rules, interpreted with
   `Request`/`RequestResolver`), the GraphQL document is one front-end that compiles to it at build time, and
   fragments are plan combinators. A plan that is data can also be shipped to the client and interpreted over its
   local fold states, which is what makes "logic everywhere" true for reads and not only for commands (§5.6).

---

## 1. Without Postgres

### 1.1 What Postgres does for us today

| Job | Today | Depends on Postgres for |
|---|---|---|
| J1 Serialise conflicting commands | `pg_advisory_xact_lock` on append; `captureContext` pins the events a precondition read, and the append fails if new matching events arrived | One transaction around check and append |
| J2 Lineage queries | `flat_ids` (each event's ancestor closure) under a GIN `jsonb_path_ops` index | An inverted index maintained on write |
| J3 Global order | `seq`, used by the shared feed, checkpoints and `x-required-event-seq` | A single sequence |
| J4 Wake-ups and leases | `LISTEN/NOTIFY`, session advisory locks | Session connections |
| J5 Projections | Tables, indexes, the planner, `ON CONFLICT`, read-time views | A relational engine |
| J6 Spatial | PostGIS: containment, distance, buffers, tile functions; the `geo` schema of Overture divisions | Extension |
| J7 Search | `pg_trgm`, `btree_gin` | Extension |
| J8 Analytics | Aggregates over millions of pings (stop activity, typical day, headway, OD) | A column-capable engine |
| J9 Auth | better-auth tables | Any supported adapter |

### 1.2 Re-homing each job

**J1, serialisation.** This is the only job that constrains the architecture. A precondition reads a scope and the
append must fail if that scope changed. That's a compare-and-set on **the scope's frontier**. Three ways:

- **One writer per scope.** An actor owns the scope (a Durable Object per network-model cone; an Effect Cluster
  entity; a Lambda holding a per-scope lease). Commands to a scope queue behind each other; the actor reads, checks,
  appends. Free of races, bounded throughput per scope (hundreds of commands a second, far above fieldwork).
- **Conditional writes on a frontier record.** DynamoDB `ConditionExpression` on the scope's frontier item plus the
  event items in one transaction (up to 100 items), or Cloudflare D1/DO-SQLite transactions. Retried on conflict.
- **Conditional object creation.** Object storage with `If-None-Match` (S3 since 2024, R2): the segment
  `scope/<position>` is created only if absent; a loser re-reads and retries (§1.4).

All three force a decision the DAG already implies: **what the serialisation scope of a command is.** Today the
advisory lock is on the whole append and the precondition decides its own scope. Without a transactional store, a
command whose preconditions span two scopes (an act that touches two network models, an organisation membership that
reads two projects) needs either a parent scope (the organisation) as its writer or a two-step protocol. Listing
those commands is the first task of a Postgres-free design. Most commands are scoped to one project or one network.

**J2, lineage.** An inverted index: `(ancestorId, tag, position) → eventId`. Each event writes one entry per
ancestor in its closure (typically 5–20). In a KV store that's a batch write; in a per-scope actor it's an in-memory
index rebuilt from the scope's segment on wake. The event store already has a KV implementation
(`graph-eventstore/kv`, the Observer's store over MMKV); its `captureContext` support varies by mode and needs
checking before it's relied on server-side.

**J3, global order.** Replaced by **per-scope positions**, which W2 wants anyway. A global order is only needed for
cross-scope analytics; those take a time-ordered merge over scopes (ULIDs, or `occurredAt` plus scope position), which
is good enough for aggregates and never needed for consistency.

**J4, wake-ups and leases.** Queue messages and per-invocation leases, as in the serverless direction §5. With one
writer per scope, the writer *is* the wake-up: it advances the scope's hot folds after each append, inline.

**J5, projections.** Per-key folds with snapshots (part one §5). Within a scope, cross-key lists filter and sort in
memory because the scope's state is small (a network's few hundred entities, a project's few thousand surveys).
Across scopes, a parent-scope fold (the organisation's list of projects) or an explicit merge.

**J6, spatial.** Point-in-polygon, distance and buffers move into the folds with a TypeScript geometry library
(turf, or geos-wasm where robustness matters). Tiles become PMTiles built by tippecanoe (serverless direction §7).
Admin areas (Overture divisions) become a per-country file with an in-memory spatial index (flatbush), loaded on demand.
Map matching already runs in TypeScript (`packages/map-matching`).

**J7, search.** Per scope, a few hundred names: a substring or trigram match over the in-memory state. Across the
platform (an admin looking for any organisation's route): a small search index rebuilt per scope on change
(MiniSearch/Orama-class), stored beside the snapshots.

**J8, analytics.** The big aggregates have bounded per-scope input (a network's surveys and their pings), so they can
be lazy per scope too: compute on read if the frontier moved and the freshness budget allows, cache the result at that
frontier. The engine is the question. Options: the fold itself if the input fits in memory (a network's pings for a
project: tens of millions of rows is too many for a Lambda; a day's or a direction's are not); **DuckDB over Parquet
in object storage** (serverless, scope-partitioned, SQL for the analysts' ad-hoc questions too); or precomputed files.
W8 (pings in their own shards by user × time window, archived to Parquet) is the prerequisite either way: pings are
the only data whose volume makes a fold-on-read unreasonable.

**J9, auth.** better-auth has non-Postgres adapters (SQLite/D1, MySQL, Kysely and Drizzle backends). Not a constraint.

### 1.3 What's lost

- **The ad-hoc planner.** Today a new filter or sort on a GraphQL query costs nothing on the server. Without Postgres,
  every read is a named query with a fold, and a new way of slicing a large set needs code. Our read set is closed
  (persisted documents), so this is a change of discipline, not of capability; analysts' questions go to DuckDB over
  exports.
- **One transaction across anything.** Replaced by per-scope serialisation and a scope hierarchy (§1.2 J1).
- **One operational story.** Postgres gives `EXPLAIN`, `pg_stat_statements`, backups, a planner that adapts. A
  Postgres-free system is lean in *data* (nothing stored that isn't read) but not in *parts*: an object store, a KV
  store, compute, an analytics engine, an auth store. The trade is acceptable only if every part is managed and
  scales to zero, which on AWS (S3, DynamoDB, Lambda) and Cloudflare (R2, KV/DO, Workers) they do.

### 1.4 The boldest form: the log on object storage

Take J1's third option seriously. A scope's events live as segments in a bucket: `scope/<network>/<position>.json`
(a segment is one command's events, or a sync batch). Appending is a conditional PUT; the position is the next
integer; a loser re-reads the frontier and retries. Reading a scope is listing a prefix and fetching segments; a
compactor merges old segments into larger ones and writes a snapshot of each hot fold beside them. The lineage index
for a scope is rebuilt from its segments when a worker wakes, or kept in a KV sidecar.

| | Postgres event store | Scope log on object storage |
|---|---|---|
| Append latency | ~5 ms | ~30–100 ms (one conditional PUT, one list on conflict) |
| Append throughput per scope | thousands/s | hundreds/s (per-prefix PUT limits; one segment per command) |
| Cost at rest | instance hours | cents per GB-month; requests per append |
| Cold read of a scope | one indexed query | list + N GETs, N bounded by compaction |
| Cross-scope queries | SQL | a merge over scopes; or an export to Parquet |
| Serialisation | advisory lock | conditional create per scope |
| Ops | a database | none (compaction job, lifecycle rules) |

It fits the workload (bursty, scoped, write-heavy, cheap at rest) and it is the "bottomless storage" idea with
nothing above it. The two real costs are append latency (fine for sync batches and dashboard acts, felt in a tight
loop of commands) and the loss of the global order (acceptable, §1.2 J3). It also makes the Cloudflare and AWS
profiles the same design with different buckets, and the self-hosted profile a directory on disk.

### 1.5 Where the analysis takes us

Forbidding Postgres doesn't produce a worse version of today's system. It produces a different shape, and the shape is
better aligned with the DAG than the current one:

- **Scopes become first-class.** Today they're implicit (a backlink chain); they'd become the unit of storage,
  serialisation, caching, authorisation (W5's path algebra already walks them) and isolation (part one §9).
- **The eager/lazy question dissolves** into per-scope policy, because there's no global pipe to keep up.
- **The global case is explicit and rare** (platform stats, cross-organisation search, the public atlas), served by
  periodic merges and prebuilt files rather than by a live engine.

The cost is that the design must be done fully (scope hierarchy, cross-scope commands, compaction, the analytics
engine) before any of it is useful, whereas "Postgres plus a lazy layer" can be done one read at a time. That's the
practical reason part one recommends starting with Postgres kept; it isn't a reason to design for it.

---

## 2. Lazy or eager: the real criterion

Part one said "lazy for small per-key folds; eager for large aggregates, filtered lists and search", which reads as
"interactive fields in memory, analytics in Postgres". That's roughly where it lands, but it isn't the rule.

The rule has three independent knobs:

| Knob | Question | Values |
|---|---|---|
| **Input bound** | Is the read's input bounded by its scope? | bounded (a network's acts, a project's surveys, a direction's pings) / unbounded (every organisation's routes, all pings) |
| **Cost** | How expensive is the fold over that input? | cheap (ms) / expensive (seconds, or needs a column engine) |
| **Freshness class** | How stale may an answer be? | INTERACTIVE 1 s / NEAR 5 s / ANALYTIC 60 s, as declared today |

And the policy follows:

| Input | Cost | Policy |
|---|---|---|
| bounded | cheap | **lazy, cached per key**, advanced on read; promoted to eager only if read far more than written |
| bounded | expensive | **lazy, cached per key, with a freshness budget**: recompute on read only if the frontier moved *and* the cached result is older than the class allows; computed by an engine suited to it (fold, DuckDB) |
| unbounded | any | **eager** (a scheduled merge over scopes, or a prebuilt file); the only class that needs a materialised store across scopes |

So a network's stop-activity cells (ANALYTIC, expensive, bounded by the network) can be lazy: nobody pays for them
until someone opens the page, and then at most once a minute. A project's assignment list filtered by status
(INTERACTIVE, cheap, bounded) is lazy and filtered in memory. The platform's public stats (unbounded) are eager.

Freshness class is then not "where it runs" but **"how old a cached state may be before a read must advance it"**,
which is what the freshness SLA already means for projectors.

The interactive/analytic correlation holds because interactive reads tend to be per-entity and analytic reads tend
to be aggregates, but a per-scope aggregate is a perfectly good lazy read, and a global entity list is not.

---

## 3. Postgres: a cache behind the resolvers, or Grafast's native handling?

These are two architectures, and part one let them blur:

**(a) Postgres-native fields.** PostGraphile generates the GraphQL types from tables; `pgSelect` steps fuse nested
selections into one SQL statement. The *API shape is the table shape*. Postgres is the read model, exposed as is,
and it does the composition work. Storage isn't swappable: the schema is the tables.

**(b) Registry queries behind the resolvers.** A field resolves to a `Query` (key, scope, fold, result schema). The
loader checks a cache keyed by `(query, key)` for a `(state, frontier)`, fetches the scope's events after that
frontier, folds forward, answers. The *API shape is the query's result schema* (Effect Schema, from which the GraphQL
types are generated). What holds the cache is any engine with get/put by key: a Postgres jsonb table, DynamoDB, KV,
DO storage, memory. Grafast can't fuse anything here; it sees `loadOne`.

The difference shows in three places:

| | (a) native | (b) behind |
|---|---|---|
| What field selection saves | backend work (fewer columns, fewer joins) | wire bytes only; the fold computes the whole state |
| What a new read costs | nothing if the tables have it | a fold |
| What a storage change costs | a rewrite of the read side | a new cache adapter |

**Target: (b).** It's what makes storage an implementation detail, lets the same query run on the phone, and is the
only one that works without Postgres. **(a) stays for the eager class, as a transition**: the large cross-scope
reads and the analytics that are still SQL today keep their PostGraphile fields in the same schema, next to the (b)
fields, until they're either made lazy per scope (§2) or moved to prebuilt files. In a Postgres-free profile, (a)
doesn't exist, and nothing in the clients notices, because the API shape came from the registry all along.

One consequence worth stating: under (b), GraphQL's field selection no longer reduces backend work. It keeps earning
its place for composition (fragments) and for the wire, which is why part one keeps it, but the performance argument
for Grafast over a simpler executor weakens further, which leads to §5.

---

## 4. Should resolver results be cached?

Three different things hide under the phrase:

| Kind | Keyed by | Sound? | Invalidation | Viewer leakage |
|---|---|---|---|---|
| **1. Response cache** (document + variables → response) | the question | No: a memo of an answer at an unknown frontier | by TTL or by hand | The key must include the viewer, or the cache leaks |
| **2. Field/result cache across requests** (loader + args → value), a DataLoader kept alive | the question, per field | No, same reason, at finer grain | same | same |
| **3. Fold state at a frontier** (query + key → state, frontier) | the computation's inputs | **Yes**: `state(F) + events after F = state(now)`, by construction | **None needed; advancement instead** | None: authorisation is applied to the state after it's read |

Grafast's own cache is kind 2 limited to one request (`meta`, cleared per request), which is harmless and useful.
The read-fabric doc's "closure decay" (§9) is the failure of kinds 1 and 2: an answer rots the moment another writer
touches its scope, and nothing tells you. Kind 3 doesn't rot; it ages, with its age written on it.

So the answer is: **cache kind 3, and nothing else across requests.** The rules that follow:

- A cached value must be a function of the log up to a frontier, and of its key, and of nothing else. Not of the
  viewer, not of the time of the request, not of a request argument that isn't part of the key.
- Per-viewer results (an authorised subset) are either computed from a cached state at read time or cached under a
  key that includes the viewer, with their own frontier (the viewer's membership is itself a fold over a scope).
- Cheap derivations (formatting, counts over a cached list) aren't cached; they're computed in the output.
- Filtered and sorted views of a bounded state aren't cached per filter; the state is cached and the filter runs
  on it.

The pleasing result: a kind-3 cache is exactly what a projection is, minus the obligation to fill it ahead of time. "Is
caching resolver results a good idea?" and "should projections be lazy?" are the same question, and have the same
answer: yes, for anything that's a fold at a frontier.

---

## 5. A Grafast of our own

### 5.1 What to keep, what to drop

From the source (part one §2), Grafast's ideas sort into those that are about efficient execution of a composed read,
and those that are about GraphQL and JavaScript:

| Keep (the ideas) | Drop (the accidents) |
|---|---|
| Plan once per document, execute many times; cache plans | Planning as a walk of a GraphQL AST against a GraphQL schema |
| Steps run once per request over a **column**; buckets where cardinality changes (lists, nullables, unions) | Class-based steps with mutable lifecycle (`addDependency` by index, `deduplicatedWith`, `optimize` that mutates ancestors) |
| Deduplicate steps by identity and inputs | Peer discovery by step class and `peerKey` strings |
| Tree shaking: compute only what reaches the output | Per-entry flag system (`FLAG_ERROR`, `FLAG_NULL`, `FLAG_INHIBITED`, `FLAG_STOPPED`) |
| Rewrite before running (`optimize`): remove waterfalls (`ioEquivalence`), fuse loads that share a source | `isSyncAndSafe` and the promise-avoidance machinery |
| Unary (request-constant) values treated once | `meta` objects keyed by string for memoisation |
| Output plan separate from data plan | Spec work we don't need: resolver emulation, `@defer`/`@stream` payload formats |
| Attribute/param tracking into the loader | Constraints on `@skip`/`@include` |

### 5.2 Prior art the redesign stands on

Grafast's batching-by-layer is the same insight as **Haxl** (Facebook, 2014): if independent fetches are composed
*applicatively* rather than monadically, the runtime sees all of a layer's requirements at once and can batch them.
Effect already has the runtime half: `Request`, `RequestResolver`, and `Effect.forEach(…, { batching: true })` batch
requests made in the same tick across fibers. What Haxl-at-runtime lacks and Grafast adds is **plan-time
knowledge**: you can't tree-shake, remove a waterfall or fuse two loads you haven't seen yet. So the redesign keeps a
plan phase, but as a **data structure**, not as a graph of mutable objects.

### 5.3 The algebra

A plan is a free applicative over batched operations, with explicit buckets:

```ts
// Sketch. Plan<A> is a description; it does nothing until interpreted.
type Plan<A> =
  | { _tag: "Pure"; value: A }
  | { _tag: "Shared"; key: SharedKey<A> }                                  // request constants: viewer, frontier, variables
  | { _tag: "Load"; loader: Loader<K, A>; key: Plan<K> }                   // a batched operation; identity = loader + key plan
  | { _tag: "Map"; source: Plan<B>; f: (b: B) => A }
  | { _tag: "Zip"; parts: ReadonlyArray<Plan<unknown>>; combine: (...xs) => A }   // same bucket
  | { _tag: "Each"; list: Plan<ReadonlyArray<B>>; body: (item: Plan<B>) => Plan<C> }  // opens a bucket; A = C[]
  | { _tag: "Nullable"; source: Plan<Option<B>>; body: (b: Plan<B>) => Plan<C> }     // a bucket that prunes None

interface Loader<K, A> {
  readonly id: string                                   // identity for deduplication
  readonly run: (keys: Chunk<K>, info: LoadInfo) => Effect<Chunk<A>, LoadError, R>
  readonly equivalences?: ReadonlyArray<[keyof A, keyof K]>   // ioEquivalence: output.field = input.field
}
```

Each Grafast idea has a definite place:

| Idea | In the algebra |
|---|---|
| Deduplication | **Hash-consing.** Plans are `Data` values with structural equality; building a plan interns equal subtrees, so two fragments asking for `terminalsOf(network)` are one node. No peer search |
| Buckets | `Each` and `Nullable` are the only constructors that change cardinality. The interpreter opens a bucket there and flattens, as Grafast's layer plans do |
| Tree shaking | Reachability from the output shape over the interned graph. A `Load` nobody reads isn't interpreted |
| Rewrites (`optimize`) | Pure functions `Plan → Plan`, applied bottom-up to a fixed point. `ioEquivalence` is one rule: `Access(Load(byId, k), "id") → k`. Scan sharing is another: `Zip(Load(q1, k), Load(q2, k))` with `q1`, `q2` over the same scope → `Load(q1 ⊗ q2, k)`. Attribute tracking is a rule that pushes `Map` projections into the `Load`'s `info` |
| Execution by layer over columns | The interpreter topologically sorts the interned graph and runs each layer with `Effect.forEach` over the bucket's column; `Load` nodes become `Request`s on a `RequestResolver` built from the loader, so even within a layer the runtime batches across loaders of the same id |
| Unary values | `Shared` nodes are resolved once per request and not multiplied into buckets |
| Errors and nulls | Columns hold `Exit`/`Either`/`Option` per entry; `Nullable` prunes `None`; an error in one entry doesn't stop the column. Effect's `Cause` replaces the flag system |
| Streams | `Each` over a `Stream` instead of a `Chunk` gives subscriptions and incremental delivery; Effect's `Stream` is the distributor |
| Plan cache | Plans are built at build time for each persisted document and loaded by id. No planning at request time, no cold-start planning on Lambda |
| Output plan | A separate `Shape` (a selection tree over the plan's nodes) interpreted over the stored columns. **atom-graphql's plan format already is such a shape**: the client uses it to normalise responses, so the server and the client would share one artifact per document |

### 5.4 Front-ends: GraphQL as one syntax among others

The algebra doesn't know GraphQL. A GraphQL document compiles to a `Plan` plus a `Shape` at build time (codegen walks
the document against the registry's result schemas, as atom-graphql's codegen already walks it to emit plan
artifacts). An Effect RPC procedure is another front-end: `Query.get(NetworkTerminals, key)` is `Load` with a trivial
`Shape`. A fragment is a function from a parent node to a sub-plan and a sub-shape; spreading fragments is `Zip`.
That is fragments without the GraphQL *runtime*, and optionally without its syntax: the same colocation could be
written as typed plan combinators against Effect Schema types, with no codegen for types at all. Whether to keep the
GraphQL syntax then becomes a question of tooling (editor support, the existing documents), not of architecture.

### 5.5 What this costs

Grafast's engine is ~20,000 lines, but most of it is GraphQL spec compliance (polymorphism, `@defer`/`@stream`
payloads, resolver emulation, error placement rules), dev tooling (plan diagrams, mermaid, explain) and the class
lifecycle. A core of the algebra (constructors, interning, three or four rewrite rules, a layered interpreter on
`RequestResolver`, a shape interpreter) is a few thousand lines, and the hard parts are already thought through by
Grafast and Haxl. The risk is not size but drift: one more thing of our own to maintain. Two mitigations: scope it to
the closed read set (no spec compliance beyond what our clients send), and keep PostGraphile running beside it until
every document has moved.

### 5.6 Why the plan being data matters most

A Grafast plan is a graph of live objects in a server process. A plan in this algebra is a value. That has
consequences beyond tidiness:

- **The client can interpret the same plan.** Against its local fold states (part one §7), the dashboard or the
  Observer can answer a page's whole document offline, or answer it optimistically after a local command, with the
  identical plan the server uses. "Logic everywhere" then covers reads, not only commands and folds.
- **Plans are inspectable and testable.** A rewrite rule is a pure function with a before and after; conformance
  between the server's and the client's interpretation is a property test.
- **Plans can be partially evaluated.** A plan with its `Shared` nodes bound (this viewer, this scope) can be cached
  as a specialised plan, the useful part of Grafast's constraints without the per-value plan explosion.
- **Plans compose with the write side.** A command's handler reads facts through lineage folds; a read's loader
  reads states through the same folds. One `Query` definition, one fold, two interpreters.

### 5.7 Without Postgres, the rewrites change subject

If storage is scope logs and snapshots (§1), `optimize` has no SQL to fuse into. The rules that pay are instead:

- **share the scan**: several loads over one scope in one request fetch its events after the lowest cached frontier
  once;
- **share the snapshot**: a fold's state subsumes another's (the network's full state subsumes its terminal list), so
  one load serves both;
- **push the frontier**: a load whose key's cached frontier equals the scope's frontier is answered from cache with no
  fetch;
- **skip the waterfall** (`ioEquivalence`): most child keys are event ids the parent already holds.

These are small, they're ours, and they're where the design's performance lives. The algebra is the place to write
them so they apply to every document rather than being hand-coded per page.

---

## 6. What this changes in the proposed pilot

Part one's pilot (one read, three ways) stands, with two additions so it tests this document's claims:

1. Define `NetworkTerminals` as a `Query`, and also a second query over the same scope (`NetworkRoutes`), so the
   scan-sharing rewrite has something to share.
2. Express the terminals page's document as a `Plan` + `Shape` by hand (not yet compiled from GraphQL), and interpret
   it twice: on the server over the event store, and in the browser over the atom store's cached states after a
   local act. Compare the answers.

If both hold on the largest production network, the algebra is worth building and the GraphQL compiler is the next
step; if the per-scope fold is too slow cold, the snapshot tier comes first; if the client interpretation is the hard
part, the plan-as-data design is still right but prediction waits.

## 7. Open questions for the owner

1. **Scope hierarchy.** Is the serialisation scope of a command its project cone, its network-model cone, or its
   organisation? Which commands span two? (Needed before any Postgres-free store.)
2. **Analytics engine without Postgres.** DuckDB over Parquet per scope, or keep a Postgres only for the eager class
   and accept that the "no Postgres" profile has no cross-scope analytics?
3. **GraphQL syntax.** Keep it as the front-end for colocated fragments (tooling exists), or write fragments as typed
   plan combinators against Effect Schema (no codegen, no `graphql` at build time)?
4. **Who sets `occurredAt`** (part one §7.2), since client-side interpretation of plans only pays with prediction.
