# Alchemy integration: how a deployment feeds every module

**Date:** 2026-12-11. **Status:** research for the owner, revised after review round 1. Documents only; no code was
changed in any repository. The consolidated plan
([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)) governs ids, milestones and
dependencies, and has **folded the amendments of section 5 into the todos they amend**; section 5 stays as the
record of why. One deploy target ships in 0.1: **a Cloudflare Worker serving the generated API over Neon
Postgres** (owner, `../decisions/2026-12-review-round-2.md` item 3; L01, L02, L04, L05a, L07, L13, DEP01; section
3.4's first stack); AWS (RDS and a function) moves to 0.3 with the drain and wake (L03, L05b, L06, L08, L15,
L16); object hosts (L09) in 0.3; L10 with
placement, later. One successor statement for the scope todos: **C01 and C20 are withdrawn (P01 records the
decision); C06–C07 become the unit store and router under P11 and P16; C17 is merged into L10 and C18 into L09; C19
is split into L05 and L06.**

**Question.** Alchemy provisions cloud resources in effectful TypeScript and hands their bindings to application
code, so a queue arrives as a `Stream` and a bucket as a typed client, with no environment variables in between.
For every module and planned feature of this library: which resources does it consume, what does the binding
become, what happens at deploy time, and what does the same module look like without Alchemy?

**Read for this.**

- Alchemy at tag `v2.0.0-beta.88` (npm `latest`, published 2026-12-03), files fetched one at a time. Paths below
  starting `AL:` are relative to `github.com/alchemy-run/alchemy` at that tag. Source read in full or in the cited
  ranges: `packages/alchemy/src/{Binding.ts, Workers/ObjectHost.ts}`, `packages/cloudflare/src/{Workers/ObjectHost.ts,
  Queues/EventSource.ts, Queues/QueueSink.ts, Workers/CronEventSource.ts, Hyperdrive/Connect.ts, D1/SQL.ts,
  Workers/SqlMigrations.ts, Email/Send.ts, Workers/RateLimit.ts}`, `packages/aws/src/{RDS/Connect.ts,
  RDS/MigrationConnection.ts, SQS/QueueEventSource.ts, Scheduler/ScheduleEventSource.ts}`,
  `packages/sql/src/Postgres.ts`, `packages/domain/src/Cloudflare/{Providers.ts, Version.ts, Backfill.ts}`.
  Manual pages read from the repository: `website/src/content/docs/infrastructure-as-effects/{binding, layers,
  event-sources, sinks, phases}.mdx`, `infrastructure-as-code/action.mdx`, `testing/test-harness.mdx`,
  `cli/dev.mdx`.
- The vendored older copy in RouteLab (`.repos/alchemy`, 2.0.0-beta.84) for the difference.
- This library's plans, by branch: target API (`origin/docs/target-api` at `418a2fa`), rebuild todos (`main` at
  `042faca`, and `origin/chore/effect-4.2.1` at `ad8d210` for E02 and E03), the Alchemy comparison (`38893e4`),
  deployment design space (`efe913f`), storage classes (`49de27f`), dynamic placement (`85bb1ab`), composable
  registries (`e439550`), authorization (`93f07f2`), authentication (`d725726`), `docs/architecture/cloudflare.md`
  and the module map on `main`.
- RouteLab's stack, read only: `infra/stack` (Alchemy 2.0.0-beta.85, `effect` 4.1.1) and the two Lambda hosts it
  bundles. Paths starting `RL:` are relative to the RouteLab monorepo.

**Blobs.** The blob-storage study ([`blob-storage.md`](blob-storage.md)) has landed since this was written; its
names win, and its Alchemy bindings are todo L11 (which absorbed BL14).

**Marks.** ✓ read in the cited source. † inferred from a signature or a manual page, not run. ‡ from memory,
unverified. Nothing was installed, deployed or executed for this document.

---

## Summary

1. **Alchemy's wiring is one idea used three ways.** A *binding* is an Effect service whose call
   (`yield* Queues.QueueSink(queue)`) runs twice: at plan time it records "this host needs this capability on this
   resource" (permissions, native binding or environment entry), and at cold start it returns the typed client. An
   *event source* is a binding that also registers a handler (a queue hands the handler a `Stream`). A *Layer* may
   declare resources and bindings inside itself, so a library can ship a service that "carries its own
   infrastructure" (`AL:website/…/layers.mdx:14-18`). That last sentence is the integration: **every port of this
   library gets a Layer that declares what it needs.**
2. **The library needs a fixed, small set of ports** to be deployable this way: a SQL client, unit storage, a wake
   (append notification) source and sink, a tick, a segment archive, a blob store, mail delivery, a rate limit, a
   secret key, a unit host and a placement map. Most exist in the plans under other names. Two do not and should be
   added to the core: **`Wake`** (RouteLab hand-built it twice) and **`Deployment.manifest(model)`**, pure data
   saying what a model needs deployed.
3. **The manifest is the boundary.** The core computes, from the registry, the queries and the storage classes,
   a description: DDL hash, layout version, classed tags and their layouts, materialised queries with versions,
   wake classes, schedules, the unit class. `graph-eventstore-alchemy` turns it into resources. Anything else
   (Terraform, a shell script, `Config`) can read the same data. The core never imports Alchemy.
4. **Deploy-time work the library should own, as Alchemy resources:** the store schema (by DDL hash, refusing a
   newer layout), a storage class's partitioned table and its mover, a materialised query's backfill with progress
   (the direct counterpart of Alchemy Domain's `Backfill`, `AL:packages/domain/src/Cloudflare/Backfill.ts:102`),
   a unit layout upgrade, the relation index rebuild, generated row-level-security policies. Small one-off steps
   are Alchemy *Actions* (run when their input hash changes, `AL:website/…/action.mdx:6-18`).
5. **RouteLab is the evidence for the cost of not having this.** Its stack uses Alchemy as plain
   infrastructure-as-code: no binding, event source or sink is used anywhere in `RL:infra/stack/src` (a search for
   `Binding`, `consumeQueueMessages`, `QueueSink` and `consumeSchedule` finds nothing). So every connection is an
   environment variable, a hand-written policy statement and a `Config` read that must agree. On 2026-12-01 a
   variable written as `PGSHARED_PGSSLENABLED` and read as `PGSHARED_SSLENABLED` took production's API down
   (RouteLab commit `7bb96796e`). That class of fault cannot be written with a binding.
6. **Two findings that correct earlier plans.** (a) C17 assumes a thin adapter from Alchemy's `ObjectStorage` to the
   key-value store's port. The port is synchronous (`ListenableKV.getString`/`set` return values,
   `packages/graph-eventstore/src/ListenableKeyValueStore.ts:20-31`); `ObjectStorage` returns Effects
   (`AL:packages/alchemy/src/Workers/ObjectHost.ts:40-48`). The adapter is a write-through mirror with its own
   commit rule, not a cast. (b) The comparison left open whether Durable Object SQL is reachable through the neutral
   contract. It is not in the type: `ObjectStorage` has no `sql`. On Cloudflare the class can be declared with
   `declareHostClass` (`AL:packages/cloudflare/src/Workers/ObjectHost.ts:63-69`), whose instance has
   `DurableObjectState` with `storage.sql` (`AL:packages/alchemy/src/Workers/Workerd/DurableObjectStorage.ts:454`,
   `:556`). So the fast path (L09, which absorbed C18) and the neutral path (L10, which absorbed C17) are two declarations of
the same unit code, as planned.
7. **Version pressure is real.** `alchemy` beta.88 peers on `effect ~4.2.0` (npm, checked); the library's `main`
   is on 4.1.1 and the 4.2.1 upgrade is a branch. Six betas shipped between 2026-10-12 and 2026-12-03. The Alchemy
   package must be the only place that names Alchemy, with a tested range and a weekly canary.
8. **Proposal:** a package `graph-eventstore-alchemy` (entries `.`, `./Aws`, `./Cloudflare`, `./Objects`,
   `./Testing`), 17 new todos (L01–L17), and one-line amendments to 76 existing todos. Section 3 ends with the
   shipping company deployed on Cloudflare and on AWS, each from one `alchemy.run.ts`.

---

## 1. How Alchemy wires resources into code

### 1.1 The three objects

| Object | What it is | Example | Source |
|---|---|---|---|
| **Resource** | A declaration with a logical id. Declaring it records a requirement for its provider; the provider is supplied once, at the stack | `Cloudflare.Queues.Queue("Orders")` | manual *Bindings*, "How it works under the hood" ✓ |
| **Binding** | An Effect service that is at once a tag, a type and a callable. Calling it with a resource returns a typed client | `yield* Cloudflare.R2.ReadWriteBucket(Uploads)` | `AL:packages/alchemy/src/Binding.ts:53-67`, `:114-168` ✓ |
| **Runtime host** | A Worker, Lambda Function, container or server whose body is an Effect that returns handlers | `Cloudflare.Worker("Api", { main: import.meta.url }, Effect.gen(…))` | manual *Phases* ✓ |

A binding's contract and its implementation are separate. `ReadWriteBucket` names the capability;
`ReadWriteBucketBinding` satisfies it with a native Worker binding, `ReadWriteBucketHttp` with a scoped token over
HTTP, and `…Local` with the deploying machine's own credentials for deploy-time code
(`AL:website/…/action.mdx:104-135`). The handler does not change when the Layer is swapped, and a Layer the host
cannot satisfy is a type error (manual *Bindings*, "A contract and a Layer").

### 1.2 Two phases, one program

The host's outer Effect is the **construction phase**; the Effects it returns are the **runtime phase**
(`AL:website/…/phases.mdx:36-39`).

| When | What runs | What a binding call does |
|---|---|---|
| `alchemy plan`, `deploy`, `dev` | Construction, on the deploying machine | Records the acquisition (`recordAcquisition`, `Binding.ts:140`) and, inside the implementation Layer's `if (!globalThis.__ALCHEMY_RUNTIME__)` branch, calls `host.bind` to register the permission, the native binding or the environment entry |
| Cold start, in the deployed host | Construction again | The bundler defines `__ALCHEMY_RUNTIME__` as true, so the planning branch is dropped from the bundle; the call returns only the client (`Binding.ts:132-136`) |
| Per request, event or invocation | The returned handlers | Uses the clients captured by the closure; `Alchemy.RuntimeContext` exists only here, so a method that needs a live resource cannot be called during construction (`layers.mdx:203-219`) |

The host a binding attaches to is read through `Binding.Host`, which resolves to `undefined` outside a host
(`Binding.ts:312`), so a binding may also be invoked at plan time as a data source (`Service.execute`,
`Binding.ts:86-90`).

Configuration still travels through the host's environment (the manual shows `Jobs_tableName=Jobs-a1b2c3`), but
both ends are generated from the same declaration, so they cannot disagree. That is the whole difference from
hand-written variables.

### 1.3 Event sources, sinks, schedules

| Shape | Cloudflare | AWS | Handler receives |
|---|---|---|---|
| Queue consumer | `Cloudflare.Queues.consumeQueueMessages(queue, props, (stream) => …)`, Layer `Queues.EventSourceLive` (`AL:packages/cloudflare/src/Queues/EventSource.ts:170-187`, `:223`) | `AWS.SQS.consumeQueueMessages(queue, props, (event) => …)`, Layer `AWS.Lambda.QueueEventSource` (`AL:packages/aws/src/SQS/QueueEventSource.ts:98-106`) | Cloudflare: a `Stream<Message<Body>>`; the batch is acked when the Effect succeeds and retried when it fails. AWS: the `SQSEvent`, returning `batchItemFailures` or nothing (`:39-41`) |
| Queue producer | `Cloudflare.Queues.QueueSink(queue)` → `Sink<void, unknown, never, SendError, RuntimeContext>` (`Queues/QueueSink.ts:78-90`) | `AWS.SQS.QueueSink(queue)` → `Sink<void, string, …>` (manual *Sinks*) | n/a: `Stream.run(stream, sink)` |
| Timer | `Cloudflare.Workers.cron("0 12 * * *", (controller) => …)` (`Workers/CronEventSource.ts:203-207`) | `AWS.Scheduler.consumeSchedule(id?, AWS.Scheduler.every("5 minutes"), (event) => …)` (`Scheduler/ScheduleEventSource.ts:159-166`) | One event per fire |
| Durable timer | `Alchemy.Callbacks`: jobs kept in a Durable Object's storage and fired from its alarm, or as EventBridge Scheduler schedules (`AL:packages/alchemy/src/Callback.ts:210-216`) | same contract | A named handler, at least once |

One call does the deploy-time half (the consumer, the event source mapping, the role statement, the cron trigger)
and the runtime half (the listener) (`event-sources.mdx:59-64`, `:163-165`, `:249-250`).

### 1.4 Databases

| Need | Binding | What the code gets |
|---|---|---|
| Postgres from a Worker | `Cloudflare.Hyperdrive.Connect(connection)` → `connectionString: Effect<Redacted<string>>` (`Hyperdrive/Connect.ts`) | `@alchemy.run/sql` `SQL.Postgres({ url })` returns a real `PgClient` whose pool opens at most once per execution and closes when the event settles; `SQL.PostgresLayer` provides `PgClient` and `SqlClient` (`AL:packages/sql/src/Postgres.ts:54`, `:105`) |
| Postgres from Lambda | `AWS.RDS.Connect(clusterOrInstanceOrProxy, options)` → `ConnectionInfo` with `url`, by secret or IAM token (`AL:packages/aws/src/RDS/Connect.ts:18-40`, `:181-195`) | the same `SQL.Postgres` |
| D1 | `Cloudflare.D1.QueryDatabase(db)` then `SQL.D1(d1)` → `D1Client & SqlClient` (`D1/SQL.ts`) | an `effect/sql` client |
| Durable Object SQLite | `yield* Cloudflare.DurableObjectState` → `storage.sql.exec` (`Workerd/DurableObjectStorage.ts:332-343`, `:454`); `Cloudflare.SqlMigrations("./dir")` captured at construction and applied on activation (`Workers/SqlMigrations.ts`) | synchronous SQL inside the object |
| Schema migrations at deploy | `withMigrationConnection(target, use)`: one connection from the deploying machine, or from a migration-runner Lambda inside the VPC (`RDS/MigrationConnection.ts:21-33`) | a `SqlExecutor` |

The per-execution pool matters for this library: it is exactly the shape RouteLab's drain already has by hand
("the store … and the target pool are built per invocation that runs and closed with it",
`RL:apps/projectors-drain/src/lambda.ts:28-31`), and it means no `LISTEN` connection, so the store must run with
`live: false` (`packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts:450`).

### 1.5 Objects

`alchemy/Workers/ObjectHost` is the host-neutral object contract: `ObjectHost.declare(name, impl, options)` returns
a `Namespace` with `getByName(name)`; an instance runs with `ObjectState` (`storage` with `get`, `put`, `delete`,
ordered `list` and `transaction(effect)`; `exclusive(effect)`; `waitUntil`; optional `sockets`), `RuntimeContext`,
`Callbacks` and a `Scope` (`AL:packages/alchemy/src/Workers/ObjectHost.ts:40-48`, `:60-82`, `:100`, `:124-148`).
Cloudflare provides it with `Cloudflare.layerObjectHost({ jurisdiction, locationHint })`
(`AL:packages/cloudflare/src/Workers/ObjectHost.ts:191-219`); Rivet and Effect Cluster have their own
(`packages/rivet/src/ObjectHost.ts`, `packages/effect-cluster/src/ObjectHost.ts`, existence checked, not read).
This file did not exist at beta.84: the vendored copy has no `Workers/` directory.

### 1.6 What the Domain package gets from it

| Deploy-time behaviour | How it is built | Source |
|---|---|---|
| A provider set of its own beside the platform's | `DomainCloudflare.providers()`: a `Provider.collection([Backfill])` plus the layout retirement, merged into the stack's providers. Without it the deploy fails: "no provider handles `Cloudflare.Domain.Backfill`" | `AL:packages/domain/src/Cloudflare/Providers.ts:8-49` ✓ |
| A new view is filled from history before the deploy returns | `Backfill` is a Resource the platform Layer declares for the user. Its `reconcile` starts one run per consumer generation, waits, and reports progress through `session.note`. The run lives on the platform; the resource holds none of its state, so a deploy can be interrupted and repeated | `Backfill.ts:13-37`, `:51-104`, `:254`, `:345-381` ✓ |
| The stored layout is versioned | `DOMAIN_VERSION = 1`; a deploy moves each object of an older class into the new one, by a Workflow, and deletes the old class only after two complete passes fifteen minutes apart | `Version.ts:12`, `:58`, `:138-162` ✓ |
| Local emulation | Providers are registered with `ProviderLayer.dual(…)` (a live and a local implementation), so `alchemy dev` and `Test.make({ dev: true })` run the same stack in workerd or a local Docker emulator | `Backfill.ts:428`; manual *Test harness*, "dev" ✓ |

### 1.7 Deploy, dev and tests

- `alchemy deploy`: construction on the deploying machine, plan, apply; state in `Cloudflare.state()`,
  `AWS.state()` or local files. RouteLab uses `Alchemy.localState()` in dev and `AWS.state()` otherwise
  (`RL:infra/stack/alchemy.run.ts:609`).
- `alchemy dev`: the same program with `ALCHEMY_DEV` true; Workers and Durable Objects run in workerd with local
  simulators, Lambda and the emulated AWS surface in a local Docker emulator (`phases.mdx:100-108`;
  *Test harness*, "dev").
- `@alchemy.run/test`: `Test.make({ providers, state, stage, dev })` gives `deploy(Stack)`, `destroy(Stack)` and
  Effect-aware tests on `alchemy-test`, `bun test` or Vitest, with the stage defaulting to `test_$USER`.

---

## 2. Module by module

"Without Alchemy" is always the same recipe: the core port has a plain Layer taking values, and a `layerConfig`
that reads them from `Config`. The Alchemy package provides a third Layer that takes resources.

### 2.1 Stores

| Module | Resources (Cloudflare · AWS) | Binding received | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **Postgres store** (`GraphEventStoreClientPostgres.ts`; `graph-eventstore-postgres` after T44) | `Hyperdrive.Connection` to an external or Neon database · `RDS.DBInstance`, `DBCluster` or `DBProxy`, a login secret | `Hyperdrive.Connect` · `RDS.Connect` | `SQL.PostgresLayer` → `PgClient` → `Postgres.layerFromClient({ registry, live: false, onAppended })` | `Graph.StoreSchema`: events, meta and side tables by `DdlHash` (`DdlHash.ts`), run through the migration connection; logins and grants | Per-execution pool; `migrate: false` (`:407`); no `LISTEN` | `Postgres.layer({ url: Config.redacted("DATABASE_URL") })`, `migrate: true` on the owner service |
| **SQLite store, single node** (`GraphEventStoreClientSqlite.ts`) | none on object hosts (see units); a volume on a container host | a mounted path | `Sqlite.layer({ file })` | none: the store migrates on open | one process | the same |
| **SQLite in a Durable Object** (C02–C06) | a Durable Object class with a SQLite migration, declared in code | `Cloudflare.DurableObjectState` | `SqlClient` over `storage.sql` (C03: `@effect/sql-sqlite-do`) → `Sqlite.layerFromClient` | class declared by the Layer; `Graph.UnitLayout` stamps the layout version | DDL on first activation (`SqlMigrations.apply`-style), synchronous commit (C04) | `wrangler.jsonc` with the class migration (C16) |
| **Key-value store** (`GraphEventStoreClientKV.ts`) | an object class on any `ObjectHost` | `ObjectState.storage` | `ListenableKV` through a write-through mirror (finding 6a), then `Kv.layer` | class declared; layout version key | the mirror is loaded on activation; commits go through `storage.transaction` | MMKV on the phone; memory in tests |
| **Memory store** | none | none | `Memory.layer` | none | tests, `Verify`, `alchemy dev` smoke | the same |

### 2.2 Append and feed

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **Append notification** (`onAppended`, `PG:458`, run after commit, `:2927-2928`) | one queue per wake class plus a dead-letter queue: `Queues.Queue` · `SQS.Queue` | `Queues.QueueSink` · `SQS.QueueSink` | new core port `Wake`: `Wake.layerSink(sink, { debounce, interactiveTags })` | queues, retention, redrive, the sender's permission | after a commit, one message, debounced per instance; INTERACTIVE tags skip the debounce | `LISTEN/NOTIFY` (`live: true`), or `Wake.layerNone` and a polling drain |
| **Shared feed** (`projector/Feed.ts`, the long-running runner) | a container or server host with a session connection | `RDS.Connect` with `refreshToken` for long pools | the existing runtime | none | one reader, `LISTEN` | the same; not for function hosts |
| **Feed protocol between units** (P08) | object-to-object calls; a queue for outboxes (C07, P14) | `Namespace.getByName(unit)` stubs; `QueueSink` | `Feed.source` / `Feed.sink` over a `FeedTransport` port | none | frames pushed after commit, retried from the unit's alarm (`Callbacks`) | Effect RPC over HTTP between two Postgres stores |

### 2.3 Queries, projectors and materialisation

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **Drain** (`projector/Drain.ts`: `run`, `runAll`, a budget, never fails, `:83-88`, `:262-264`) | a function per drain; the wake queues; schedules | `consumeQueueMessages`, `Workers.cron` · `Scheduler.consumeSchedule` | `Materialiser.drain(model, { classes, budget })` called from the handler | event source mapping, batching window (the cross-writer debounce), schedules, reserved concurrency | a batch of wakes is one run; the budget is the invocation's remaining time minus a margin | `node drain.js` on a timer, or the long-running runner |
| **Materialised query with a SQL accelerator** (`Query.accelerate(Postgres.table(…))`) | the target database | as the Postgres store, with the projections login | the declared projector's target `SqlClient` | **`Graph.Materialisation`**: create the tables, replay to the head, wait, report progress; a `version` bump replays | steps on wake | `graph-eventstore backfill` CLI |
| **Warm-on-activity query** (`Materialize.warmOnActivity`) | none on Postgres; unit storage on object hosts | unit storage | fold state cached per parameters | none | advanced on read or on wake, expired by `ttl` | the same |
| **Read-your-writes** (`ReadFreshness.ts`; P09 commit tokens) | none | none | `Queries.run(…, { after: token })` steps what the read waits for | none | the reader steps the waited projector inside the request | the same |
| **Cross-unit read model** | `D1.Database` or Postgres; a feed queue | `D1.QueryDatabase` + `SQL.D1` | a replica host (P10) with a SQL target | D1 database, its tables, the consumer | a queue consumer applies frames | one Postgres holds everything |

### 2.4 Sync

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **Sync hub** (`SyncServer.ts`, `SyncRpcServer.ts`) | a function or Worker with an HTTP route; on object hosts, the unit class | the store's binding; `Wake` sink | `Sync.hub({ authorize })` served at `/rpc` on the host's `fetch` | route, custom domain, the JWKS address as an Output of the auth function | `SubmitBatch` appends in one transaction per chain (SC01), then wakes | `HttpRouter` on a Node server |
| **Device** (`SyncClient.ts`, `PushScheduler.ts`) | none: a phone | none | `Sync.device({ hub: Sync.http(url) })` | the hub's URL is a stack Output; an app build reads it from the stack's outputs file | pushes and pulls | the URL in the app's config |
| **Live reads** (C08; U03) | hibernating sockets on a Durable Object; none on Lambda | `ObjectState.sockets` | `Queries.watch` over a socket | none | the unit pushes after each commit | Server-Sent Events from a Node server |

### 2.5 Placement

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **`UnitHost`** (P16: address, storage, single writer, timer, outbox) | a Durable Object class · none (Postgres-logical) | `ObjectHost.declare` → `Namespace`; `ObjectState`; `Callbacks` | `UnitHost.layerObjects` (neutral), `UnitHost.layerDurableObjects` (SQL), `UnitHost.layerPostgres`, `UnitHost.layerMemory` | the class; jurisdiction and location hint are fixed at first deploy (`ObjectPlacement`, CF `ObjectHost.ts:113-130`) | `exclusive` around the commit; alarms through `Callbacks` | Postgres-logical units; memory in `PlacementSim` |
| **`PlacementMap`** (P11) | one object named `map`, or a table | a stub; or `SqlClient` | `PlacementMap.layer…` | none beyond the class | compare-and-set rows | a table in the one database |
| **Placer** (P15) | a schedule, or a cluster singleton | `Workers.cron` · `Scheduler.consumeSchedule` | `Placer.plan` / `execute` on a tick, `dryRun` first | the schedule | reads signals, proposes moves | a cron job |
| **Unit layout** | the class's storage | n/a | a layout version key or meta row | **`Graph.UnitLayout`**: refuse a newer layout; upgrade lazily on first touch, with an optional sweep that the deploy waits on | each unit checks its version on activation | a migration on open |

### 2.6 Storage classes, archive, blobs

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **`series` driver on Postgres** (SC05, SC06) | the events database | as the store | `Postgres.series` in `drivers` | **`Graph.StorageClassLayout`** per classed tag: partitioned table, indexes, partitions created ahead, the row in `LayoutMeta`; on a layout-hash change it runs the mover in batches and waits | `maintain` on a daily schedule creates partitions ahead | `graph-eventstore storage migrate`; `maintain` from the runner |
| **Archive tier** (SC09 `SegmentArchive`) | `R2.Bucket` · `S3.Bucket` | `R2.ReadWriteBucket` · `S3.GetObject` + `PutObject` | `SegmentArchive.layerR2` / `layerS3` | bucket, lifecycle rule, the function's permission | an hourly schedule seals windows: idempotent put, then archive-and-delete in one transaction; cold reads fetch by key | a directory, or no archive (`ColdRangeUnavailable`) |
| **Scope export** (C14) | the same bucket | the same | the same port, one segment format | none | from the unit's alarm | a file |
| **Blobs** ([`blob-storage.md`](blob-storage.md)) | `R2.Bucket` · `S3.Bucket`; optionally a bucket event to confirm uploads | `ReadWriteBucket`, `R2.PresignPutObject` · `S3.PresignPutObject`, `S3.consumeBucketEvents` | new port `BlobStore` (`put`, `get`, `presignPut`, `presignGet`, `head`); an event carries the blob's digest, never its bytes | bucket, CORS for direct uploads, lifecycle for unreferenced objects | the device uploads to a presigned URL, then appends the event that names the digest | a directory and a signed route on the same server |

### 2.7 Authorization and authentication

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **Relation index** (A07) | the store's database or unit storage | as the store | tables beside the events | rebuilt when the declaration hash changes: an Action keyed on that hash, with progress | rows derived in the append | rebuilt on start by the owner service |
| **Row-level security** (A10) | the target database | migration connection | `Reconcile` | **`Graph.AccessPolicies`**: PLAN in `alchemy plan`, APPLY in `deploy`, modes OFF, SHADOW, ON; an unchanged policy plans nothing | policies evaluated by Postgres | `graph-eventstore access apply` |
| **Sync gate** (A06) | none | none | `SyncCallerGate` from the policy | none | per chain | the same |
| **`Authentication` port** (I03, I06) | an OIDC provider outside the stack, or the stack's own auth function | the JWKS address as an Output | `Authentication.layerOidc({ jwks })` | none | verifies a bearer token | `Config.string("JWKS_URI")` |
| **Credential store** (I08) | tables in the store's database (same transaction); on object hosts, the identity unit's storage | as the store | `CredentialStore.layerSql` / `layerUnit` | tables in `Graph.StoreSchema` | consume-then-append | the same SQL Layer |
| **`Access.digest` key** | `SecretsStore.Secret` or `Workers.SecretKey` · `SecretsManager` secret, generated once | `SecretsStore.ReadSecret` · `SecretsManager.GetSecretValue` | `DigestKey` service holding a `Redacted` | the secret is created by the stack and never printed | read at cold start | `Config.redacted("ACCESS_DIGEST_KEY")` |
| **Delivery of codes and links** (I09 `Delivery`, I15) | `Email.SendingSubdomain` and a send binding · SES identity | `Cloudflare.Email.Send` (`Email/Send.ts:33-39`) · `AWS.SES.SendEmail` | `Delivery.layerCloudflare({ from })` / `layerSes({ from })` | sender domain and its DNS records | one send per issued proof | `Delivery.layerLog` (the address and code in the log, as RouteLab's dev mode does) or SMTP |
| **Rate limits** (I15 `RateLimit`, fails closed) | a Worker rate-limit binding · a table or DynamoDB counter | `Cloudflare.Workers.RateLimit` (`Workers/RateLimit.ts:22-28`; periods of 10 or 60 seconds only, `:11`) | `RateLimit.layerCloudflare` for per-network limits; the SQL driver for per-identifier limits with longer windows | the binding's limit and period | `limit({ key })` | the SQL or memory driver |
| **Device keys** (I11, I12) | none | none | verified from the pairing event in the serving unit's replica | none | no call to the identity unit | the same |

### 2.8 Surfaces, verification, observability

| Module | Resources | Binding | Becomes | Deploy time | Runtime | Without Alchemy |
|---|---|---|---|---|---|---|
| **HTTP + OpenAPI, RPC** (U01, U02) | a Worker route · a Lambda function URL or API Gateway | none of its own | `Api.http(api)` → an Effect `HttpApi` → the host's `fetch` | route and domain; `openapi.json` as a stack Output | per request, `Actor` from middleware | `NodeHttpServer` |
| **MCP** (U02) | the same host | none | `Api.mcp(api)` mounted at `/mcp` | none | Effect `McpServer` | stdio or HTTP on a laptop |
| **CLI** (U03) | none | none | `Api.cli(api)` over `Api.client(api)` | the API URL from the stack's outputs | on a laptop | `--url` |
| **Typed client in another function** | a service binding · a function invoke | `Cloudflare.Workers` service binding · `Lambda.InvokeFunction` | `Api.client(api)` over the binding instead of HTTP | the permission | in-account calls with no public hop | HTTP |
| **`Verify` in CI** (V08, V09) | none | none | memory, SQLite and key-value stores in process | none | `pnpm test`; the lock file fails a weakened rule | the same |
| **`Verify.contract` against real substrates** (V03, C12) | the stack in dev mode, or a scratch stage | the real bindings | the store Layers under test | `Test.make({ dev: true }).deploy(Stack)` | the conformance suite runs inside the Worker or against the emulator's Postgres | `docker compose` and `pnpm test` |
| **Deploy gate** | none | none | an Action keyed on the registry fingerprint and the lock files | fails the plan when the footprint or rule lock is stale, when the stored layout is newer, or when a registry revision cannot read the previous one (`Verify.evolves`) | n/a | a CI job |
| **Observability** (T39 metrics, P04 signals, `.freshness()`) | an OTLP destination; alarms: `Workers.ObservabilityDestination` · CloudWatch alarms | the host's tracer Layer | Effect metrics and spans; one alarm per freshness class derived from the manifest | alarms on queue age, dead-letter depth, latency against requirement | flushed before each response | an OTLP exporter from `Config` |

---

## 3. The integration API

### 3.1 The seam in the core: ports and a manifest

Two additions to the core make everything else an adapter.

**Ports.** Each is a `Context.Service` with a plain Layer and a `layerConfig`.

| Port | Members | Planned in | New? |
|---|---|---|---|
| `SqlClient` | Effect's | the stores | no |
| `UnitStorage` | sync or transactional key-value storage for a unit | P16, C02 | named here |
| `Wake` | `notify(appended): Effect<void>`; `Wake.Signal = { position, tags }`; never fails the append | RouteLab only (`RL:apps/event-sync-server/src/ProjectorWake.ts`, `RL:apps/gql-api/src/write/projector-wake.ts`) | **yes** |
| `Budget` | `remaining: Effect<Duration>` for the current invocation | `DrainOptions.budget` | **yes**, small |
| `SegmentArchive` | put, get, list by tag and range | SC09 | no |
| `BlobStore` | put, get, head, presign | blob study | pending |
| `Delivery`, `RateLimit`, `DigestKey`, `CredentialStore` | as in authentication §3.3, I09, I15 | I08, I09, I15 | `DigestKey` named here |
| `UnitHost`, `PlacementMap`, `FeedTransport` | P16, P11, P08 | placement | `FeedTransport` named here |

**The manifest.** Pure data, computed with no service:

```ts
import { Deployment } from "graph-eventstore"

export const manifest = Deployment.manifest(Company, { api: CompanyApi, placement })
// {
//   registry:  { fingerprint: "sha256:…", revision: 7 },
//   store:     { ddlHash: "…", layout: 3 },
//   classes:   [{ tag: "CourierLocationCaptured", driver: "series", layoutHash: "…",
//                 window: "month", indexes: ["anchorTime", "time", "point:gps.coordinates"],
//                 retain: { hot: "90 days", then: "archive" } }],
//   queries:   [{ name: "OpenCasesByRegion", policy: "alwaysWarm", version: 1, sourcesHash: "…",
//                 target: { kind: "postgres-table", name: "open_cases_by_region", ddlHash: "…" },
//                 freshness: "NEAR" },
//               { name: "PackageTimeline", policy: "warmOnActivity", freshness: "INTERACTIVE" }],
//   wakes:     ["INTERACTIVE", "NEAR"],
//   schedules: [{ run: "drain:ANALYTIC", every: "1 minute", gated: true },
//               { run: "storage:maintain", every: "1 day" }, { run: "archive:seal", every: "1 hour" }],
//   units:     { className: "Company.Unit", layout: 1 },
//   access:    { declarationHash: "…", policiesHash: "…" },
//   ports:     ["Wake", "SegmentArchive", "BlobStore", "Delivery", "RateLimit", "DigestKey"],
// }
```

Every hash already exists or is planned: `DdlHash.ts`, the layout hash of storage classes §4.8, the declaration
hash of A07, the registry fingerprint. The manifest is what a resource diffs, so "nothing changed" plans nothing,
as Alchemy's `Backfill` does (`Backfill.ts:241`).

### 3.2 The package

```
graph-eventstore-alchemy
  index.ts        Graph.StoreSchema · Graph.StorageClassLayout · Graph.Materialisation · Graph.UnitLayout
                  Graph.AccessPolicies · Graph.RelationIndex · Graph.gate · Graph.providers()
  Aws.ts          GraphAws.postgres · wake · drain · serve · archive · blobs · identity · providers()
  Cloudflare.ts   GraphCloudflare.units · hyperdrive · wake · drain · serve · archive · blobs · identity · providers()
  Objects.ts      GraphObjects.units            (any alchemy ObjectHost: Rivet, Effect Cluster, memory)
  Testing.ts      GraphTest.stack · GraphTest.conformance
```

Peers: `graph-eventstore`, `alchemy`, `effect`; optional `@alchemy.run/cloudflare`, `@alchemy.run/aws`,
`@alchemy.run/sql`. The core packages have no Alchemy import, enforced by a lint rule on their `package.json`.

**Runtime helpers are Layers that carry their resources**, in the manual's own pattern (`layers.mdx:52-106`):

```ts
// graph-eventstore-alchemy/Aws.ts (sketch)
export const postgres = (db: AWS.RDS.DBCluster | AWS.RDS.DBInstance | AWS.RDS.DBProxy, options: {
  readonly registry: Registry.Any
  readonly login: AWS.SecretsManager.Secret
  readonly drivers?: ReadonlyArray<StorageDriver>
}) =>
  Layer.unwrap(Effect.gen(function* () {
    const connect = yield* AWS.RDS.Connect(db, { secret: options.login })        // permission + address, generated
    const wake = yield* Wake                                                       // the port, provided by `wake(...)`
    return Postgres.layerFromClient({
      registry: options.registry, drivers: options.drivers,
      live: false, migrate: false,                                                 // a function host: no LISTEN, no DDL
      onAppended: wake.notify,
    }).pipe(Layer.provide(SQL.PostgresLayer({ url: Effect.map(connect, (c) => c.url) })))
  }))

export const wake = (model: Model.Any, options?: { readonly debounce?: Duration.Input }) =>
  Layer.effect(Wake, Effect.gen(function* () {
    const queues = yield* wakeQueues(model)                 // one SQS queue + dead-letter queue per manifest.wakes entry
    const near = yield* AWS.SQS.QueueSink(queues.NEAR)      // Sink<void, string, …>; grants sqs:SendMessage on this queue only
    const now  = yield* AWS.SQS.QueueSink(queues.INTERACTIVE)
    return Wake.fromSinks({ near, now, debounce: options?.debounce ?? "2 seconds",
                            interactiveTags: Freshness.interactiveTags(model) })
  }))
```

`wakeQueues(model)` yields `AWS.SQS.Queue` resources with stable logical ids, so the writer's Layer and the drain's
event source name the same queue without either exporting a URL (`layers.mdx:144-167`).

**Deploy-time steps are Resources when they have state to read back, Actions when they do not.**

| Construct | Kind | Props (from the manifest) | Reconcile | Delete |
|---|---|---|---|---|
| `Graph.StoreSchema` | Resource | `ddlHash`, `layout`, `registry.fingerprint`, credential-store tables on or off | reads the stored layout; **fails if it is newer**; applies DDL through the migration connection; stamps | retain (never drops events) |
| `Graph.StorageClassLayout` | Resource, one per classed tag | `tag`, `driver`, `layoutHash`, indexes, window | creates the partitioned table and indexes; on a changed hash runs the mover (SC06) in batches, resumable, with progress notes | moves the tag back to the default class, then drops |
| `Graph.Materialisation` | Resource, one per `alwaysWarm` or accelerated query | `name`, `version`, `sourcesHash`, `target.ddlHash` | setup, replay to the head, wait with a timeout (default 30 minutes, as `Backfill.ts:31-36`), progress per projector; the replay itself runs on the platform (a drain invocation chain, or a task), so a failed deploy resumes | drops the target tables |
| `Graph.UnitLayout` | Resource | `className`, `layout` | refuses a newer layout; records the version units upgrade to on activation; optional sweep | none |
| `Graph.AccessPolicies` | Resource | `policiesHash`, mode | PLAN shows the statements; APPLY reconciles hash-named policies (ported from RouteLab's `packages/projections/src/access/reconcile.ts` by A10) | DISABLE |
| `Graph.RelationIndex` | Action | `declarationHash` | rebuilds the index when the hash changes | n/a |
| `Graph.gate` | Action | registry fingerprint, lock-file hashes | runs `Verify.evolves` against the previous fingerprint and the lock checks; fails the deploy | n/a |

All are registered with `ProviderLayer.dual`, so `alchemy dev` and tests run them against the local database.

### 3.3 The shipping company on AWS

Three runtime files and the stack. Each function is its own bundle; they share `CompanyAws`.

```ts
// aws/CompanyAws.ts — the model's Layer on AWS: every port, with the resources it needs
import * as AWS from "@alchemy.run/aws"
import * as Postgres from "graph-eventstore-postgres"
import * as GraphAws from "graph-eventstore-alchemy/Aws"
import { Company, registry } from "../company.js"

export const Events  = AWS.RDS.Aurora("Events", { engine: "postgres", serverless: { min: 0, max: 4 } })
export const Archive = AWS.S3.Bucket("Archive")
export const Blobs   = AWS.S3.Bucket("Blobs")

export const CompanyAws = Company.layer.pipe(
  Layer.provideMerge(GraphAws.postgres(Events.cluster, { registry, login: Events.logins.events,
                                                         drivers: [Postgres.series] })),
  Layer.provideMerge(GraphAws.wake(Company)),                       // SQS queue per wake class; QueueSink inside
  Layer.provideMerge(GraphAws.archive(Archive)),                    // SegmentArchive over S3
  Layer.provideMerge(GraphAws.blobs(Blobs, { presign: "15 minutes" })),
  Layer.provideMerge(GraphAws.identity({ from: "codes@example.com" })),   // SES Delivery, DigestKey secret, SQL rate limit
)
```

```ts
// aws/Api.ts — commands, queries, MCP and device sync on one function
export default AWS.Lambda.Function("Api", { main: import.meta.url, functionUrl: true },
  Effect.gen(function* () {
    const api = yield* GraphAws.serve(CompanyApi, { sync: "/rpc", mcp: "/mcp" })
    return { fetch: api.fetch }
  }).pipe(Effect.provide(CompanyAws)))
```

```ts
// aws/Drain.ts — the queue and the schedules, piped into the library
export default AWS.Lambda.Function("Drain", { main: import.meta.url, timeout: "45 seconds", reservedConcurrency: 2 },
  Effect.gen(function* () {
    const queues = yield* GraphAws.wakeQueues(Company)
    const drain  = yield* Materialiser.of(Company)                  // Drain.run over the model's queries; never fails

    // A batch of wakes is one run; the batching window is the debounce across writers.
    yield* AWS.SQS.consumeQueueMessages(queues.NEAR, { batchSize: 100, maximumBatchingWindow: "2 seconds" },
      (batch) => drain.run({ classes: ["INTERACTIVE", "NEAR"], wakes: Wake.fromSqs(batch) })
                   .pipe(Effect.map(Wake.toBatchResponse)))         // units left behind are the sweep's, not a retry
    yield* AWS.SQS.consumeQueueMessages(queues.INTERACTIVE, { batchSize: 10 },
      (batch) => drain.run({ classes: ["INTERACTIVE"], wakes: Wake.fromSqs(batch) }).pipe(Effect.asVoid))

    // Every schedule the manifest names, gated on "anything appended since my last complete run".
    yield* GraphAws.schedules(Company, {
      "drain:ANALYTIC":   () => drain.run({ classes: ["ANALYTIC"], gated: true }),
      "storage:maintain": () => Storage.maintain(Company),           // partitions ahead (SC06)
      "archive:seal":     () => Archive.sealDue(Company),            // windows older than `hot` to S3 (SC09)
    })                                                               // → AWS.Scheduler.consumeSchedule per entry
  }).pipe(Effect.provide(CompanyAws)))
```

```ts
// aws/alchemy.run.ts
import * as Alchemy from "alchemy"
import * as AWS from "@alchemy.run/aws"
import * as Graph from "graph-eventstore-alchemy"
import * as GraphAws from "graph-eventstore-alchemy/Aws"

export default Alchemy.Stack("Company",
  { providers: Layer.mergeAll(AWS.providers(), GraphAws.providers()), state: AWS.state() },
  Effect.gen(function* () {
    yield* Graph.gate(Company, { lock: "./Company.lock.json" })               // rules, footprints, registry evolution

    const schema = yield* Graph.StoreSchema("Events", { model: Company, database: Events })
    yield* Graph.StorageClassLayout("CourierLocationCaptured", { model: Company, schema })   // partitioned table, indexes
    yield* Graph.RelationIndex({ model: Company, schema })

    const api   = yield* Api
    const drain = yield* Drain

    // Declared in the model as alwaysWarm with a Postgres table: created and filled before the deploy returns.
    yield* Graph.Materialisation("OpenCasesByRegion", { query: OpenCasesByRegion, schema, runOn: drain })
    yield* Graph.AccessPolicies("Policies", { api: CompanyApi, schema, mode: "ON" })

    return { url: api.functionUrl, openapi: Output.interpolate`${api.functionUrl}openapi.json` }
  }))
// $ alchemy deploy            $ alchemy dev   (Lambda and SQS in the local emulator, Postgres in Docker)
```

`AWS.RDS.Aurora` with `logins` and `serverless` options is written as the manual shows it in `RDS/Connect.ts:111-123`
(†: option names not checked). `GraphAws.schedules` is sugar: it reads `manifest.schedules` and fails construction
when a handler is missing or extra, so the model and the stack cannot drift.

### 3.4 The shipping company on Cloudflare

**The 0.1 stack: one Worker over Neon** (todo DEP01). The first deploy is deliberately small: no units, no
queues, no materialisation. One Worker serves `CompanyApi` (HTTP, RPC and MCP through `serve`, L13); the store is
the Postgres store over Neon, reached through Hyperdrive or Neon's serverless driver (decision register DR-19,
decided inside DEP01; recommended: Hyperdrive, because `@effect/sql-pg` then runs unchanged); `Graph.gate` and
`Graph.StoreSchema` apply the schema before the Worker is replaced.

```ts
// alchemy.run.ts (0.1)
export default Alchemy.Stack("Company",
  { providers: Layer.mergeAll(Cloudflare.providers(), GraphCloudflare.providers()), state: Cloudflare.state() },
  Effect.gen(function* () {
    yield* Graph.gate(Company, { lock: "./Company.lock.json" })
    const db     = yield* Neon.database("company")                               // † a Neon resource, or the owner's
                                                                                 //   connection string as a secret
    const pg     = yield* Cloudflare.Hyperdrive("company-pg", { origin: db.connectionString })
    yield* Graph.StoreSchema("events", { model: Company, database: db })
    const worker = yield* Cloudflare.Worker("Company", { main: import.meta.url },
      GraphCloudflare.serve(CompanyApi, { mcp: "/mcp" }).pipe(
        Effect.provide(GraphCloudflare.postgres(pg, { registry }))))             // L05a
    return { url: worker.url }
  }))
// $ alchemy dev     (workerd and a local Postgres)     $ alchemy deploy     $ alchemy destroy
```

As built in L05a (PR89), `GraphCloudflare.postgres(connection, { registry })` is called inside the Worker's own
construction effect (it binds the Hyperdrive connection there) and returns a Layer each handler provides, rather
than a Layer provided to the construction effect as sketched above: a workerd socket, and Hyperdrive's host and
password, belong to the event that opened them, so the store is built per event. See `examples/company/`.
As built in L13 (PR92), the store's Layer goes to `serve` as an option, `GraphCloudflare.serve(CompanyApi, { store,
context })`, rather than through `Effect.provide`: the router is built once per isolate, the store per request.

DEP01 deploys this once from CI to the owner's accounts (credentials from GitHub secrets, DR-18), runs the
smoke test (a command and a query through the generated HTTP client, the same through an MCP client), records
the output in its pull request, and destroys the stack. Whether Alchemy ships a Neon resource at the pinned beta
is checked there (†); without one, the Neon database is created through Neon's API by a small custom resource, or
supplied by the owner as a secret.

**The full Cloudflare shape** (0.3 and later):

Units are Durable Objects with SQLite; projections that need read-your-writes step inside the unit's commit;
cross-unit read models are fed through a queue into D1 (topology A of `cloudflare.md`, with units in place of
scopes as dynamic-placement §10.2 says).

```ts
// cloudflare/CompanyWorker.ts
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as GraphCloudflare from "graph-eventstore-alchemy/Cloudflare"

export const Feeds      = Cloudflare.Queues.Queue("Feeds")               // unit outboxes → cross-unit read models
export const ReadModels = Cloudflare.D1.Database("ReadModels")
export const Archive    = Cloudflare.R2.Bucket("Archive")
export const Blobs      = Cloudflare.R2.Bucket("Blobs")

const CompanyCloudflare = Company.layer.pipe(
  Layer.provideMerge(GraphCloudflare.units(Company, { placement, storage: "sql", jurisdiction: "eu" })),
  //   declares the class `Company.Unit` on this Worker (declareHostClass); provides UnitHost, PlacementMap, Router
  Layer.provideMerge(GraphCloudflare.outbox(Feeds)),                     // FeedTransport: QueueSink inside
  Layer.provideMerge(GraphCloudflare.archive(Archive)),
  Layer.provideMerge(GraphCloudflare.blobs(Blobs)),
  Layer.provideMerge(GraphCloudflare.identity({ from: "codes@example.com", perNetwork: { limit: 20, period: 60 } })),
)

export default Cloudflare.Worker("Company", { main: import.meta.url },
  Effect.gen(function* () {
    const api     = yield* GraphCloudflare.serve(CompanyApi, { sync: "/rpc", mcp: "/mcp", watch: "websocket" })
    const replica = yield* GraphCloudflare.replica(Company, { queries: [OpenCasesByRegion], target: ReadModels })

    // The queue's batch arrives as a Stream of feed frames and is run straight into the replica's sink.
    yield* Cloudflare.Queues.consumeQueueMessages<Feed.Frame>(Feeds,
      { batchSize: 100, maxWaitTime: "2 seconds", maxRetries: 5 },
      (frames) => frames.pipe(Stream.map((message) => message.body), Stream.run(replica.sink)))

    yield* Cloudflare.Workers.cron("* * * * *", () => replica.drain({ classes: ["ANALYTIC"], gated: true }))
    yield* Cloudflare.Workers.cron("17 * * * *", () => Archive.sealDue(Company))

    return { fetch: api.fetch }                                          // routes each request to its unit
  }).pipe(Effect.provide(CompanyCloudflare)))
```

```ts
// cloudflare/alchemy.run.ts
export default Alchemy.Stack("Company",
  { providers: Layer.mergeAll(Cloudflare.providers(), GraphCloudflare.providers()), state: Cloudflare.state() },
  Effect.gen(function* () {
    yield* Graph.gate(Company, { lock: "./Company.lock.json" })
    const worker = yield* CompanyWorker
    yield* Graph.UnitLayout("Units", { model: Company, worker })                    // refuses a newer layout
    yield* Graph.Materialisation("OpenCasesByRegion", { query: OpenCasesByRegion, target: ReadModels, runOn: worker })
    return { url: worker.url }
  }))
// $ alchemy deploy            $ alchemy dev   (workerd, local D1, R2 and Queues)
```

**The target API's one-liner stays, as sugar.** `GraphEventStore("company", { model, host, placement, api })` of
target-api §9 becomes a function that expands to the Worker above for `host: ObjectHost.cloudflare()`. It should
not be the only way in: a real deployment adds its own resources to the same Worker, as RouteLab's does.

**The same Worker with Postgres behind Hyperdrive** (C13) swaps one Layer:
`GraphCloudflare.hyperdrive(connection, { registry })` in place of `units(…)`, a wake queue in place of the
outbox, and the AWS drain's body in the queue handler.

### 3.5 Picture

```mermaid
flowchart LR
  subgraph core["graph-eventstore (no Alchemy import)"]
    M["Deployment.manifest(model)"]
    P["Ports: SqlClient, UnitStorage, Wake, Budget,\nSegmentArchive, BlobStore, Delivery,\nRateLimit, DigestKey, UnitHost, PlacementMap"]
  end
  subgraph plain["Without Alchemy"]
    C["layerConfig: Config + plain Layers"]
    CLI["graph-eventstore CLI:\nmigrate, backfill, storage migrate, access apply"]
  end
  subgraph al["graph-eventstore-alchemy"]
    L["Layers that declare resources\nand bindings (Aws, Cloudflare, Objects)"]
    R["Resources and Actions:\nStoreSchema, StorageClassLayout,\nMaterialisation, UnitLayout, AccessPolicies, gate"]
  end
  P --> C
  P --> L
  M --> CLI
  M --> R
  L --> S["alchemy.run.ts"]
  R --> S
```

The CLI and the resources call the same core functions (`Schema.apply`, `Materialiser.backfill`, `Mover.run`,
`Reconcile.apply`). The resource adds only the diff, the wait and the progress line.

---

## 4. Boundaries

### 4.1 What stays out of the core

- **No import of `alchemy` or `@alchemy.run/*`** in `graph-eventstore`, the store packages, `-api`, `-identity` or
  `-testing`. A CI check greps the built packages.
- **No resource names, ARNs or URLs in core options.** Core Layers take clients and values. Only the Alchemy
  package turns a resource into a client.
- **No platform event shapes.** `Wake.fromSqs`, `Wake.toBatchResponse` and the Cloudflare `Message` mapping live in
  the Alchemy package (or in tiny `graph-eventstore-aws` / `-cloudflare` helpers if someone wants them without
  Alchemy; not proposed now).
- **Deploy logic is a function before it is a resource.** Every resource in 3.2 is a thin wrapper over a core
  function that the CLI also calls. A user who rejects Alchemy loses nothing but the orchestration.
- **Alchemy's `Platform` port is not implemented** (it is aggregate-shaped; comparison §4.2 stands).

### 4.2 Keeping up with the beta

Release dates (npm, checked): beta.83 2026-10-12, .84 10-24, .85 11-02, .86 and .87 11-12, .88 12-03. Two of those
changed the Domain package's deployed layout (comparison §4.2).

| Risk | Guard |
|---|---|
| `alchemy` peers on `effect ~4.2.0` and platform packages pin `alchemy` exactly (npm, checked) | `graph-eventstore-alchemy` declares a peer range it has tested (`>=2.0.0-beta.88 <2.0.0-beta.N+1`), and the core's `effect` range moves to `^4.2.1` (T47's scope note already asks for this) |
| A binding or host signature changes | The package uses a short list of Alchemy symbols (section 6). One file, `internal/alchemy.ts`, re-exports them; a break is one file's diff |
| Behaviour changes silently | A weekly CI job installs `alchemy@latest`, type-checks, and runs `GraphTest.stack` in dev mode (no cloud account) |
| The library's own deployed layout changes | `Graph.StoreSchema` and `Graph.UnitLayout` carry the library's layout version, independent of Alchemy's; a deploy by an older library over a newer layout fails, as Alchemy's does |
| `ObjectHost` is young (absent at beta.84) | C17 stays behind C18 in priority; the neutral host is a second declaration, not the foundation |
| Alchemy 2.0 final renames things | Package major versions follow Alchemy's; the core is unaffected |

### 4.3 What RouteLab's stack could delete

Line counts are `wc -l` today. "Delete" means the generic part moves into the library's packages; RouteLab-specific
parts stay.

| File | Lines | What goes | What stays |
|---|---|---|---|
| `infra/stack/src/serverless/ProjectorWake.ts` | 57 | all of it: queue, dead-letter queue, `sendPolicy` (`GraphAws.wake`) | nothing |
| `infra/stack/src/serverless/projectors-drain.ts` | 282 | the two `pg(…)` environment maps (`:109-118`), the SQS and S3 policy statements (`:152-164`), the `EventSourceMapping` (`:182-193`), the scheduler role and group (`:196-222`), five schedules (`:239-272`), the `ProjectorSignals` bucket (`:104-107`) | memory and concurrency settings; tiles, exports and push wiring |
| `apps/event-sync-server/src/ProjectorWake.ts` | 174 | the debounce window, the INTERACTIVE rule, "never fails the append" (the core `Wake` port) | nothing |
| `apps/gql-api/src/write/projector-wake.ts` | 55 | the same logic, a second copy | nothing |
| `apps/event-sync-server/src/aws-runtime.ts` | 103 | the hand-`require`d SDK clients for SQS and Secrets Manager (`:13-37`): bindings supply both | nothing |
| `apps/projectors-drain/src/lambda.ts` | 181 | the invocation union (`:52-63`), the budget arithmetic (`:160-162`), the gated-schedule wrapper (`:108-158`) | which jobs exist |
| `apps/projectors-drain/src/signal.ts` | 109 | the append signal in S3: "gated" becomes a drain option backed by a row or a queue attribute | nothing |
| `infra/stack/src/serverless/backfill.ts` and its README runbook | 107 | the Fargate task a person runs by hand with three `aws ecs` commands (`:14-22`): `Graph.Materialisation` starts it, waits and reports | the task definition, if a replay must outlive a function's limit |
| `infra/stack/src/Database.ts` `sslEnv` and every `*_PG*` variable | part of 262 | the prefix convention and about 54 `Config` and `process.env` reads across the two Lambda apps | the database itself |
| `infra/stack/src/postgres/resources.ts`, `client.ts` | 501 + 189 | `Script` for the events DDL and the grants a store needs (`Graph.StoreSchema`) | `Login`, `Group`, `Database`: RouteLab's own roles |
| `infra/stack/src/Alarms.ts` | part of 520 | the per-freshness-class alarms on queue age, dead-letter depth and schedules, derived from the manifest | everything else |

Roughly 900 to 1,100 lines of stack and host glue, and the class of fault in summary point 5. Not touched: the
network, CloudFront and the dashboard, tiles, OTA, the CI runner, break-glass, the restore drill.

One caution from RouteLab's own notes: its backfill is not a Lambda "because a replay may take longer than 15
minutes" (`RL:infra/stack/src/serverless/backfill.ts:9`). `Graph.Materialisation` must therefore take a `runOn`
that can be a function (chained invocations with a checkpoint, which the drain's budget already supports) or a
task, and wait on either.

---

## 5. Amendments to existing todos

One line each: what the todo should also say so the Alchemy package can be built on it. "Manifest" means
`Deployment.manifest` (L02).

### Rebuild todos (T, E)

| Todo | Add |
|---|---|
| T02 | The self-contained `pnpm test` is also what `GraphTest.stack` runs under `Test.make({ dev: true })`: keep the Postgres start-up behind one Layer the Alchemy test can replace |
| T06 | Every owned object named per table means `Graph.StoreSchema` can host two stores in one database: expose the object list and the DDL hash as data for the manifest |
| T07 | The opt-in sync side table is a field of the manifest (`store.syncTable`), so the schema resource creates it only when asked |
| T08 | Add a test for the per-execution pool: a store built, used and closed inside one scope, twice, leaves no cached transaction state |
| T12 | The hub returns results per chain: document the mapping to a queue's partial-batch response for hosts that accept batches from a queue |
| T15 | The drain's report gets a stable schema (`Drain.Report`): it is what `Wake.toBatchResponse` and `Graph.Materialisation`'s progress line read |
| T28 | Capabilities appear as Layer requirements, so "this host cannot provide `Sequenced`" is a type error at the Worker, as an unsatisfied binding Layer is in Alchemy |
| T33 | The request context is built by host middleware: name the two adapters (Lambda function URL, Worker `fetch`) as the Alchemy package's |
| T39 | "Options instead of environment names" is the precondition for all of this: every option must be passable as a value, with `layerConfig` as a separate, optional reader; pool gauges become alarms in the manifest |
| T40 | State which pieces a function host must not use (leases, the lease session) so `GraphAws.postgres` can refuse them in types |
| T44, T45 | Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it |
| T46 | The testing package exports the conformance suite as a function of a store Layer, callable inside a Worker (C12) and from `GraphTest.conformance` |
| T47 | Publish `graph-eventstore-alchemy` with a tested peer range; set the core's `effect` range to `^4.2.1` (Alchemy beta.88 needs `~4.2.0`) |
| T48 | The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI) |
| T49 | An API report for the Alchemy package too: a beta bump that changes its surface is then visible in review |
| E02 | Record round trips per step through Hyperdrive and through RDS Proxy as well as a direct connection: batching matters most on the remote paths |
| E03 | Add the per-execution pool's failure (a URL that fails to resolve at connect) to the transient table, since `SQL.Postgres` resolves the URL on first statement |

### Cloudflare wave (C)

| Todo | Add |
|---|---|
| C01 | **Withdrawn** (declared scopes were rejected); the decision is recorded by P01; the layout version is `Graph.UnitLayout`'s |
| C02 | The SQL port's Node shim is also what `alchemy dev` needs when a unit runs outside workerd: one shim, two uses |
| C03 | Reach the SQL handle through `Cloudflare.DurableObjectState` (`storage.sql`), not through `ObjectState.storage`, whose type has no `sql` |
| C04 | The synchronous commit is required only on the SQL path; on the neutral path `ObjectStorage.transaction(effect)` is the commit |
| C06 | The unit store takes its layout version from the manifest and refuses to open a newer one |
| C07 | The outbox drains into a `FeedTransport`; the Queue binding is `Cloudflare.Queues.QueueSink`, the retry is a `Callbacks` job, not a hand-set alarm |
| C08 | Sockets come from `ObjectState.sockets` (`accept`, `all`, attachments), which is already host-neutral |
| C09 | Compare with `Alchemy.Callbacks` (`DurableObjectCallbacks` keeps jobs in storage and fires them from the alarm): adopt it on Alchemy hosts, keep the table for hosts without it |
| C10 | The SQLite projection target's tables are part of the unit layout version; a changed target DDL is a `Graph.Materialisation` replay per unit |
| C11 | The hub's route is mounted by `GraphCloudflare.serve` (one unit; no split) |
| C12 | Run it as `GraphTest.conformance` under `Test.make({ dev: true })`, which already boots workerd |
| C13 | Use `Cloudflare.Hyperdrive.Connect` and `SQL.PostgresLayer` (per-execution pool); the consumer is `consumeQueueMessages`; this is the AWS drain's body unchanged |
| C14 | One segment format with SC09, written through the `SegmentArchive` port bound to R2 |
| C15 | The bundle check also runs on the Alchemy package's runtime entries with `__ALCHEMY_RUNTIME__` defined, to prove no provider code is bundled |
| C16 | Keep the `wrangler` example as the "without Alchemy" path; the Alchemy half moved to L09 (which absorbed C18) |
| C17 | The adapter from `ObjectStorage` (Effects) to `ListenableKV` (synchronous) is a write-through mirror: loaded on activation, written in `storage.transaction`. Measure activation time, not only memory |
| C18 | Declare the class with `declareHostClass`; `providers()` registers `UnitLayout` and `Materialisation` with `ProviderLayer.dual`; replays report through `session.note` |
| C19 | Split into L05 (store and wake Layers) and L06 (drain and schedules); the source is the five RouteLab files of section 4.3 |
| C20 | **Withdrawn** with C01: there is no home rule (`dynamic-placement.md`) |

### Storage classes (SC00–SC11)

| Todo | Add |
|---|---|
| SC01 | One transaction per chain on a per-execution pool: state the pool size a hub function needs |
| SC02 | The contract note lists what a class contributes to the manifest: layout hash, indexes, window, retention, schedules |
| SC04 | The `storage` slot's declaration is serialisable, since the manifest carries it |
| SC05 | `LayoutMeta` is what `Graph.StorageClassLayout` reads back; expose `Layout.plan(from, to)` as a pure function |
| SC06 | `maintain` and the mover are core functions with a budget and a checkpoint, callable from a schedule and from a resource; partitions ahead is a manifest schedule |
| SC08 | `device.retain` pruning runs on the phone; on a unit it is a `Callbacks` job |
| SC09 | `SegmentArchive` Layers for R2 and S3 live in the Alchemy package; sealing is a manifest schedule; the bucket's lifecycle rule comes from `retain` |
| SC10 | "A missing index is a registration error" is also a `Graph.gate` check against the deployed layout |
| SC11 | Reduced to a measurement (lanes are not a library concept, `storage-classes.md` §4.11); no manifest change |

### Placement (P)

| Todo | Add |
|---|---|
| P04 | Signals are Effect metrics; list the ones that become alarms |
| P08 | Name the transport port (`FeedTransport`) with three bindings: Effect RPC, object stub, queue |
| P09 | The commit token crosses hosts in a response header the generated client reads; say so for the surfaces |
| P10 | The replica host's target is a `SqlClient` from any binding (D1, Hyperdrive, unit SQL) |
| P11 | `PlacementMap` bindings: Postgres table, one object, memory; the object's class is declared by the units Layer |
| P12 | A handover across a deploy: the layout version is checked before a family opens on new code |
| P14 | Ingest units' outbox to keepers is the queue sink of C07 |
| P15 | The Placer's host is a manifest schedule (or a cluster singleton); `dryRun` output is a stack Output |
| P16 | Bindings map one to one onto Alchemy: `ObjectHost` (neutral), `declareHostClass` (Cloudflare SQL), Postgres-logical, memory; jurisdiction and location hint are placement constraints fixed at first deploy |
| P17 | The hub URL a device uses is a stack Output written to a file the app build reads |
| P21 | The footprint lock is an input of `Graph.gate` |

### Registries, authorization, authentication (R, A, I)

| Todo | Add |
|---|---|
| R02 | The domain lint runs in `Graph.gate` as well as in CI |
| R06 | `Registry.merge` yields the fingerprint the manifest and every resource diff on: define it here (order-independent over modules) |
| A06 | The gate needs no resource; note that on object hosts it reads grants from the serving unit's replica |
| A07 | The declaration hash is in the manifest; the rebuild is `Graph.RelationIndex` |
| A10 | `Reconcile` exposes PLAN as data so `alchemy plan` can print it; modes OFF, SHADOW, ON are resource props |
| A15 | Audit and break-glass records are events; the alarm on a break-glass event is a manifest alarm |
| I03 | The port's Layers take values; the JWKS address arrives as an Output when the provider is in the same stack |
| I08 | The credential store's tables are created by `Graph.StoreSchema`; on object hosts the driver is the identity unit's storage (the driver the todo leaves out) |
| I09 | `Delivery` gets `layerSes` and `layerCloudflare` in the Alchemy package, `layerLog` in the core |
| I10 | The `Secret` guard also refuses a `Redacted` in the manifest |
| I14 | Mounting Yielded's routes beside the generated `Api` is done in `serve`; note the shared-transaction question for per-execution pools |
| I15 | `RateLimit` fails closed; the Cloudflare binding only offers 10 and 60 second periods, so it serves per-network limits and the SQL driver serves per-identifier limits |
| I16 | Session revocation reaches other units by feed; no resource |

### Verification and surfaces (V, U01–U03)

| Todo | Add |
|---|---|
| V03 | The store laws take a Layer, so they run against deployed substrates through `GraphTest.conformance` |
| V08 | `Verify.model` emits a machine-readable summary the gate reads |
| V09 | The rule lock's hash is a `Graph.gate` input; `UPDATE_VERIFY_LOCK` is refused when `ALCHEMY_PHASE` is set by CI |
| U01 | `Api` exposes a single `fetch` (Effect `HttpApp`) so one host mounts HTTP, RPC, MCP and sync |
| U02 | `openapi.json` is a stack Output; MCP is mounted at a path on the same host |
| U03 | `watch` over `ObjectState.sockets` on object hosts, Server-Sent Events on functions; the CLI reads the URL from the stack's outputs |

Count: 75 rows naming 76 existing todos (T44 and T45 share a row): 17 rows for T and E, 19 for C, 9 for storage
classes, 11 for placement, 13 for registries, authorization and authentication, 6 for verification and surfaces.

---

## 6. New todos (L: the Alchemy layer)

Same format as `docs/plans/2026-12-10-rebuild-todos.md`; its "For every todo" block applies. Order:
`L01 → L02 → L03 → L04`, then `L05 → L06 → L07 → L08` (AWS and Postgres, the path with a real user), then
`L09 → L10` (object hosts), `L11`–`L15` as their ports land, `L16`, `L17` last.

### L01. Decision note: ports and a manifest, never Alchemy in the core

- **Goal:** record the boundary of section 4.1 and the port list of 3.1 before any code.
- **Files:** new `docs/decisions/2026-12-deployment-boundary.md`.
- **In scope:** the port list with owner todo per port; the rule "every deploy step is a core function first";
  the three Layers per port (values, `Config`, resources); the lint that forbids Alchemy imports outside the
  Alchemy package.
- **Out of scope:** any API.
- **Depends on:** nothing; the owner's acceptance is DR-09.
- **Done when:** the note is merged and T39, T44 and T47 link to it.
- **Size:** S. **Risk:** low.

### L02. `Deployment.manifest(model)`

- **Goal:** pure data describing what a model needs deployed, with stable hashes.
- **Files:** new `src/Deployment.ts`, `src/test/Deployment.test.ts`; reads `DdlHash.ts`, `EventRegistry.ts`,
  `projector/Freshness.ts`, `projector/Catalog.ts`; later the storage-class `Layout` (SC03) and the access
  declaration hash (A07).
- **In scope:** registry fingerprint (order-independent); store DDL hash and layout version; wake classes and
  schedules from `.freshness()`; materialised projectors with version and target DDL hash; a `Schema` for the
  manifest so it serialises; `Deployment.diff(a, b)` naming what a deploy would do.
- **Out of scope:** classes, units and access until SC04, P16 and A07 exist (their fields are added by those
  todos); any provisioning.
- **Depends on:** T39 (options as values). Parallel with everything else.
- **Done when:** the library fixture's manifest is snapshot-tested; adding a projector, bumping a version and
  changing a column each change exactly one field; two module orders give one fingerprint.
- **Size:** M. **Risk:** low.

### L03. The `Wake` and `Budget` ports

- **Goal:** the append notification and the invocation budget as core ports, replacing RouteLab's two copies.
- **Files:** new `src/Wake.ts`, `src/Budget.ts`, tests; `GraphEventStoreClientPostgres.ts` (`onAppended`, near
  458 and 2927) takes `Wake.notify`; `projector/Drain.ts` reads `Budget` when no budget is passed.
- **In scope:** `Wake.Signal`; `Wake.fromSinks({ near, now, debounce, interactiveTags })` with the per-instance
  window and the trailing send; `Wake.layerNone`; `Wake.layerListen` (today's `NOTIFY`); "never fails the append"
  as a tested property; `Freshness.interactiveTags(model)`.
- **Out of scope:** any queue client.
- **Depends on:** T15, T39.
- **Done when:** RouteLab's `ProjectorWake.test.ts` cases pass against the port with an in-memory sink; a failing
  sink does not fail an append.
- **Size:** M. **Risk:** low.

### L04. Package skeleton, peer range and the canary

- **Goal:** `packages/graph-eventstore-alchemy` exists, builds, and tells us within a week when Alchemy breaks it.
- **Files:** the package; `internal/alchemy.ts` (the only file importing Alchemy: `Binding`, `Resource`, `Action`,
  `Provider`, `ProviderLayer`, `Stack`, `Output`, `ObjectHost`, `Callbacks`, `RuntimeContext`); a CI workflow.
- **In scope:** entries `.`, `./Cloudflare` (in 0.1: the Worker's Postgres Layer and `serve` only), `./Testing`;
  `./Aws` and `./Objects` arrive with their 0.3 todos; optional peers; the import lint on every other package; a
  weekly job on `alchemy@latest` running type-check and the dev-mode smoke; a `COMPATIBILITY.md` table of tested
  versions.
- **Out of scope:** any construct.
- **Depends on:** L01, T44a; the 4.2.1 upgrade merged. `alchemy` as a dev dependency is decided (DR-16).
- **Done when:** the canary is green on beta.88 and fails visibly when the pinned symbol list changes.
- **Size:** S. **Risk:** medium (the dependency itself).

### L05. AWS: the Postgres store and the wake as Layers

- **Goal:** `GraphAws.postgres(db, …)` and `GraphAws.wake(model)` as in section 3.2.
- **Files:** `packages/graph-eventstore-alchemy/src/Aws.ts`, `examples/aws/`. Pattern source:
  `RL:infra/stack/src/serverless/{ProjectorWake,sync-server}.ts`, `RL:apps/event-sync-server/src/aws-runtime.ts`.
- **In scope:** `RDS.Connect` by secret and by IAM token; `SQL.PostgresLayer`; `live: false`, `migrate: false`
  enforced in types; queues and dead-letter queues per wake class with stable logical ids; `QueueSink`.
- **Out of scope:** the drain (L06); schema (L07).
- **Split in the plan:** **L05a** (milestone 0.1, retargeted by round-2 decision 3: the Postgres store as a Layer
  in a Cloudflare Worker, over Hyperdrive or Neon's serverless driver per DR-19, `live: false`, `migrate: false`;
  done when under `alchemy dev` the Worker appends and queries through the Layer against a local Postgres and the
  Postgres contract tests pass through it) and **L05b** (milestone 0.3: the AWS half, `RDS.Connect`,
  `SQL.PostgresLayer` on a function, and the wake's queues and dead-letter queues per wake class, `QueueSink`;
  depends on L03).
- **Depends on:** L03, L04, T05–T08. **Takes over** the first half of C19.
- **Done when:** in `alchemy dev`, a function appends through the Layer and a message appears on the emulated
  queue; no environment variable is written by hand in the example.
- **Size:** M. **Risk:** medium.

### L06. AWS: the drain and its schedules

- **Goal:** `GraphAws.wakeQueues`, `GraphAws.schedules` and `Wake.fromSqs` / `toBatchResponse`.
- **Files:** `Aws.ts`; `examples/aws/Drain.ts`.
- **In scope:** the queue event source with a batching window; one schedule per manifest entry, with a
  construction-time failure on a missing or extra handler; the gate ("nothing appended since my last complete
  run") as a drain option stored in the target database; `Budget` from the Lambda context.
- **Out of scope:** push notifications, tiles, exports (RouteLab's).
- **Depends on:** L05, T15. **Takes over** the second half of C19.
- **Done when:** the example's projection is readable within its freshness requirement after an append, in the
  emulator and in an AWS account; an idle system sends the database no query.
- **Size:** M. **Risk:** medium.

### L07. `Graph.StoreSchema` and `Graph.gate`

- **Goal:** the store's DDL and the pre-deploy checks owned by the deploy.
- **Files:** `packages/graph-eventstore-alchemy/src/{StoreSchema,Gate}.ts`; core `src/Schema.ts` (`Schema.apply`,
  `Schema.read`) extracted from the Postgres store's migration (near `PG:402-447`).
- **In scope:** diff on DDL hash and layout; refuse a newer stored layout; the migration connection from the
  deploying machine and from inside the VPC; a local provider for dev; `Graph.gate` running registry evolution
  and lock checks.
- **Out of scope:** storage classes (L08).
- **Depends on:** L02, L04, T06.
- **Done when:** a second deploy with no change plans nothing; a deploy from an older library over a newer layout
  fails with both versions named.
- **Size:** M. **Risk:** medium.

### L08. `Graph.Materialisation` and `Graph.StorageClassLayout`

- **Goal:** a new or changed materialised query, and a class's layout, are in place before the deploy returns.
- **Files:** `Materialisation.ts`, `StorageClassLayout.ts`; core `Materialiser.backfill` (from
  `projector/Setup.ts`, `CatchUp.ts`) and the mover (SC06).
- **In scope:** one run per query generation, started idempotently, living on the platform; `runOn` a function
  (chained, checkpointed) or a task; progress notes; a timeout that fails the deploy and leaves the run going;
  version bump replays; removing the query drops its tables.
- **Out of scope:** per-unit replays on object hosts (L09).
- **Depends on:** L06, L07; `StorageClassLayout` on SC05 and SC06.
- **Done when:** adding a projector to the example and deploying fills it from 100,000 events with progress
  printed; interrupting and re-running the deploy waits on the same run.
- **Size:** L. **Risk:** medium.

### L09. Cloudflare: units, layout, serve

- **Goal:** `GraphCloudflare.units`, `outbox`, `replica`, `serve`, and `Graph.UnitLayout`.
- **Files:** `Cloudflare.ts`, `UnitLayout.ts`; `examples/cloudflare/`.
- **In scope:** the class through `declareHostClass` with SQL storage; jurisdiction and location hint; the feed
  queue as source and sink; D1 as a replica target; layout refusal and lazy upgrade.
- **Out of scope:** Rivet and Effect Cluster (L10).
- **Depends on:** C06 and C08 (one unit, milestone 0.3; P16's port later for several), L04. **Absorbs C18.**
- **Done when:** section 3.4's two files deploy in `alchemy dev` and to an account.
- **Size:** L. **Risk:** high (rests on wave 6 and placement).

### L10. Host-neutral units on `ObjectHost`

- **Goal:** the same unit on Rivet, Effect Cluster and Alchemy's memory host.
- **Files:** `Objects.ts`, `ObjectStorageMirror.ts`.
- **In scope:** the write-through mirror of finding 6a with its commit rule; activation cost measured at 1,000,
  10,000 and 50,000 events; `Callbacks` for timers.
- **Out of scope:** SQL storage.
- **Depends on:** T31, L09's unit code, P16. **Absorbs C17** (its write-through mirror and activation measurements).
  Milestone: later, with placement.
- **Done when:** the conformance suite passes on Alchemy's memory host; the measurements are recorded with a
  recommended ceiling per unit.
- **Size:** L. **Risk:** medium.

### L11. Archive and blob Layers

- **Goal:** `SegmentArchive` and `BlobStore` over R2 and S3.
- **Files:** `Aws.ts`, `Cloudflare.ts`; the ports' conformance suites in the testing package.
- **In scope:** idempotent put keyed by digest; presigned upload and download; lifecycle from `retain`.
- **Depends on:** SC09 for the archive port; BL07 and L04 for `BlobStore`. **Absorbs BL14** (the `blobs` option of
  `GraphEventStore`, presign bindings, lifecycle and CORS properties). Milestone: later, with storage classes and
  blobs.
- **Done when:** export, wipe and import through each binding yields the same ids.
- **Size:** M. **Risk:** low.

### L12. Identity Layers

- **Goal:** `Delivery`, `RateLimit` and `DigestKey` bound to platform resources.
- **Files:** `Aws.ts` (SES, Secrets Manager), `Cloudflare.ts` (Email, rate-limit binding, Secrets Store).
- **In scope:** the secret generated by the stack and never output; sender-domain records; the rate-limit split
  of the I15 amendment.
- **Depends on:** I08, I09, I15.
- **Done when:** the example signs in by emailed code in dev mode (the code read from the log Layer) and in an
  account.
- **Size:** M. **Risk:** medium (security-relevant wiring; reviewed with I15).

### L13. `serve`: one `fetch` for HTTP, RPC, MCP and sync

- **Goal:** the generated surfaces mounted on a Worker or a Lambda function with one call.
- **Files:** `Aws.ts`, `Cloudflare.ts`; uses U01–U03.
- **In scope:** request context from each host; the commit-token header; in-account typed clients over a service
  binding or function invoke.
- **Depends on:** U01, U02, T33.
- **Done when (0.1):** under `alchemy dev`, the generated HTTP client and an MCP client (`effect`'s `McpClient`)
  reach the same Worker and run the same command and query. The CLI (U03) and a device (sync) join in 0.2; the
  Lambda host in 0.3.
- **Size:** M. **Risk:** low.

### DEP01. The 0.1 deploy: one Worker over Neon, deployed once, smoke-tested, destroyed (review round 2)

- **Goal:** prove the 0.1 path end to end on real infrastructure, once (owner, round-2 decision 3).
- **Files:** `examples/company/alchemy.run.ts` (section 3.4's 0.1 stack), `examples/company/smoke.test.ts`, a
  `workflow_dispatch` CI workflow `deploy-smoke.yml`.
- **In scope:** first, **decide the Workers ↔ Postgres driver** (DR-19: Hyperdrive or Neon's serverless driver),
  recording round trips per command for both against a Neon branch; then `alchemy deploy` from CI with the
  owner's Cloudflare and Neon credentials from GitHub secrets (DR-18, owner action OA-4); the smoke test runs a
  command and a query through the generated HTTP client and through an MCP client; `alchemy destroy` in the same
  workflow, always, even on failure.
- **Out of scope:** AWS (L05b, L06); units; materialisation; a standing environment.
- **Depends on:** L05a, L07, L13; DR-18, DR-19; OA-4.
- **Done when:** the workflow's log, linked from the PR, shows deploy, both smoke paths green, and destroy; the
  accounts hold nothing afterwards.
- **Size:** M. **Risk:** medium (first real deploy; credentials).

### L14. `GraphTest`: conformance and stacks under the test harness

- **Goal:** the library's suites run against deployed substrates with one helper.
- **Files:** `Testing.ts`.
- **In scope:** `GraphTest.conformance(storeLayer)` inside a Worker and against the emulator's Postgres;
  `GraphTest.stack(Stack)` deploying in dev mode and tearing down.
- **Depends on:** T46, L05, L09; C12 for workerd.
- **Done when:** CI runs the conformance suite on Durable Object SQLite and on emulated Postgres with no cloud
  account.
- **Size:** M. **Risk:** low.

### L15. Alarms and telemetry from the manifest

- **Goal:** every freshness class has its alarm, and every host exports metrics, without hand-written resources.
- **Files:** `Aws.ts` (CloudWatch alarms on queue age, dead-letter depth, schedule failures), `Cloudflare.ts`.
- **Depends on:** L06, T39.
- **Done when:** stopping the drain in the example raises the NEAR alarm within its requirement.
- **Size:** S. **Risk:** low.

### L16. `graph-eventstore` CLI for the path without Alchemy

- **Goal:** `migrate`, `backfill`, `storage migrate`, `access apply`, `manifest` as commands over the same core
  functions, with `Config` Layers.
- **Files:** a `bin` in the Postgres package (or a small CLI package); the guide's `Config` table.
- **Depends on:** L02, L07, L08's core halves.
- **Done when:** the example deploys to a plain Postgres with four commands and no Alchemy installed.
- **Size:** M. **Risk:** low.

### L17. RouteLab migration note (merged into RL03, checkpoint F)

- **Review round 1:** the migration has its own plan (`../plans/routelab-migration.md`); this list is checkpoint F
  there.
- **Goal:** the list of section 4.3 as an ordered plan in RouteLab's repository.
- **Files:** a note in RouteLab `docs/plans/` (written there, by its owner's thread).
- **Depends on:** L05–L08 published.
- **Done when:** the note names each file, what replaces it and the order that keeps production up.
- **Size:** S. **Risk:** low.

---

## 7. Not verified

- **Nothing was run.** Every code block in section 3 is a sketch in the target API's style; no name in
  `graph-eventstore-alchemy` exists.
- **Option names** on `AWS.RDS.Aurora`, `AWS.Lambda.Function` (`timeout`, `reservedConcurrency`, `functionUrl`) and
  `Cloudflare.D1.Database` are written from manual examples, not checked against their props types (†).
- **`AWS.SES.SendEmail`, `SecretsManager.GetSecretValue`, `S3.PresignPutObject`, `R2.PresignPutObject`,
  `S3.consumeBucketEvents`, `Cloudflare.SecretsStore.ReadSecret`**: the files exist at the tag; their signatures
  were not read.
- **Rivet and Effect Cluster `ObjectHost`**: files exist; not read. Whether their storage is transactional in the
  way `ObjectStorage.transaction` promises was not checked.
- **How a third-party provider reaches the in-VPC migration runner** that `RDS/MigrationConnection.ts` mentions
  was not traced. If it is not exposed, `Graph.StoreSchema` needs its own small function in the VPC.
- **A third-party `Provider.collection`** registered beside the platform's works for `@alchemy.run/domain`; that
  it works from outside Alchemy's own repository is assumed from RouteLab's `RouteLab.Postgres.*` resources
  (`RL:infra/stack/src/postgres/resources.ts:73-146`), which do exactly this at beta.85.
- **Cloudflare platform limits** (rate-limit periods aside, which are in the source) keep `cloudflare.md`'s caveat.
- **The line counts in 4.3** are whole-file counts; the share that is generic is an estimate from reading the
  files, not a diff.
- **The blob-storage study** has landed (`blob-storage.md`); section 2.6's blob row follows its names, and L11 holds its Layers.
