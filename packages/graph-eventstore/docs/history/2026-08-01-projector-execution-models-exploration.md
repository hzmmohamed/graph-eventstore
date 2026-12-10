> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-01-projector-execution-models-exploration.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Execution Models — Architecture Exploration

**Date:** 2026-08-01
**Status:** superseded by [2026-08-31-merge-pgtrickle-into-projectors-runner-design.md](2026-08-31-merge-pgtrickle-into-projectors-runner-design.md) — scheduled-pull/dirty-tracking later removed by pg_trickle rewrite
**Author's framing:** the current subscription-based projector works; this asks whether *analytics* projectors specifically would be better as scheduled, checkpoint-driven pull jobs (optionally on Effect Workflow).

## TL;DR

Projectors are not one thing. They fall into categories with genuinely
different SLAs, but the runner applies **one execution mechanism** (a persistent
`LISTEN/NOTIFY` catch-up-then-live subscription) to all of them. That mechanism
is right for the latency-sensitive tiers and **over-provisioned and awkward for
the analytics tier**, which is already a batch job wearing a subscription's
clothes.

The proposal: **split the *trigger*, not the transform.** Keep push-subscriptions
for latency-sensitive projectors; run analytics projectors as **scheduled
pull jobs** that read their checkpoint, fetch events since it, transform, and
persist the new checkpoint — the same checkpoint discipline they use today, driven
by a scheduler instead of a live subscription.

**The key finding of this exploration:** every primitive this needs *already
exists* in the event store. This is a re-composition of existing parts, not new
infrastructure.

## 1. Projectors are not one category

Over RouteLab's development, projectors have sorted into (at least) three kinds
with different service levels:

| Category | Example | Latency need | Staleness tolerance |
|---|---|---|---|
| **Read-your-writes** | user-interaction projections | ~ms (feels synchronous) | none — must reflect the just-written event |
| **Operational freshness** | surveys list for field monitoring | seconds | low — "up to date soon" |
| **Analytics** | Headway / OD analytics | minutes–hours | high — batch-consistent is fine |

Today all three run on the same substrate: a per-projector persistent
subscription (`store.subscribe`) that does a two-phase **catch-up (`queryStream`
from checkpoint) → live (`LISTEN/NOTIFY` + batched refetch)** stream
(`GraphEventStoreClientPostgres.ts:1498-1643`), with the handler consuming a
single unified stream.

## 2. The ELT/ETL lens

An event-sourced projector is **incremental streaming ELT from an event log**.
Event sourcing gives incrementality for free: the log's monotonic
`sequence_number` tells you exactly what changed, so there is no high-water-mark
diffing that a warehouse ELT must do. (As the domain lead observed: all large
warehouses do incremental transformation wherever the domain allows — event
sourcing just makes "wherever" = "always".)

Analytics projectors are **hybrids** across the transform-placement spectrum:

| Stage | ELT/ETL | Where the transform runs |
|---|---|---|
| Local replication (`local_*`, `transit_patterns`) | **EL** | ~verbatim copy of the event slice into local tables |
| Stop matching, percentile calibration | **ELT** | in Postgres/PostGIS over landed tables (set-based) |
| IPF / distribution fitting | **ETL** | in the app (pure `math.ts`) — no good SQL form |

This split is correct: set-based spatial work belongs in the DB (ELT);
iterative matrix/statistical work belongs in the app (ETL). Naming it also tells
you **where future work goes**: a new spatial metric → ELT (SQL view); a new
model → ETL (math module); regime classification (a percentile) → ELT (a cheap
`PERCENTILE_CONT` view, not app code).

## 3. The mismatch

The analytics projectors are **already batch jobs**. Headway/OD both do
`Stream.groupedWithin(1000, Duration.minutes(5))`, collect a dirty-set of routes,
and re-fit on the tick. For them the live subscription is nearly **vestigial** —
it exists only to (a) learn which routes are dirty and (b) advance a checkpoint.
All the value happens on a 5-minute timer over a set.

Costs of running a batch job as a permanent subscription:

- **Always-on connections for intermittent work.** Each projector holds ~3
  event-store connections *for its whole lifetime* (producer + gap-filler +
  handler; `index.ts:770-795`, default pool 50 = 16×3+headroom). An analytics
  projector that computes for ~5 min/hour holds those connections the other 55.
  This is the pool-exhaustion footgun CLAUDE.md gotcha #7 warns about.
- **Impedance mismatch.** The pipeline is a multi-stage DAG (match → per-trip
  IPF → aggregate) expressed as a monolithic `mapEffect` over a stream, instead
  of as stages.
- **Precedent already exists the other way.** The runner *already* schedules
  periodic jobs: the abandoned-survey detector is
  `Effect.repeat(…, Schedule.spaced("5 minutes"))`
  (`OnboardSurveyProjector.ts:1852-1897`), and memory diagnostics run on a 60s
  `Schedule.spaced` (`index.ts:984-993`). "Analytics as a scheduled job" is not a
  foreign pattern here — it is just not yet a first-class projector category.

## 4. Proposal — split the trigger, not the transform

Two execution profiles behind (ideally) one projector-authoring API:

1. **Subscription profile** (unchanged): read-your-writes + operational tiers.
   Warmth is the feature; keep `LISTEN/NOTIFY` push.
2. **Scheduled-pull profile** (new): analytics tier. On a schedule
   (`Schedule.spaced`), the job:
   1. reads its checkpoint,
   2. pulls events since it,
   3. runs the transform (same handler logic),
   4. persists the new checkpoint,
   5. releases its resources until the next tick.

Only the **trigger** differs (scheduler vs. LISTEN/NOTIFY). The transform, the
tables, the checkpoint semantics are identical.

## 5. Why correctness is preserved (the crux)

The scheduled-pull job needs **no dirty-set queue and no new failure mode**. The
event log's monotonic sequence + a persisted checkpoint already give the
guarantees:

- **At-least-once + resumable:** if the job crashes mid-run, the checkpoint
  simply hasn't advanced; the next tick re-reads the same events. The checkpoint
  *is* the durable "what's unprocessed" marker — the log is the queue.
- **Effectively-once:** handlers already upsert (`ON CONFLICT DO …`) and
  `commitCheckpoint` uses `GREATEST(...)`, so re-processing a range is idempotent.

This is exactly the projection discipline used today; the live subscription was
never load-bearing for *correctness* — only for *latency*, which analytics does
not need. (This corrects an earlier over-engineered worry about a separate
dirty-set that could be "lost on crash": there is no separate dirty-set.)

## 6. Feasibility — the primitives already exist

Verified in `packages/graph-eventstore`:

- **Pull-by-sequence:** `queryStream(filters, maxSeq?, fromSeq?)`
  (`GraphEventStoreClient.ts:348`; SQL at `GraphEventStoreClientPostgres.ts:646`)
  is a **standalone one-shot** `WHERE sequence_number >= fromSeq ORDER BY
  sequence_number` — **not coupled to LISTEN/NOTIFY**. This is literally
  "give me events since checkpoint X".
- **Checkpoint read:** `SELECT last_sequence_number FROM projection_checkpoints
  WHERE projection_id = ?` (`RelationalProjector.ts:655`).
- **Checkpoint write:** `commitCheckpoint(event)` =
  `INSERT … ON CONFLICT … GREATEST()` (`RelationalProjector.ts:1747`) —
  **standalone, idempotent, not tied to the subscription**.
- **Handler reuse:** `subscribe` is *itself built as* catch-up (`queryStream`)
  **then** live (`GraphEventStoreClientPostgres.ts:1498-1643`). A pull job reuses
  the catch-up path and simply omits the live phase. **No handler refactor.**

So the scheduled-pull profile is a **re-composition of existing primitives**:
`getCheckpoint → queryStream(from checkpoint) → run handler → commitCheckpoint`,
wrapped in `Effect.repeat(…, Schedule.spaced(…))`. No new event-store surface.

## 7. What Effect Workflow adds *on top* (optional layer)

The pull model above needs only `Schedule` + `Effect.repeat` (already used in the
runner). **Effect Workflow is an optional enhancement**, not a requirement — and
it is already a dependency in three sibling apps (`observer-write-api`,
`event-sync-server`, `legacy-import-tool`), though not in projectors-runner.

What it would add for the analytics tier specifically:

- **Durable, step-checkpointed execution.** A re-fit is match → IPF → aggregate.
  Workflow resumes from the last completed *step* on failure; today a crashed
  batch re-runs from the top. For expensive multi-stage analytics, step-level
  durability beats event-level checkpoint.
- **Explicit stages = explicit ELT/ETL boundaries**, each independently
  retryable, instead of a monolithic `mapEffect`.
- **First-class scheduling/concurrency/backpressure:** "every 5 min, max N
  concurrent, skip if prior run still going" is native to a job runner and
  awkward in a stream.
- **Resource-scoped connections:** acquire while running, release when idle —
  dissolving the always-on-connection cost for intermittent work.

## 8. Risks & open questions

- **Latency floor for the pull tier.** Scheduled pull adds up to one interval of
  staleness. Fine for analytics by definition; the risk is *miscategorizing* a
  projector (putting an operational one on the pull profile). The taxonomy must
  be explicit per projector.
- **Where does "dirty scope" live for partial re-fits?** Today the batch derives
  dirty routes from the events in the tick. A pull job over "events since
  checkpoint" gets the same information (the fetched events name the changed
  routes) — but re-fit granularity logic must move with it. Low risk, needs care.
- **Two profiles, one API.** Best outcome is a single projector-authoring API
  with a per-projector `executionProfile: "subscription" | "scheduled"` toggle,
  so handlers stay identical. Worst outcome is two divergent codebases. The
  handler-reuse finding (§6) suggests the good outcome is reachable.
- **Scheduling substrate choice.** In-process `Schedule.spaced` (like the
  existing abandoned-survey job) vs. `@effect/workflow` vs. an external cron.
  In-process is the cheapest first step and matches current precedent; Workflow
  is the richer option if step-durability is wanted.
- **Observability.** Subscriptions expose backlog size continuously; a pull job's
  "lag" = `max(sequence) − checkpoint` at tick time. Equivalent, but different
  metric plumbing.

## 9. Recommendation

Treat this as a **narrow spike, not a platform migration**:

1. Add a per-projector **execution-profile** concept and implement the
   **scheduled-pull profile** by composing the existing primitives (§6).
2. **Port one analytics projector** (Headway or OD) to the pull profile behind
   the same handler, and compare against the streaming version on: connection
   footprint, staleness, code clarity, failure/restart behavior.
3. Decide on `@effect/workflow` (§7) *after* the spike, based on whether
   step-level durability earns its complexity — the pull model works without it.

Keep read-your-writes and operational projectors on subscriptions throughout.
The thesis is not "workflows replace projectors" — it is "the *trigger* should
match the SLA, and the substrate already lets it."
