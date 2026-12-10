> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-11-07-runtime-query-planner.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Runtime query planner: choosing among persisted operations by frontier (slice 5)

**Date:** 2026-11-07. **Status:** design, nothing built. **Question (owner):** components declare fragments; the engine
works out at runtime the cheapest way to satisfy them. A page loads with one query; afterwards only the parts that need
it are fetched (a paginated region, the fragments an act made stale). **Constraint kept:** only persisted, allowlisted
documents reach the server. The planner **chooses** at runtime among operations codegen produced at build time (page
core, deferred parts, one refetchable query per keyed fragment, pagination queries). It never writes a query.

**Read with:** `2026-11-06-dashboard-query-architecture.md` and its `-review.md` (authoritative; §5 codegen graphs,
§7/7.1 slices 1–4 built behind `?qe=`), `2026-11-07-dashboard-query-field-audit.md` (where each page's query
boundaries should be), `2026-11-06-graphql-edge-caching-gateway.md` (§2.1 version-keyed answers, §2.2
`readFrontier`, §4.2 batches), `2026-10-15-projector-freshness-sla.md` (tiers, `waited`, re-reads at the horizon).

---

## 0. Summary

**Decisions proposed**

1. **The planner is a scheduler. It is not a query generator.** Its inputs: the *units* on screen (each one a fragment
   instance or a query with a persisted refetch operation), each unit's *stamp* (the `readFrontier` it was read at,
   per schema), and what the client knows of the *server frontier*. Its output: which persisted operations to send, in
   which lane. Every request it can make is already in the manifest. The decision is a pure function, logged and tested.
2. **Staleness is per schema, against a stamp, within a tier tolerance.** A unit is *stale* when a schema it reads is
   known to have moved past its stamp. It is *due* when it is stale and on screen and its tier allows a re-read now:
   INTERACTIVE at once, NEAR at most every 5 s, ANALYTIC at most every 60 s, apart from the user's own act, which
   always makes its readers due.
3. **One bounded rule picks the plan.** No stale unit on screen means a store hit and no request. Otherwise each due
   unit's refetch operation is sent, batched by lane, in a lane no more urgent than `defer`. A page falls back to its
   page query when it would need more than **8** targeted operations (one batch's cap), when the targeted operations'
   recorded bytes reach **60 %** of the core's, or when a due unit's nearest refetchable ancestor is the core itself.
4. **Where the frontier comes from, without a heartbeat:** (a) your own commands: `latestSequenceNumber` together
   with `mutation-scopes.generated.ts`, which is exact and free; (b) every response's `readFrontier`, widened to every
   schema the read touches that has a checkpoint, not only the waited ones; (c) later, `extensions.serverFrontier`
   piggybacked on every response, plus **conditional reads** (`x-if-read-at`: the server answers `unchanged` without
   executing). There is no polling heartbeat: it would cost an invocation per tab per interval.
5. **Consistency means a monotonic floor, not a snapshot.** A unit never moves back to an older stamp: a commit whose
   frontier is below the stamp already on screen is dropped for those records. A page that needs one consistent view
   asks for it with `consistency: "floor"`, which re-reads its parts at the maximum stamp. True snapshot isolation is
   not offered (no single operation gives it today either).
6. **Components change nothing.** Fragments, `useFragment`, `engine.page`, `engine.lazy` and `<Region>` stay as they
   are. The engine gains an on-screen unit registry, stamps, the planner service, and a decision log.
7. **Codegen makes every keyed fragment refetchable by default.** It reports the fragments that can't be (and why),
   emits each fragment's schema and table set, and adds a connection query per paginated region. All 11 keyed
   fragments of today's route slice have a by-key root field.

**First slice (§9):** **post-command targeted refetch at operation granularity, behind `?qe=planner`.** Stamp every
retained answer with its `readFrontier`. At the act's horizon, re-read only the on-screen questions whose stamp for the
fed eventual schema is below the command's sequence, and skip the `3 × horizon` re-read for a question already proven.
The server half is to answer `readFrontier` for non-waited schemas too (about 20 lines in `read-your-writes.ts`). It
needs no codegen and no change to components.

---

## 1. Where we are (facts, 2026-11-07)

| Fact | Where |
|---|---|
| Lanes `core · defer · lazy · analytic` on `RequestResolver`, ≤ 8 per batch, interrupted requests dropped; `Batch.lower` (a floor, never raises) | `atom-graphql/src/Batch.ts`, review §7 |
| Page cores and `@defer` parts as ordinary queries (`client.page`); `@refetchable` by-key reads, **store first** (`denormalise` at `Type:key`) (`client.lazy`) | `Page.ts`, `Lazy.ts` |
| Codegen: fragment DAG, closures, bottom-up **table sets per fragment**, lane per role, the I5 slow-core report, the split | `atom-graphql-codegen/src/graph.ts`, `lanes.ts`, `split.ts` |
| Refetchable fragments are opt-in: today only `RouteHistory_route` | `apps/dashboard/codegen.ts` `refetchable` |
| Default flags: `batching, lanes, routeLoaders, lazyHistory` on; `defer, lazyParts` off | `query-engine-flags.ts` |
| A retained answer records `fetchedAt` and the scope `version`, **not the frontier it was read at** | `internal/core.ts` `retainAnswer` |
| The policy proves *waited* tables from `extensions.readFrontier` (else from the sent frontier). Nothing is recorded per answer | `graphql-client/src/consistency.ts` `observe` |
| gql-api answers `readFrontier` only for the **consistency (waited) schemas** a read touches, after its wait | `apps/gql-api/plugins/read-your-writes.ts` `ReadFrontierPlugin`, `checkpointsOf` |
| After a command: raise the waited tables to its sequence; with a `query {}` payload, invalidate only `Rows`/`Column` (list membership and order); otherwise invalidate `Table`. **Eventual tables are invalidated again at the horizon and at 3× it, for every mounted reader** | `effectsOfCommand`, `laterOf` |
| `mutation-scopes.generated.ts` knows per command the tables, columns and `rows` it writes, and its eventual tables (e.g. `CorrectRouteName`: 11 tables; eventual: `network_confidence.route_confidence`, `network_history.route_acts`) | `graphql-client/src/generated/` |
| The route acts' payloads carry `routeById { activeAssertions, ...RoutePanel_route, ...RouteHistory_route }` | `acts/route-acts.graphql.ts` |
| Engine `idleTTL` default 30 s; GC every 60 s sweeps records no retained question reaches | `Client.ts`, `Gc.ts` |
| Manifests: engine 41 ops (64 KB of text), client preset 400 ops (188 KB). Keyed fragments in the dashboard: 11 (Route ×3, RouteDirection ×2, RouteDirectionTrace, RouteConfidence, Operator, VehicleType, Terminal, ProjectSnapshotRoute) | `src/gql-engine/`, `src/gql/persisted-documents.json` |

The engine already makes most of the moves (store-first reads, per-part questions, lanes, column-level invalidation).
What it can't do is **tell whether a stored answer is still current**. It knows only "invalidated since" (a local
counter), so it either re-reads every reader of a table on a timer, or keeps a remounted answer within its TTL
whatever happened on the server. The planner adds that knowledge (stamps and frontier) and a rule for using it.

---

## 2. The cautionary precedent: Relay Classic

Relay Classic (2015–17) tracked every query on screen. At fetch time it **diffed** each query against the store
(`diffRelayQuery`) and **printed a new query** for the missing fields. A mutation's *fat query* was intersected with
the tracked queries to decide what to refetch. Relay Modern dropped all of it for three reasons:

| Problem in Classic | Why this design doesn't have it |
|---|---|
| **Runtime cost**: the diff walked query × store on every fetch, and printing and validating ran on the client | The planner walks the **units on screen** (≈ 15–30 on the model page), not selections, and compares small schema vectors. O(units × schemas read): microseconds |
| **Unpersistable queries**: text depended on the cache, so no allowlist, no server plan cache, no per-document telemetry | The planner chooses among **persisted operations**. The allowlist, grafast's plan cache and the telemetry ids are untouched. The set of possible requests is the manifest |
| **Unpredictability**: the same screen sent different queries; fat-query intersections produced large, surprising documents | Each decision is a pure function of (units, stamps, frontier). It is logged with its reason (§8) and unit-tested. What a command refetches is bounded by its declared scopes, and its own data comes from its **explicit payload fragment** (R2.5), which is Modern's answer to the fat query |

Relay Modern kept static queries, `@refetchable`, `@connection` pagination and `environment.check` (is the whole
operation in the store?). This design is that toolbox, plus one thing Relay never had: **knowing the server's
version per schema** (projector checkpoints), so "is it still current?" has an answer.

---

## 3. Inputs

### 3.1 Units

A **unit** is something on screen that has its own persisted operation, so it can be refetched alone:

| Unit | Refetch operation | Granularity |
|---|---|---|
| Old-path query (`makeQueryAtom`, ~400 docs) | itself | operation |
| Engine query / page core | itself | operation |
| `@defer` part | `<Op>_<label>` | part |
| Keyed fragment instance `F @ Type:key` (mounted through `useFragment`/`client.fragment`/`lazy`) | `<F>_Lazy(key)` | entity |
| Paginated region (a connection with *k* loaded pages) | `<F>_Page(key, first, after)` (§5) | window |

The engine keeps an **on-screen registry**: a fragment atom registers `(F, recordKey)` when mounted and leaves through
its finalizer, and query atoms do the same with their question key. Only units in this registry are planned. Units
that are idle (within TTL, unmounted) are marked stale and re-planned when they are mounted again.

### 3.2 Stamps

A **stamp** is `Map<schema, seq>`: the checkpoints a unit's data was read at.

- **Per question** (slice 1): the response's `readFrontier`, stored on the retained answer next to `fetchedAt`.
- **Per fragment instance** (slice 2): when a question commits, each keyed fragment position its plan wrote
  (`(F, recordKey)`, already visited by `normalise`) takes the response's frontier restricted to `schemas(F)`.
  **Last commit wins**, like the store's fields. A command's payload stamps at its own sequence for the schemas
  `afterCommand` waited on, which is what `observe` already proves for mutations.
- **Monotonic guard:** a commit whose frontier is below the stamp already held, for those schemas, does not overwrite
  that instance. This prevents the out-of-order regression the store has today.
- **No stamp** (a table without a checkpoint: `auth`, `geo`, plain views): the unit is never "unchanged". It is
  re-read only through invalidation, as today.

### 3.3 The server frontier `S`

| Source | What it gives | Cost | Slice |
|---|---|---|---|
| Your own command: `latestSequenceNumber` + its scope | which tables **will** reach ≥ seq; exact, column-level for carrying payloads | 0 | 1 |
| `readFrontier` on every read, **widened to every touched schema with a checkpoint** (today: waited schemas only) | the read schemas' checkpoints, after the wait | 0 (same `UNION ALL`) | 1 |
| `extensions.serverFrontier` on every response: all projector schemas (~38 entries, < 1 KB) | everyone's writes, schema-level, as fresh as the last response | ~0 (one wider `UNION ALL`) | 3 |
| Conditional read (`x-if-read-at: schema:seq,…`) | "unchanged" from the server itself, so no probe is needed | one invocation (batched); no SQL, no payload | 3 |
| Heartbeat (a `Frontier` op every N s) | — | an invocation per tab per interval, reserved concurrency 25 | **rejected** |

`S` is a `Map<schema, {seq, observedAt}>` in the engine, raised monotonically by all of the above. Its **age** matters:
an entry older than the schema's requirement is no evidence that the schema stood still.

### 3.4 Static facts (codegen)

These are emitted per operation and per fragment: `tables`, `schemas`, `lists` (root lists with their filter and order
columns), `lane`, `refetch` (the operation, the key, the root field), `paged`, and the **spread table** (each keyed
fragment position: fragment, path, under a list or not). The tier of a unit is the slowest tier among its schemas
(`freshness.generated.ts`).

---

## 4. Staleness, plan choice, consistency

### 4.1 Stale and due

For unit `u` with stamp `σ` and schemas `Σ(u)`:

- **stale(u)** ⇔ ∃ `s ∈ Σ(u)`: `S[s].seq > σ[s]`, or `s` was written by your own command at `q > σ[s]` and that write
  intersects `u`'s reads. The intersection is checked at **column level** for root lists (`Rows`, or a filter/order
  `Column` the command writes) and at table level otherwise. A table the command writes that `u` doesn't read never
  makes it stale, even in the same schema.
- **covered(u)**: `denormalise(F @ key)` succeeds **and** its stamp is fresh. A payload or another unit's answer that
  wrote the same records covers `u`. Records are shared, so one by-key refetch updates every view of that entity.
- **due(u)** ⇔ on screen ∧ stale ∧ ¬covered ∧ tier allows it: INTERACTIVE now; NEAR if the last read is ≥ 5 s old;
  ANALYTIC if ≥ 60 s old. Your own act's readers are due at the schema's horizon whatever their tier (the existing
  `later` timing).

**Entity confinement.** A schema moving says nothing about *which rows* moved. A stale fragment is refetched by key
only when the effect is confined to that entity: the payload carried it, or a future `mutation-scopes` field marks the
write as keyed by a command input (open question 3). Otherwise every on-screen instance of the fragment is due, which
usually tips the plan to the list query (more than 8 instances).

### 4.2 Plan choice

A plan is computed per **trigger**. Triggers are: a command succeeded; a horizon elapsed; a unit was mounted again; the
tab became visible after 30 s or more; `S` moved for an on-screen schema. Triggers are coalesced in a **250 ms** window,
and a plan covers all pages on screen.

```
due  := { u on screen | due(u) }                                  -- §4.1
if due = ∅                     → HIT (no request)
ops  := cover(due)            -- greedy: list ops first (one op covering many units), then by-key ops;
                              -- a unit with no refetch op climbs to its nearest refetchable ancestor
for each page p:
  if |ops ∩ p| > 8  or  bytes(ops ∩ p) ≥ 0.6 × bytes(core p)  or  core p ∈ ops
                               → PAGE: p's core (+ its defer parts that are due) replaces ops ∩ p
send ops, lane := lower(op.lane, "defer")   -- revalidations never compete with a navigation's core
```

- `bytes(op)` is the op's last response size, recorded by the transport. With no record, its last page core counts as
  100 %.
- Already in flight: the query atom dedupes per question, so the planner never sends a second copy.

**Cost model, and why the rule is this simple.** One batch is one invocation (warm overhead ≈ 10 ms since the flush
fix; a cold start costs 0.9–2.7 s with ≈ 6 % chance), and its operations run on a pool of 4. So
`cost ≈ Σ_lanes (invocation + ⌈ops/4⌉ × t_op)`. Within one batch per lane, **more operations cost little; more
batches cost a lot**. That is why the cap is 8, the batch cap. The second lever is the **wait**. A page core re-read
after an act waits for every schema it reads, including the slowest (the inspector's core spans 9 schemas, I5), while
a targeted refetch waits only for its own. The third lever is payload, through the 60 % rule. No optimizer is needed:
the candidate plans number at most three per page.

**Upper bounds** (memory rule: every decision has one):

| Bound | Value | City A today | Beyond it |
|---|---|---|---|
| Units planned per trigger | all on screen | model page ≈ 15 queries + ≈ 10 fragment instances; the rail (~300 rows) is **one** list unit | > 50: a list over keyed rows always plans as its list op, never per row |
| Targeted ops per page | 8 | an act on a route: 1–3 | page query |
| Re-read rate per unit | its tier's requirement | — | a NEAR schema moving every second during fieldwork is re-read every 5 s at most, ANALYTIC every 60 s |
| Stamp memory | one small map per retained question and per stamped fragment instance | ≈ 200 questions; ≈ 1,500 entities × ≤ 3 fragments ≈ 4.5 k maps, < 1 MB | swept with the records by GC |
| Planner CPU per trigger | O(units × schemas) | < 1 ms | — |
| Plans per window | 1 per 250 ms | — | triggers coalesce |

### 4.3 Consistency

- Parts are read at different frontiers today (separate questions), and that stays. A part reflects at least your
  writes on the schemas it reads (RYW). Parts on other schemas may be older, within their tier: that is what
  freshness classes mean.
- **Monotonic reads per unit** (the §3.2 guard) are new and always on.
- **`consistency: "floor"`** (opt-in per page: exports, a review page whose counts must agree, the typical day). On load
  and after any part refetch, the planner re-reads the page's parts that are below the maximum stamp among the page's
  shared schemas, sending that maximum as `x-required-frontier`. That is a page-wide floor. It is not one DB snapshot:
  one operation's statements still run under READ COMMITTED, so even a single query doesn't promise more.
- **Mixed freshness in the UI:** nothing new by default. A refetching region shows `Success(waiting)` (no skeleton
  flash), and the banner and `CatchingUp` stay keyed by schema. One addition (open question 5): a quiet "as of hh:mm"
  on a region whose stamp is older than 3× its requirement while `S` says its schema moved, meaning a projector is late.

---

## 5. Pagination and variables

- **Pagination queries:** for every refetchable fragment containing a field with a `relayConnection`/`offsetLimit`
  policy, codegen emits `<F>_Page($key…, $first, $after)` (Relay's `@refetchable` + `@connection`). A region of *k*
  loaded pages is one unit. Its refetch re-reads the **loaded window in one op** (`first: loaded`), up to 500 rows.
  Beyond 500 it **collapses to the first page** and keeps the scroll anchor by key. Load-more is never a planner
  decision; it stays the region's own action (`Pagination.pages`).
- **Variable lifecycles:**

| Lifecycle | Examples | Where it lives | On change |
|---|---|---|---|
| Route | `networkSlug`, `sel=route:r1`, `asof` | page core and parts (picked per part, B3) | a new question; the loader mounts it |
| Region | a list's filter or sort, a date range | **its own operation** (no fragment `@arguments` in the client preset): the audit's "different variables lifecycle" | only that region's question |
| Cursor | `first`, `after`, `offset` | dropped from keys by field policies | load-more appends; refetch per the window rule |
| Clock-derived | `$today` | the operation's variables | a new question at midnight; conditional reads are keyed by variables, so never "unchanged" across days |

---

## 6. Codegen requirements

1. **Refetchable by default.** A fragment on a type `T` gets `<F>_Lazy` when `T ∈ dom(E)` (a by-key root field,
   review §5.1-3) and `F` has no free variables. The config list becomes an *exclusion* list. A **coverage report**,
   printed by codegen, names each fragment that can't be refetched and why: no by-key root (connections, aggregates,
   composite types), free variables, keyless. Today all 11 keyed fragments have roots (`routeById`,
   `routeDirectionByRouteIdAndTowardsTerminalId`, `routeDirectionTraceByRouteIdAndTowardsTerminalId`,
   `routeConfidenceByRouteId`, `operatorById`, `vehicleTypeById`, `terminalById`,
   `projectSnapshotRouteByProjectIdAndId`). Still to check: that the keys config uses the same composite keys.
2. **Fragment → tables, schemas, lists, tier:** on every fragment artifact (closure sets from `graph.ts`), and the
   **own** set too, so the planner can point at the fragment that brings a stale schema in.
3. **Spread table** per operation (§3.4), so commits stamp fragment instances without a second walk.
4. **Pagination ops** (§5) and `paged` on parts.
5. **Stable names and deterministic ids:** `<F>_Lazy`, `<F>_Page`, `<Op>_<label>`. Ids stay the SHA-256 of the
   normalised print (they change when the text changes, as today). The planner keys by name and reads the id from the
   artifact.
6. **Manifest size:** each refetch op is about the size of its fragment's closure text. Route slice: +11 ops, about
   +25 KB on 64 KB. The bound, if all ~400 documents became fragments with ~300 keyed fragments, is ≈ 450 KB, parsed
   once per gql-api cold start (~5 ms). The client ships ids and plans, not text. Refetch artifacts import fragment
   plans as shared modules, so each one adds O(path) to the bundle (N5).

---

## 7. API

**Components: unchanged.** They keep fragments, `useFragment`, `engine.page`, `parts.*`, `engine.lazy`, `<Region>`
and route loaders.

**Engine and page gain:**

```ts
Client.make({ …, planner: { enabled, maxOps: 8, pageShare: 0.6, coalesce: "250 millis" } })
engine.page(Doc, { consistency: "floor" })        // opt-in, §4.3
engine.revalidate(): Effect<PlanDecision>          // e.g. on visibility; the planner calls it itself too
engine.decisions: Atom<ReadonlyArray<PlanDecision>> // dev overlay, tests, the ledger
interface PlanDecision {
  readonly trigger: "command" | "horizon" | "remount" | "visible" | "frontier"
  readonly due: ReadonlyArray<UnitId>; readonly onScreen: number
  readonly choice: "hit" | "targeted" | "page"; readonly reason: string   // "9 ops > 8 on WorkspaceRouteInspectorPage"
  readonly ops: ReadonlyArray<{ readonly operation: string; readonly lane: Plan.Lane }>
}
```

Internally: an `OnScreen` registry, `Stamps` (store-side, swept by GC), a `Frontier` service (the vector `S`), and the
`Planner` reading them. The `later` invalidations in `effectsOfCommand` become **planner triggers** when the flag is
on, and stay as they are when it is off.

---

## 8. Measurement

- **Ledger** (`loading-ledger.ts`), per act and per page view: `planner.ops_after_act`, `planner.bytes_after_act`,
  `settled_after_act_ms` (from the act's success to no pending regions, both horizons included), `stale_shown_ms`
  (time a unit known to be stale stayed on screen: the cost side of tolerance), and decisions by `choice`.
- **Server:** each planned operation carries `x-plan-reason` (an allowlisted `extensions.headers` name) onto its
  `graphql.operation` span. Add `graphql.unchanged` for conditional reads (slice 3). In Grafana: invocations and SQL
  ms per act, with and without `planner`.
- **A/B:** a `planner` flag in `?qe=` (`query-engine.planner` in OpenFeature), **off by default**. It needs
  `batching,lanes`.
- **Bench journeys** (`bench:queries`). The mock needs checkpoints per schema, `readFrontier`/`serverFrontier`, a
  `BENCH_HORIZON_SCALE` so 5 s/15 s horizons fit, and a "someone else writes" step that bumps a checkpoint:

| Journey | Should improve |
|---|---|
| route: act (correct name) → settle through both horizons | ops and bytes after the act; the inspector core not re-read for confidence |
| model: return within TTL after another user's write | today shows stale silently; planner: re-reads only the moved units |
| model: return after TTL (> 30 s) with nothing moved | slice 3: one batch of `unchanged`, no SQL, no skeletons |
| queue: load 3 pages, then act | one window re-read, not three |
| existing seven journeys | must not regress (the planner is a no-op on cold loads) |

---

## 9. Worked example: the model page, an act on a route, then the panel and the rail

Starting state: route r1 is selected, and the inspector core `WorkspaceRouteInspectorPage` (with `defer`) is
painted. The rail `WorkspaceRouteRailQuery` (≈ 300 `RouteCell_route` rows, ordered by `SHORT_NAME_ASC`) and the
changes feed are mounted, and the History tab is open. The user runs **CorrectRouteName** on r1. It returns seq
`q`, and its payload carries `routeById { …RoutePanel_route, …RouteHistory_route, activeAssertions }`, stamped at `q`
for the schemas `afterCommand` waited on.

**Today** (from the code paths; the act journey must confirm it): at once, the rail is re-read, because a written
`routes.short_name` is its order column. At 5 s and again at 15 s, `Table` invalidations of
`network_confidence.route_confidence` and `network_history.route_acts` re-read **every** mounted reader: the rail
(300 rows), the inspector core (waiting on its 9 schemas), the History part and the changes feed. That is about **9
operations, the rail three times and the core twice.**

**Slice 1** (operation granularity): at once, the same rail re-read, but in the `defer` lane, since its rows already
show the new names from the payload and only the order can change. At 5 s, the readers whose stamp for
`network_confidence`/`network_history` is below `q` are re-read in one batch. Each answer's widened `readFrontier`
says whether it reached `q`, and the 15 s re-read is **skipped for every question proven at ≥ `q`**. When the
projectors meet their requirement, that is about **5 operations** (the rail twice, the core once, History once, the
feed once).

**Slice 2** (fragment units, refetchable by default):

| Unit | Stale? | Covered? | Plan |
|---|---|---|---|
| `RoutePanel_route @ Route:r1` (own fields) | `network_model`: no, the payload stamped it at `q` | yes | — |
| `ConfidenceToken_routeConfidence @ RouteConfidence:r1` (panel **and** rail row: one record) | `network_confidence` at 5 s | no | covered by the rail re-read below, so no by-key op; the panel updates through the shared record |
| `RoutePanel_route.traceActs` (`network_history`, a field of the panel itself) | yes | no | nearest refetchable is `RoutePanel_route_Lazy(r1)`. After the audit's finding 3 splits it out, `TraceActs_route_Lazy(r1)` instead |
| `RouteHistory_route @ Route:r1` (tab open) | yes | no | `RouteHistory_route_Lazy(r1)`, lazy lane |
| Rail (list) | confidence is not confined to r1 (§4.1), so all 300 row instances are due, more than 8 | — | the rail op, once, at 5 s, folded with the immediate order re-read when that is still in flight |
| Impact part (`scheduledSurveys.totalCount`) | the writes to `dispatch.scheduled_surveys` don't touch its filter columns | — | — |

The plan: at once, the rail. At 5 s, one batch with `RoutePanel_route_Lazy(r1)` (or the small `traceActs` op),
`RouteHistory_route_Lazy(r1)` and the feed. **The inspector core is never re-read**, so nothing waits on its 9
schemas. That makes about **4–5 operations, with no 300-row rail re-read at 5 s once confinement is known**
(open question 3).

---

## 10. Slices, risks, out of scope

| # | Slice | Proves | Exit |
|---|---|---|---|
| **1** | **Post-command targeted refetch, operation granularity** (`planner` flag): stamps on retained answers; the `Frontier` service fed by commands and `readFrontier`; horizon triggers that re-read only questions below `q` and skip proven ones; the decision log. **Server:** `readFrontier` for every touched schema with a checkpoint | stamps and frontier beat timed invalidation | act journey: ops after the act ≤ 60 % of today's, no stale region past its horizon, existing journeys unchanged |
| 2 | **Fragment units** on the route slice: refetchable by default plus the coverage report, the on-screen registry, fragment stamps, the monotonic guard, cover and the page fallback rule | entity-level refetch through shared records | the worked example: the inspector core is not re-read after an act |
| 3 | **Return and visibility:** `serverFrontier` piggyback, conditional reads (`x-if-read-at` → `unchanged`), remount after TTL served from the store when stamps are current | revalidation without SQL or payload | the return-after-TTL journey: no skeletons, `graphql.unchanged` ≥ 80 % on an idle network |
| 4 | **Pagination units** and `<F>_Page` ops; `consistency: "floor"` | windows re-read in one op | queue journey |
| later | per-scope frontiers (W2) as stamp keys, which cut false staleness during fieldwork; `writes[].by` entity confinement | — | — |

**Risks**

- **False "fresh":** tables with no checkpoint, membership or auth changes, server-side `now()` in views, a projector
  writing outside its declared schema. Mitigations: such units are never skip-eligible; conditional reads key on
  `membershipVersion` and variables (gateway §2.1); an unknown command still invalidates `All`.
- **Schema granularity, not row granularity:** under a busy field day NEAR schemas move constantly, so everything
  reading them looks stale. Tier rate limits bound the cost; W2's scoped frontiers fix it properly.
- **Debuggability:** a scheduler hides why a request happened. Every decision is logged with a reason, shown in a dev
  overlay, and the reason travels to the server span.
- **Conditional reads short-circuiting grafserv:** the RYW context callback runs before execution, but whether it can
  return a result without executing must be verified before slice 3.
- **Drift in `mutation-scopes`:** a missed write means a missed staleness. The existing derivation tests stay the
  guard; slice 1 keeps the `3 × horizon` re-read for anything not proven.

**Out of scope:** generating, merging or pruning queries at runtime; server-side response caching (gateway §2.4: not
yet); native `@defer`/`@stream`; push or subscriptions for invalidation (WebSocket rejected, gateway §4.3); per-field
stamps; prefix-merged follow-ups (review §5.2).

---

## 11. Open questions for the owner

1. **Tolerance per tier:** is "NEAR at most every 5 s, ANALYTIC every 60 s, own acts always" the right promise, or
   should ANALYTIC regions on screen wait for an explicit refresh?
2. **Fallback thresholds:** 8 ops and 60 % of the core's bytes. Should they be fixed, or tuned per page after the
   bench numbers?
3. **Entity confinement:** extend the `mutation-scopes` derivation with `writes[].by` (a write keyed by a command input,
   e.g. `route_confidence` by `routeId`)? Without it, eventual-schema staleness falls back to the list. Recommended:
   yes, but after slice 2 shows how often it matters.
4. **`serverFrontier` and conditional reads** (slice 3) are gql-api changes owned by the gateway work. Agree on the
   header and extension names now?
5. **Mixed freshness in the UI:** add the quiet "as of hh:mm" for late projectors, or keep the banner as the only
   signal?
6. **Refetchable by default:** turn the config list into an exclusion list (recommended), or keep opt-in until more
   pages are on fragments?
7. **`consistency: "floor"`:** which pages need it (exports, typical day, a review page's totals), or none yet?
