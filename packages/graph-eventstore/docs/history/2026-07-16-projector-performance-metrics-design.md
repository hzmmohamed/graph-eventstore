> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-16-projector-performance-metrics-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Performance Metrics — Design

**Status:** accepted — SLA tiers concept; no direct alerting code found but still relevant framing

> Defining what "healthy" means for the projection system, the metrics that measure it, and the alerting strategy. July 16, 2026.

---

## What Is Performance for a Projector?

Performance is not "minimize latency" universally. Each projector has a different contract with its consumers, and the definition of "healthy" varies by tier.

The fundamental metric is **event-to-projection latency** — time from event persistence in the event store to the event being projected into the target database. But this metric is misleading for projectors with internal batching (e.g. OnboardSurveyProjector batches GPS points). An event arriving at the start of a batching window has higher latency than one arriving just before the window closes.

---

## SLA Tiers

### Tier 1 — Synchronous UX (budget: <2 seconds)

**Projectors:** Network Model, Sampling Targets, Project Management, Components, Traffic Count Planning

These back the read-your-writes flow. The user performs a mutation, the dashboard refreshes with the latest sequence number, and the read-your-writes plugin has a 2-second window. If the projector hasn't caught up, the user sees a stale-data error.

**Healthy** = p99 event-to-projection latency < 2s. The read-your-writes timeout rate is the true SLA indicator — it directly measures user-visible failures.

### Tier 2 — Operational Awareness (budget: <30 seconds)

**Projectors:** Live Locations, Project Memberships, Identification Observations

Field researchers' positions, team membership changes. Not triggered by dashboard actions but still user-facing in near-real-time. A 30-second delay is acceptable; a 5-minute delay means stale operational data.

**Healthy** = sustained lag < 100 events, no growing trend.

### Tier 3 — Analytical / Review (budget: <5 minutes)

**Projectors:** Onboard Surveys, Frequency Surveys, Questionnaire Campaigns, Survey Modules

Survey data is collected in the field and reviewed later. The reviewer doesn't know or care if the data arrived 10 seconds or 3 minutes after the field researcher submitted it.

**Healthy** = lag decreasing or stable, throughput keeping up with arrival rate. Absolute latency doesn't matter as long as it's bounded.

### Tier 4 — Background / Batch (budget: <1 hour)

**Projectors:** Frequency Survey Analytics, Stop Sequences

Derived computations, aggregations, recomputation jobs. Nobody is waiting on these in real time.

**Healthy** = eventually converges, no unbounded growth in lag.

### Primary Health Signal Per Tier

| Tier | Primary health signal |
|------|----------------------|
| 1 | Read-your-writes timeout rate (user-visible failures) |
| 2 | Lag trend (growing = unhealthy, stable/decreasing = healthy) |
| 3 | Throughput ratio (processing rate / arrival rate ≥ 1.0) |
| 4 | Convergence (lag bounded, even if large) |

---

## The Four Golden Signals Applied to Projectors

### Latency

Two latencies stacked:
- **Queue latency**: time the event sits in the queue before the handler picks it up. High queue latency = projector overwhelmed.
- **Handler latency**: time the handler takes to execute (SQL inserts/updates). High handler latency = target DB slow.

Separating these matters because they have different causes and different fixes.

### Traffic

Events per second arriving at each projector. This is the demand signal. Without it, you can't tell if lag is growing because traffic increased or because the projector got slower.

### Errors

Handler failures, SQL errors, parse errors. Rate and type matter. A single recurring error on the same event (poison pill) is different from sporadic failures.

### Saturation

How close is each resource to its limit? Connection pool utilization, queue depth, fiber count, PostgreSQL transaction slots. Saturation predicts future problems before they become outages.

**You need all four simultaneously.** Lag alone doesn't tell you why. Errors alone don't tell you the impact. Traffic alone doesn't tell you if you're keeping up.

---

## Concrete Metrics

### Universal (every projector) — IMPLEMENTED

| Metric | Type | Status | Where |
|--------|------|--------|-------|
| `projector.{id}.lag` | Gauge | ✅ Implemented | `RelationalProjector.ts` |
| `projector.{id}.status` | Gauge (0=stopped, 1=running, 2=error) | ✅ Implemented | `RelationalProjector.ts` |
| `projector.{id}.events_processed` | Counter | ✅ Implemented | `RelationalProjector.ts` |
| `projector.{id}.events_failed` | Counter | ✅ Implemented | `RelationalProjector.ts` |
| `projector.{id}.processing_latency_ms` | Histogram | ✅ Implemented | `RelationalProjector.ts` |
| `projector.lag_trend` | Derived (lag delta over 1min window) | ❌ Not yet | Derive in OTEL backend from lag gauge |
| `projector.throughput` | Derived (events/sec) | ❌ Not yet | Derive in OTEL backend from events_processed counter |

### Tier 1 (synchronous UX) — IMPLEMENTED

| Metric | Type | Status | Where |
|--------|------|--------|-------|
| `ryw.request_count` | Counter | ✅ Implemented | `gql-api/plugins/read-your-writes.ts` |
| `ryw.timeout_count` | Counter | ✅ Implemented | `gql-api/plugins/read-your-writes.ts` |
| `ryw.wait_duration_ms` | Histogram | ✅ Implemented | `gql-api/plugins/read-your-writes.ts` |
| `ryw.gap` | Histogram | ✅ Implemented | `gql-api/plugins/read-your-writes.ts` |

### Infrastructure (shared) — NOT YET IMPLEMENTED

| Metric | Type | Status | Where |
|--------|------|--------|-------|
| `pg.pool.active_connections` | Gauge | ❌ Not yet | Needs pg pool instrumentation |
| `pg.pool.waiting_count` | Gauge | ❌ Not yet | Needs pg pool instrumentation |
| `pg.pool.wait_duration_ms` | Histogram | ❌ Not yet | Needs pg pool instrumentation |

### Per-Organization (dimension on wide events) — CONVENTION DEFINED

Not a separate metric. Projector handlers optionally call `WideEvent.set({ "org.id": orgId })` when org context is available. This allows slicing any existing metric by org in the OTEL backend without cardinality explosion.

**Status:** Convention defined, not yet adopted by any projector handler. Each handler needs to resolve orgId from event backlinks and set it.

### What NOT to Measure

- Per-event-tag throughput (too granular — hundreds of time series, little actionable insight)
- CPU/memory per projector (Effect fibers share a process; per-fiber resource tracking isn't meaningful)
- Queue depth as a metric (lag already captures this; queue depth is an implementation detail)

---

## Read-Your-Writes Plugin — IMPLEMENTED

The plugin at `apps/gql-api/plugins/read-your-writes.ts` is the exact boundary where projector health becomes user experience.

### What Was Done

1. **Removed ~30 `console.log` debug statements** — the plugin was full of development logging noise.

2. **Added OTEL span** `read-your-writes.ensure_consistency` with attributes:
   - `ryw.field` — the GraphQL field being resolved
   - `ryw.required_seq` — the sequence number from `x-required-event-seq` header
   - `ryw.schemas` — projection schemas touched by this query
   - `ryw.timeout_ms` — configured timeout
   - `ryw.outcome` — `ready` | `waited_and_ready` | `timeout`
   - `ryw.wait_ms` — actual wait duration
   - `ryw.lagging_schemas` — on timeout, which schemas were behind and by how much
   - `ryw.gap` — on timeout, the max gap between required and current checkpoint

3. **Added 4 OTEL metrics**: `ryw.request_count`, `ryw.timeout_count`, `ryw.wait_duration_ms`, `ryw.gap`

4. **Trace context propagation**: The mesh gateway (`propagateContext: true`) forwards W3C `traceparent` headers. The plugin extracts this context and creates its span as a child of the gateway's span. This means the read-your-writes consistency check appears in the same trace as the user's query.

### OTEL SDK Setup

`apps/gql-api/otel.ts` — NodeTracerProvider + MeterProvider, imported at the top of `index.ts` before any other module. Configured via environment variables:
- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` — enables trace export
- `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` — enables metric export
- `OTEL_CONSOLE_EXPORTER=true` — console output for local dev

Uses the same OTEL package versions as `observer-write-api` for consistency.

### Trace Flow

```
Frontend mutation
  → mesh-gateway (span: mutation, propagates traceparent)
    → observer-write-api (child span: command execution)
      → event store (event persisted, returns sequence number)

Frontend query (with x-required-event-seq header)
  → mesh-gateway (span: query, propagates traceparent + x-required-event-seq)
    → gql-api (child span: read-your-writes.ensure_consistency)
      → checks projection checkpoints
      → records: outcome, wait_ms, gap, lagging_schemas
      → metrics: ryw.request_count, ryw.timeout_count, ryw.wait_duration_ms, ryw.gap
```

### Key Dashboard Panel

A single panel showing `ryw.timeout_count` over time, broken down by schema, answers: "the network model projector caused 12 user-visible failures between 2pm and 3pm yesterday."

---

## Alerting Strategy

**Principle: alert on symptoms, not causes.** Don't alert on "handler duration > 500ms." Alert on "read-your-writes timeout rate > 0."

### Tier 1 Alerts (page someone)

| Alert | Condition | Severity |
|-------|-----------|----------|
| Read-your-writes failures | ryw.timeout_count > 0 sustained 1 minute | Critical |
| Projector stopped | projector.status = 2 (error) for > 30 seconds | Critical |

### Tier 2 Alerts (notify, don't page)

| Alert | Condition | Severity |
|-------|-----------|----------|
| Lag growing | projector.lag trend > 0 sustained 5 minutes | Warning |
| Projector stopped | projector.status = 2 (error) for > 2 minutes | Warning |

### Tier 3+4 Alerts (log, review daily)

| Alert | Condition | Severity |
|-------|-----------|----------|
| Throughput ratio < 1.0 | processing rate < arrival rate for 15 minutes | Info |
| Projector stopped | projector.status = 2 (error) for > 10 minutes | Warning |

### Infrastructure Alert

| Alert | Condition | Severity |
|-------|-----------|----------|
| Pool saturation | pg.pool.waiting_count > 0 for 30 seconds | Critical |

### What NOT to Alert On

- Absolute lag values (a projector at lag=1000 during a bulk import is fine)
- Individual handler errors (a single parse error is not an outage)
- Handler duration spikes (unless sustained — one slow query isn't actionable)

The **lag_trend** alert is the most important non-obvious one. Absolute lag is misleading during bulk imports. But if lag is _growing_ during normal operation, the projector is structurally unable to keep up and will eventually cause problems.

---

## How Metrics Validate Optimization Ideas

The optimization ideas documented in `2026-07-16-projector-optimization-ideas.md` are premature without data. These metrics tell you when each optimization is justified:

| If you see...                                                            | Then investigate...                  |
| ------------------------------------------------------------------------ | ------------------------------------ |
| `pg.pool.waiting_count > 0` frequently                                  | Idea 1: Subscription consolidation   |
| `handler_duration_ms` p99 >> p50 (high variance)                        | Idea 2: Transaction batching          |
| `org.id` dimension shows one org dominating throughput while others lag  | Idea 3: Event cone partitioning       |
| Tier 1 projectors lagging while Tier 4 are caught up                    | Idea 4: Fiber priority                |
| `ryw.timeout_count > 0` but `projector.lag` is low                     | Plugin bug or schema extraction issue |

---

## Implementation Status Summary

| Component | Status |
|-----------|--------|
| Projector log reclassification (DEBUG→TRACE) | ✅ Done |
| Stale debug log cleanup (~30 removed) | ✅ Done |
| Structured log annotations (projector.name/schema/id) | ✅ Done |
| Wide event handler boundary (effect-wide-event) | ✅ Done |
| OTEL integration (projectors-runner) | ✅ Done |
| WideEventLogger (JSON prod / Pretty dev) | ✅ Done |
| Error state tracking (lastError Ref) | ✅ Done |
| Projector lag + status gauge metrics | ✅ Done |
| Dashboard priority tiers + error display | ✅ Done |
| Read-your-writes plugin OTEL instrumentation | ✅ Done |
| gql-api OTEL SDK setup (traces + metrics export) | ✅ Done |
| Write API wide event boundary | ✅ Done |
| Command error reclassification (see [command-error-classification.md](2026-07-16-command-error-classification.md)) | ✅ Done |
| JWT payload validation in write API | ✅ Done |
| Command framework log demotion (INFO→TRACE) | ✅ Done |
| Checkpoint-level wide event | ❌ Deferred (needs loop restructuring) |
| Per-org dimension on wide events | ❌ Convention defined, not yet adopted |
| Infrastructure metrics (pg pool) | ❌ Not yet implemented |
| Alerting rules configuration | ❌ Not yet configured in OTEL backend |

---

**Last Updated**: 2026-07-16
