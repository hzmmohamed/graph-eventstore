> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-11-08-effect-native-graphql-stack-deep-dive.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# An Effect-native GraphQL stack: deep dive

**Date:** 2026-11-08
**Status:** research only, nothing decided. No code was changed.
**Question:** should RouteLab move its read side (PostGraphile v5: grafast, @dataplan/pg, graphile-build-pg) towards
Effect 4, and if so, which layers, and by extending upstream, building our own, or a mix?

**Sources read:** `.repos/crystal` at `b4688cd` ("PostGraphile v5.2"; we run grafast 1.1.3, @dataplan/pg 1.1.2,
graphile-build-pg 5.1.4, so line numbers below are from the newer source and may drift by a few lines);
`.repos/effect-v4` (4.0.6 source; we run 4.1.1); `.repos/effect-qb` (0.24.1); our `apps/gql-api`,
`packages/atom-graphql`, `packages/projections`, `packages/graph-eventstore`. Prior docs not redone:
[effect-graphql review](2026-10-15-effect-graphql-prototype-review.md),
[lean read side](2026-10-28-lean-read-side-grafast-exploration.md) (what grafast is),
[gql-api on Lambda](2026-11-01-gql-api-on-lambda.md),
[sharded projectors §4.6](2026-10-15-sharded-projectors-and-projector-api-findings.md),
[Effect 4 opportunities](effect-v4-opportunities.md).

**Measured, not guessed:** two small standalone scripts (scratchpad, no database, no dev server):
1. grafast planning time for every persisted document (461) against the exported Lambda schema
   (`apps/gql-api/generated/schema.mjs`), with a stub `withPgClient`, read from grafast's own per-phase laps;
2. Effect `Graph`, `HashMap` + `Data`, and `Effect` per item vs per batch, against plain arrays and `Map`.

Paths are repo-relative. `crystal/` means `.repos/crystal/`, `effect/` means `.repos/effect-v4/packages/effect/src/`,
`qb/` means `.repos/effect-qb/packages/querybuilder/src/`.

---

## Bottom line

1. **Don't rewrite PostGraphile, in Effect or otherwise.** The stack is ~100k lines (grafast 33k, @dataplan/pg 26k,
   graphile-build 10k, graphile-build-pg 22k, grafserv 6k, pg-sql2 1.5k, pg-introspection 4k), our documents depend on
   the exact names four more presets produce (v4, simplify-inflection, connection-filter, pg-aggregates), and the
   measurements below show nothing in its hot path that Effect data structures would make faster. They would make it
   slower.
2. **Do put an Effect boundary around it (option A: extend upstream at its seams).** That means one Effect fiber per
   request with request services, interruption that reaches Postgres, and spans from Effect. It retires the three
   `WeakMap`s keyed by the headers object and the global `PG_SPAN_ENDED` hand-off. It is smaller than the first pass
   thought: grafast's own abort signal is internal and only stops streams, so the value is in the pg adaptor and the
   read-your-writes wait, not inside grafast.
3. **The planner hypotheses are refuted as an investment.** Planning costs p50 ≈ 1 ms, p99 ≈ 7 ms, max 18 ms per
   document. All 461 documents plan in under 1 s together. A cold Lambda pays a few ms per new document, against a
   2–3 s init. Build-time plans would save almost nothing, and a grafast plan cannot be serialised anyway (class
   instances, closures, codecs, and SQL that is assembled per request, not per plan).
4. **effect-qb is for the projectors, not for GraphQL reads.** It cannot express @dataplan/pg's SQL shape
   (`array(select array[…]::text[])`, `json_array_elements … with ordinality`, materialized CTEs). Our GraphQL SQL
   layer, pg-sql2, is already an immutable, frozen AST with alpha-equivalence. Keep §4.6 (projectors on effect-qb) as
   planned.
5. **Generating the GraphQL schema from projector tables is not feasible yet.** The schema comes from 169 views,
   50 functions and ~590 smart tags (206 `@foreignKey`, 179 `@omit`, 99 `@fieldName`, 59 `@primaryKey`, …).
   effect-qb models tables only. A hybrid is worth a spike: feed graphile-build-pg an introspection we generate
   (or one taken from a throwaway PGlite), so the export stops needing a real database.
6. **What to do first** (the spikes are in §9):
   - **S1:** cache the read-your-writes schema set per document. Today it is a `TypeInfo` walk on every read, though
     the operations catalogue already knows each document's schemas.
   - **S2:** an Effect host shim: an Effect `WithPgClient` adaptor with cancel on interrupt, and spans from grafast's
     `executeStep` middleware and the `plan` metrics event.
   - **S3:** plan snapshot tests from `generatePlanJSON`.

   All three are S/M size and reversible.

### Verdicts

| # | Hypothesis | Verdict | Key evidence | Impact | Effort |
|---|---|---|---|---|---|
| H1 | Full rewrite not worth it; an Effect host boundary is | **Confirmed, but smaller than claimed** | grafast makes its own `AbortController` per execute and takes none from outside (`crystal/grafast/grafast/src/prepare.ts:618`); only the stream distributor reads it (`engine/executeBucket.ts:399`, `engine/distributor.ts:401`); `PgClient` has no cancel (`crystal/grafast/dataplan-pg/src/executor.ts:121-135`); our side channels are `src/request-signal.ts:16` and `plugins/read-your-writes.ts:400,468` (all keyed by headers) and `plugins/telemetry.ts:116,175-179` | Medium: cancellation reaches Postgres; one request context instead of four maps; native spans | M (≈1.5–2.5k lines changed, 2–3 weeks), plus a ~30-line grafast patch to accept an external signal |
| H2 | The planner is the strongest candidate for Effect `Graph` / `Equal` / `Hash` | **Refuted** (as an investment) | Dedup is alpha-equivalence with symbol substitution and closure identity (`crystal/grafast/dataplan-pg/src/steps/pgSelect.ts:1489-1640`), with side effects (auth checks and locking, `:1490-1495`); a `Graph` mutation round trip clones the graph (`effect/Graph.ts:718-770`): 0.7 ms at 2,000 nodes; `Data` + `HashMap` dedup is 9× slower than string keys; the plan cache scans only a handful of plans per document (`crystal/grafast/grafast/src/establishOperationPlan.ts:129-200`) | None at runtime; a cleaner codebase we would own alone | XL (planner + ~55 step classes + 28 `deduplicate`s + every graphile-build-pg plugin) |
| H3 | Hot path is sync-first; Effect per batch is fine, per item is a regression; planning matters on Lambda | **First two confirmed; the third refuted** | 163 `PromiseOrDirect`/`isSyncAndSafe` uses in grafast; Effect per batch costs ≈0, per item 8×; planning p50 0.9–3.8 ms, max 18 ms, read from `context.grafastMetricsEmitter` (`engine/OperationPlan.ts:592`) | Low: planning is not a cold-start problem | — |
| H4 | Plans as portable Schema-encoded data (build-time plans, shared with atom-graphql, offline, snapshots) | **Refuted, except snapshot tests** | Steps are class instances holding resources, codecs, pg-sql2 fragments with symbols, and callbacks; SQL is built per execute (`pgSelect.ts:1210`, apply callbacks run at `:3232-3238`); graphile-export refuses class instances (`crystal/utils/graphile-export/src/exportSchema.ts:1065`); `generatePlanJSON` (`OperationPlan.ts:5270`) is an explain format, not executable. Plans as code fail too: `Step`'s constructor needs a live `currentLayerPlan()` (`step.ts:329-414`) and plan-time closures are not `EXPORTABLE` (§5.3) | Snapshot tests: low cost, real value. The rest: no gain | S for snapshots; XL+ for the rest |
| H5 | effect-qb fills the SQL-layer gap | **Partly: yes for projectors, no for GraphQL reads** | No `array(subquery)`, `array_agg`, `json_agg`, `with ordinality`, `json_array_elements` or materialized CTE in `qb/` (grep); no `Equal`/`Hash` on its AST; tables only. pg-sql2 nodes are frozen (`crystal/utils/pg-sql2/src/index.ts:299-388`) with `isEquivalent` | Keep §4.6; don't port @dataplan/pg | M per projector family (already planned) |
| H6 | One TableModel generates GraphQL types and removes introspection | **Refuted for now; a hybrid is worth a spike** | 169 views, 50 functions and ~590 smart tags in `packages/projections/src`; effect-qb's introspector reads `relkind = 'r'` only (`.repos/effect-qb/packages/database/src/internal/postgres-introspector.ts:353`); graphile-build-pg also reads indexes, grants and comments (`PgIndexBehaviorsPlugin`, `PgRBACPlugin`) | Medium if the hybrid works (no DB in the export) | M spike; L to finish |

---

## 1. What the measurements say

### 1.1 Planning cost per document

Every persisted document was planned against the exported schema in one Node 24 process (`NODE_ENV=production`,
laptop, x86). Required variables got type-shaped dummy values, and `withPgClient` throws, so execution stops at the
first query. The times come from grafast's own laps, `this.lap(...)` (`engine/OperationPlan.ts:609`), emitted as
`context.grafastMetricsEmitter.emit("plan", { elapsed, laps })` (`:592`). That emitter is the supported way to read
them. Nothing in gql-api listens to it today.

| Manifest | Docs | Total | p50 | p90 | p99 | Max (document) |
|---|---|---|---|---|---|---|
| dashboard `gql` | 394 (+1 invalid) | 606 ms | 0.9 ms | 3.5 ms | 6.9 ms | 10.3 ms (`censusResponseExportPage`) |
| dashboard `gql-engine` | 47 | 210 ms | 3.8 ms | 7.4 ms | 11.9 ms | 18.0 ms (`CountingLocationPreviewCard_location_Lazy`, the first planned, so cold JIT) |
| observer | 19 | 64 ms | 2.8 ms | 6.0 ms | 8.2 ms | 10.0 ms |

- **By phase** (dashboard `gql`): `planOperation` 48 %, `init` 24 % (it builds type maps per plan,
  `OperationPlan.ts:410-440`), `optimizeSteps` 14 %, `hoistSteps` 5 %. Tree shaking, push-down and finalize together
  come to under 5 %.
- **A plan cache hit** plus execution up to the stubbed client takes 0.2–1.9 ms. That includes building the SQL text,
  which @dataplan/pg does on every execute (§5.2).
- **The schema import** takes 0.22 s, which matches the Lambda doc.

So a cold instance spends a few ms on each document it sees for the first time, inside a 2–3 s init. Warming all
461 at init would cost about 1 s, and lazily it costs nothing extra.

### 1.2 Effect data structures vs what grafast uses

The workload is 2,000 nodes, two dependencies each, 50 rounds after warm-up.

| Operation | Plain JS | Effect 4.1.1 | Ratio |
|---|---|---|---|
| Build the DAG plus a dependents index | 0.16 ms (arrays) | 0.94 ms (`Graph.directed` + `addNode`/`addEdge`) | 6× |
| One replace (remove a node) | O(degree) in place | 0.71 ms (`beginMutation` clones, `endMutation` finalises) | ≫ |
| Topological walk | — | 0.11 ms | fine |
| Dedup 2,000 keys | 0.32 ms (string key `Map`) | 2.88 ms (`Data.Class` + `HashMap`) | 9× |
| Map 10k items | 0.052 ms | 0.055 ms (one `Effect.runSync` per batch) / 0.435 ms (`Effect.forEach` per item) | 1× / 8× |

`Graph` is usable as long as one `MutableGraph` lives for a whole phase. Persistent mutation per `replaceStep` would
cost about 0.7 ms each, and a plan does hundreds of them. Effect per batch is free; Effect per item is not.

---

## 2. H1: the host boundary

**What is there.** Each request already has an Effect side, and it is wired in by hand:

- `src/request-signal.ts:16`: a `WeakMap<headers, AbortSignal>`. grafserv hands the context callback, the resolvers
  and the response middleware no shared request object, so the headers object is the key.
- `plugins/read-your-writes.ts:400` (stale markers) and `:468` (read frontiers) are two more `WeakMap`s with the
  same key.
- `plugins/telemetry.ts:175-179`: a `WeakMap<Span, Operation>`, a `Map` by span id, and a function on `globalThis`
  (`PG_SPAN_ENDED`, `:116`) that `instrumentation.ts` calls when a pg span ends.
- Runtime bridges (`Effect.runPromise*`):
  - `src/read-freshness.ts:190`, which passes `{ signal }`;
  - `src/write/run-command.ts:90`;
  - `src/write/runtime.ts:185-222`;
  - `src/write/schematic-client.ts:24,43,62`;
  - `src/auth/auth.ts:128,141`;
  - the schematic routes, `src/public/*`;
  - 15 call sites in all.
- `lambda-bridge.ts` replays each event to a unix-socket HTTP server and races it against a deadline
  (`:613-630`), which closes the socket and so aborts the signal.

**What grafast does with a signal.** Less than it looks:

- `prepare.ts:618` creates a fresh `AbortController` for every execute and aborts it only on its own failure.
- `GrafastExecutionArgs` has no signal field, so an outside signal cannot reach it.
- Inside, the only consumer is the iterator distributor (`executeBucket.ts:399`, `distributor.ts:392-431`), which is
  for streams and subscriptions.
- The `ENHANCE: AbortSignal` at `prepare.ts:197` is about stopping incremental delivery.

So **interrupting the grafast run itself buys little**. The steps that hold resources are the pg queries, and
`PgClient` (`dataplan-pg/src/executor.ts:121-135`) is `query` plus `withTransaction`, with no cancel.

**Where interruption pays:**

1. The pg adaptor: `withPgClient` is read from the context per request (`PgContextPlugin`, used in `lambda-exported.ts`). An Effect
   implementation can run each query in the request's fiber and issue `pg_cancel_backend` (or drop the connection)
   when the fiber is interrupted.
2. The read-your-writes wait and read-time freshness. They already take the signal (`read-your-writes.ts:565`,
   `read-freshness.ts:190`). In a request fiber they would simply be children.

**Extension points upstream already has:**

| Seam | Where | What it gives us |
|---|---|---|
| grafserv middleware `processRequest`, `processGraphQLRequestBody` | `crystal/grafast/grafserv/src/index.ts:204-215` | Request start and end (telemetry does this today) |
| grafast middleware `prepareArgs`, `execute`, `establishOperationPlan`, `executeStep` | `crystal/grafast/grafast/src/index.ts:1036-1053`, `interfaces.ts:880-895` | Per-request context; **a span per step batch** (`executeStep` gets the step and its `ExecutionDetails`); planning spans |
| `grafastMetricsEmitter` on the context | `OperationPlan.ts:592` | Planning time per phase |
| `WithPgClient` / `PgClient` adaptor interface | `dataplan-pg/src/executor.ts:121-135`, `adaptors/pg.ts` (912 lines) | An Effect pg adaptor |
| grafserv server adaptors | `grafserv/src/servers/*` (113–401 lines each) | An `effect/http` adaptor is the size of the Hono one (358 lines) |

**Where they stop:** an outside abort signal for execute (needs a patch), cancel on `PgClient` (needs an adaptor, not a
patch), and the request object that grafserv doesn't share (an Effect host would own the request, which is the point).

**Size.**
- An `effect/http` grafserv adaptor: ~400 lines.
- An Effect `WithPgClient` with cancel: ~300 lines.
- Request-context services replacing the four maps: ~300 lines.
- Spans from `executeStep` and `plan`: ~150 lines; telemetry.ts shrinks by about a third, and the metric
  definitions stay.
- The grafast patch: ~30 lines (`args.signal` linked to its controller; also worth proposing upstream).
- Tests.

Total M: 2–3 weeks. The Lambda bridge (unix socket replay) could later become a direct
`HttpApp` → Lambda handler, with no socket, but that is a separate step.

**Risk:** the Effect pg adaptor would sit on `pg` (node-postgres), not `@effect/sql-pg`. sql-pg 4.1.1 speaks only the
binary protocol and dies on unregistered OIDs such as PostGIS `geometry` ([opportunities log, sql-pg
4.1.1](effect-v4-opportunities.md)). @dataplan/pg casts most outputs to text, but not every fragment we write does
(`plugins/postgis.ts`). Wrap `pg` in Effect; don't swap the driver.

---

## 3. H2: Effect data structures in the planner

**What the planner keeps.** `StepTracker` (`engine/StepTracker.ts`) holds the following, all mutable and kept in sync
by hand:

- `stepById` with aliases;
- `activeSteps`;
- `stepsWithNoDependenciesByConstructor`;
- four reverse indexes: `outputPlansByRootStep`, `layerPlansByRootStep`, `layerPlansByParentStep`,
  `layerPlansByDependentStep` (`:35-86`).

`replaceStep` (`:579-720`) rewrites all of them. `treeShakeSteps` / `isNotNeeded` / `eradicate` (`:722-873`) are
reachability from roots. Phases are a string (`this.phase = "plan" | "validate" | "optimize" | "finalize" | "ready"`,
`OperationPlan.ts:440-571`). The tracker is frozen by replacing methods with throwers (`forbid`, `StepTracker.ts:96-120`;
`throwDestroyed`, `step.ts:53,842-847`). Locking is dev-only (`lockNewSteps`, `StepTracker.ts:898`; `engine/lock.ts`).
There is no `beginMutation`/`endMutation` in grafast; those names are Effect `Graph`'s.

**Where Effect would fit.** A `Graph<Step, Dep>` with layer and output plans as typed root sets would turn the four
reverse indexes plus `isNotNeeded` into one reachability query. Typed phases (`Plan<"optimize">` →
`Plan<"finalized">`) would replace `forbid`. That is real clarity.

**Why it doesn't pay:**

1. **Dedup is not structural equality.**
   - `PgSelectStep.deduplicate` (`pgSelect.ts:1489-1640`) compares resource, mode, placeholders, deferreds, `from`,
     selects, groups, havings, orders, limits and cursors.
   - It treats two symbols as equal by recording substitutions (`symbolSubstitutes`, `:1519-1540`), and pg-sql2's
     `isEquivalent` uses them. That is alpha-equivalence.
   - It compares order callbacks by identity (`a.callback === b.callback`).
   - `Equal`/`Hash` would need a canonical, symbol-free form of every SQL fragment (de Bruijn style). That is a
     rewrite of pg-sql2's model, not a `Hash.symbol` method.
   - `peerKey` (`step.ts:271-281`) already gives the cheap pre-filter a hash would give, and only 6 step classes set it.
2. **Dedup has side effects.** `deduplicate` applies the resource's authorization checks and locks the step's
   parameters (`pgSelect.ts:1490-1495`, `datasource.ts:1091`, `pgLocker.ts:144`). An `Equal`-based dedup would have to
   move those into an explicit phase first.
3. **The step API is a mutable builder, and graphile-build-pg is written against it.**
   - Steps: ~55 step classes in grafast plus @dataplan/pg (75 `extends Step`/`UnbatchedStep` sites across 67 files),
     and 28 `deduplicate` implementations.
   - In graphile-build-pg, plugins mutate steps through `$select.apply(...)`, `fieldArgs.apply($select, …)` and
     `applyPlan:` (39 sites in 9 plugins) and through `$condition.where(...)` / `queryBuilder.orderBy(...)` builders.
   - Since 1.x most argument effects are **runtime callbacks** on a query builder: `PgSelectStep.apply` takes a step
     whose value is a callback (`pgSelect.ts:1120-1129`), and `buildTheQueryCore` runs them per request
     (`:3232-3238`).
   - On top of that come connection-filter, pg-aggregates and our `plugins/relations.ts` / `plugins/postgis.ts`.
     Making steps immutable means rewriting all of them.
4. **Speed goes the wrong way** (§1.2), and planning is already cheap (§1.1).
5. **The plan cache is not a hot spot.** It is an LRU per operation node, then a short linked list per document
   checked with `matchesConstraints` (`establishOperationPlan.ts:129-200`). A document has one plan, or a few when
   `@skip`/`@include` or a variable shape constrains it.

Verdict: a better-shaped planner is possible (§8, option B), but we would own all of it, and for no measurable gain.

---

## 4. H3: sync-first execution and planning on Lambda

- grafast's executor avoids promises when it can. There are 163 uses of `PromiseOrDirect` / `isSyncAndSafe` in
  `grafast/src`, and `executeBucket.ts` runs sync-and-safe steps inline. Each step's `execute` is called once per
  batch with `count` and `values` columns.
- An Effect wrapper per batch costs nothing measurable (0.055 vs 0.052 ms for 10k items). Per item it costs 8×. The
  rule for any Effect step helper: **one fiber per step batch, never per item**, and return directly (not a promise)
  when the Effect is synchronous (`Effect.runSyncExit` first, fall back to a fork only when it suspends).
- Planning on Lambda is not a problem worth solving (§1.1). The useful thing is to **observe** it: listen to the
  `plan` event and attach `elapsed` and the laps to the operation span. That costs nothing and settles the question in
  production.

---

## 5. H4: plans as portable data

### 5.1 What a finalized plan holds that is not data

| Part | Example | Why it isn't data |
|---|---|---|
| Step instances | `PgSelectStep`, `LambdaStep`, `ConnectionStep` | Classes with methods. The executor calls `step.execute` (`executeBucket.ts:199`) |
| Resources and codecs | `PgSelectStep.resource` (`pgSelect.ts:474`), `codec.fromPg` | Functions; registry objects with identity |
| SQL fragments | `from`, `selects`, `placeholders` (`pgSelect.ts:442-538`) | pg-sql2 nodes with `Symbol` identifiers, resolved when compiled |
| Callbacks | `lambda(fn)`, order `callback`, `apply` steps whose **values** are callbacks | Closures |
| Output plans | type references, scalar `serialize` | GraphQL type objects |
| Execution meta | `metaKey`, `makeMetaByMetaKey` (`OperationPlan.ts:556-568`) | Per-request caches |

There is also a deeper point. **@dataplan/pg compiles SQL per execute, not per plan.** `PgSelectStep.execute` calls
`buildTheQuery` (`pgSelect.ts:1210`), which runs the request's `apply` callbacks against a query builder
(`:3232-3238`), makes the order unique, and calls `sql.compile`. A "compiled plan" would therefore still have to carry
the query builder program. It could not be a SQL string.

### 5.2 Does graphile-export solve it?

Partly, and only for schemas. It writes JavaScript from values: `EXPORTABLE` factories become code with their
dependencies (`exportSchema.ts:1340`), and anything else is refused. It refuses class instances (`:1065`), non-POJOs
(`:1069`) and raw `sql` values (`:1041`). Plans are graphs of class instances, so a plan exporter would need every step
class to export itself as a factory call, and every callback to be `EXPORTABLE`. That is the same XL as H2.

### 5.3 Plans exported as code, compared with plans as data

**Verified from the main thread's head start:**
- `generatePlanJSON()` (`OperationPlan.ts:5270`) is descriptive only. It holds step ids, `stepClass`, `metaString`,
  dependency ids and flags, and buckets with their reasons (`planJSONInterfaces.ts`). `prepare.ts:598-614` builds it
  once per plan for `extensions.explain`.
- `LambdaStep` holds a raw closure (`steps/lambda.ts:24-31`, `this.fn`).
- SQL text is built inside `execute` (`pgSelect.ts:1185-1227`).

**The alternative:** emit each persisted document's finalized plan as a JS module, the way graphile-export emits the
schema. Steps would be referenced through their classes, closures and resources by binding name.

**What already helps.** 56 step-class files in grafast and @dataplan/pg declare `static $$export = { moduleName,
exportName }` (e.g. `lambda.ts:15-18`), so the classes are nameable from generated code. The exported schema module
names every value it holds. It has 6,588 top-level `const`s, of which only 1,451 are exported: the GraphQL types.
Resources, codecs and the executor are module-private, but that is a small change to the exporter.

**What blocks it:**
1. **A step can only be constructed while planning.** `Step`'s constructor reads the global `currentLayerPlan()`
   and registers itself with that layer plan's `OperationPlan` (`step.ts:329-414`). Generated code calling
   `new PgSelectStep(...)` outside planning has no operation plan to join. The constructors also add dependencies
   as a side effect (`lambda.ts:31`, `addDataDependency`).
2. **There is no rehydration path.** To rebuild a plan without planning, grafast would need an
   `Object.create(Class.prototype)` + field-assignment path for every step class (private fields included: `fn`,
   `depId`, `applyDepIds`, `placeholders`, `_symbolSubstitutes`, `locker`), plus `LayerPlan`, `OutputPlan` and the
   `StepTracker` indexes. That is a deep fork of grafast and @dataplan/pg, and it breaks on every internal field
   change upstream.
3. **Closures made during planning are not nameable.** A plan resolver in the exported schema is code, but the
   closures it creates while it plans (inline arrows passed to `lambda`, `apply` callbacks that capture plan-time
   values) are new function objects each time. graphile-export handles closures only when they are wrapped in
   `EXPORTABLE` with explicit dependencies (`exportSchema.ts:1340`). Plan-time closures are not wrapped, so every
   plugin that creates them would need rewriting.
4. **A document can have several plans.** Plans carry constraints on variables, context and root value
   (`constraints.ts`; matched at `establishOperationPlan.ts:92-98`). A build step must enumerate the variants, or
   fall back to planning at run time anyway.
5. **Symbols.** pg-sql2 placeholders and aliases are `Symbol`s, and dedup records substitutions between them. Code
   can recreate symbols, but only by re-running the code that created them, which is planning again.

**The realistic variant, "code that replays planning",** emits nothing new: it is the persisted document plus
grafast, which is what happens today.

| | Plans as Schema-encoded data | Plans as code (per-document module) |
|---|---|---|
| Feasibility | Needs an encoding for every step class's state, plus an interpreter that rebuilds steps without constructors. XL, deep fork | Needs the same rehydration path (blockers 1–2), plus `EXPORTABLE` on every plan-time closure (blocker 3). XL+, deep fork plus plugin rewrites |
| Cold-start gain | At most the planning time: p50 ~1 ms, max 18 ms per document, ~0.9 s for all 461. Decoding costs back part of it | The same ceiling, minus the module's load and parse time. A per-document module is roughly as costly as planning that document, so the net gain is about zero |
| Portability | Better in principle: versioned and validated, readable by other runtimes. In practice the steps and codecs it names exist only in grafast and @dataplan/pg, so it is not portable | None: tied to one grafast version and one exported schema module |
| Upgrade cost | Re-encode on every upstream change to step internals | Regenerate, and break on every internal field change upstream |
| What it gets us that we lack | Nothing beyond snapshots, which `generatePlanJSON` already gives | Nothing |

**Verdict:** worse than plans as data, and both are refuted for cold start. The one cheap gain on that axis is
**warming the plan cache** at init or lazily. Planning all 461 documents at init would cost ~1 s; lazily it costs
nothing extra. Neither needs a format.

### 5.4 The four uses, one by one

| Use | Verdict |
|---|---|
| Build-time plans for persisted documents (cold start) | **No.** At most ~18 ms per document is saved, against the work in §5.2 |
| One plan shape shared with atom-graphql | **No.** atom-graphql's plan (`packages/atom-graphql/src/Plan.ts`, 361 lines; `PlanSchema.ts`) describes selections, normalisation keys and arguments: the **client's** view. grafast's plan describes execution: buckets, steps, SQL. They share only the selection set, which both already derive from the document |
| Offline reads on the observer over SQLite/KV | **Not through plans.** The data a plan reads lives in Postgres projections (SQL projectors; `NetworkModelProjector` alone is ~5,600 lines). Offline reads need folds or projections on the phone (the [lean read side](2026-10-28-lean-read-side-grafast-exploration.md) §0.7), not a portable plan |
| Plan snapshot tests | **Yes, today.** `operationPlan.generatePlanJSON()` (`OperationPlan.ts:5270`; types in `planJSONInterfaces.ts`) gives steps, buckets and dependencies as JSON, and grafast's `explain` extension returns it. Snapshot it per persisted document: a plugin or preset upgrade that changes a plan shows up as a diff. S size |

---

## 6. H5: effect-qb at the SQL layer

### 6.1 The SQL @dataplan/pg actually generates

- **Unique child (belongs-to):** folded into the parent as `left join [lateral] <from> as <alias> on <where>`. It is
  lateral when needed (`pgSelect.ts:3833-3851`, rendered at `:4320-4331`).
- **Child list:** a correlated array subquery selected as one text column:
  `array(select array[<col1>, <col2>, …]::text[] from … where … order by …)::text` (`:3800-3815`, `buildSelect` with
  `asArray` at `:4339-4346`). A unique-via-subquery child is `(select array[…]::text[] …)::text`. It is decoded in JS
  by `parseArray`. **There is no `json_agg` or `array_agg`**: it is the `ARRAY(subquery)` constructor plus the
  `ARRAY[…]` row constructor.
- **Batch over parents** (when a select cannot inline):
  ```sql
  with __ids__ as materialized (
    select ids.ordinality - 1 as idx, (ids.value->>0)::<type> as "id0"
    from json_array_elements($n::json) with ordinality as ids
  )
  select __wrapper__.* from __ids__, lateral (<inner query, limit per parent>) as __wrapper__;
  ```
  (`:3425-3485`.)
- **Every selected value is text** (`::text` or a codec's `castFromPg`). Rows come back in array mode and are decoded
  by codec.

### 6.2 What effect-qb has

| Need | effect-qb 0.24.1 | Where |
|---|---|---|
| `lateral (subquery)` | Yes | `qb/standard/internal/dsl.ts:5550`, rendered `qb/internal/dialect-renderers/postgres.ts:1418-1426` |
| Scalar subquery, `exists`, `in (subquery)` | Yes | `qb/internal/expression-ast.ts:179-200` |
| `ARRAY(subquery)`, `ARRAY[…]` | **No** | grep: none |
| `array_agg`, `json_agg`, `jsonb_agg`, `string_agg` | **No** | grep: none. Aggregates are `count/sum/avg/max/min` (`expression-ast.ts:82-97`) |
| `json_build_object` / `json_build_array` | Yes | `expression-ast.ts:380-390` |
| `with ordinality`, set-returning functions in `from`, `materialized` CTE | **No** | grep: none |
| Escape hatch | `Fragment.expression` (typed custom SQL), `customSql` node | `qb/internal/fragment.ts:76-120` |
| `Equal`/`Hash` on AST | **No** | `qb/internal/query/plan.ts`, `ast.ts`: `Pipeable` only |
| PostGIS | Custom columns only | `qb/postgres/column.ts:59` (`custom`) |
| Views, functions, comments | **No** | `postgres-introspector.ts:353` (`relkind = 'r'`) |
| Dialects | Postgres, MySQL, SQLite, standard | Four copies of a ~6.8k-line DSL (`qb/*/internal/dsl.ts`) |
| Licence, maintainers | MIT; one author (1,152 of 1,175 commits), last commit 2026-10-06 | `LICENSE`, `git log` |

### 6.3 Reading

- **effect-qb's strength is wasted on GraphQL SQL.** Its value is type-level: inferred row types, nullability, and
  dialect checks (`qb/internal/query/plan-types.ts` alone is 2,400 lines of types). GraphQL SQL is built at runtime
  from a selection set the compiler never sees, so the inferred types would be `any`-shaped. We would pay the type
  cost without the payoff.
- **The immutable SQL AST we want for GraphQL already exists.** pg-sql2 nodes are `Object.freeze`d
  (`pg-sql2/src/index.ts:299-388`), placeholders are symbols, and `isEquivalent` with symbol substitution gives
  equality modulo renaming.
- **Porting @dataplan/pg onto effect-qb** would first need four AST additions (array constructor over a subquery,
  array row constructor, a set-returning function `from` with ordinality, materialized CTEs) and then a rewrite of
  26k lines. That is a contribution plus an XL.
- **For projectors the fit is good**, as §4.6 planned. Tables are declared statically, so typed rows pay off, and
  upserts and `onConflict` are first-class. The SQLite renderer is a bonus if projectors ever run on the observer.
- **Type weight:** effect-qb's own repo tunes for tsgo ("reduce type instantiation depth" in `CHANGELOG.md`; a
  dedicated type-test config). We already fight the event registry's type depth. Measure tsgo time on one projector before porting a family.

---

## 7. H6: one table model for projectors and GraphQL

**What graphile-build-pg derives from the database** (`crystal/graphile-build/graphile-build-pg/src/plugins/`, 40
plugins):

- **Tables and views:** `PgTablesPlugin`.
- **Columns and types:** `PgAttributesPlugin`, `PgCodecsPlugin`.
- **Constraints:** primary keys, uniques and foreign keys become `PgRelationsPlugin` and `PgRowByUniquePlugin`;
  `PgFakeConstraintsPlugin` turns smart tags into fake ones.
- **Indexes:** `PgIndexBehaviorsPlugin` (which orderings and filters are allowed).
- **Grants:** `PgRBACPlugin`.
- **Functions:** `PgProceduresPlugin`, `PgCustomTypeFieldPlugin` (computed columns, custom queries).
- **Enums:** `PgEnumTablesPlugin`.
- **Comments:** every smart tag.

Plugins then layer on top: connection-filter, pg-aggregates, simplify-inflection, the v4 preset, graphile-postgis
detection, and ours.

**What our projections declare** (`packages/projections/src`, grep):
- 169 `CREATE [OR REPLACE] [MATERIALIZED] VIEW`;
- 50 `CREATE FUNCTION`;
- ~590 smart tags: 206 `@foreignKey`, 179 `@omit`, 99 `@fieldName`, 59 `@primaryKey`, 33 `@name`, 10
  `@freshnessFrom`, 4 `@behavior`, 3 `@unique`.

The relations between projector schemas are virtual (`@foreignKey` on views, hardened by `plugins/relations.ts`).

**Why a TableModel can't replace introspection now:**

1. effect-qb has no views, and a view's column types come from Postgres's own type inference over its query. Without
   a database, or a SQL type checker, we cannot know them.
2. Functions (computed columns, custom queries) are not modelled.
3. Inflection is a contract. The clients' 461 persisted documents use names that the v4 preset, simplify-inflection,
   connection-filter and pg-aggregates produce together. A new generator must reproduce them exactly, or every
   client changes.

**What would work, a hybrid (option C).** graphile-build-pg consumes an introspection result: pg-introspection's typed
catalogue (`crystal/utils/pg-introspection/src`, 3.9k lines). That result is data. Two ways to get it without the CI
database:
- **(a)** Generate the introspection from projector declarations for tables, and from a throwaway database for views
  and functions.
- **(b)** Run the projectors' DDL in **PGlite** (Effect has `@effect/sql-pglite`, `.repos/effect-v4/packages/sql/pglite`)
  and introspect that.

Option (b) removes the external database from CI and keeps every derived behaviour. Unknowns: PostGIS in PGlite, and
whether the views' dependencies all load there. Smart tags move out of `COMMENT ON` strings into typed metadata on the
projector declarations, rendered into comments. That also addresses the `schema.graphql` drift recorded in the
opportunities log (line 849).

---

## 8. Build vs extend, layer by layer

Options:
- **A:** extend upstream (plugins, presets, adaptors, small forks).
- **B:** our own Effect-native library.
- **C:** a hybrid, our core with upstream pieces behind it.

Sizes are rough, for 1–2 developers.

### 8.1 Matrix

| Layer | A: extend upstream | B: our own | C: hybrid | Recommended |
|---|---|---|---|---|
| **Host** (request → execute → response) | grafserv `effect/http` adaptor; Effect `WithPgClient`; request services; spans via `executeStep`/`plan`; 30-line grafast patch for an outside signal. **Gain:** idiom fit where we touch it, cancellation to Postgres. **Lose:** nothing. **Maintenance:** low; the adaptor interfaces are small and stable. **Migration:** step by step, per seam. **Size:** M, 2–3 weeks | An Effect HTTP host calling graphql-js / grafast directly, no grafserv. **Gain:** total control of the request. **Lose:** grafserv's batching, persisted-document hooks and GraphiQL; we re-host the middleware our plugins use. **Size:** M–L, 4–6 weeks | Effect host owning the request; grafserv only as a library for body parsing and the result format | **A**, later C if the Lambda bridge is replaced |
| **Planner / plans** | Keep grafast. Add plan snapshot tests, plan metrics, plan-cache warm-up per manifest; an Effect step helper (one fiber per batch, sync fast path) for our own steps (commands, schematic) | Own planner on `Graph` with typed phases, immutable steps, `Equal`-based dedup. **Gain:** clarity, typed phases, portable plans in principle. **Lose:** speed (§1.2); every graphile-build-pg plugin and connection-filter/aggregates (they target grafast steps); upstream bug fixes. **Size:** XL: 10–15k lines planner + executor, 6+ months | Our plan layer on top of grafast execution. **Not viable:** grafast's executor runs grafast steps and layer plans; there is no lower IR to target | **A** |
| **SQL** | Keep @dataplan/pg + pg-sql2 for GraphQL reads. Contribute to effect-qb only what projectors need | Own SQL compiler for nested reads on effect-qb. **Gain:** one SQL AST everywhere, SQLite renderer. **Lose:** @dataplan/pg's 26k lines of cases (cursors, polymorphism, unions, aggregates, mutations); needs effect-qb AST additions (§6.2). **Size:** XL | effect-qb for projectors and hand-written Effect reads (RPC, drain, ReadFreshness); pg-sql2 for GraphQL | **C** (as §4.6 already plans) |
| **Table model / schema generation** | Keep graphile-build-pg; move smart tags into typed projector metadata rendered as comments; export from PGlite | Generate GraphQL types from effect-qb tables. **Lose:** views, functions, exact inflection, connection-filter, aggregates. **Size:** XL, plus a client rename | Projector declarations → introspection (tables) + PGlite (views, functions) → graphile-build-pg unchanged | **C** after a spike (S4); **A** until then |
| **Client** | atom-graphql as is; watch Effect 4's experimental `effect/graphql` (client, `GraphQLResolver` batching, `@effect/graphql-generator`, 4.3k lines, `effect/graphql/*`) for ideas (its `DocumentTemplate` aliasing, `GraphQL.ts:30-110`) | Already ours (atom-graphql) | Adopt `effect/graphql` pieces under atom-graphql (transport, batching) if they stabilise | **A** (stay), revisit when `effect/graphql` leaves experimental |

### 8.2 Licences, upstream pace, bus factor

| Project | Licence | Size | Maintainers | Pace |
|---|---|---|---|---|
| crystal (grafast, @dataplan/pg, graphile-*) | MIT (`LICENSE.md`, each `package.json`) | ~100k lines | Benjie Gillam, effectively alone, plus a sponsor community | Active: v5.2 is in the local clone; we run 5.1 |
| effect-qb / effect-db | MIT | ~60k lines without the MySQL error catalogues (~110k) | One author | Very active until 2026-10-06 |
| Effect 4 (`effect`, `@effect/sql-*`) | MIT | — | Effectful team | Fast; `effect/graphql` and `effect/sql` are marked experimental/unstable |

Option B means we become the sole maintainer of a 25–40k-line GraphQL engine and SQL compiler, next to a two-person
team's product work. crystal's bus factor is one, but it has a ten-year track record, and our forks at the seams are
small enough to carry. If upstream stalls, A leaves us with an MIT codebase we can fork wholesale. B leaves us with
our own.

### 8.3 Migration path

- **A is incremental by construction.** Each seam (pg adaptor, request services, spans, signal patch) ships alone and
  can be reverted.
- **C for SQL is per projector family** (§4.6).
- **C for schema generation** is one switch, from DB introspection to a generated or PGlite introspection, verified by
  diffing the exported module (it is deterministic).
- **B has no incremental path for the planner.** The executor cannot run foreign steps, so it is a big bang per
  schema. Only splitting the GraphQL endpoint by root field would let it be staged.

### 8.4 If we built our own (option B): the core API, sketched

This is here so the ergonomics and type weight can be judged, **not as a proposal**.

```ts
import { Context, Effect, Graph, Schema, Scope } from "effect"

// A step: immutable description + a batched executor. No mutation after construction.
export interface Step<out A, out E = never, out R = never> {
  readonly _tag: string                      // class discriminator, e.g. "PgSelect"
  readonly deps: ReadonlyArray<StepRef>      // edges in the plan graph
  readonly key: StepKey                      // canonical, symbol-free; Equal/Hash for dedup
  readonly flags: { readonly unary: boolean; readonly sideEffect: boolean; readonly syncSafe: boolean }
  readonly execute: (batch: Batch) => Effect.Effect<ReadonlyArray<A>, E, R>  // once per batch, never per item
}
export type StepRef = number & { readonly StepRef: unique symbol }
export interface Batch { readonly count: number; readonly column: (dep: number) => ReadonlyArray<unknown> }

// A field plan resolver builds steps through a context, not by mutating steps.
export interface PlanContext {
  readonly add: <A, E, R>(step: Step<A, E, R>) => StepRef
  readonly arg: (name: string) => StepRef
  readonly context: <S>(tag: Context.Tag<S, S>) => StepRef
}
export type FieldPlan = (parent: StepRef, ctx: PlanContext) => StepRef

// Phases are types; each phase is a pure function over the graph.
export interface Plan<P extends Phase> {
  readonly phase: P
  readonly graph: Graph.Graph<Step<unknown, unknown, unknown>, DepKind>
  readonly layers: ReadonlyArray<Layer>      // list / nullable / polymorphic boundaries
  readonly output: OutputPlan                // response shape; Schema-encodable
}
export type Phase = "planned" | "deduped" | "optimized" | "finalized"
export interface Planner {
  readonly plan: (doc: Document, schema: GqlSchema) => Effect.Effect<Plan<"planned">, PlanError>
  readonly dedupe: (p: Plan<"planned">) => Plan<"deduped">          // by StepKey
  readonly optimize: (p: Plan<"deduped">) => Effect.Effect<Plan<"optimized">, PlanError>  // rewrites, e.g. SQL folding
  readonly finalize: (p: Plan<"optimized">) => Plan<"finalized">
}
export class PlanCache extends Context.Service<PlanCache, {
  readonly get: (doc: DocumentId, constraints: Constraints) => Effect.Effect<Plan<"finalized">, PlanError>
}>()("PlanCache") {}

// Executor: a request is one fiber; buckets run steps level by level; interruption cancels SQL.
export class Executor extends Context.Service<Executor, {
  readonly execute: (plan: Plan<"finalized">, vars: unknown) =>
    Effect.Effect<ExecutionResult, never, RequestContext | Scope.Scope>
}>()("Executor") {}
```

Judgement:
- The surface is small, and the types stay light if `Step` is erased to `Step<unknown, unknown, unknown>` inside the
  graph. Typed `A`/`E`/`R` only help at the construction site.
- The hard parts are not in these signatures:
  - `StepKey` for SQL: alpha-equivalence, §3;
  - `optimize` folding child selects into parents: @dataplan/pg's 4.5k-line `pgSelect.ts`;
  - output plans with spec-compliant null bubbling: `OutputPlan.ts`, 1.7k lines;
  - the schema generator.
- `R` per step would leak request services into every plan type. In practice it would be one `RequestContext`
  service, which is what grafast's `context()` step already is.

---

## 9. Proposed layered architecture

| Layer | Keep (reuse) | Replace / add |
|---|---|---|
| **Host** | grafserv's request handling, persisted-documents middleware, grafast middleware | An Effect request fiber with services (`RequestSignal`, `FreshnessMarker`, `ReadFrontier`, `Operation`) replacing four maps; an Effect `WithPgClient` over `pg` with cancel on interrupt; spans from `executeStep` and `plan`; later an `effect/http` → Lambda handler instead of the unix-socket replay |
| **Plans** | grafast planner and executor, unchanged | Plan snapshot tests (`generatePlanJSON`) per persisted document; plan metrics on the span; an `Effect` step helper for our own steps (commands, schematic, billing), one fiber per batch |
| **SQL** | @dataplan/pg + pg-sql2 for GraphQL | effect-qb for projector writes and hand-written Effect reads (§4.6); on `pg`, or on sql-pg once its PostGIS/OID gap is fixed |
| **Table model** | graphile-build-pg and every preset | Smart tags as typed projector metadata, rendered into comments; the export introspects PGlite (or a generated introspection) instead of a CI database |
| **Client** | atom-graphql (client plans compiled at codegen) | Nothing now; revisit Effect's `effect/graphql` when it stabilises |

---

## 10. Spikes, ranked

| # | Spike | Scope | What it proves | Size |
|---|---|---|---|---|
| S1 | **Read-your-writes schema set per document** | `plugins/read-your-writes.ts` `ensure` walks the document with `TypeInfo` on every read (`touchedSchemas`). Cache it per `(GraphQLSchema, DocumentNode)` in a `WeakMap`, or look it up by persisted document id from the operations catalogue (`src/operations-catalogue.ts:54-55` already holds `schemas`) | The per-request walk is removed; the catalogue and the plugin agree (a test compares them for all 461 docs) | S, 1–2 days |
| S2 | **Effect pg adaptor with cancel** | A `WithPgClient` implemented over `pg` in an Effect runtime: each query in the request fiber, `pg_cancel_backend` on interrupt; wired through `PgContextPlugin`'s context | Closing a request stops its SQL; the Lambda deadline frees connections; no grafast change needed for this | M, 1 week |
| S3 | **Plan snapshots and plan metrics** | A test that plans every persisted document against the exported schema (the scratch script in §1.1, made a vitest) and snapshots `generatePlanJSON` (step classes and buckets, without ids); a telemetry listener on `grafastMetricsEmitter` | Preset or plugin upgrades show as plan diffs; planning time is visible in production | S, 2–3 days |
| S4 | **Schema export from PGlite** | Load the projections' DDL (tables, 169 views, 50 functions, comments) into PGlite with PostGIS, run the existing export, diff `generated/schema.mjs` | Whether CI can export without a database; where PGlite falls short (PostGIS, extensions) | M, 1 week |
| S5 | **Request services instead of header-keyed maps** | One per-request object made in `processRequest`, reachable from grafast's `requestContext`, carrying signal, markers, frontier and operation; remove `request-signal.ts` and the two maps | One request context; it is the base for an Effect host | M, 1 week |
| S6 | **grafast outside-signal patch** | `args.signal` linked to the controller at `prepare.ts:618`; propose upstream | Streams and subscriptions stop on disconnect; the upstream reaction | S, 1 day plus review |
| S7 | **effect-qb tsgo cost on one projector** | Port one small projector's tables (DemandPeriods, §4.7) and measure tsgo time and memory for `packages/projections` before and after | Whether §4.6 is affordable at type level | S–M, 3–4 days |

Not proposed: an Effect planner, build-time plans, or effect-qb for GraphQL SQL.

---

## 11. Other findings

**What changes the picture:**
- **Effect 4 now has a GraphQL client.** `effect/graphql` (`GraphQL`, `GraphQLClient`, `GraphQLGroup`,
  `GraphQLResolver`, `GraphQLProtocol`, `GraphQLMiddleware`; 4.3k lines, `@stability experimental`) plus
  `@effect/graphql-generator` (`.repos/effect-v4/packages/tools/graphql-generator`), also in our 4.1.1. It is a
  typed-operation client with request batching. It has no normalised cache and no fragments-as-components. It
  overlaps atom-graphql's transport layer, not its store. **No server.** Worth a short review before atom-graphql's
  transport hardens.
- **The plan-metrics event and the `executeStep` middleware** already give planning and per-step spans without forking.
- **sql-pg 4.1.1** is binary-protocol only and fatal on unregistered OIDs such as PostGIS (opportunities log). Any
  Effect SQL path that selects raw geometry fails. That is a reason to keep `pg` under the GraphQL layer.
- **`Graph.beginMutation` clones the whole graph.** It suits batch-built DAGs, not planners that mutate in place.

**Risks we had not listed:**
- **Inflection lock-in.** Any schema generator other than graphile-build-pg must reproduce four presets' names, or
  461 documents change. This is the real cost of H6 and of option B.
- **Version skew.** We run crystal 5.1 / grafast 1.1.3; the reference clone is 5.2. Patches at the seams must be
  rebased on each upgrade. Keep them few and upstream them.
- **Runtime `apply` callbacks** mean the SQL for a read depends on request values even with the same plan. Caching or
  precomputing SQL per plan is not possible without changing @dataplan/pg.
- **One-author dependencies.** effect-qb, effect-graphql and crystal each have a bus factor of one. Choose the ones
  with seams we could fork.

---

## 12. Open questions for the owner

1. Is cancellation of Postgres work on a closed request (S2) worth a custom adaptor, given that Lambda functions stay
   warm and pools are 1–2 connections? It frees a connection sooner; it doesn't speed anything up.
2. Should plan snapshots (S3) be a required test, or a report? They will change on every PostGraphile upgrade.
3. Is removing the CI database from the schema export (S4) a goal? It is the main motivation for H6, and PGlite is the
   cheaper route.
4. Do you want to propose the outside-signal patch (S6) upstream, or carry it?
5. Is there appetite to review Effect's `effect/graphql` client against atom-graphql's transport now, or after
   atom-graphql's current phase?
6. For §4.6 (projectors on effect-qb): is a 1-author, pre-1.0 library acceptable as a core dependency, if S7 shows the
   type cost is fine? Its MIT licence makes a fork possible.
