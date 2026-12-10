> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-01-projector-runtime-substrate-decision.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Runtime Substrate — Decision & Trajectory

**Date:** 2026-08-01
**Status:** done — current state matches: in-process runner, no Effect Cluster needed yet
**Companions:**
- `2026-08-01-projector-execution-models-exploration.md` — *when* to run (scheduled pull vs. subscription)
- `2026-08-01-reactive-rematerialization-projector-design.md` — *how* to structure the projector (component model)
- This doc — *where* to run it (the compute substrate) and the adoption trajectory.

## Decision

**Near-term:** keep projectors **in-process** (the current `projectors-runner`),
and scale out — when needed — onto **Effect Cluster across multiple processes**.
**Serverless (AWS ECS Fargate or Cloudflare Workflows) is a documented long-term
possibility, NOT a near-term direction.** This doc records the full analysis so
the long-term options are preserved with their trade-offs, but the active path is
in-process → Effect Cluster.

Rationale for the boundary: the projectors are Postgres-resident and the team is
Effect-native. In-process and Effect Cluster both keep compute **next to the
data** (no edge/data-gravity hop) and stay in **one language/runtime**. Serverless
buys elasticity and managed durability we do not yet need, at the cost of a second
runtime and a data-locality seam.

## The trajectory (three rungs)

### Rung 1 — In-process (today)
All projectors run as fibers in `projectors-runner`, next to Postgres, with a
persistent `LISTEN/NOTIFY` catch-up-then-live subscription per projector and a
per-projector checkpoint (`projection_checkpoints`). Works today.

Even within this rung, the **execution-model** and **structure** improvements from
the companion docs apply without changing substrate:
- Analytics projectors can move to the **scheduled-pull** execution model
  (`Schedule.spaced` + `queryStream` from checkpoint + `commitCheckpoint`) —
  already supported by existing primitives; releases the always-on connections
  those batch jobs hold for work that runs minutes per hour.
- They can adopt the **reactive-re-materialization component model** (trigger /
  subscribed events / dirty-scope→lineage-filter fan-out / per-scope handler /
  all-or-nothing checkpoint + optional aggregate barrier).

Neither requires leaving in-process. Rung 1 is where the near-term wins are.

### Rung 2 — Effect Cluster, multiple processes (near-term scale-out)
When one process is no longer enough (projector count, event throughput, or CPU
for analytics re-fits), distribute across processes with **Effect Cluster**.

What Cluster provides (from current understanding — **verify specifics against
current `@effect/cluster` docs before adopting**, the API is evolving):
- **Sharded stateful entities** across runner processes, with a **shard manager**
  as the coordination point and a **SQL-backed storage layer** for shard
  assignments / entity state / message storage (recent versions ship SQL
  migrations and `availableShardGroups` config). It **can reuse the existing
  Postgres**, so no new datastore class is mandated.
- A **workflow engine** implementation (`ClusterWorkflowEngine`) built on entities,
  if/when durable multi-step workflows are wanted.

Why Cluster is the right *next* rung (not serverless):
- **Keeps compute next to Postgres** — same data-locality as in-process; no edge
  hop, no Hyperdrive, none of the PgBouncer/`LISTEN` caveats (CLAUDE.md #8).
- **One codebase, one runtime** — still Effect, still Node processes; scale-out is
  a deployment/topology change, not a rewrite.
- **Natural fit for the projector taxonomy** — latency-sensitive projectors and
  analytics jobs can be different entity types / shard groups in the same cluster.
- **Operational footprint is a real cost**: a shard manager to run, SQL-backed
  cluster state to operate, runner registration/health. Heavier than a single
  process — adopt when the scale genuinely demands it, not before.

### Rung 3 — Serverless (LONG-TERM POSSIBILITY ONLY)
Documented for completeness; **not a near-term direction.** Two candidate targets,
each analyzed below. Both are attractive for the **analytics tier specifically**
(batch, staleness-tolerant, idempotent) and inappropriate for the read-your-writes
/ operational tiers (which want warm, low-latency, Postgres-adjacent compute).

## The projector taxonomy (why one substrate never fits all)

| Category | Latency need | Staleness | Right substrate |
|---|---|---|---|
| Read-your-writes | ~ms | none | in-process / Cluster (warm, next to DB) |
| Operational freshness | seconds | low | in-process / Cluster |
| Analytics (Headway, OD) | minutes–hours | high | in-process pull now; **serverless-eligible** later |

The through-line of all three companion docs: **match the substrate to the SLA.**
Only the analytics tier is ever a serverless candidate.

## Long-term serverless options (analysis, not a plan)

### The durability insight that underpins all of it
For an **idempotent, checkpoint-cursored, whole-run-retry** job, the persisted
checkpoint + the event log *are* the durability: a crash simply doesn't advance
the checkpoint, and the next trigger re-derives the same work. This means heavy
durable-execution machinery (`@effect/workflow`, step-replay) is **optional** for
this workload — the checkpoint alone suffices. This is what makes the analytics
tier portable across substrates.

### Option 3a — AWS ECS Fargate Task (best-fit serverless for THIS workload)
An `ECS.Task` runs an Effect program **to completion, then exits** — exactly a
scheduled-pull job. Key advantages for a Postgres-backed compute-heavy ETL:
- **No compute ceiling** — declare `cpu`/`memory` directly (GBs); large-route IPF
  runs natively (unlike the 128 MB Worker wall).
- **DB co-location** — runs in the same VPC as RDS/Aurora; a normal fat pool, no
  edge hop.
- **Native cron** via `ECS.every` (EventBridge) → the trigger, no in-process daemon.
- **Fargate = no servers**; `FARGATE_SPOT` for cheap batch.
- **The Task + checkpoint IS the durable-execution engine** in minimal form — no
  Workflow, no adapter, no Cluster needed. The purest expression of "log is the
  durable state; job is stateless between ticks."
- Trade-offs: no free *intra-run* multi-step resume (whole run re-executes
  idempotently on crash — fine for short re-fits); seconds of cold-start (fine for
  batch); AWS ops surface (VPC/IAM), tamed but not erased by Alchemy.

### Option 3b — Cloudflare Workflows + Containers (edge / multi-tenant option)
Durable execution on Workers + Durable Objects: retry, persisted state, steps that
sleep up to 365 days; 2026 ceilings of 50k concurrent instances. But:
- **128 MB / ~15-min-step compute wall** — heavy IPF cannot run in a Workflow step;
  it must bind to a **Cloudflare Container** (a real OS process) for the T. So
  "on Cloudflare" = **Workflow orchestrates, Container computes**.
- **Data gravity fights it** — Postgres access is edge→**Hyperdrive**→DB, a hop the
  in-process/ECS paths avoid.
- Most compelling if the web tier is already on Cloudflare or **edge multi-tenancy
  at large scale** (many cities) becomes the driver.

### Option 3c — Effect Workflow → CloudflareWorkflowEngine adapter (speculative)
`@effect/workflow`'s `WorkflowEngine` is a `Context.Tag` that **decouples workflow
logic from its execution backend** — a deliberate seam. Cloudflare's step API maps
nearly 1:1 onto the backend contract:

| WorkflowEngine needs | Cloudflare provides |
|---|---|
| `activityExecute` (at-most-once, persist result, dedup by executionId+attempt) | `step.do(name, fn)` (replay, cached results) |
| `DurableClock` / `scheduleClock` (persisted sleep) | `step.sleep()` (≤365 days) |
| `DurableDeferred` (suspend on external signal) | `step.waitForEvent()` |
| `execute` (dedup by executionId) | `workflow.create({ id })` |
| `poll` | `instance.status()` |

So one could write `@effect/workflow-cloudflare` — write durable workflows once in
Effect, run on **Cluster** (self-hosted) *or* **Cloudflare** (edge) by swapping the
engine layer. Caveats that keep it a spike, not a plan:
- `@effect/workflow` is **WIP** — the interface is moving; an adapter chases a
  moving target. Pin the current `WorkflowEngine` signature before building.
- **Determinism mapping** (every Effect `Activity` ↔ exactly one stably-named
  `step.do`, pure body between steps) is the hard 20% that decides robustness.
- The **compute wall still applies** — the adapter enables orchestration; heavy T
  still needs a Container.
- Relevant only *if/when* a step becomes expensive **and non-idempotent** (external
  side effects mid-pipeline) — the case where the checkpoint alone is insufficient
  and real step-durability earns its cost. Not today.

## Alchemy (Effect-native IaC) — cross-cutting note
[Alchemy](https://alchemy.run) models infrastructure as Effect programs (typed,
scoped bindings; errors in the Effect type system; `alchemy deploy`). It supports
Cloudflare (Workers, Workflows, Containers, Hyperdrive) **and** AWS (ECS Task/
Service via Fargate, `ECS.every` cron, RDS). If/when Rung 3 is pursued, Alchemy is
the natural deployment layer — it makes both the ECS and Cloudflare paths one typed
Effect codebase. Worth evaluating as IaC **independently** of the substrate
question. Not adopted now.

## Decision matrix (this workload's axes)

| Axis | In-process | Effect Cluster | ECS Fargate | CF Workflow+Container |
|---|---|---|---|---|
| Compute ceiling | none | none | none (sized) | **128 MB step → Container** |
| DB locality | **co-located** | **co-located** | **same VPC** | edge → Hyperdrive |
| Durability for analytics | checkpoint | checkpoint | checkpoint | checkpoint or Workflow steps |
| Trigger | in-proc `Schedule` | in-proc `Schedule` | EventBridge cron | CF cron |
| Multi-tenant scale | low | **good (sharded)** | medium | **high** |
| Ops surface | lowest | medium (shard mgr + SQL) | medium (VPC/IAM) | medium (edge + Hyperdrive) |
| Runtime count | 1 | 1 (Effect/Node) | 2 (adds container) | 2 (adds edge) |
| **Near-term choice** | **✅ now** | **✅ scale-out** | later | later |

## Recommendation & next steps

1. **Now:** stay in-process. Land the execution-model + component-model
   improvements (companion docs) — they are substrate-independent wins.
2. **When scale demands:** move to **Effect Cluster** (multi-process), reusing
   Postgres; verify current Cluster setup/ops against `@effect/cluster` docs first.
3. **Keep serverless (ECS / Cloudflare / the adapter) as documented long-term
   options** for the analytics tier only, revisited if elasticity, cost, or
   large-scale multi-tenancy becomes the driver. ECS Fargate is the strongest of
   the three for a Postgres-backed compute-heavy ETL; the Cloudflare adapter is the
   most *interesting* but depends on `@effect/workflow` stabilizing.

## Addendum 2026-10-04 — workers beside projections, wake-ups, shared reads

Threads from the admin-areas work
([2026-10-04-geo-loader-project-areas.md](2026-10-04-geo-loader-project-areas.md)).
Directions, not commitments. Code facts were checked against `@effect/cluster`
0.56.4, the version in this repo.

### Heavy workers are reconcilers, isolated by process

**The case:** the geo-loader (DuckDB reads of Overture: 10–70 s, 1–3 GiB) runs from
a monthly CronWorkflow. Monthly matches the *source* (Overture releases) but not the
*need*: a new project city, or terminals mapped outside the loaded box, should get
polygons within minutes.

**The direction:** a reconciliation loop.
- **Desired state:** every `admin_areas.project_regions` box is covered by the current
  Overture release.
- **Each pass:** diff against a record of the loaded boxes and load only what's missing.
- **Daily:** check for a new release; when one appears, reload all boxes.

It reacts to **state, not events**: `project_regions` already turns events into "where
the data is", so a second interpretation of the same events isn't needed. It also
self-heals, because a failed load is still missing on the next pass.

**Not inside projectors-runner as it is today:** a memory spike or an OOM kill
would take every projection down with it. Near term, the loader runs in its own
Deployment as an environment-independent Effect module.

**On Effect Cluster (Rung 2),** the same module becomes a **singleton in its own shard
group** (`ClusterSchema.ShardGroup`, an annotation that defaults to `"default"`):
- the same image is deployed twice;
- `projectors` runners host the projection groups;
- `geo` runners host only `geo`, with the memory limit DuckDB needs.

**Isolation is a deployment decision, not a property of shards.** If every runner
hosts every group, the loader is back in the projections' process.

### Wake-ups are signals, never persisted

A single notifier (one `LISTEN` per cluster or per pod) tells projectors that "the
head moved to N, tags {…}". Each projector then **reads from its own checkpoint**. So
projectors at very different positions can start together: the signal only wakes them.

**Cost:** `ClusterSchema.Persisted` defaults to `false`. A non-persisted message goes
`sendLocal` (same process) or runner to runner over the transport, and **never
touches `MessageStorage`**.
- A lost wake-up is harmless: projectors pull from their checkpoints, with a slow
  safety-net poll that also covers the deferred live-tail missed-NOTIFY bug.
- The only Postgres traffic Cluster adds is runner registration and shard locks
  (`RunnerStorage`), which is periodic, not per event.

**Rule:** persist commands whose loss loses work (a long load as a durable workflow).
Never persist signals whose loss means "check again". Never copy events into
mailboxes: the event store is already the durable log.

### Shared reads: head reader plus catch-up cursors

The waste isn't `LISTEN`, it's reads. N projectors read overlapping ranges of
`events` while catching up, and at the head N queries fetch the same new batch.

**The general solution is cohort cursors**, a known technique (shared or cooperative
scans):
- projectors whose checkpoints drift less than a window share one cursor, reading the
  union of their tags from the lowest member's position;
- members filter in memory, each with a bounded queue;
- a slow member detaches onto its own cursor;
- cursors merge when their drift falls below the window.

**Build only two tiers:**
- **Head reader:** one shared tail cursor, woken by the notifier. It reads each new
  batch once and fans it out in memory to every projector at the head. This removes
  N−1 reads per batch in steady state, which is most of the win.
- **Catch-up cursors:** a lagging projector reads alone until `checkpoint == head`,
  then joins the head reader. That equality is the drift measure, simplified.

Generalise to cohorts only if mass rebuilds become common, the one case where many
projectors are far behind together. This is in-process work in projectors-runner and
needs no Cluster. With Cluster it becomes one head reader per runner pod.

**Scope:** the remaining imperative projectors only. pg_trickle projections run
inside Postgres and never use this path, and the geo reconciler watches state, not
events.
