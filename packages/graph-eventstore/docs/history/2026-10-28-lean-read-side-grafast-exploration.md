> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-lean-read-side-grafast-exploration.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# A lean read side: what Grafast is, and reading from the events

**Status:** exploration, 2026-10-28. Nothing is decided or built. It answers the owner's questions of 2026-10-28 and
sits beside [the serverless deployment direction](2026-10-28-serverless-deployment-direction.md), which keeps Postgres
and PostGraphile and moves them to Lambda. This document asks the less pragmatic question that one sets aside: does the
read side need to materialize everything ahead of time at all?

**Sources read for this:** Grafast's engine and standard steps in `.repos/crystal/grafast/grafast/src`
(`step.ts`, `establishOperationPlan.ts`, `engine/executeBucket.ts`, `steps/loadOne.ts`, `steps/_loadCommon.ts`,
`steps/connection.ts`), `@dataplan/pg`'s `pgSelect.ts` (`optimize`, from line 2002), the Grafast website docs
(`operation-plan.mdx`, `request-overview.md`, `production-considerations.md`, `plan-resolvers/best-practices.md`,
`standard-steps/loadOne.md`); Alchemy's `packages/domain/src/View.ts`, `Projection.ts` and its frontend notes; ours:
`packages/commands/src/lineage.ts`, `graph-eventstore`'s Postgres store, `packages/atom-graphql`,
`apps/projectors-runner`, and the read-side plans listed in §12.

**Companions:** roadmap W2 (query registry and per-scope frontiers), W4, W7, W8;
[read fabric](2026-08-19-read-fabric-sync-engines.md) §7.3 (memo of answers vs store of facts) and §9 (semantic caching);
[GraphQL vs Effect RPC reads](2026-10-15-graphql-vs-effect-rpc-reads.md);
[fragments and the client](2026-10-14-graphql-fragments-and-client.md).

---

## 0. Summary

1. **Grafast isn't tied to Postgres.** Its planner, batching, deduplication, tree shaking and plan cache are generic,
   and `loadOne`/`loadMany` work with any batch function. All the Postgres cleverness sits in one package,
   `@dataplan/pg`: at plan time, a child select folds itself into its parent's SQL as a join or subquery. Grafast is
   tied to **GraphQL**, though. It plans GraphQL documents against a GraphQL schema.
2. **What Grafast gives an event-native backend is smaller than what it gives Postgres.** Its biggest win is fusing
   many fields into one backend query, and that needs a backend that can answer composed questions, like SQL. Over
   folds or a key-value cache there's nothing to fuse into. What's left is batching per layer, deduplication,
   tree shaking, a per-request memo and a spec-compliant output plan. Those are worth having, but Effect's
   `Request`/`RequestResolver` already gives most of the batching and memo.
3. **Keep GraphQL as the selection language. Move the departure below it.** Fragments, masking, the normalised
   atom store and persisted documents are the parts you don't want to lose, and they *are* GraphQL's selection
   language. The thing to rethink is "a field reads a table that a projector filled ahead of time". A field can read a
   **query**: a scope, a key and a fold over events, cached per key at a frontier. Grafast, or a thin executor of our
   own, plans the selection; the query layer decides whether an answer comes from a cache, a fold over recent events,
   or a full fold.
4. **We already have the lazy primitive, on the write side.** A precondition in `packages/commands/src/lineage.ts` is a
   lineage filter (the scope) plus a fold over the events it matches, evaluated on demand, with `captureContext`
   pinning what it read. The Postgres store answers "events of these tags that trace to X" with one GIN lookup on each
   event's ancestor closure (`flat_ids`). A lazy read query is the same thing pointed at a reader instead of a command.
5. **A projection and a query are one thing with different advance policies.** A projection advances its state when
   events arrive (eager). A lazy query advances a key's state when someone reads it. A cached query advances when read,
   but starts from the last state it saved. With a per-key frontier, all three give the same answer. The system can
   choose the policy **per key, by how hot it is**. A quiet organisation's reads then fold only its own few events,
   whatever a noisy one is importing.
6. **Where lazy loses:** aggregates over large scopes (typical day, headway, OD, stop activity: millions of pings),
   lists that filter and sort across many keys (they need an index, which is a materialization), and search. Those stay
   eager, in Postgres. Lazy is for the many small, scoped, per-entity reads, which are most of the dashboard's
   documents.
7. **"Run the projector on the client" needs the logic as TypeScript folds, and today it isn't.** The command handlers
   and lineage folds are TypeScript. The projectors are SQL: `NetworkModelProjector` is 5,600 lines of `INSERT … ON
   CONFLICT` and `UPDATE`. Client-side prediction becomes possible for any read defined as a fold (W2's reference
   fold). Event ids are content-addressed, so a client that predicts with the same `occurredAt` predicts the *real*
   event ids. That needs the time to be fixed on the client, not by the server.
8. **The one structural investment everything rests on is the per-scope frontier** (W2). A cached state at frontier F,
   plus the scope's events after F, gives the current state. That makes a cache tier sound, makes client prediction
   reconcilable, and replaces the global `x-required-event-seq` wait.

**Proposed next step:** a pilot (§11). Take one read, the network workspace's terminals (already W2's pilot), and
define it once as scope + key + fold. Serve it three ways (today's projection, a lazy per-key cache, a client
prediction), and measure.

---

## 1. Goals and performance characteristics of the read API

The question "what's the best read API" has no answer until the goals are explicit. These are the goals as I read them
from the owner's notes and the existing plans. **Please correct them**; the rest of the document leans on them.

### 1.1 Goals

| # | Goal | What it rules in or out |
|---|---|---|
| G1 | **Work in proportion to reads, not to writes.** Compute what someone asks for, not everything that could be asked | Rules out "every projector processes every event" as the only mode |
| G2 | **Isolation.** One organisation's import or fieldwork burst doesn't slow another's screens | Work must be scoped: per scope queues, folds or caches, not one global feed that everyone waits on |
| G3 | **Freshness per read class**, as already declared: INTERACTIVE 1 s, NEAR 5 s, ANALYTIC 60 s; own writes visible at once | Read-your-writes must not depend on a global pipe catching up |
| G4 | **One definition of each read**, runnable where it's needed: server, browser, phone, Durable Object | The logic must be TypeScript folds, not SQL only |
| G5 | **Colocated data needs.** Each component declares its fields; a page composes them into one request | Fragments, or something equivalent; no hand-maintained page queries |
| G6 | **Adapts to load.** Hot scopes get caches; cold ones cost nothing | Caching keyed by scope and frontier, with promotion and demotion |
| G7 | **Lean.** Little stored that isn't asked for; few moving parts | A preference, weighed against operational simplicity |

Non-goals: storage cost (a few GB of projections is cheap, as the owner says), and public third-party GraphQL
consumers (there are none; every client call is a persisted document).

### 1.2 The workload, as far as we know it

- **Writes are bursty and heavy.** Fieldwork sync and legacy imports append in bursts. GPS pings dominate volume: about
  1.8 M pings a month for 50 FRs ([read-model portability](2026-10-11-read-model-portability.md) §5). At a couple of
  thousand concurrent FRs that becomes tens of millions a month, mostly in bursts.
- **Reads are light and concentrated.** Tens of dashboard users, mostly on one project or network at a time. The phone
  reads little. The public atlas reads published editions.
- **The read set is closed.** 411 persisted documents, known at build time.
- **Most reads are scoped and small.** A network's routes, terminals and stop areas (tens to hundreds of entities), one
  survey, one assignment. A minority are large aggregates (stop activity, typical day, headway, OD).

So the system writes far more than it reads, and its reads touch a small part of what it writes. That's the case for
lazy evaluation. Eager materialization is the right trade only where reads outnumber writes or the fold is expensive.

### 1.3 What we don't know yet (measure before deciding)

| Measure | Why it matters | Where from |
|---|---|---|
| Events per scope: p50, p99, max per project and per network model, by tag | The cost of a full fold on a cold read | `SELECT … FROM events` grouped by `flat_ids` members |
| Fold cost per event, in TypeScript, for the network model | Whether a cold fold of a whole network fits in ~100 ms | A benchmark of a TS fold over a production network's events |
| Reads per document per day, by scope | Which keys are hot (worth caching) and which are cold | Persisted-document telemetry (already collected) |
| Projector lag during an import, per projector | How much the eager path costs us today | Freshness metrics (latency vs requirement) |
| Distinct keys read per day vs keys that exist | How much of the eager output is ever read | Telemetry plus projection row counts |

The last one is the most telling. If 5 % of projected rows are read in a month, eager materialization is mostly waste.
If 80 % are, it isn't.

---

## 2. What Grafast is (from the source)

### 2.1 Two phases

- **Plan time**, once per document. Grafast walks the operation breadth-first and calls each field's **plan resolver**.
  A plan resolver is synchronous and returns a **step** (a node in a DAG), not data. The steps of all fields form the
  **execution plan**. Grafast also builds an **output plan** that maps step results back to the GraphQL response shape.
- **Execution time**, per request. Each step runs **once per request**, over a batch: `execute({ count, values })`
  receives a column of inputs and returns a column of outputs. N+1 is impossible by construction, with no DataLoader
  and no promise per item.

### 2.2 How a plan is shaped

- **Layer plans** (buckets at runtime) are introduced wherever the batch size can change: a list (one entry per item,
  flattened across all parents), a nullable boundary (nulls drop out of the batch), polymorphism (partitioned by
  type), each mutation field (serial), `@defer`, subscriptions.
- **Unary vs batch values.** A step whose value is the same for the whole request (the viewer, an argument, a
  variable) is unary. Steps can demand unary dependencies (`addUnaryDependency`), which is how `loadOne` passes the
  database client or the viewer.
- **Lifecycle per step:**
  1. **deduplicate**, after each field is planned: a step is replaced by an existing peer of the same class with the
     same dependencies, if the class says they're equivalent;
  2. **tree shake**: whatever no output plan reaches is removed (except steps with side effects);
  3. **optimize**, from the leaves up: a step may replace itself, for example by merging into an ancestor;
  4. **tree shake** again;
  5. **finalize**: one-off work, such as compiling SQL or building a function.
- **Plan cache.** Plans are cached in memory per schema and per parsed operation node (`establishOperationPlan.ts`). A
  plan may carry **constraints** on variables or context (`@skip(if: $x)` makes separate plans per value of `$x`).
  The cache is per process: a cold Lambda plans again.

### 2.3 `loadOne` / `loadMany`: Grafast without a database

These are the generic data steps, and they're more than a batched DataLoader:

- **Batching across the whole request.** `executeLoad` (in `_loadCommon.ts`) collects every spec in the batch,
  deduplicates by value, and, with a `queueMicrotask`, merges the batches of *every* step sharing the same `load`
  function and options into one call (tick batching across buckets).
- **Deduplication by identity.** Two `loadOne` steps are peers if they use the same `load` function (by reference),
  the same `ioEquivalence` and the same params. That's why loaders must be module-level constants.
- **Attribute tracking.** Every `$step.get("name")` records `name`. At finalize, the attributes of all kin steps are
  merged and passed to the callback as `info.attributes`, so the backend can fetch only those columns. That's
  projection pushdown for any backend.
- **Params.** `setParam(key, $unaryStep)` passes ordering, filters and similar, as unary values.
- **`ioEquivalence`.** Declares that an output field equals an input (a user's `id` is the id it was loaded by).
  `$user.get("id")` then resolves to the *input*, and a child load no longer waits for the parent. That removes a
  waterfall at plan time.
- **Per-request memo.** Results are cached in the step's `meta` (keyed by `metaKey`, shared by kin steps) for the rest
  of the request. **Not across requests**: Grafast keeps no data between requests. A cross-request cache lives inside
  your `load` function.
- **Pagination.** `loadMany` takes `paginationSupport` and implements `applyPagination`, so the generic
  `connection()` step can push `first/last/after/before` into any backend (`steps/connection.ts`).

### 2.4 Where Postgres comes in

All of it is in `@dataplan/pg`. `PgSelectStep.optimize` (`pgSelect.ts:2002`) asks whether its parent is another
`pgSelect` it can join. If it is, it merges its placeholders into the parent and adds itself as a left join (unique
relations) or a correlated subquery (lists). It then replaces itself with a `lambda` that pulls its rows out of the
parent's result. So a page's nested selections become one SQL statement. `pgSelect` batches parents with
`json_to_recordset` and a lateral join. That's the part that makes PostGraphile fast, and it only works because SQL can
answer a composed question.

### 2.5 GraphQL coupling

- The planner walks a **GraphQL document** against a **GraphQL schema** (`OperationPlan.ts` imports `graphql`, and
  validation is graphql-js's). There's no entry point that plans anything else.
- The schema doesn't have to come from a database. `makeGrafastSchema({ typeDefs, plans })` builds one by hand, and a
  generator could build one from a query registry.
- The step API is classes with mutable state and lifecycle methods, not Effect. Running Effect inside `execute` is
  easy (a `ManagedRuntime` from context, `runPromise` per batch). Building plans out of Effect values is not.

---

## 3. Is Grafast suited to resolvers that aren't Postgres?

**Yes, technically.** It's designed for any backend, and `loadOne`/`loadMany` with the same callbacks you'd give a
DataLoader is its documented entry point. **The question is what you gain**, and that depends on what the backend can
do.

| Grafast feature | Over Postgres | Over an event store with folds and a per-key cache |
|---|---|---|
| Batching per layer, one `execute` per step | Large: one query per layer | Large: one fold or cache read per batch of keys |
| Deduplication of steps | Large | Same |
| Tree shaking | Large | Same |
| Per-request memo | Useful | Useful |
| Attribute tracking (projection pushdown) | Large: fewer columns read | **Small:** a fold computes the whole state; you can still trim what goes over the wire |
| `ioEquivalence` (removing waterfalls) | Useful | Useful: a child fold keyed by the parent's id needn't wait for the parent |
| `optimize` merging steps into one backend query | **The main win** | **Little:** a fold can't join; two folds over overlapping scopes could share one scan of the events (§5.5), but that's ours to build |
| Pagination pushdown | Large | Moderate: a cached sorted list can slice; a fold can't skip work |
| Spec-compliant nulls, errors, polymorphism, output plan | Needed | Needed |
| Plan cache | Needed | Needed; costs a re-plan on each cold Lambda |

Two conclusions:

- **For event-native resolvers, Grafast's advantage over a thin executor is the spec work, not the speed.** Its
  speed comes from fusing into SQL. What remains (batching, memo, dedupe) is what Effect's `RequestResolver` already
  gives us, with tick batching and caching per request.
- **Grafast is still the cheapest way to keep fragments.** It's free and correct, and it composes with PostGraphile.
  The eager Postgres reads (analytics, lists, search) and the lazy event-native reads can sit in **one schema**:
  `pgSelect` for some fields, `loadOne` over the query layer for others. A thin executor of our own would have to
  re-implement GraphQL's null propagation, abstract types, `@defer` and errors.

---

## 4. What to learn from Grafast, whatever we build

These ideas carry over to any read layer, ours included:

1. **Plan once per document, execute many times.** The read set is closed (persisted documents), so every plan can be
   built at build time or on first use and cached by document id. Planning cost then doesn't matter.
2. **Batch by layer, not by field.** A list of 200 routes asking for their terminals is one batch of 200 keys, not 200
   calls. The unit of work is a column.
3. **Deduplicate by loader identity and parameters.** Two components asking for the same thing produce one step. This
   is what makes fragments cheap: composing them can't cause duplicate work.
4. **Make waterfalls visible and remove them at plan time** (`ioEquivalence`). For us, most child reads are keyed by an
   event id the parent already holds, so most waterfalls can go.
5. **Tree shake.** Compute only what reaches the output.
6. **Unary values are special.** The viewer, the scope and the frontier are the same for the whole request. Treat them
   once.
7. **Separate the output shape from the data flow.** Results can be computed in any shape (columns, deduplicated) and
   assembled into the response at the end.
8. **Constraints on plan reuse.** A plan may depend on a variable's value (a feature flag, a viewer's role). Grafast
   records that instead of planning per request.

---

## 5. The lazy read side

### 5.1 Today

```
command → events → [feed] → every projector, every event → tables → PostGraphile → client
                       ↑ the pipe: its width is the whole system's read freshness
```

Every event is processed by every projector that subscribes to its tag, whether anyone will read the result or not.
Read freshness depends on the pipe keeping up with *all* writes. That's why an import slows everyone's screens. Making
the pipe wider (parallelism, sharding by organisation or by user) helps, but, as the owner says, it keeps the shape and
widens the pipe. Sharding also needs the reader to know which shard to wait on.

### 5.2 The primitive we already have

`packages/commands/src/lineage.ts` defines current-state facts as **a pair: lineage filters (which events, scoped by
`tracesTo`) and a fold over what the filters return.** A precondition reads a fact through its fold, on demand, at
command time. `captureContext` pins the events it read, so the command's append fails if new matching events arrived
meanwhile.

The Postgres store answers those filters with one index lookup: each event row carries `flat_ids`, its full ancestor
closure, under a GIN `jsonb_path_ops` index (`GraphEventStoreClientPostgres.ts`, `…_lineage_pathops_idx`). "Events of
tags T that trace to project P" doesn't scan the store.

So "compute this read directly from the events" is **already how the write side works.** A read query is:

```ts
// Sketch only: the W2 Query, in the shape of a lineage fact
Query.make("NetworkTerminals", {
  key: S.Struct({ networkModelId: eventId("NetworkModelCreated") }),     // what the answer is for
  scope: ({ networkModelId }) => ({ tracesTo: { networkModel: [networkModelId] } }),
  tags: ["TerminalDocumented", "TerminalCorrected", "TerminalDiscontinued", /* … */],
  initial: HashMap.empty<TerminalId, Terminal>(),
  fold: (state, event) => /* pure */,                                     // the same fold everywhere
  result: S.Array(Terminal),                                              // what goes on the wire
  freshness: Freshness.INTERACTIVE,
})
```

### 5.3 Projection and query are one thing with three advance policies

A fold over a scope's events gives a state at a **frontier** (the last event it included). Because a fold is
incremental, `fold(state at F, events in scope after F)` is the state now. So:

| Policy | When the key's state advances | Cost paid by | Good for |
|---|---|---|---|
| **Eager** (today's projectors) | When events arrive | Writes × projectors, whether read or not | Hot keys; large aggregates; cross-key lists and search |
| **Lazy** | When someone reads it, from scratch | Reads × events in scope | Cold keys with small scopes |
| **Cached lazy** | When read, from the last saved state and frontier | Reads × *new* events in scope | Warm keys: most of the dashboard |

All three return the same answer for the same frontier, so the policy can be **chosen per key and changed while
running**:

- a key read often is promoted: its state is kept advanced, perhaps eagerly;
- a key not read for a week is demoted: its cached state is dropped, and the next read folds from scratch or from an
  older snapshot.

That's the "adaptive" in the owner's notes, with a definite meaning. It's also why the noisy-neighbour problem goes
away structurally: **a read of scope S does work proportional to S's new events**. Another organisation's import adds
nothing to it, because it never enters S's scope.

### 5.4 What it costs

- **Cold-read latency.** A full fold of a scope with 50,000 events, at ~1 µs per event in TypeScript plus the fetch, is
  roughly 50–200 ms, mostly the fetch. Fine for a dashboard if it happens once per key; not fine for a large aggregate.
  This is the main number to measure (§1.3).
- **Fetch volume.** A cold fold reads every event in scope. Payloads are jsonb, and pings are large. A read layer
  that folds over pings needs ping storage built for it (W8: pings in their own shards by user × time window).
- **Some reads aren't per-key folds:**
  - **Large aggregates** (stop activity, typical day, headway, OD) recompute over millions of pings in SQL. They stay
    eager, as ANALYTIC projectors, or become precomputed files (PMTiles, Parquet).
  - **Cross-key lists with filters, sorts and search** ("all assignments in this project with status X, sorted by
    date", "search stop areas by name") need an index across keys. That *is* a materialization. A small one can be held
    in the per-scope state (a network's few hundred stop areas fit in memory, so filter in the fold result); a large
    one stays in Postgres.
  - **Reads across scopes** (an organisation's overview of all its projects) compose per-project states, or stay eager.
- **Fold logic in TypeScript.** Today's projector logic is SQL (§7). Each lazy read needs its fold written, or ported,
  as TypeScript.

### 5.5 Making lazy reads efficient (what Grafast would call optimize)

- **Batch keys.** A batch of 200 keys of one query becomes one lineage fetch (`tracesTo` any of 200 ids) and 200 folds
  over the partitioned result.
- **Share scans.** Two queries over the same scope and overlapping tags in one request (a network's terminals and its
  routes) can share one fetch of the scope's events and fold twice. This is the event-native version of `pgSelect`
  merging into its parent, and the one optimization we'd write ourselves.
- **Push the frontier down.** A cached state at F only needs events with position > F. That's an index range, not a
  scan.
- **Narrow by tag.** The query's `tags` list is known at plan time, as `attributes` are in `loadOne`.

### 5.6 The cache tiers

| Tier | Holds | Keyed by | Lives | Sound because |
|---|---|---|---|---|
| L0 per request | Fold results for this request | step / key | Grafast meta or `RequestResolver` cache | One request, one snapshot |
| L1 per instance | Fold states | (query, key) → (state, frontier) | Process memory, LRU | Advanced by events after its frontier before use |
| L2 shared | Fold-state snapshots | (query, key, frontier) | DynamoDB, Redis, Cloudflare KV, Postgres jsonb | Same |
| L3 eager | Projections for hot, aggregate and cross-key reads | Tables | Postgres | Projector checkpoints |
| Source | Events | Lineage | Postgres; cold segments in S3 later | The source of truth |

Promotion and demotion move a key between L1/L2 and L3 by reads × fold cost. Every tier carries a frontier, so a
reader can always tell how fresh an answer is and advance it. Without the frontier, a cache tier is a guess (read
fabric §9: "closure decay").

**Bottomless storage** fits under this. Cold scopes' events can move to object storage in per-scope segments; a read
of a cold scope fetches its segment and folds. Nothing above the source tier changes.

### 5.7 Read-your-writes, without the pipe

Today the client sends a global `x-required-event-seq`, and gql-api waits until the consistency schemas have caught up
with *all* events up to it, including other organisations' events.

With per-key frontiers:

1. the command returns the ids (and per-scope positions) of the events it appended;
2. the client's next read of that scope carries them as a consistency token;
3. the query layer advances that key's state through those events before answering. That's a fold over a handful of
   events, inline, with no wait on anyone else.

This is the serverless direction's "inline INTERACTIVE catch-up" (its §5), generalised: catch-up is per key and on
demand, not per projector.

---

## 6. Fragments, and the deduplication problem

### 6.1 The problem as the owner put it

A query per page can be optimized, but query definitions then have to keep moving with the page. If each declarative
query is an atom, components can't compose data needs, which is what fragments do well. Composing them into one
efficient request needs a planner, which brings us back to something like GraphQL.

### 6.2 What's already built

`packages/atom-graphql` has colocated, masked fragments (`Fragment.ts`), a normalised store, watermarks per scope
(`Watermark.ts`, `Consistency.ts`) and optimistic layers (`Optimistic.ts`); the dashboard's codegen already sends
persisted documents. The client half of
"compose fragments into one efficient request" is done. The open question is the server half.

### 6.3 Three ways to serve composed fragments

| | A. Grafast, event-native fields | B. A thin executor of our own | C. Queries only, composed by `RequestResolver` |
|---|---|---|---|
| Wire | GraphQL (persisted id), or an RPC procedure running Grafast in process | Persisted id → our plan format | Effect RPC calls, batched per tick |
| Selection language | GraphQL | GraphQL at build time; atom-graphql's plan format at runtime | None: fixed result shapes, 2–3 views per entity |
| Fragments | Yes | Yes | No; components call queries, deduped at runtime |
| Over-fetch | None | None | Small |
| Planner | Grafast | Ours: walk the plan, batch by layer, `RequestResolver` per query | `RequestResolver` only |
| Spec work (nulls, errors, unions) | Done | Ours | Not needed |
| Mixes with PostGraphile reads | One schema | Two executors | Two wires |
| Effect-native | At the edges | Fully | Fully |

**Recommendation: A first.** Generate GraphQL types and `loadOne`/`loadMany` plans from the query registry, so a
registry query becomes a field like `network(id) { terminals { … } }` whose loader reads through the query layer (§5).
It sits in the same schema as PostGraphile's tables, so a page can move field by field. **B** stays the fallback if
Grafast's class-based steps get in the way of Effect, or if Lambda cold-start planning hurts. Its shape is clear, since
atom-graphql's codegen already emits a plan per document that a server could execute. **C** is the
[RPC proposal](2026-10-15-graphql-vs-effect-rpc-reads.md); it gives up fragments, which the owner doesn't want to lose.

### 6.4 Do we need a graph language that's ours, not GraphQL?

Probably not. What we'd want from "our own" is mostly:

- typed selections from Effect Schema instead of codegen;
- consistency tokens and frontiers in the protocol;
- server push per scope.

The first is a build-time concern (gql.tada-style types, or codegen as now). The second fits in extensions and
variables. The third is a subscription or an RPC stream next to the GraphQL wire. None needs a new language, and a new
language means a new client, codegen, devtools and spec. The departure that matters is **what a field resolves to**,
not how it's written.

---

## 7. Logic everywhere: client-side folds and optimistic updates

### 7.1 Where the logic lives today

| Logic | Language | Can run in the browser or on the phone? |
|---|---|---|
| Event schemas, the registry | TypeScript | Yes (the Observer does) |
| Command handlers, `DraftEventChain`, preconditions, lineage folds | TypeScript | Yes, in principle. The Observer appends events locally |
| Imperative projectors (`NetworkModelProjector` and 14 others) | SQL inside Effect | No |
| Declared analytics projectors | SQL (`*-sql.ts`) | No |

So "run the projector on the client" is only possible for reads defined as TypeScript folds, which is exactly W2's
"reference fold". Projections can keep their SQL as an optimization, conformance-tested against the fold (the
serverless direction's principle 2).

### 7.2 Prediction with the real events

Event ids are content-addressed: SHA-256 of tag, payload, `occurredAt` and backlinks (`EventHash.ts`). If the client
runs a command's handler locally with the same inputs and the same `occurredAt`, **it computes the same event ids the
server will store.** So an optimistic update isn't a guess at the result: it's the real events, applied early.

1. The client runs the command locally (handler and preconditions over its cached states) and gets the draft events.
2. It folds them into the cached states of the queries those events' scopes touch (the client's L1).
3. It sends the command with the `occurredAt` it used. The server checks preconditions against the truth, appends,
   and returns the ids and per-scope positions.
4. Same ids: nothing to reconcile; the local layer becomes the confirmed state. Rejected: drop the layer and show the
   typed rejection. Different events (the server knew something the client didn't): drop the layer and read with the
   consistency token.

This is Alchemy's `predict` (aggregate `decide` + `evolve` run locally, confirmed by the stream) without aggregates.
It needs one decision: **who sets `occurredAt`.** "Commands happen now" (event design decisions, 2026-10-14) puts the
time on the server today. A client-proposed time, accepted within a skew window, keeps the ids stable. The Observer
already sets times locally, so it isn't new to the system.

### 7.3 What it removes

- The wait for a projector to catch up after your own write: the screen shows the fold's result at once.
- The hand-written optimistic writes in `Optimistic.ts`, for reads that have a fold.
- Most of the invalidation map: a write's events say which scopes they touch, and so which keys to advance.

---

## 8. How this fits the serverless direction

It doesn't contradict it. That document keeps Postgres as the event store and the cache engine, runs PostGraphile on
Lambda, and replaces the projector daemon with on-demand catch-up. This exploration adds:

- **a second resolver kind** in the same schema: registry queries resolved by a fold with a per-key cache, beside
  PostGraphile's tables;
- **a generalisation of its §5:** inline catch-up per key on read, not per projector per write, for the queries that
  have folds;
- **a reason to keep projectors only where eager wins:** aggregates, cross-key lists and search, the public editions.

The order stays: serverless deployment first (it pays now), then the query layer one read at a time.

## 9. Isolation, compared

| Approach | A quiet organisation during a noisy one's import |
|---|---|
| Today (one shared feed) | Waits behind the whole backlog for read-your-writes; stale analytics |
| Wider pipe (more projector workers) | Waits less, still behind the backlog |
| Sharded feeds (by organisation, project, user) | Isolated if the shard key matches; readers must know the shard; skewed shards stay slow |
| Per-key lazy reads with frontiers | Isolated by construction: its reads fold only its scope's new events |
| Eager analytics under any of these | Still behind, unless the analytic feed is sharded or scheduled per scope |

## 10. Risks and open questions

1. **Cold-fold latency** for large scopes. Measure (§1.3) before building. Mitigation: snapshots in L2, promotion to
   eager.
2. **Fold logic duplicated with SQL projectors** while both exist. Mitigation: conformance tests (fold vs projection on
   the same events), and only write folds for reads that move.
3. **Scope design.** A key's scope must be expressible as lineage (`tracesTo`). Reads whose inputs don't trace to one
   ancestor (pings, which have no project backlink; read-model portability §4) need W8 first.
4. **Cache coherence across Lambda instances.** L1 is per instance. Each read must check the scope's frontier (one
   index query, or a frontier kept in L2) before trusting L1. That's a round trip per scope per request.
5. **Who sets `occurredAt`** (§7.2): needed for stable predicted ids.
6. **Grafast on Lambda:** planning on every cold start. Measure the planning time for the largest documents; export
   plans if needed.
7. **Is "lean" worth a second resolver kind?** If the measurements show most projected rows are read, eager stays
   simpler. The pilot decides.

## 11. Proposed pilot

One read, the network workspace's terminals (W2's pilot), served three ways from one definition:

1. **Define** `NetworkTerminals` as key + scope + tags + fold in a `Query` (shape in §5.2), with a conformance test
   against today's `network_model` terminals on production events.
2. **Serve it lazily:** a `loadOne` field in gql-api's schema whose loader batches keys, fetches each scope's events
   after its cached frontier, folds, and caches per key in memory (L1). The read takes the appended event ids as its
   consistency token.
3. **Predict it on the client:** the terminal acts run locally, and their events fold into the cached state, with
   ids checked against the server's.
4. **Measure:** cold fold time, warm read time, events per scope, against today's projection, during an import and at
   rest.

Pass: cold reads under ~200 ms on the largest network, warm reads under ~20 ms, and no wait on a quiet network during
an import. Then pick the next reads by the telemetry in §1.3.

## 12. Related documents

- [Serverless deployment direction](2026-10-28-serverless-deployment-direction.md): Postgres kept, PostGraphile on
  Lambda, on-demand projector.
- [GraphQL vs Effect RPC reads](2026-10-15-graphql-vs-effect-rpc-reads.md): option C above.
- [GraphQL fragments and the client](2026-10-14-graphql-fragments-and-client.md) and
  [atom-graphql engine](2026-10-15-atom-graphql-engine-implementation.md): the client half.
- [Read fabric](2026-08-19-read-fabric-sync-engines.md): memo of answers vs store of facts; semantic caching; closure
  decay.
- [Read-model portability](2026-10-11-read-model-portability.md): per-shard sizes; pings without a project backlink.
- [Projector freshness SLA](2026-10-15-projector-freshness-sla.md): the freshness classes.
- Roadmap W2, W4, W7, W8 in [roadmap.md](../architecture/roadmap.md).
