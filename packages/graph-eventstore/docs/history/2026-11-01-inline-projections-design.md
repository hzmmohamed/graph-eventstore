> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-11-01-inline-projections-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Inline projections: design

**Date:** 2026-11-01. **Status:** decided (owner, 2026-11-05: Q1 option (c), Q3 a `gql_apply` login, read time not
eager, same-transaction mode not yet); steps 2–5 built (§11 Progress).

**Naming (owner, 2026-11-05):** the plug-in this document calls `InlineProjections` is built as **`ReadFreshness`**
(`graph-eventstore/projector` `ReadFreshness.ts`), named for its role: a read's freshness requirement met before it
runs. It grows into the W2 query registry's per-scope materialization. Read `ReadFreshness` wherever this document
says `InlineProjections`; `InlineProjections.layer` is `ReadFreshnesses.layer`, `ensure(request)` is
`ensure(requirements, deadline)`.
**Context:** `2026-10-28-serverless-deployment-direction.md` §5 (INTERACTIVE projectors run inline),
`2026-10-28-routelab-on-alchemy-aws-cloudflare.md` §3.3 and §6.4, `2026-10-28-alchemy-domain-serverless-mechanics.md`
§3–4, `2026-10-15-projector-freshness-sla.md`.
**Effect:** 4.0.6 (`packages/graph-eventstore/node_modules/.pnpm/effect@4.0.6`), `@effect/sql-pg` 4.0.6. Paths below
under `effect/src/` are in that package.

---

## 1. Summary

- **One primitive: a projector "step".** It is one bounded transaction on the projector's target database. The
  step takes the projector's lock with `pg_try_advisory_xact_lock` on today's lease key. It reads the checkpoint
  row, applies the events in `(checkpoint, to]`, advances the checkpoint and commits. Inline requests, the
  NEAR/ANALYTIC drain Lambda and the backfill task all run this step. So there is one checkpoint model and one lock,
  and no double application.
- **Where it runs: after the append commits, by default at read time.** gql-api's read-your-writes path already
  knows the token (`x-required-event-seq`, or the command's own sequence) and which schemas a query touches. Before
  it waits, it steps the INTERACTIVE projectors behind those schemas. A busy lock (the drain Lambda is on it) or a
  failure falls back to today's wait. **The waiter stays as the safety net.** Running the step right after the
  command (eager) is an option, off by default.
- **The plug-in is a separate service, and the store stays untouched.** `InlineProjections` is defined in
  `graph-eventstore/projector`, next to the other projector contracts. It is a `Context.Reference` whose default is
  "disabled". The store gains nothing: the coupling is the sequence number `append` already returns. gql-api
  provides the layer or doesn't. sync-server and the Kubernetes profile don't.
- **Placement is typed and given per projector.** Each projector id maps to a named `ProjectionTarget`: its own
  Postgres pool and login, or `StoreConnection` (the store's own `SqlClient`). A missing placement is a type error.
  Targets come from `Config.nested(prefix)` in Kubernetes/ECS, from Alchemy outputs (login and secret → env) in the
  serverless profile, and from a scratch schema in tests.
- **Same-database transaction is an opt-in optimization.** A unit placed on `StoreConnection` can run inside the
  append's transaction. This uses Effect 4's nested transactions, with no change to the store. Each unit's failure
  policy (`detach`, the default, or `abort`) decides whether its failure rolls back the command. It costs append-lock
  hold time, so it ships last and only after measurement (§6).

---

## 2. Current state

### 2.1 The store and its transaction

- `EventStore` is one `Context.Service` (`packages/graph-eventstore/src/GraphEventStoreClient.ts:474`). Its `append`
  takes a satisfied `DraftEventChain` and returns `AppendResult`, which includes `lastSequenceNumber` (`:530`).
  `EventStoreReader` and `EventStoreWriter` are views over the same instance, made with `projectLayer`
  (`:465`, `:1083`).
- The Postgres store is built by `make` (`GraphEventStoreClientPostgres.ts:292`), which requires `PgClient`.
  `PostgresStoreLayer` builds it once and projects the views (`:2755`).
- **The append transaction.** `append` (`:1924`) takes `pg_advisory_xact_lock(hashtext('graph_eventstore.append:<table>'))`
  (`:2066–2081`). That lock serialises appends, so conflict checks see every earlier commit, and "commits land in
  sequence_number order, so a checkpoint 'up to N' can never overtake an N-1 still in flight" (comment at
  `:2066–2072`). The body is wrapped in `sql.withTransaction` (`:2354`). After the commit come the parent cache
  (`:2356`) and backlink-migration materialisation, both "after commit, so … a migrate failure can never roll the
  append back" (`:2358–2369`).
- **The store already tolerates being nested in a caller's transaction.** It checks `outermost` with
  `Effect.serviceOption(sql.transactionService)` and depth 0 (`:2163–2169`), and caches parents only then. This is
  what makes §6 possible without a store change.
- **Caveat for §6:** `getById` goes through `Cache.get` (`:2603–2615`). Its lookup runs under the cache's
  construction context, not the caller's transaction. The comment on `getInFiber` (`:218–233`) says so: a miss
  inside `append`'s transaction "would borrow a second pool connection". So a handler's `.fetch` of an event
  appended in the same uncommitted transaction would not see it. Also, `getInFiber` `Cache.set`s what it reads
  inside a transaction (`:229–231`), so a rolled-back event could stay cached for 5 minutes.
- Memory store: `InMemoryStoreLayer` (`GraphEventStoreClientMemory.ts:1266`). No `SqlClient`.

### 2.2 Projector runtimes, checkpoints and leases

There are two builders. Both write to whatever `SqlClient` the process provides, and read events through
`EventStoreReader`.

| | Old builder (`RelationalProjector.ts`) | Declared runtime (`projector/Runtime.ts`, `Projector.for`) |
|---|---|---|
| Handler | `(event, sql, schemaSql, schema)` writes SQL directly | `Handler = (event, ctx) => Effect<Intent[], _, EventStoreReader>` (`Runtime.ts:80`) |
| Transaction | one per event: handler then fenced checkpoint (`RelationalProjector.ts:1009–1017`) | one per batch, `SET LOCAL search_path` (`Runtime.ts:415–419`) |
| Setup | `runProjectorSetup` at tenure start (`:705`) | `runSetup` in `openTenureWith` (`Runtime.ts:371`) |
| Catch-up mode | none | `runUntilCaughtUp` (`Runtime.ts:726–740`): no lease, but opens a tenure (runs setup, **claims a new epoch**) |
| Freshness | by id in `oldBuilderFreshness` (`apps/projectors-runner/src/feed.ts:72`) | `.freshness()` → `RuntimeSpec.freshness` (`Runtime.ts:133`) |

- **Checkpoint row** (`projector/Checkpoint.ts`): `projection_checkpoints(projection_id, last_sequence_number,
  owner_epoch, advanced_at, oldest_pending_persisted_at, requirement_ms, paused)` in each projector's schema
  (`:12–28`). `claimCheckpointEpoch` bumps `owner_epoch` (`:41`). `advanceCheckpoint` writes only if the epoch is
  still current, and never moves backwards (`:66–96`). `notifyAdvanced` sends `pg_notify('projection_checkpoint_advanced')`,
  delivered on commit (`:161`).
- **Lease:** a *session* advisory lock on `projector:<schema>.<id>` (`Checkpoint.ts:8`), taken with
  `pg_try_advisory_lock(hashtextextended(key, 0))` on a reserved connection (`ProjectorLease.ts:153`) or on the
  shared `LeaseSession` (`ProjectorLease.ts:71`, `LeaseSession.ts:36`). `runWhileLeased` loops standby → hold
  (`ProjectorLease.ts:207`). The epoch fences a holder whose session died (`ProjectorLease.ts:50–53`).
- `execute` = `runWhileLeased(leaseKey, runLeasedChosen)` (`Runtime.ts:944`). `runLeasedChosen` picks the shared
  feed when `EventFeed` is in context, through `Effect.serviceOption` (`Runtime.ts:940`). That is the pattern this
  design reuses.
- **Consequence for inline:** today's catch-up entry (`runUntilCaughtUp`) can't be called per request. It runs setup
  (DDL checks) and claims an epoch, and claiming an epoch fences the live holder: its next `advanceCheckpoint` fails
  with `ProjectorLeaseLostError`. Inline needs an entry that does neither.

### 2.3 The INTERACTIVE set

17 projectors declare INTERACTIVE (`apps/gql-api/src/freshness.generated.ts`, generated by
`apps/projectors-runner/scripts/generate-freshness.ts`):

| Builder | Projectors |
|---|---|
| Old builder (12) | `network_model`, `dispatch`, `questionnaire`, `project_memberships`, `stop_sequences`, `traffic_count_planning`, `identification_observations`, `identification_processing`, `onboard_survey_validations`, `frequency_survey_validations`, `survey_forms`, `schematic_maps` (`feed.ts:72–87`) |
| Declared (5) | `demand_periods` (`DemandPeriodsProjector.ts:113`), `sampling_targets` (`:645`), `onboard_surveys` (`:485`), `frequency_surveys` (`:459`), `traffic_count_results` (`:338`) |

`onboard_surveys` and `frequency_surveys` take Observer sync bursts (`bulk` tags). An inline step can face a large
backlog for them. The step bound (§5.2) handles that.

All projectors are registered in `apps/projectors-runner/src/index.ts` (`declared` `:166`, `projectors` `:194`,
`enabledProjectorsById` `:239`). They run as one process with one target pool (`targetDbLayer`, `TARGET_*`,
`:303`) and one event-store pool (`EVENTSTORE_*`, `:575`).

### 2.4 gql-api: the write and read-your-writes paths

- The write runtime is one `Context` built at startup from `PostgresStoreLayer` over an `EVENTSTORE_*` pool, plus
  billing and logging (`apps/gql-api/src/write/runtime.ts:117–155`). `runCommand` runs a command through
  `Effect.runPromiseWith(effectRuntime)` and returns `latestSequenceNumber` (`run-command.ts:92`, `:122–130`). The
  command's single `store.append` is at `packages/graph-eventstore/src/CommandBuilder.ts:749`.
- Read-your-writes (`plugins/read-your-writes.ts`) has two entry points:
  - `ensure` (`:355`): a query with `x-required-event-seq` waits for the consistency schemas it touches. It is
    called from the grafast context callback (`apps/gql-api/index.ts:129`).
  - `afterCommand` (`:394`): a mutation whose document selects `query { … }` waits for the schemas that selection
    reads, up to the command's own sequence (`src/write/commands-surface.ts:77–82`).
- The waiter (`src/consistency.ts`) reads `MIN(last_sequence_number)` per schema (`:135`) and `LISTEN`s on
  `projection_checkpoint_advanced` (`:196`). Past the budget it answers `stale`, never an error. The response is
  marked by `FreshnessMarkerPlugin`.
- `CONSISTENCY_SCHEMAS` are the exposed schemas declared `waited` (`apps/gql-api/schemas.ts`): INTERACTIVE only,
  less `identification_observations` and `frequency_surveys` (interactive scope audit §8 steps 2–3, 2026-11-01).
  No NEAR read waits: NEAR readers re-read at their horizon. Inline covers only the waited schemas.
- Logins: reads use `PROJECTIONS_*` (`gql_read`, `projection_reader`), writes use `EVENTSTORE_*` (`gql_events`,
  `routelab_events`) (`apps/gql-api/env.ts:28–33`, `:142–151`; `infra/stack/src/services/gql-api.ts:33–38`, `:81–82`).
  **gql-api has no login that can write a projection today.**

### 2.5 event-sync-server

It builds `PostgresStoreLayer` over its own `EVENTSTORE_*` pool (`apps/event-sync-server/src/index.ts:39–56`) and
serves `SubmitBatch` through `SyncServerLive`. Phones never send a consistency token. They have their own local
store.

### 2.6 Where projections live today

- One database in practice (CNPG, now RDS), with separate logins per role (`infra/db-roles/dev-roles.sql:13–30`,
  `grants.sql:12–27`). The projector login `projectors` (`routelab_projections`) owns the projection schemas and
  reads the event log (`grants.sql:25–27`).
- Projectors never read the events table through SQL. They read events through `EventStoreReader`; only the parity
  scripts query `events` (`apps/projectors-runner/src/*-parity.ts`). So **events and projections already only need
  to share a database by convention.** What does need co-location is a projection schema and the schemas its
  *runner views* read (e.g. `location_history` over `located_pings`, `platform_stats` over several schemas and
  `geo`), plus the shared enums in `public`.
- Auth is already a separate database in production. The runner reaches it with `postgres_fdw`
  (`apps/projectors-runner/src/index.ts:328ff`). On ECS it is the same database (`SKIP_ADMIN_ROLE_CREATION`,
  `infra/stack/src/services/projectors.ts:46`).
- The billing projector writes to an external API (FlexPrice) and has no checkpoint row. It resumes by asking
  FlexPrice (`packages/billing/src/BillingProjector.ts:69–75`). A target is not always Postgres.

### 2.7 Infra wiring

`infra/stack` (Alchemy 2.0.0-beta.84, Effect 4) gives each service its own logins with `db.login(name, groups)`. It
turns each login into an env prefix with `pgEnv(prefix, db, login)`: host, port, database and user in plain env,
the password from Secrets Manager (`infra/stack/src/services/common.ts:24–39`). The projector task gets
`EVENTSTORE_`, `TARGET_` and `AUTH_` for one login (`services/projectors.ts:55–57`).

---

## 3. Where the boundary sits

| | **A. In the append transaction** | **B. After commit, in the command request** | **C. At read time, before the wait** |
|---|---|---|---|
| Atomic with the events | yes | no (the checkpoint covers the gap) | no (the checkpoint covers the gap) |
| Write latency | + projection time, **under the global append lock** | + projection time, no lock held | unchanged |
| Projector failure fails the command? | yes, unless isolated by a savepoint | no | no |
| Different databases | impossible (one transaction, one connection) | fine | fine |
| Logins | the store's login must write projections | a projection-write login in gql-api | same as B |
| Concurrency with drain/backfill | needs the projector lock inside the append tx | the step's try-lock | the step's try-lock |
| Who pays | every append, sync bursts included | every command | only a read that asked for freshness and touches the schema |
| Covers tokens from other writers | no | no | yes (any token, any instance) |

**Recommendation: C, with B as an option and A as a later opt-in for co-located units (§6).**

- C is lazy. It runs only the projectors whose schemas the read touches, only when the caller holds a token. The
  RYW plugin already computes both (`touchedSchemas`, `read-your-writes.ts:134`). The `afterCommand` path
  (`:394`) makes C cover a mutation that selects `query { … }` too.
- B (`eager`) helps when the client's next read comes from somewhere without a token. It costs every command, so it
  stays a flag on the layer, default off. See open question 2.
- A is the only option that is atomic, but it puts projection work under the append lock. It also needs the store's
  login to write projections. So it is a per-unit optimization, not the base (§6).
- **The safety net is today's waiter.** If the step can't run (lock busy, setup mismatch, paused) or fails, the
  request waits on `LISTEN` for whoever holds the lock, within the same budget, and answers stale past it.

**sync-server: no inline.** A phone doesn't wait on projections, and a sync burst would blow any request budget.
Its appends make INTERACTIVE projections fresh through the drain. In the serverless profile, a batch that carries
INTERACTIVE tags sends a **non-debounced** wake (NEAR keeps the debounce). The 1 s requirement for phone-originated
events then depends on the drain's start latency (open question 4).

---

## 4. The plug-in: options compared

| | **(a) Optional service resolved by the store** | **(b) Decorator layer over `EventStore`** | **(c) Separate `InlineProjections` service; store untouched** |
|---|---|---|---|
| Store change | `make` does `Effect.serviceOption(InlineProjections)` and calls it after commit, in four stores | none in `make`; a wrapper re-projects `EventStoreReader`/`Writer` from the decorated store | none |
| Dependency cycle | the plug-in needs `EventStoreReader` (backlog, handler fetches), and the store needs the plug-in. You must pass the store into the hook at call time | none: base store → plug-in → decorated store | none |
| Typing | the hook's input is `AppendResult`; it can't return the outcome without widening `AppendResult` | wrapping the generic conditional `append` signature needs a cast (as `PostgresStoreLayer` already does, `GraphEventStoreClientPostgres.ts:2396`) | plain: `ensure(to, schemas)` → typed report |
| Read-time path (C) | still needs a second call site outside the store | same | the same service, the same call |
| Who opts in | whoever provides the layer to the store | whoever wraps | whoever calls (gql-api RYW and, with `eager`, the command runner) |
| Every appender gets it | yes (often unwanted: sync, imports, seeds) | yes, for the wrapped instance | no, only the call sites that want it |
| Reads like | "append also projects" | "append also projects" | "a read that needs freshness makes it" |

**Pick (c).**

- It keeps the separation the owner has today. The append's transaction scope stays the store's alone. The only
  coupling is the sequence number the store already returns, plus the safe frontier.
- It has no cycle and no generic-signature wrapping, and the same service serves both call sites (C and the optional
  B).
- "The store knows the plug-in exists" holds at the package level. The contract lives in
  `graph-eventstore/projector`, beside `EventFeed`, `BatchPermits` and the checkpoint module. It imports store
  types only (the direction is already projector → store, e.g. `Runtime.ts` imports `EventStoreReader`). The store
  never imports it.
- "Instantiate with or without": the composition root merges `InlineProjections.layer(…)` or leaves it out. The
  `Context.Reference` default is a disabled implementation, so call sites need no `Option` plumbing. Absent means
  "wait as today".

If the owner prefers (a), the hook signature must take the store as an argument,
`onCommitted(result, store: EventStoreReader.Shape)`, to break the cycle, and every one of the four stores must
call it (memory rule: change all four stores). (c) avoids both.

---

## 5. Recommended design

### 5.1 What a projector exposes: a catch-up unit

New module `packages/graph-eventstore/src/projector/CatchUp.ts`. Both builders implement it. The declared runtime
gets it from its tenure code. The old builder gets it from its per-event handler path, run in one transaction for
the whole step.

```ts
// Sketch. Imports store types only.
export interface CatchUpUnit<Reg extends SealedEventRegistry, Id extends string = string> {
  readonly id: Id
  readonly schema: string
  /** Typed from the registry: the builders already know them (`.events([...])`, handler keys). */
  readonly tags: ReadonlyArray<keyof Reg["events"] & string>
  readonly freshness: Freshness
  /** The setup hash this code expects (Setup.ts / ProjectorSetup.ts). Inline never runs DDL. */
  readonly setupHash: string
  /** One bounded step in the ambient transaction of the provided SqlClient (§5.2). */
  readonly step: (bound: StepBound) => Effect.Effect<
    StepOutcome, StepFailed, SqlClient.SqlClient | EventStoreReader
  >
  /** The DDL owner's entry: setup (and a `.version` replay mark). Backfill and deploy only. */
  readonly setup: Effect.Effect<SetupOutcome, SetupError, SqlClient.SqlClient | EventStoreReader>
}

export interface StepBound {
  /** Apply up to here. A committed token, or the safe frontier. */
  readonly to: number
  /** At most this many events in this transaction (INTERACTIVE: freshness.maxBatch = 200). */
  readonly maxEvents: number
}

export type StepOutcome = Data.TaggedEnum<{
  UpToDate: { readonly checkpoint: number }
  Advanced: { readonly from: number; readonly to: number; readonly applied: number; readonly committedAtMs: number }
  Busy: {}                                   // the lock is held (drain, backfill, the k8s runner, another request)
  Paused: {}                                 // checkpoint row paused (replay, operator)
  SetupMismatch: { readonly expected: string; readonly recorded: Option.Option<string> }
}>

export class StepFailed extends Data.TaggedError("StepFailed")<{
  readonly projectorId: string
  readonly seq: number
  readonly cause: unknown
}> {}
```

`Advanced.to < bound.to` means the bound was hit. The caller decides whether to step again.

### 5.2 The step, precisely

One `sql.withTransaction` on the unit's target:

1. `SELECT pg_try_advisory_xact_lock(hashtextextended(<leaseKey>, 0))`, with today's key (`Checkpoint.ts:8`).
   False → `Busy`. *Transaction-scoped*: released at commit or rollback, so no session is held and nothing outlives
   the transaction. Session and transaction advisory locks on the same key conflict across sessions, so this
   excludes the Kubernetes runner's session lease too. (This is PostgreSQL's documented lock semantics. I checked
   it against the docs, not the code; see §12.)
2. Check the setup record against `setupHash`, cached per process after the first match (`readSetupRecord`,
   `ProjectorSetup.ts`). A mismatch → `SetupMismatch`, and the step does nothing. This covers deploy skew: new
   gql-api code against an old schema, or the reverse.
3. Read the checkpoint row. If `paused` → `Paused`. If `last_sequence_number >= to` → `UpToDate`.
4. Read events of the unit's tags in `(checkpoint, to]`, at most `maxEvents`, in sequence order, through
   `EventStoreReader` (`queryStream` as `Runtime.ts:711–724` does, or `readRange`).
   - Reading up to `to` is safe without the frontier when `to` is a committed token. Appends commit in sequence
     order under the append lock (`GraphEventStoreClientPostgres.ts:2066–2072`), so everything at or below a
     committed sequence is settled.
5. Apply the handlers (`SET LOCAL search_path` as today). Undecodable rows are skipped and recorded as the runtimes
   do now.
6. Advance the checkpoint to `to`, or to the last applied sequence if the bound was hit. Use `GREATEST`, leave
   `owner_epoch` unchanged, and write `advanced_at` and `oldest_pending_persisted_at` (the `advanceCheckpointMeasured`
   columns, `Checkpoint.ts:103`). Then `notifyAdvanced` (delivered on commit, so waiters wake).
7. Commit. A failure or an interruption rolls back (Effect's transaction wrapper, `effect/src/sql/SqlClient.ts:522–526`)
   → `StepFailed`. **No bisection and no poison handling inline.** That stays with the drain, which owns the
   projector's error state.

What the step doesn't do: run setup, claim an epoch, hold a session, or keep an in-memory cursor. Every step trusts
the row.

### 5.3 The plug-in service

```ts
// packages/graph-eventstore/src/projector/Inline.ts (sketch)
export interface EnsureRequest {
  readonly to: number                       // the token
  readonly schemas?: ReadonlySet<string>    // omitted: every inline unit
  readonly deadline: Duration.Duration      // the RYW budget left
}
export interface EnsureReport {
  readonly bySchema: ReadonlyMap<string, InlineOutcome>   // Fresh | Applied | Busy | Paused | SetupMismatch | Failed | OutOfTime
  readonly elapsed: Duration.Duration
}

export interface InlineProjectionsShape {
  readonly enabled: boolean
  readonly schemas: ReadonlySet<string>
  /** Never fails: every problem is an outcome; the caller then waits as today. */
  readonly ensure: (request: EnsureRequest) => Effect.Effect<EnsureReport>
  /** §6: wraps a write so co-located units join its transaction. Identity when none is co-located. */
  readonly transactional: <A, E, R>(
    write: Effect.Effect<A, E, R>,
    sequenceOf: (a: A) => Option.Option<number>
  ) => Effect.Effect<A, E | InlineAbort | SqlError, R>
}

export const InlineProjections = Context.Reference<InlineProjectionsShape>(
  "graph-eventstore/InlineProjections",
  { defaultValue: () => disabled }   // ensure → empty report; transactional → identity
)
```

`ensure` walks the units behind the requested schemas, concurrently up to a small bound (1 or 2 connections per
Lambda instance is enough). For each one it steps until `UpToDate` or the deadline. The first `Busy` stops stepping
that unit: someone else is applying it, and the waiter will see their `NOTIFY`.

### 5.4 Building it

```ts
// Sketch: placement is typed by the unit ids.
type TargetName = string
type Placement<Units extends ReadonlyArray<CatchUpUnit<any, string>>, T extends TargetName> =
  { readonly [K in Units[number]["id"]]: T }

export type ProjectionTarget =
  | { readonly _tag: "Postgres"; readonly layer: Layer.Layer<SqlClient.SqlClient, ConfigError | SqlError> }
  | { readonly _tag: "StoreConnection" }   // the store's own SqlClient instance → may join its transaction (§6)

InlineProjections.layer<const Units extends ReadonlyArray<CatchUpUnit<Reg, string>>, const T extends TargetName>(o: {
  readonly units: Units
  readonly placement: Placement<Units, T>
  readonly targets: { readonly [K in T]: ProjectionTarget }
  readonly eager?: boolean                    // B: also step after each command (default false)
  readonly inTransaction?: { readonly [K in Units[number]["id"]]?: InTxPolicy }   // §6, default: none
}): Layer.Layer<InlineProjections, ConfigError | SqlError, EventStoreReader /* | SqlClient when a target is StoreConnection */>
```

- A unit with no placement entry, or a placement naming an undeclared target, is a compile error. That needs the
  unit's `id` kept as a literal type. Today `withId(projectorId: string)` widens it, so the builders need a
  `const` type parameter (small change).
- Each `Postgres` target's layer is built once per process (Layer memoization, `effect/src/Layer.ts:408`
  `fromBuildMemo`). A step runs with `Effect.provideService(SqlClient.SqlClient, targetClient)`, so projector code
  keeps requiring the plain `SqlClient` it requires today.
- Only INTERACTIVE units should be passed in. The layer checks `unit.freshness.tier` and refuses others at build
  time; NEAR and ANALYTIC belong to the drain.

### 5.5 Wiring in gql-api

```ts
// apps/gql-api/src/write/runtime.ts (sketch)
const Store = PostgresStoreLayer(routeLabEventsRegistry).pipe(Layer.provide(EventStorePg))      // unchanged
const Inline = InlineProjections.layer({
  units: interactiveUnits,                                     // from the new projections package (§10, step 1)
  placement: interactivePlacement,                             // one typed table, shared with the drain
  targets: { projections: { _tag: "Postgres", layer: pgTarget("PROJECTIONS_APPLY") } },
}).pipe(Layer.provide(Store))

Layer.mergeAll(Store, profile.inline ? Inline : Layer.empty, BillingLive, wideEventLoggerLayer)
```

In the RYW plugin, `ensure` and `afterCommand` compute the touched schemas as now, then:

1. intersect them with `inline.schemas`,
2. run `inline.ensure({ to, schemas, deadline: budget })` through `Effect.runPromiseWith(effectRuntime)`,
3. hand the remaining budget and the schemas not reported `Fresh`/`Applied` to the waiter, unchanged.

With the layer absent, step 2 returns an empty report and nothing else changes.

The extra login, `PROJECTIONS_APPLY_*`, is a DML-only role on the INTERACTIVE schemas (§7.3). It is not the
DDL-owning `projectors` login.

---

## 6. Same-database transaction: an optional optimization

**Goal.** When a unit's target *is* the store's connection, its rows and checkpoint commit atomically with the
events. A read with the command's token is then fresh by construction.

### 6.1 How it composes, with no store change

- Placement says `StoreConnection` for the unit. The layer then requires the `SqlClient` the store was built with.
  The composition root provides the **same layer value** as the store's `PgClient`, so the memo map gives the same
  instance.
- **Why it must be the same instance.** Effect 4 keys a transaction per client instance:
  `TransactionConnection(clientIdCounter++)` (`effect/src/sql/SqlClient.ts:262`, `:720–723`). `@effect/sql-pg`
  calls `Client.make` without sharing a key (`@effect/sql-pg/src/PgClient.ts:301`). So two pools to the same
  database never share a transaction. Co-location is **declared, by identity, in placement**. It is never guessed
  from host or database strings. (`MakeOptions.transactionService`, `SqlClient.ts:208`, would let a second client
  join, but it would still need the same connection and so the same login. Placement by identity is simpler.)
- `inline.transactional(write, sequenceOf)` is `storeSql.withTransaction(write.pipe(Effect.tap(inTx)))`:
  - The store's `append` inside it nests: Effect turns the inner `withTransaction` into a savepoint
    (`SqlClient.ts:595–606`). The store already treats itself as non-outermost and defers its parent cache
    (`GraphEventStoreClientPostgres.ts:2163–2169`).
  - `inTx` runs each co-located unit's step in its own nested `withTransaction`, which is a savepoint, with
    `to = sequenceOf(result)`. Its statements go to the transaction's connection, because the client reads the
    `TransactionConnection` from the fiber (`SqlClient.ts:263–268`).
  - **Order:** the append lock is taken inside `append` and held until the outer commit
    (`GraphEventStoreClientPostgres.ts:2066–2072`). So the projection work runs under it, after the inserts.
- The command runner calls it:
  `inline.transactional(command.execute(args, user), Result.match({ onSuccess: Option.some, onFailure: () => Option.none() }))`.
  With no co-located unit it is the identity, so the call is safe in every profile.

### 6.2 The checkpoint in this mode

- The step advances the checkpoint in the same transaction, to the command's `lastSequenceNumber`. Events, rows and
  checkpoint commit together, or none do.
- **Backlog guard.** If the unit's checkpoint is more than `maxEvents` behind, the in-transaction step doesn't catch
  up under the append lock. It returns `Busy`-like `Deferred`, and the read-time path (§5) handles it after commit.
- **Coexistence with the drain and backfill.** The in-transaction step takes the same `pg_try_advisory_xact_lock`.
  If the drain or backfill holds it → skip (deferred). If the in-transaction step holds it, the drain's try-lock
  fails for the life of that one append transaction. In Kubernetes the runner holds session leases permanently, so
  the in-transaction step always skips. It is harmless there, and useless; don't enable it.
- **Epoch.** The step leaves `owner_epoch` as it is, so a long-running holder elsewhere is never fenced by it.

### 6.3 Failure policy, per unit

```ts
export type InTxPolicy =
  | { readonly onFailure: "detach" }  // default: roll back the unit's savepoint; the command commits; read time/drain catch up
  | { readonly onFailure: "abort" }   // the command fails (InlineAbort → the runner's InternalCommandError)
```

- `detach` keeps today's guarantee that a projector bug never blocks a write. The unit stays at its old checkpoint,
  and the read-time step or the drain retries it (and the drain's bisection finds a poison event).
- `abort` is for a projection whose staleness is worse than a refused write. No such projection exists today:
  preconditions read events, not projections (`CLAUDE.md`, "Backlinks guarantee existence"). Keep it available,
  but unused.

### 6.4 Costs and hazards

- **Append latency and contention.** Every append on the table, sync bursts included, queues on the one append lock
  (`GraphEventStoreClientPostgres.ts:2073`). In-transaction projection extends each hold by the unit's apply time.
  For a 1-event command and a handful of INTERACTIVE units that is a few milliseconds per unit (*not measured*).
  With `network_model`'s heavier handlers or a 500-event sync batch, it is worse. That is why sync-server never
  uses this mode and why it ships last, behind a measurement.
- **Logins.** One connection means one login. The store's login (`gql_events`) needs DML on the co-located
  schemas, either by membership in a narrow `projections_apply` role or with `SET LOCAL ROLE` inside the
  savepoint. This weakens the least-privilege split (`docs/plans/2026-09-28-database-roles.md`); the owner decides.
- **`search_path` leak.** Projector transactions `SET LOCAL search_path` (`Runtime.ts:415–419`). Inside the append's
  transaction, `SET LOCAL` survives a *released* savepoint until the outer commit. The store's later statements use
  unqualified table names (`sql(table)`). The in-transaction step must restore `search_path` (`set_config(…, true)`
  back to the previous value) before releasing its savepoint.
- **Event reads inside the transaction.** A handler that `.fetch`es an event appended in this same transaction goes
  through `getById` → `Cache.get`. Its lookup runs outside the transaction (`GraphEventStoreClientPostgres.ts:218–223`,
  `:2603–2615`) and won't see the uncommitted row. It would also borrow a second pool connection. Before this mode
  ships, `getById` must read in the caller's fiber (as `getInFiber` does, `:224–233`). Its `Cache.set` must also be
  deferred to `sql.afterCommit` (`SqlClient.ts:142`) when inside a transaction, so a rolled-back event is never
  cached.
- **Old builders** run one transaction per event today. In this mode they run as one savepoint per step, which is
  fine because the step owns the transaction boundary.

---

## 7. Placement and configuration

### 7.1 The concept

A **target** is a named place where projection rows live, plus the means to write there. A **placement** maps every
projector id to one target. The assumption "projections are in the event store's database" becomes a value
(`StoreConnection`) that one placement may choose, not a rule.

| Target kind | Means | Inline-eligible | Same-tx-eligible | Today |
|---|---|---|---|---|
| `Postgres` | a `Layer<SqlClient>` (its own pool, login, database) | yes | no | every projector (`TARGET_*`) |
| `StoreConnection` | the store's `SqlClient` instance | yes | yes | — |
| `External` (later) | a client service (e.g. FlexPrice) with its own resume rule | no | no | billing |

Co-location rule. A placement may put units on different targets only if no runner view, and no schema a unit's
views read, spans them. In practice: the projection schemas, their views, `geo` and the `public` enums form one
group and must share one database. Events may live elsewhere, because units read them through `EventStoreReader`.
Write this rule down as a check: the declarations already list the views and the schemas they read.

### 7.2 One placement table, three readers

`packages/projections/src/placement.ts` (new package, §10 step 1) exports `placement` (id → target name) and the
target names. gql-api (inline units), the drain Lambda (all units) and the backfill task (all units) import the
same table. Each process provides a `targets` record for the names its units need. A missing one is a type error.

### 7.3 Where the connection details come from

| Profile | Target → connection | Login |
|---|---|---|
| Kubernetes (today) | `PgClient.layerConfig(Config.all({...}).pipe(Config.nested("TARGET")))`, as `index.ts:303`; one prefix per target name | `projectors` (DDL owner) for the runner; gql-api gets no inline layer |
| ECS / Lambda via Alchemy | the stack declares the login with `db.login("gql_apply", ["projections_apply"])` and passes `pgEnv("PROJECTIONS_APPLY_", db, login)` (`infra/stack/src/services/common.ts:24`); the Lambda reads it with the same `Config.nested`. If Alchemy v2 Lambda bindings expose RDS endpoints and secrets as typed bindings, the target layer can be built from the binding instead of env (**not verified**: I didn't find an RDS binding in `infra/stack`) | `gql_apply`: DML on INTERACTIVE schemas and their checkpoint tables, `pg_advisory_xact_lock`, `pg_notify`; no DDL |
| Tests | the harness's scratch schema (`projector/testing.ts` rebinds a schema) on the test Postgres; or no layer (the waiter path) | the test superuser |

Configuration lives in Config and the composition root, not in projector code. A projector never reads an
environment variable for its target (`PROJECTOR_BATCH_SIZE` in `Runtime.ts:245` is a leftover to move into the
step bound).

---

## 8. Modes and checkpoints

| Mode | Process | Units | Lock | Bound | Setup | Checkpoint |
|---|---|---|---|---|---|---|
| **Inline** | gql-api request (read time; optional eager after command) | INTERACTIVE, touched schemas | `pg_try_advisory_xact_lock`, per step | `freshness.maxBatch`, request deadline | never; refuses on mismatch | row, `GREATEST`, epoch unchanged |
| **In-transaction** (§6) | gql-api command, inside the append tx | co-located INTERACTIVE with a policy | same, inside the append tx | backlog ≤ `maxEvents` | never | same tx as the events |
| **Drain** | Lambda woken by SQS / schedule; "run until caught up, then exit" | all (filtered by class) | same, per step | per step `maxBatch`, run ≤ Lambda timeout − margin | never; refuses on mismatch | same |
| **Backfill / replay** | ECS task, deploy job | one or all | same, per step (or a session lease for the run) | large batches | **owner of DDL**: `setup`, `.version` replay with `paused = true` | same |
| **Kubernetes runner** (unchanged) | long-running, shared feed | all | session lease + epoch | feed settings | at tenure start | epoch-fenced |

Why there is no double application:

1. Every writer of a checkpoint row holds the projector's lock while it writes: the xact lock for steps, the session
   lock for the Kubernetes runner. These exclude each other.
2. Every step reads the checkpoint from the row inside its locked transaction. No cursor carries over between
   transactions.
3. `GREATEST` keeps the checkpoint monotonic even if 1 is ever bypassed. Projectors are idempotent and
   order-insensitive by rule (memory `feedback_projectors_order_insensitive`), so a re-application would be harmless
   anyway, only wasted work.

The drain's "run until caught up" mode (direction §5, step 4) is a loop of the same step per unit. With the step
holding only transaction locks, the drain needs neither the `LeaseSession` nor a direct session connection. It
works behind RDS Proxy or PgBouncer in transaction mode (CLAUDE.md gotcha 8 was about `LISTEN` and session locks).
`reservedConcurrency: 1` (`2026-10-28-routelab-on-alchemy-aws-cloudflare.md:226`) stops being needed for
correctness; it remains a cost cap.

`.version` replays: backfill marks the row `paused` (the column exists, `Checkpoint.ts:24–25`). Inline then reports
`Paused` and RYW skips the schema, as it does today (`consistency.ts` reads `paused`).

---

## 9. Failure semantics and observability

### 9.1 What the client sees

| Situation | Command result | Read result |
|---|---|---|
| Step applied in time | Success | fresh |
| `Busy` (drain or another request on it) | Success | waits on `NOTIFY` within budget → fresh or `stale` marker |
| `SetupMismatch` / `Paused` | Success | waits as today (paused: not waited on) |
| `StepFailed` (handler bug, SQL error) | Success | waits (the drain may succeed, or record poison) → likely `stale`; error logged with the event |
| Deadline hit mid-step | Success | the step is interrupted and rolls back; remaining budget goes to the waiter |
| In-tx `detach` failure (§6) | Success | as `StepFailed` |
| In-tx `abort` failure (§6) | `InternalCommandError` (masked, reference id) | — |

Nothing inline ever turns a successful command into an error, except an explicit `abort` unit. Staleness reuses the
existing marker: `extensions.freshness` and `x-freshness: stale` (`read-your-writes.ts:268–275`).

### 9.2 Timeouts

- The deadline passed to `ensure` is the request's RYW budget (the largest requirement among touched schemas,
  capped at 10 s, `consistency.ts`). Inline and waiting share one budget; inline never extends it.
- Steps are interruptible, and an interrupted transaction rolls back (`SqlClient.ts:522–526`).
- The gql-api Lambda timeout must stay above the 10 s cap plus query time.

### 9.3 Metrics (latency against requirement is the metric)

- **Apply latency:** inline steps record `projector_apply_latency_seconds{projector}` as the lanes do
  (`Consumer.ts:53`, `:63`), from `persisted_at` to the step's commit time. So the single health metric covers
  inline, drain and runner alike, measured against `requirement_ms` on the row.
- **Inline outcome:** `projector_inline_steps_total{projector, outcome}` and a step-duration histogram. A rising
  `Busy` share says the drain is the one keeping up. Rising `SetupMismatch` says deploy order is wrong.
- **RYW:** extend `RywOutcome` (`plugins/telemetry.ts:59`) with `applied_inline`, so dashboards separate "fresh
  because we did it" from "fresh because we waited".
- **Wide event:** `inline.applied`, `inline.busy`, `inline.ms` on the request.
- CloudWatch (`2026-10-28-routelab-on-alchemy-aws-cloudflare.md:400`): "INTERACTIVE freshness = inline catch-up
  duration p95 > 1 s" becomes the step histogram.

---

## 10. Effect 4 mechanics (cited from effect 4.0.6)

| Need | API | Source |
|---|---|---|
| Optional service, no requirement in `R` | `Effect.serviceOption(key): Effect<Option<S>>`, reads `fiber.context` at the time it is yielded | `effect/src/Effect.ts:12708`; `internal/effect.ts:2211–2214` |
| Optional service with a default (chosen) | `Context.Reference(key, { defaultValue })`; `Reference<S> extends Service<never, S>` | `Context.ts:2094`, `:497` |
| Service classes | `Context.Service<Self, Shape>()(key)` (as `EventStore`) | `Context.ts:209`; `GraphEventStoreClient.ts:474` |
| Feed a layer's outputs into another's construction, hiding them | `Layer.provide`. It builds `that` and runs `self` with `provideContext(context)`, so a `serviceOption` inside `self`'s constructor sees services `self` didn't declare | `Layer.ts:2053`, `provideWith` `:1951–1970` |
| Build-once sharing (same `PgClient` for store and §6) | layer memoization by value | `Layer.ts:408` (`fromBuildMemo`) |
| Decorate a built service (option b) | `Layer.updateService(key, f)` | `Layer.ts:3839` |
| Choose a layer from config | `Layer.unwrap(Effect<Layer>)` | `Layer.ts:1621` |
| Many targets, built lazily | `LayerMap.fromRecord({ [target]: layer })` (*unstable* API) | `LayerMap.ts:266` |
| Provide one target's client to a step | `Effect.provideService(SqlClient.SqlClient, client)` | `Effect.ts:13080` |
| Transactions | `sql.withTransaction` (nested → savepoint) | `sql/SqlClient.ts:93`, nesting `:595–606` |
| Is there an open transaction, and how deep? | `Effect.serviceOption(sql.transactionService)` → `[conn, depth]` | `sql/SqlClient.ts:100`, `:690–723`; used at `GraphEventStoreClientPostgres.ts:2166` |
| One transaction key per client instance | `TransactionConnection(clientIdCounter++)`; `MakeOptions.transactionService` to share | `sql/SqlClient.ts:262`, `:208` |
| Work after the outermost commit | `sql.afterCommit(effect)` (dropped on rollback; runs before `withTransaction` returns) | `sql/SqlClient.ts:142` (doc `:102–141`) |
| Rollback on interruption | `makeWithTransaction` | `sql/SqlClient.ts:522–526`, `:532` |

Per-request scoping: gql-api's runtime is one `Context` built at startup (`runtime.ts:117`), and each request is an
`Effect.runPromiseWith(effectRuntime)`. A step's resources are transaction-scoped, so no request `Scope` is needed.
On Lambda the `Context` is built once per container (cold start) and reused per invocation.

How each process provides the plug-in:
- **gql-api:** `Layer.mergeAll(Store, Inline)` as in §5.5. With `Inline` absent, the `Reference` default applies.
- **sync-server:** nothing. It sends the wake.
- **drain Lambda / backfill:** they don't use `InlineProjections`. They use the units, placement and targets
  directly (`Drain.run({ units, placement, targets, until: "caught-up" })`).
- **tests:** `InlineProjections.layer({ units, placement, targets: { projections: scratch } })` over
  `InMemoryStoreLayer` is enough for post-commit and read-time tests. §6 needs the Postgres store, because the memory
  store has no `SqlClient` to share.

---

## 11. Migration steps

Each step ships on its own. The Kubernetes profile stays as it is until the last step, and after it.

1. **A projections package.** Move projector definitions (both builders), `oldBuilderFreshness` and the new
   placement table from `apps/projectors-runner/src` into `packages/projections`. The runner imports it, and
   behaviour is unchanged. gql-api can then import units without depending on an app.
2. **The unit contract and the step** in `graph-eventstore/projector/CatchUp.ts`. Implement it in the declared
   runtime by factoring `openTenureWith`'s apply path (no setup, no epoch claim) and in the old builder (handlers
   for a range in one transaction). Add a test against the harness: step vs the long-running lane on the same row,
   with the lock excluding each other. No caller yet.
3. **Typed placement and targets.** Keep literal ids (`withId<const Id>`), add `Placement`, and give the runner one
   target, `projections` = today's `TARGET_*`. This doesn't change behaviour.
4. **`InlineProjections` (Reference + layer), wired into the RYW plugin**, with the layer **not** provided anywhere.
   Shipping this proves the default (disabled) path is identical to today.
5. **The `gql_apply` login** (`infra/db-roles/grants.sql`, `dev-roles.sql`, `infra/stack` `db.login`) and
   `PROJECTIONS_APPLY_*`. Provide the layer in gql-api on the ECS/serverless profile only. Measure the RYW metrics
   (`applied_inline` vs `waited`) and the step histogram.
6. **The drain on the same step** (direction §5 step 4): "until caught up" plus the wake port. sync-server sends a
   non-debounced wake for INTERACTIVE tags. This retires `LeaseSession` and session connections in the serverless
   profile only.
7. **Optional `eager`** (after-command step) if step 5's data shows reads arriving without tokens.
8. **Same-database transaction (§6), last.** Fix `getById` to read in the caller's fiber and to defer `Cache.set` to
   `afterCommit`. Restore `search_path` in the in-tx step. Settle the login question. Enable it for one small unit
   (e.g. `project_memberships`) with `detach`. Measure the append-lock hold time and sync-server append latency
   before adding more.

Unchanged for Kubernetes throughout: the runner with the shared feed, session leases and epochs; gql-api without
the inline layer (the waiter as today); `LISTEN/NOTIFY`.

**Progress (2026-11-05, serverless leapfrog step 1).** Built in the order 2 → 3 → 4 → 5 (the package move, step 1,
is not done: gql-api takes the units from a source entry of the runner instead).

- **Step 2, the step: done.** `packages/graph-eventstore/src/projector/CatchUp.ts`: `CatchUpUnit<Id>`, `StepBound
  { to, maxEvents }`, `StepOutcome` (`Data.TaggedEnum`: UpToDate, Advanced, Busy, Paused, SetupMismatch),
  `StepFailed`, `makeUnit`. One `withTransaction` on the provided `SqlClient`: `pg_try_advisory_xact_lock` on the
  lease key, the setup check, the checkpoint row (`Checkpoint.readCheckpointState`), rows of the tags in
  `(checkpoint, min(to, head)]` through `EventStoreReader.readRange` (a token above the head is read to the head, so
  a client's bogus token can never advance a checkpoint past unwritten events), undecodable rows recorded and passed,
  handlers, `Checkpoint.advanceCheckpointStep` (`GREATEST`, `owner_epoch` untouched, `advanced_at`), `notifyAdvanced`;
  apply latency and counters after the commit (`sql.afterCommit`), `projector_steps_total{projector, outcome}` and
  `projector_step_duration_seconds`, a `projector.step` span. Both builders build one (`catchUp`): the declared
  runtime factors its batch path (`emitSegmentWith`; a `sequential` handler's event always starts its own step), the
  old builder runs its handlers in savepoints over the DateTime-safe client (a payload it cannot read is passed, as
  the tenure does). **The setup check differs from §5.2:** setup hashes are not comparable across bundles (the old
  builders hash their setup function's source text, the declared ones their escapes' `run.toString()`; esbuild
  renames identifiers per bundle), so the declared runtime compares the recorded `model_hash` and version (the
  declaration's DDL text) and the old builders only require a completed setup. Tests
  (`src/test/projector/CatchUp.pg.test.ts`, `PROJECTOR_IT=1`, both builders): applies and advances; the empty step
  advances; the bound; Busy under another transaction's lock **and under a live runner's session lease (§13's
  "session and transaction advisory locks conflict" is verified)**; `GREATEST` never moves back; two concurrent steps
  never apply an event twice (handlers insert under a primary key); Paused; SetupMismatch (changed model, no setup).
  Not built: the free-form builder (`stop_sequences`): its handler runs a background worker over a live stream, so it
  has no bounded step; reads behind it wait.
- **Step 3, typed placement: done for read-time freshness.** `withId<const Id>` on both builders keeps the id literal
  through `catchUp`. `apps/projectors-runner/src/read-freshness-units.ts` lists the 13 steppable waited units (with
  the old builders' requirements, `old-builder-freshness.ts`) and `readFreshnessPlacement` (`satisfies
  Placement<typeof units, "projections">`: a missing or extra id does not compile). `generate-freshness.ts --check`
  fails when a waited schema has no unit and no `NOT_STEPPED` reason, or a unit is not waited. The runner itself does
  not read the placement yet (it has one target).
- **Step 4, `ReadFreshness`: done.** `graph-eventstore/projector` `ReadFreshness.ts`: `FreshnessRequirement { unit,
  tags, to }` (a value; a scope axis is a new field), `UnitFreshness` (Fresh, Applied, Busy, Paused, SetupMismatch,
  Failed, OutOfTime, Unreached), `EnsureReport`, the `Context.Reference` (default disabled) and
  `ReadFreshnesses.layer({ units, placement, targets, concurrency = 2 })`, which refuses non-INTERACTIVE units. Each
  unit steps until settled, `Busy`, or the deadline (`Effect.timeoutOption`: the step in flight rolls back). gql-api
  (`src/read-freshness.ts`): the layer joins the write runtime over the same store when `READ_FRESHNESS=on` (on by
  default on Lambda, set on in Tilt and the ECS task, unset = off in Kubernetes); the read-your-writes plugin's
  `ensure` and `afterCommand` call `freshen` before the wait and wait only for what it did not settle, within the
  same budget. Telemetry: `RywOutcome` gains `applied_inline`; the operation span carries `ryw.inline.settled`,
  `.applied`, `.outcomes`, `.ms`; the wait histogram a `ryw.inline` label (off, none, settled).
- **Step 5, the `gql_apply` login: done.** Group `projections_apply`, login `gql_apply`
  (`infra/db-roles/dev-roles.sql`, `infra/stack` `GROUPS` and the gql-api service's logins with
  `PROJECTIONS_APPLY_*`). Its grants are a block of `grants.sql` written by `generate-freshness.ts` from the same
  `waited` declarations as `CONSISTENCY_SCHEMAS` (no hand list): USAGE and DML on the waited schemas' tables and
  sequences, default privileges for later tables, `projection_reader` for the rest; no CREATE. A waited schema that
  appears after `grants.sql` ran gets its grants at the next run. `rds-preamble.sql` needs nothing new. Not done: the
  gitops chart's copy of `grants.sql` and `database.groups`.
- **End to end (local dev, 2026-11-05, headless).** `RenameDemandPeriod` then `demandPeriodById` with
  `x-required-event-seq`, and `CorrectRouteName` selecting `query { routeById }` then `routeById` with
  `x-required-frontier`. Runner stopped (no advisory lock held): fresh, `applied_inline`
  (`demand_periods:Applied`, `network_model:Applied`, then `network_model:Fresh`), 27–31 ms, checkpoints advanced
  by the steps with the epoch unchanged; the restarted runner resumed at the steps' checkpoints (new epoch, nothing
  re-applied). Runner running: `…:Busy` in 1–2 ms, then the wait (`waited`, 12–51 ms), fresh.


**Progress (2026-11-05, later the same day).**

- **Step 1, the projections package: done.** `packages/projections` (source exports, bundled by each consumer with
  its own `effect`): every projector module, the runner views, the release migrations, `catalog.ts`,
  `old-builder-freshness.ts`, `read-freshness-units.ts` with the placement. The runner imports it (composition
  root, feed, console, generators stay); gql-api imports `@routelab/projections/read-freshness`.
- **Step 2 additions.** The unit carries the DDL owner's entry, `setup` (§5.1): gated as the runner's, reporting
  `{ ran, replay }`. `StepBound.owner` lets the backfill step a paused row (a `.version` replay). The setup check
  differs from §5.2 less than before: an old builder that declares its setup identity (`withSetupIdentity({
  revision, tables })`, all 16 do) is hashed from it, the same in every bundle, and the step compares the hash
  (`SetupExpectation.Hash`); only an old builder without one falls back to "a setup is recorded". The free-form
  builder takes a step (`withStep`, `buildSteppable`): `stop_sequences` folds its events and recomputes the
  directions they dirtied in the step's transaction when they fit one chunk (more stay dirty for a scheduled
  recompute), so it is a read-time unit (14) and `NOT_STEPPED` is empty.
- **Step 6, the drain: built.** `projector/Drain.ts` (`run`: every unit not already at the head stepped to the
  head at wake time, within a budget, `concurrency` units at a time; `UnitDrain` outcomes); the classes and the
  scheduled jobs in `packages/projections` (`drain.ts`, `jobs.ts`, `setup.ts`); the entries in
  `apps/projectors-drain` (Lambda: SQS batch → one `WAKE` run, schedules → `ANALYTIC` or the jobs; CLI: `drain`,
  `jobs`, `backfill`); the function, the wake queue's event source mapping and two schedules in
  `infra/stack/src/serverless/projectors-drain.ts`. No lease session and no epoch: the drain works beside the
  Kubernetes runner (its steps are `Busy`) and behind a transaction-mode pooler. The sync server already sends the
  wake (debounced by the event source's batching window, not per INTERACTIVE tag yet).
- **The backfill** (`apps/projectors-drain` `backfill`, §8 row 4): geo schema, the runner views dropped, release
  migrations, every unit's `setup`, a `.version` replay where one is due (row paused, stepped by the owner,
  resumed once caught up), the views recreated, then every unit to the head. `--migrate-events` also migrates the
  events table and runs the backlink backfill (the store's `live: false` with an explicit `migrate: true`).

---

## 12. Open questions for the owner

1. **The plug-in shape.** Is (c), a separate service with the store untouched, acceptable? Or do you want the store
   itself to take the plug-in (a)? With (a), the hook must receive the store as an argument (cycle), all four
   stores must call it, and the read-time path is still a second call site.
2. **Eager vs read time.** Do dashboard writes always come back with a token read, or `query { … }`? If yes, eager
   adds write latency for nothing. If some screens re-read without a token, eager (or sending the token) is needed.
   I couldn't verify the client's behaviour per screen.
3. **The `gql_apply` login.** gql-api would gain DML on 17 projection schemas. Is that acceptable, or should the
   inline units be only those whose tables a dashboard user's command can affect anyway?
4. **INTERACTIVE for phone-originated data.** `onboard_surveys` and `frequency_surveys` are INTERACTIVE but are fed
   mostly by sync bursts with no token. Should their tier stay INTERACTIVE, given that in serverless only a
   non-debounced drain wake (Lambda start latency) can serve them? Or should they move to NEAR?
5. **Same-transaction mode.** Is weakening the login split (events login writes co-located projections) worth
   atomic freshness? Which unit, if any, would ever use `abort`?
6. **Tag-aware freshness.** The waiter treats a schema as behind until its checkpoint passes the token, even when
   none of its tags were appended. Inline makes that cheap (an empty step advances the row), but a tag-aware check
   ("no event of my tags in `(checkpoint, token]`") would avoid touching rows at all. It is a step toward per-scope
   frontiers (W2). Should we do it now?
7. **One database group.** Do you want the co-location rule (§7.1) enforced by a check in the declarations, so a
   placement can't split a view from the schemas it reads?

---

## 13. Not verified

- ~~Session-level and transaction-level advisory locks on the same key conflict across sessions.~~ Verified
  2026-11-05: `CatchUp.pg.test.ts` steps a projector while a live runner holds its session lease and gets `Busy`.
- RDS Proxy behaviour with `pg_try_advisory_xact_lock` and `pg_notify` (pinning).
- Alchemy v2 typed bindings for RDS endpoints or secrets on a Lambda. `infra/stack` uses env plus Secrets Manager
  (`common.ts:24–39`), and I didn't find a binding API for RDS there.
- Append-lock hold times for in-transaction projection: no measurements exist.
- `LayerMap` is marked unstable in 4.0.6 (`LayerMap.ts:11`). A plain record of built clients works too.
