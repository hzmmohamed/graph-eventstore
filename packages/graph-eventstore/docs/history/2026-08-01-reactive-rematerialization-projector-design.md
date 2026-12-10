> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-01-reactive-rematerialization-projector-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Reactive Re-Materialization Projector — Framework Design Exploration

**Date:** 2026-08-01
**Status:** superseded by [2026-08-31-merge-pgtrickle-into-projectors-runner-design.md](2026-08-31-merge-pgtrickle-into-projectors-runner-design.md) — framework primitive never built; pg_trickle replaced the pattern
**Companion to:** `2026-08-01-projector-execution-models-exploration.md`
(that doc argued *when* analytics projectors should run — scheduled pull vs.
subscription; this doc proposes *how such a projector is structured* as a
declarative framework primitive).

## Thesis

The analytics projectors in this codebase (Headway, OD) all hand-roll the same
shape: react to a few "something changed" events, derive the set of affected
**entities**, re-pull each affected entity's full data from the log, recompute,
and advance a single checkpoint. This proposal makes that shape a **first-class
framework primitive** — a *reactive re-materialization projector* — defined by a
small set of precise components, and argues that **its own persisted checkpoint
already provides the durability** that `@effect/workflow` would otherwise add,
making Workflow optional-to-unnecessary for this class.

## 1. The durability insight

`@effect/workflow` offers *durable execution*: step-level checkpointing so a run
resumes mid-way after a crash. But this projector class **does not need
intra-run durability**, because:

- The **whole run is the unit of retry.** If a run fails, the projector
  checkpoint (`projection_checkpoints.last_sequence_number`,
  `RelationalProjector.ts:645`) simply did not advance.
- The **next trigger re-derives the same work** from the same log position.
- Handlers are **idempotent** (upserts; `commitCheckpoint` uses `GREATEST()` at
  `RelationalProjector.ts:1747`), so re-running an already-partly-done range is
  harmless.

The **log is the durable state; the job is stateless between ticks.** Workflow's
step-durability solves a problem this shape doesn't have. Workflow earns its keep
when a run is *expensive and non-idempotent* (external side effects you must not
repeat — payments, third-party calls). A pure re-fit over the log is neither.

> Corollary: durability here is a *property of the design* (idempotent +
> checkpoint-cursored + whole-run retry), not a *feature bought from a library*.

## 2. The component model

A reactive re-materialization projector is fully described by **five components**:

### (1) Trigger
When to run. A timer (`Schedule.spaced(interval)`) and optionally a batch size
(max trigger-events consumed per tick). Matches the existing precedent
(`OnboardSurveyProjector.ts:1852` abandoned-survey job, `Schedule.spaced("5 minutes")`).

### (2) Subscribed events
The event tags that signal "work may be needed" — the **dirty signal**, not the
data. These are pulled from the log since the checkpoint via the existing
`queryStream(filters, undefined, checkpoint + 1)`
(`GraphEventStoreClientPostgres.ts:646`).

### (3) Dirty-scope → lineage filters (fan-out)
An effect that turns the subscribed trigger-events into **named work-units, each
with a lineage filter that scopes that unit's data**:

```
(triggerEvents: Stream<SubscribedEvent>) =>
    Effect<ReadonlyMap<string, LineageEventFilter | ReadonlyArray<LineageEventFilter>>>
```

- **Key** = the entity id (a stable string — e.g. a survey id, a route id).
- **Value** = one or more `LineageEventFilter`s that define that entity's data
  boundary. A filter is `{ eventTag, payloadPredicate, tracesTo }`
  (`LineageEventFilter.ts:82`); scoping an entity is
  `makeLineageEventFilter(registry, tag, { tracesTo: { CreationTag: [entityId] } })`.

This is the crux separation: **"what changed" (trigger events) vs. "the data
needed to recompute it" (lineage filters).** The trigger events carry *pointers*,
not payloads.

### (4) Per-scope handler
An effect that, for each work-unit, receives the event stream pulled **through**
that unit's lineage filter(s) and does the transform:

```
(scopeKey: string, scopedEvents: Stream<LiveEventNode<...>>) => Effect<void>
```

Handlers write to the projector's own schema (upserts). The framework may run
these **concurrently across work-units**, bounded by a framework-owned
concurrency cap (see §4).

### (5) Checkpoint policy
Advance the **single** `last_sequence_number` to the tick's `maxSequenceNumber`
**iff all fanned-out jobs succeed** (after bounded retries). Otherwise leave it —
the whole range re-runs next tick (idempotent, so safe). See §3 for why this is
the correct—and subtle—part.

### Optional (6) Aggregate barrier
A final effect that runs **after all per-scope jobs complete**, for cross-entity
rollups that depend on every unit (see §5). Optional, because purely-independent
projectors don't need it — but OD does (Stage 2 network aggregation).

## 3. Worked example — the OD analytics projector in this model

The OD projector (`2026-07-30-onboard-od-analytics-design.md`) re-expressed:

| Component | OD instantiation |
|---|---|
| **(1) Trigger** | `Schedule.spaced("5 minutes")`, batch cap e.g. 5000 trigger-events |
| **(2) Subscribed events** | `OnboardSurveyAccepted`, `OnboardSurveyRejected`, `OnboardSurveyReassignedToRoute`, `TransitPattern*` |
| **(3) Fan-out** | for each accepted/changed survey → `{ surveyId → makeLineageEventFilter(reg, "OnboardSurveyStarted", { tracesTo: { OnboardSurveyStarted: [surveyId] } }) }` (pulls that survey's stops/boardings/alightings/corrections). Pattern changes → fan out the affected route×pattern keys. |
| **(4) Per-scope handler** | Stage 0 match + Stage 1 per-trip IPF for that survey → write `matched_stop_visits`, `trip_od_flows` |
| **(5) Checkpoint** | advance only if every survey's job succeeded this tick |
| **(6) Aggregate barrier** | Stage 2: aggregate `trip_od_flows` → `route_pattern_od` per affected route×pattern (needs all per-trip results) |

The local-replication tables (`local_surveys`, etc.) largely **disappear** in
this model: instead of eagerly replicating every event into local tables and
querying them, the fan-out **re-pulls each affected entity's events on demand**
through lineage filters. (Whether to keep a thin replication cache is an
optimization, not a requirement — see §6 open questions.)

## 4. The concurrency hazard — framework-owned bounds

Component (4) says "run per-scope jobs concurrently." **The framework, not the
handler, must bound this.** After a deploy/backfill, "all surveys changed since
checkpoint" could be thousands. Unbounded fan-out would stampede the connection
pool — the exact problem the pull model set out to fix (CLAUDE.md gotcha #7).

- Fan-out execution = `Effect.forEach(workUnits, runScope, { concurrency: N })`,
  with `N` a framework/config knob sized against the pool (`3N+2` math,
  `index.ts:770`).
- The trigger's **batch size** (component 1) is the second bound: cap
  trigger-events per tick so the derived work-set is bounded even on first run
  after a long outage. Remaining work is picked up next tick (checkpoint just
  advances partially — but see §3: only if that partial batch fully succeeds).

## 5. The checkpoint-under-concurrency fork (the subtle part)

The checkpoint is a **single scalar** meaning *"all events ≤ this are fully
processed."* Fan-out produces **N independent jobs** over the same trigger range.
Two designs:

### Option A — Single checkpoint, all-or-nothing (recommended default)
Advance to `maxSeq` only when **every** job succeeds; on any terminal failure,
advance nothing and re-run the whole range next tick.

- ✅ Simple; one scalar; matches today's model; idempotent re-runs are safe.
- ⚠️ **Head-of-line blocking:** one poison-pill entity (a real bug, not a
  transient) stalls the *entire* projector's frontier until its retries exhaust.
- **Required escape hatch:** after K consecutive failed ticks, **quarantine**
  the offending entity (dead-letter + log + metric) and advance past it, rather
  than freezing all analytics forever. Without this, one malformed survey freezes
  OD indefinitely.

### Option B — Per-entity checkpoints
A checkpoint table keyed by entity id; each entity advances independently.

- ✅ No head-of-line blocking; slow/poisoned entities don't block others.
- ⚠️ Heavier: checkpoint state is now a table; fan-out must reconcile "which
  entities are behind"; the global "how far are we" becomes `min` over entities.

**Recommendation:** **Option A + quarantine** for the analytics class. Failures
are rare and usually transient; idempotency makes all-or-nothing cheap; the
quarantine hatch removes the only real downside. Reach for Option B only if a
projector legitimately has entities with wildly different update rates where
head-of-line blocking is observed.

## 6. Open questions

- **Keep the thin replication cache, or pure on-demand re-pull?** Re-pulling an
  entity's whole lineage every tick is clean but can be costly for hot entities.
  A hybrid — replicate cheaply (EL), re-pull only what the fit needs — may win.
  Measure before deciding.
- **Fan-out key stability.** Keys must be stable entity ids so re-runs converge.
  Trigger events must always resolve to the same key (e.g. survey id via
  backlink), independent of *which* trigger event fired.
- **Aggregate-barrier scope.** The barrier (component 6) should recompute only
  the **affected** rollup keys (route×pattern touched this tick), not the whole
  network — else every tick re-aggregates everything. Fan-out must therefore also
  surface the affected aggregate keys.
- **Relationship to `FreeRelationalProjector`.** Ideally this is a *second
  builder* (`ReactiveMaterializationProjector.for(registry)…`) sharing the
  checkpoint table, `schemaSql`, `queryStream`, and `commitCheckpoint`
  primitives — not a fork of the streaming projector. Handlers stay pure-ish
  effects; the framework owns trigger, fan-out concurrency, checkpoint policy,
  and quarantine.
- **Observability.** Per-tick metrics: work-units derived, jobs succeeded/failed,
  quarantined entities, lag = `maxSeq − checkpoint`, tick duration.

## 7. Why this is worth it

- **Removes hand-rolled dirty-set logic** from every analytics projector; the
  pattern becomes declarative and uniform.
- **Makes the ELT/ETL boundaries explicit as components** (fan-out = the L scope;
  handler = the T; barrier = the cross-entity T).
- **Right-sizes resources** — jobs acquire connections only while running,
  bounded by an owned concurrency cap.
- **Durability without Workflow** — the checkpoint + idempotency + whole-run
  retry *is* the durability; Workflow becomes an optional layer for the day a
  projector genuinely needs non-idempotent step effects (not today).

## 8. Recommendation

Prototype this as a **new builder alongside `FreeRelationalProjector`**, and port
**one** analytics projector (OD is the richest test — it exercises fan-out *and*
the aggregate barrier) onto it. Evaluate: code reduction vs. the hand-rolled
version, connection footprint, restart/quarantine behavior, and whether the
component boundaries feel natural for a second projector (Headway) without
distortion. Decide on generalization only after two real instantiations.

Keep this decoupled from the `@effect/workflow` question: this design **stands on
the primitives that already exist** (`queryStream`, `commitCheckpoint`,
`LineageEventFilter`, `Schedule.spaced`) and needs no new durable-execution
substrate.
